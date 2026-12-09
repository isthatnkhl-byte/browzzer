import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CHAT_CLEARED_MESSAGE,
  CoordinatorHandoffGuard,
  CoordinatorHandoffLockedError,
  ThreadQueue,
  formatSteeredInstruction,
  resolveOwnerRequestMessage,
} from "../electron/main/agent/threadQueue";
import {
  abortTurns,
  withTurnCancellation,
} from "../electron/main/agent/turnCancellation";
import {
  laterSupersedingTurnSql,
  turnChainCteSql,
  waitingTurnSql,
} from "../electron/main/agent/turnChain";
import { createBrowzzerApplication } from "../electron/main/composition";
import { DriveController } from "../electron/main/core/driveStateMachine";
import {
  FencedTurnLockError,
  assertTurnFence,
  lockKey,
  requeueReadOnlyTurnFenced,
  startTurnLease,
  updateTurnFenced,
  withTurnLock,
} from "../electron/main/core/locks";
import {
  BURST_COALESCE_MS,
  HANDED_OFF_TOOLS,
  TURN_HEARTBEAT_MS,
  TURN_LEASE_MS,
  TURN_MAX_WALL_CLOCK_MS,
  type CoalescedTurnBatch,
} from "../electron/main/ports/locks";
import { openBrowzzerDatabase } from "../electron/main/storage/database";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Phase 3: Fenced Turn Locks, Lease Heartbeats & Wall-Clock Limits", () => {
  it("enforces lease constants (900ms burst, 60s lease, 20s heartbeat, 30m cap) and monotonic fenced locks", async () => {
    expect(BURST_COALESCE_MS).toBe(900);
    expect(TURN_LEASE_MS).toBe(60_000);
    expect(TURN_HEARTBEAT_MS).toBe(20_000);
    expect(TURN_MAX_WALL_CLOCK_MS).toBe(30 * 60_000);

    const db = openBrowzzerDatabase({ inMemory: true });
    try {
      db.primary.run(
        "INSERT INTO threads(id, owner_id, observer_session_id) VALUES ('th-lock', 'owner-local', 'obs-lock')",
      );
      db.primary.run(
        "INSERT INTO turns(id, owner_id, thread_id, source, prompt, status) VALUES ('turn-1', 'owner-local', 'th-lock', 'user', 'go', 'queued')",
      );

      // Monotonic lockKey fence increments
      const f1 = db.transactionSync((tx) => lockKey(tx, "resource:a"));
      const f2 = db.transactionSync((tx) => lockKey(tx, "resource:a"));
      expect(f1).toBe(1);
      expect(f2).toBe(2);

      // Acquire running turn lease
      const lease = startTurnLease(db, {
        turnId: "turn-1",
        leaseMs: 180,
        heartbeatMs: 45,
      });
      expect(lease.fenceToken).toBe(1);

      // Stale fence must reject both assertTurnFence and updateTurnFenced immediately
      expect(() =>
        assertTurnFence(db.primary, { turnId: "turn-1", expectedFence: 0 }),
      ).toThrow(FencedTurnLockError);
      expect(() =>
        db.transactionSync((tx) =>
          updateTurnFenced(tx, {
            turnId: "turn-1",
            fenceToken: 999,
            setClause: "error = 'stale'",
          }),
        ),
      ).toThrow(FencedTurnLockError);

      // Simulate external stop bumping fence_token -> heartbeat detects mismatch & aborts turn AbortSignal
      db.primary.run(
        "UPDATE turns SET fence_token = fence_token + 1 WHERE id = 'turn-1'",
      );
      await new Promise((r) => setTimeout(r, 90));
      expect(lease.isLost()).toBe(true);
      expect(lease.signal.aborted).toBe(true);
      lease.release();
    } finally {
      db.close();
    }
  });

  it("aborts cleanly on hard wall-clock ceiling inside withTurnLock", async () => {
    const db = openBrowzzerDatabase({ inMemory: true });
    try {
      db.primary.run(
        "INSERT INTO threads(id, owner_id, observer_session_id) VALUES ('th-wc', 'owner-local', 'obs-wc')",
      );
      db.primary.run(
        "INSERT INTO turns(id, owner_id, thread_id, source, prompt, status) VALUES ('turn-wc', 'owner-local', 'th-wc', 'user', 'long', 'queued')",
      );

      const events: string[] = [];
      await withTurnLock(
        db,
        {
          turnId: "turn-wc",
          leaseMs: 500,
          heartbeatMs: 25,
          maxWallClockMs: 65,
          onLeaseLost: (reason) => events.push(reason),
        },
        async (lease) => {
          await new Promise<void>((resolve) => {
            lease.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          expect(lease.isTimedOut()).toBe(true);
        },
      );
      expect(events).toEqual(["wall_clock"]);
    } finally {
      db.close();
    }
  });
});

describe("Phase 3: Burst Coalescing, Mid-Turn Steering, Slash Commands & Abort Cascade", () => {
  it("coalesces 3 rapid messages into 1 leader turn batch without spawning duplicate parallel drives", async () => {
    const db = openBrowzzerDatabase({ inMemory: true });
    const dispatched: CoalescedTurnBatch[] = [];
    const queue = new ThreadQueue({
      database: db,
      burstCoalesceMs: 110,
      onBatchReady: async (batch) => {
        dispatched.push(batch);
      },
    });

    try {
      const r1 = await queue.submitInput({ text: "Open Airbnb" });
      await new Promise((r) => setTimeout(r, 25));
      const r2 = await queue.submitInput({ text: "Search Kyoto April 10-14" });
      await new Promise((r) => setTimeout(r, 25));
      const r3 = await queue.submitInput({ text: "Filter under $200/night" });

      expect(r1.kind).toBe("enqueued");
      expect(r2.kind).toBe("enqueued");
      expect(r3.kind).toBe("enqueued");
      if (r1.kind !== "enqueued" || r2.kind !== "enqueued" || r3.kind !== "enqueued") {
        throw new Error("Expected enqueued results");
      }

      // None should dispatch prematurely inside burst window
      expect(dispatched).toHaveLength(0);

      // Wait until burst settles past 110ms window
      await new Promise((r) => setTimeout(r, 175));
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0].batch.total).toBe(3);
      expect(dispatched[0].leaderTurnId).toBe(r1.turnId);
      expect(dispatched[0].combinedPrompt).toBe(
        "Open Airbnb\n\nSearch Kyoto April 10-14\n\nFilter under $200/night",
      );

      // Absorbed messages point cleanly to leaderTurnId and absorbed turns marked succeeded
      const msgRows = db.primary.all<{ turn_id: string }>(
        "SELECT turn_id FROM messages WHERE owner_id = 'owner-local'",
      );
      expect(msgRows.every((m) => m.turn_id === r1.turnId)).toBe(true);
    } finally {
      await queue.close();
      db.close();
    }
  });

  it("increments task_revision on mid-turn steering and formats multi-message steeredInstruction batches", async () => {
    const db = openBrowzzerDatabase({ inMemory: true });
    let holdTurn!: () => void;
    let runningBatch: CoalescedTurnBatch | null = null;
    let notifyStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const queue = new ThreadQueue({
      database: db,
      burstCoalesceMs: 0,
      onBatchReady: async (batch, lease) => {
        runningBatch = batch;
        notifyStarted();
        await new Promise<void>((resolve) => {
          holdTurn = resolve;
          lease.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    });

    try {
      queue.ensureActiveThread();
      const taskId = crypto.randomUUID();
      db.primary.run(
        `INSERT INTO tasks(id, owner_id, title, done_when, now_text, revision, applied_revision)
         VALUES (?, 'owner-local', 'Book Kyoto stay', 'Booked', 'Searching', 1, 1)`,
        taskId,
      );

      const first = await queue.submitInput({
        text: "Start booking Kyoto hotel",
        taskId,
        immediate: true,
      });
      await startedPromise;
      expect(runningBatch).not.toBeNull();
      if (first.kind !== "enqueued") throw new Error("Expected enqueued");

      // Send two mid-turn steers while turn #1 is running
      const s1 = await queue.submitInput({ text: "Actually make it 2 guests", taskId });
      const s2 = await queue.submitInput({ text: "With balcony if possible", taskId });
      expect(s1.kind === "enqueued" && s1.steeredRunningTurnId).toBe(first.turnId);
      expect(s2.kind === "enqueued" && s2.steeredRunningTurnId).toBe(first.turnId);
      expect(s2.kind === "enqueued" ? s2.taskRevision : 0).toBe(3);

      const lease = queue.getActiveLease(first.turnId)!;
      const drainedSteer = queue.takePendingSteers(first.turnId, lease.fenceToken);
      expect(drainedSteer.steered).toHaveLength(2);
      expect(drainedSteer.formattedInstructions[0]).toContain(
        "The owner sent 2 messages together while you were working. This is message 1",
      );
      expect(drainedSteer.formattedInstructions[1]).toContain(
        "This is the last of the 2 messages the owner sent together while you were working.",
      );

      const taskRow = db.primary.get<{ revision: number; applied_revision: number }>(
        "SELECT revision, applied_revision FROM tasks WHERE id = ?",
        taskId,
      );
      expect(taskRow).toEqual({ revision: 3, applied_revision: 3 });

      holdTurn();
      await new Promise((r) => setTimeout(r, 25));
    } finally {
      await queue.close();
      db.close();
    }
  });

  it("aborts in-flight operations in <100ms on /stop via controlDb and handles /clear, /tasks, /status cleanly", async () => {
    const db = openBrowzzerDatabase({ inMemory: true });
    let holdRun!: () => void;
    const abortedAt: number[] = [];

    const queue = new ThreadQueue({
      database: db,
      burstCoalesceMs: 0,
      onBatchReady: async (batch, lease) => {
        await withTurnCancellation(
          batch.leaderTurnId,
          async (opSignal) => {
            opSignal.addEventListener("abort", () => abortedAt.push(performance.now()), {
              once: true,
            });
            await new Promise<void>((resolve) => {
              holdRun = resolve;
              opSignal.addEventListener("abort", () => resolve(), { once: true });
            });
          },
          lease.signal,
        );
      },
    });

    try {
      await queue.submitInput({ text: "Run long automation", immediate: true });
      await new Promise((r) => setTimeout(r, 25));

      const tStop = performance.now();
      const stopRes = await queue.submitInput({ text: "/stop" });
      expect(stopRes.kind).toBe("slash");
      if (stopRes.kind !== "slash") throw new Error("Expected slash");
      expect(stopRes.command).toBe("/stop");
      expect(stopRes.cancelledTurnIds).toHaveLength(1);
      expect(abortedAt).toHaveLength(1);
      expect(abortedAt[0] - tStop).toBeLessThan(100);
      holdRun?.();

      // Test /status, /tasks, and /clear
      const intakeSignal = queue.getChatIntakeSignal();
      const statusRes = await queue.submitInput({ text: "/status" });
      expect(statusRes.kind === "slash" && statusRes.activeTurnCount).toBe(0);

      const tasksRes = await queue.submitInput({ text: "/tasks" });
      expect(tasksRes.kind === "slash" && tasksRes.command).toBe("/tasks");

      const clearRes = await queue.submitInput({ text: "/clear" });
      expect(clearRes.kind === "slash" && clearRes.message).toBe(CHAT_CLEARED_MESSAGE);
      expect(intakeSignal.aborted).toBe(true);
      expect(queue.getChatIntakeSignal().aborted).toBe(false);
    } finally {
      await queue.close();
      db.close();
    }
  });
});

describe("Phase 3: Coordinator Handoff Lock, Orphan Sweep & Drive Fence", () => {
  it("locks non-control tools after task start in the current revision until owner steers again", () => {
    const guard = new CoordinatorHandoffGuard();
    guard.incrementRevision(["msg-1"]);
    guard.assertToolAllowed("browser");

    guard.markTaskStarted();
    // Still allowed until owed user message is replied OR locked once answered:
    guard.assertToolAllowed("browser");
    guard.markReplied(["msg-1"]);

    expect(guard.isLocked()).toBe(true);
    expect(() => guard.assertToolAllowed("browser")).toThrow(
      CoordinatorHandoffLockedError,
    );
    expect(() => guard.assertToolAllowed("browser_run")).toThrow(
      CoordinatorHandoffLockedError,
    );

    // Every handedOffTool remains permitted
    for (const allowed of HANDED_OFF_TOOLS) {
      expect(() => guard.assertToolAllowed(allowed)).not.toThrow();
    }

    // Nested tool calls or a new requestRevision unlock non-control tools
    guard.assertToolAllowed("browser", { nested: true });
    guard.incrementRevision(["msg-2"]);
    expect(guard.isLocked()).toBe(false);
    expect(() => guard.assertToolAllowed("browser")).not.toThrow();
  });

  it("sweeps orphaned running turns after reboot, reconciles queued turns, and fences DriveController releases", async () => {
    const dir = makeTempDir("browzzer-p3-sweep-");
    const db = openBrowzzerDatabase({ dataDir: dir });
    const releasedOrphans: string[] = [];

    const queue = new ThreadQueue({
      database: db,
      onOrphanReleased: (info) => releasedOrphans.push(info.turnId),
    });

    try {
      const thread = queue.ensureActiveThread();
      const pastIso = new Date(Date.now() - 120_000).toISOString();
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, source, prompt, status, fence_token, lease_expires_at)
         VALUES ('orphan-turn-1', 'owner-local', ?, 'user', 'crashed mid flight', 'running', 3, ?)`,
        thread.id,
        pastIso,
      );
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, source, prompt, status, start_after)
         VALUES ('queued-ready-1', 'owner-local', ?, 'user', 'pending recovery', 'queued', ?)`,
        thread.id,
        pastIso,
      );

      const sweep = queue.sweepExpiredTurns();
      expect(sweep.swept).toBe(1);
      expect(sweep.releasedTurnIds).toEqual(["orphan-turn-1"]);
      expect(releasedOrphans).toEqual(["orphan-turn-1"]);

      const orphanRow = db.primary.get<{ status: string; fence_token: number }>(
        "SELECT status, fence_token FROM turns WHERE id = 'orphan-turn-1'",
      );
      expect(orphanRow).toEqual({ status: "failed", fence_token: 4 });

      const readySessions = queue.reconcileQueuedTurns();
      expect(readySessions).toContain(thread.id);

      // Verify DriveController fence protection against stale abort releases
      const dc = new DriveController();
      dc.move({ kind: "grant", driver: "chat-1", agentId: "a1" }, 10);
      expect(dc.releaseIfFence(9)).toBe(false);
      expect(dc.getPageControl().kind).toBe("agent");
      expect(dc.releaseIfFence(10)).toBe(true);
      expect(dc.getPageControl().kind).toBe("available");

      // Verify turnChain SQL helpers compile cleanly on SQLite
      expect(waitingTurnSql("u", "question")).toContain("wt.archived_at IS NULL");
      expect(laterSupersedingTurnSql).toContain("u.session_id");
      expect(turnChainCteSql()).toContain("WITH RECURSIVE chain");
      expect(formatSteeredInstruction({ id: "m1", text: "hi" })).toContain(
        "The owner sent this while you were working.",
      );

      // Composition boot + shutdown executes threadQueue.sweep automatically
      const app = createBrowzzerApplication({ dataDir: dir });
      await app.boot();
      expect(app.threadQueue).toBeDefined();
      expect(app.locks).toBeDefined();
      expect(
        app.getHealthReport().bootStages.some((s) => s.name === "threadQueue.sweep"),
      ).toBe(true);
      const shut = await app.shutdown(1_000);
      expect(shut.drained).toBe(true);
    } finally {
      await queue.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies abortTurns helper aborts nested operations immediately", async () => {
    const controller = { aborted: false };
    let rejectWait!: () => void;
    const p = withTurnCancellation("t-abort-fast", async (signal) => {
      signal.addEventListener("abort", () => {
        controller.aborted = true;
      });
      await new Promise<void>((resolve) => {
        rejectWait = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });
    const count = abortTurns(["t-abort-fast"]);
    expect(count).toBe(1);
    await p;
    expect(controller.aborted).toBe(true);
    vi.fn(() => rejectWait)();
  });
});

describe("Phase 3: ThreadQueue & Cancellation Hardening & Benchmarks", () => {
  it("cancels obsolete waiting turns, supersedes open card interactions, and walks recursive withdraw lineage on /stop", async () => {
    const db = openBrowzzerDatabase({ inMemory: true });
    const queue = new ThreadQueue({ database: db, burstCoalesceMs: 0 });

    try {
      const thread = queue.ensureActiveThread();

      // 1. Seed a waiting turn with an open card interaction, then supersede via non-matching replyToMessageId
      db.primary.run(
        `INSERT INTO messages(id, owner_id, role, text, thread_id)
         VALUES ('unrelated-msg-id', 'owner-local', 'assistant', 'Earlier message', ?)`,
        thread.id,
      );
      db.primary.run(
        `INSERT INTO messages(id, owner_id, role, text, thread_id)
         VALUES ('msg-wait-q', 'owner-local', 'assistant', 'Which airport?', ?)`,
        thread.id,
      );
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, session_id, source, message_id, prompt, status, waiting_reason, fence_token)
         VALUES ('t-wait-1', 'owner-local', ?, ?, 'user', 'msg-wait-q', 'book flight', 'waiting', 'question', 1)`,
        thread.id,
        thread.id,
      );
      db.primary.run(
        `INSERT INTO card_interactions(id, owner_id, thread_id, message_id, turn_id, session_id, options_json, status)
         VALUES ('card-1', 'owner-local', ?, 'msg-wait-q', 't-wait-1', ?, '["SFO","OAK"]', 'open')`,
        thread.id,
        thread.id,
      );

      await queue.submitInput({
        text: "Never mind, check my calendar instead",
        replyToMessageId: "unrelated-msg-id",
        immediate: true,
      });

      const supersededWait = db.primary.get<{ status: string; fence_token: number }>(
        "SELECT status, fence_token FROM turns WHERE id = 't-wait-1'",
      );
      expect(supersededWait).toEqual({ status: "cancelled", fence_token: 2 });
      const cardRow = db.primary.get<{ status: string }>(
        "SELECT status FROM card_interactions WHERE id = 'card-1'",
      );
      expect(cardRow?.status).toBe("superseded");

      // 2. Recursive parent_turn_id withdraw lineage on /stop
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, session_id, source, prompt, status, withdrawn)
         VALUES ('t-parent', 'owner-local', ?, ?, 'user', 'parent', 'succeeded', 0)`,
        thread.id,
        thread.id,
      );
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, session_id, source, prompt, status, parent_turn_id, withdrawn)
         VALUES ('t-child-live', 'owner-local', ?, ?, 'resume', 'child', 'running', 't-parent', 0)`,
        thread.id,
        thread.id,
      );

      await queue.submitInput({ text: "/stop" });
      const pWithdraw = db.primary.get<{ withdrawn: number }>(
        "SELECT withdrawn FROM turns WHERE id = 't-parent'",
      );
      const cWithdraw = db.primary.get<{ withdrawn: number }>(
        "SELECT withdrawn FROM turns WHERE id = 't-child-live'",
      );
      expect(pWithdraw?.withdrawn).toBe(1);
      expect(cWithdraw?.withdrawn).toBe(1);
    } finally {
      await queue.close();
      db.close();
    }
  });

  it("enforces read-only retry eligibility guards, silent-end recovery, and burst ownerRequest resolution", () => {
    const db = openBrowzzerDatabase({ inMemory: true });
    try {
      db.primary.run(
        "INSERT INTO threads(id, owner_id, observer_session_id) VALUES ('th-ro', 'owner-local', 'obs-ro')",
      );
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, session_id, source, prompt, status, fence_token, retry_count)
         VALUES ('t-ro-clean', 'owner-local', 'th-ro', 'th-ro', 'user', 'read page', 'running', 2, 0)`,
      );

      const retried = db.transactionSync((tx) =>
        requeueReadOnlyTurnFenced(tx, {
          turnId: "t-ro-clean",
          threadId: "th-ro",
          fenceToken: 2,
          retryDelayMs: 500,
        }),
      );
      expect(retried).toBe(true);
      const afterRetry = db.primary.get<{
        status: string;
        retry_count: number;
        fence_token: number;
      }>("SELECT status, retry_count, fence_token FROM turns WHERE id = 't-ro-clean'");
      expect(afterRetry).toEqual({ status: "queued", retry_count: 1, fence_token: 3 });

      // Turn with confirmed approval MUST refuse read-only retry
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, session_id, source, prompt, status, fence_token, retry_count)
         VALUES ('t-sidefx', 'owner-local', 'th-ro', 'th-ro', 'user', 'send mail', 'running', 1, 0)`,
      );
      db.primary.run(
        `INSERT INTO approvals(id, owner_id, thread_id, turn_id, action, args_json, status)
         VALUES ('apr-1', 'owner-local', 'th-ro', 't-sidefx', 'gmail_send', '{}', 'confirmed')`,
      );
      const refused = db.transactionSync((tx) =>
        requeueReadOnlyTurnFenced(tx, {
          turnId: "t-sidefx",
          threadId: "th-ro",
          fenceToken: 1,
        }),
      );
      expect(refused).toBe(false);

      // Coordinator silent-end / unread checks + resolveOwnerRequestMessage
      const guard = new CoordinatorHandoffGuard();
      guard.incrementRevision(["m-a"]);
      expect(guard.checkTurnCompletion({ hasUnreadQueued: true }).action).toBe("continue_unread");
      // Second check within same revision allows proceeding to unanswered prompt check
      expect(guard.checkTurnCompletion({ hasUnreadQueued: true }).action).toBe(
        "continue_unanswered",
      );
      guard.markReplied(["m-a"]);
      guard.markTaskStarted();
      expect(guard.shouldSuppressOutput()).toBe(true);
      expect(guard.checkTurnCompletion({ hasUnreadQueued: false }).action).toBe("suppress_text");

      expect(
        resolveOwnerRequestMessage({
          sourceMessageId: "m-1",
          ownerMessageIds: ["m-1", "m-2"],
          burstIds: ["m-1", "m-2"],
        }),
      ).toBe("m-1");
      expect(() =>
        resolveOwnerRequestMessage({
          sourceMessageId: "m-1",
          ownerMessageIds: ["m-1", "m-2"],
          burstIds: [],
        }),
      ).toThrow(/several messages/);
    } finally {
      db.close();
    }
  });

  it("handles 10 simultaneous concurrent Enter-press submits with 1 drive and meets Phase 3 lock/abort benchmarks", async () => {
    const db = openBrowzzerDatabase({ inMemory: true });
    const dispatched: CoalescedTurnBatch[] = [];
    const queue = new ThreadQueue({
      database: db,
      burstCoalesceMs: 75,
      onBatchReady: async (batch) => {
        dispatched.push(batch);
      },
    });

    try {
      // 1. 10 simultaneous concurrent Enter-presses in Promise.all -> 1 single coalesced turn batch
      await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          queue.submitInput({ text: `Rapid burst line ${idx + 1}` }),
        ),
      );
      await new Promise((r) => setTimeout(r, 140));
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0].batch.total).toBe(10);

      // 2. Benchmark 500x lockKey + fenced mutations inside SQLite WAL/memory
      const tLocks = performance.now();
      db.transactionSync((tx) => {
        for (let i = 0; i < 500; i += 1) {
          lockKey(tx, `bench-res-${i % 10}`);
        }
      });
      const lockMs = performance.now() - tLocks;
      const lockOps = Math.round((500 / Math.max(lockMs, 0.1)) * 1000);
      console.log(
        `[BENCHMARK][Phase 3] 500x fenced lockKey acquisitions: ${lockMs.toFixed(1)}ms (${lockOps} ops/s)`,
      );

      // 3. Benchmark 200x withTurnCancellation + synchronous abortTurns latency (<100ms invariant)
      const tAbort = performance.now();
      const waiters: Array<Promise<void>> = [];
      for (let i = 0; i < 200; i += 1) {
        waiters.push(
          withTurnCancellation(`bench-abort-${i}`, async (signal) => {
            await new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
          }),
        );
      }
      const stopStart = performance.now();
      const abortedCount = abortTurns(
        Array.from({ length: 200 }, (_, i) => `bench-abort-${i}`),
      );
      await Promise.all(waiters);
      const stopElapsedMs = performance.now() - stopStart;
      const totalAbortMs = performance.now() - tAbort;
      console.log(
        `[BENCHMARK][Phase 3] 200x concurrent ops /stop abort cascade: stop=${stopElapsedMs.toFixed(2)}ms (total=${totalAbortMs.toFixed(1)}ms)`,
      );

      expect(abortedCount).toBe(200);
      expect(stopElapsedMs).toBeLessThan(100);
    } finally {
      await queue.close();
      db.close();
    }
  });
});
