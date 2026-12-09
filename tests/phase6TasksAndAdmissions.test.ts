import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { BrowserSettings } from "../shared/types";
import {
  AdmissionPausedError,
  getCurrentAdmissionGate,
  StepAdmissions,
} from "../electron/main/agent/admissions";
import { AiAgentLoop } from "../electron/main/agent/aiLoop";
import type { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import {
  deliveryTime,
  deriveTaskStatus,
  isQuietTime,
  resemblesTaskAcknowledgement,
  TaskCoordinator,
  validateWakeCheck,
} from "../electron/main/agent/tasks";
import { ToolExecutor } from "../electron/main/agent/toolExecutor";
import type { UserRequestsManager } from "../electron/main/agent/userRequests";
import {
  createToolProgress,
  flattenCardText,
  withoutCard,
} from "../electron/main/agent/toolProgress";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import { createBrowzzerApplication } from "../electron/main/composition";
import { createWorkAdmission } from "../electron/main/core/workAdmission";
import { InvalidToolCallsError, ToolFailureError } from "../electron/main/ports";
import { openBrowzzerDatabase } from "../electron/main/storage/database";
import { getTransactionDepth } from "../electron/main/storage/transaction";

let server: http.Server;
let baseUrl = "";
let sseMode:
  | "parallel_pause"
  | "five_strike_invalid"
  | "task_and_settle"
  | "send_message_without_card" = "parallel_pause";
let callCounter = 0;

function writeSse(res: http.ServerResponse, payload: unknown): void {
  res.write(`data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`);
}

function sendToolBatch(
  res: http.ServerResponse,
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
): void {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  calls.forEach((tc, idx) => {
    writeSse(res, {
      id: `tc-${idx}`,
      model: "test-model",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: idx,
                id: tc.id,
                type: "function",
                function: {
                  name: tc.name,
                  arguments: JSON.stringify(tc.args),
                },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
  });
  writeSse(res, {
    id: "tc-done",
    model: "test-model",
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
  });
  writeSse(res, "[DONE]");
  res.end();
}

function sendFinalText(res: http.ServerResponse, text: string): void {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  writeSse(res, {
    id: "txt",
    model: "test-model",
    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
  });
  writeSse(res, {
    id: "txt",
    model: "test-model",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  });
  writeSse(res, "[DONE]");
  res.end();
}

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
      // Drain request body
    }
    callCounter += 1;

    if (sseMode === "parallel_pause") {
      if (callCounter === 1) {
        sendToolBatch(res, [
          {
            id: "c-ask",
            name: "ask_user",
            args: { prompt: "Approve deployment?", options: ["Yes", "No"] },
          },
          {
            id: "c-nav",
            name: "tab_navigate",
            args: { tabId: "tab-1", url: "https://example.com/deploy" },
          },
        ]);
      } else {
        sendFinalText(res, "Paused cleanly waiting for user confirmation.");
      }
      return;
    }

    if (sseMode === "five_strike_invalid") {
      sendToolBatch(res, [
        { id: `bad-${callCounter}`, name: "missing_tool", args: { attempt: callCounter } },
      ]);
      return;
    }

    if (sseMode === "task_and_settle") {
      if (callCounter === 1) {
        sendToolBatch(res, [
          {
            id: "c-task-start",
            name: "task",
            args: {
              action: "start",
              title: "Monitor Flight Deals",
              doneWhen: "Lower fare confirmed",
              steps: ["Search baseline", "Compare alerts"],
            },
          },
        ]);
      } else {
        sendFinalText(res, "Duplicate post-handoff chatter should be suppressed.");
      }
      return;
    }

    if (sseMode === "send_message_without_card") {
      if (callCounter === 1) {
        // Attempt 1: invalid presentation card triggers rejection
        sendToolBatch(res, [
          {
            id: "sm-1",
            name: "send_message",
            args: {
              text: "Flight comparison summary:",
              intent: "final",
              presentation: {
                version: 2,
                type: "items",
                title: "Flights",
                items: [],
              },
            },
          },
        ]);
      } else if (callCounter === 2) {
        // Attempt 2: repeat invalid presentation -> withoutCard delivers flattened text cleanly
        sendToolBatch(res, [
          {
            id: "sm-2",
            name: "send_message",
            args: {
              text: "Flight comparison summary:",
              intent: "final",
              presentation: {
                version: 2,
                type: "items",
                title: "Flights",
                items: [{ title: "ANA NH-212", price: "$640" }],
              },
            },
          },
        ]);
      } else {
        sendFinalText(res, "Flight comparison summary:\n\nFlights\nANA NH-212\n$640");
      }
      return;
    }

    sendFinalText(res, "ok");
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("Phase 6: Background Task Coordinator, Revision Locks, wake_check & Admissions", () => {
  it("supports unified task lifecycle (start, update, list, stop), bounded steps, proactive key dedup, and quiet-hours deferral", async () => {
    const db = openBrowzzerDatabase({ inMemory: true });
    const coordinator = new TaskCoordinator({ database: db });

    try {
      // Configure quiet hours wrapping 22:00 -> 08:00 UTC
      const prefs = {
        quietHoursEnabled: true,
        quietStart: "22:00",
        quietEnd: "08:00",
        timeZone: "UTC",
      };
      expect(isQuietTime(prefs, new Date("2026-12-09T23:15:00Z"))).toBe(true);
      expect(isQuietTime(prefs, new Date("2026-12-09T14:00:00Z"))).toBe(false);
      const deferredAt = deliveryTime(prefs, Date.parse("2026-12-09T23:15:00Z"));
      expect(deferredAt?.toISOString()).toBe("2026-12-10T08:00:00.000Z");

      // 1) Interactive start + step update + out-of-range stepIndex rejection
      const started = await coordinator.execute({
        action: "start",
        title: "Book Kyoto Hotel",
        doneWhen: "Reservation confirmed",
        steps: ["Compare ryokans", "Check availability", "Confirm dates"],
        threadId: "thread-main",
      });
      const task = started.task as { id: string; status: string; stepIndex: number };
      expect(task.status).toBe("queued");
      expect(task.stepIndex).toBe(0);

      const updated = await coordinator.execute({
        action: "update",
        id: task.id,
        now: "Comparing availability",
        stepIndex: 2,
      });
      expect((updated.task as { stepIndex: number }).stepIndex).toBe(2);

      await expect(
        coordinator.execute({
          action: "update",
          id: task.id,
          stepIndex: 3,
        }),
      ).rejects.toThrow(/out of range|closed/);

      // 2) Proactive task key deduplication
      db.primary.run(
        `INSERT INTO preferences(owner_id, proactive_paused, quiet_hours_enabled, quiet_start, quiet_end, time_zone)
         VALUES ('owner-local', 0, 1, '00:00', '23:59', 'UTC')`,
      );
      const p1 = await coordinator.execute({
        action: "start",
        title: "Watch Repo Release",
        doneWhen: "New release tag found",
        key: "repo:browzzer:v2",
        proactive: true,
        threadId: "thread-main",
      });
      const p2 = await coordinator.execute({
        action: "start",
        title: "Watch Repo Release Duplicate",
        doneWhen: "New release tag found",
        key: "repo:browzzer:v2",
        proactive: true,
        threadId: "thread-main",
      });
      expect((p1.task as { id: string }).id).toBe((p2.task as { id: string }).id);

      // 3) Status derivation matrix
      expect(
        deriveTaskStatus({ state: "done", turnStatus: "running", answered: false, waitingFor: [], nextCheck: null }),
      ).toBe("done");
      expect(
        deriveTaskStatus({ state: "open", turnStatus: "running", answered: false, waitingFor: [], nextCheck: null }),
      ).toBe("working");
      expect(
        deriveTaskStatus({ state: "open", turnStatus: "failed", answered: false, waitingFor: [], nextCheck: null }),
      ).toBe("failed");
      expect(
        deriveTaskStatus({
          state: "open",
          turnStatus: "succeeded",
          answered: false,
          waitingFor: [{ who: "Airline", via: "email" }],
          nextCheck: null,
        }),
      ).toBe("waiting");
      expect(
        deriveTaskStatus({
          state: "open",
          turnStatus: null,
          answered: false,
          waitingFor: [],
          nextCheck: "2026-12-10T10:00:00Z",
        }),
      ).toBe("scheduled");

      // 4) List & Stop cancellation
      const listed = await coordinator.execute({ action: "list" });
      expect((listed.tasks as unknown[]).length).toBeGreaterThanOrEqual(2);
      await coordinator.stop(task.id);
      expect(coordinator.readById(task.id)?.state).toBe("cancelled");
    } finally {
      db.close();
    }
  });

  it("enforces revision locks: expires approvals/cards, cancels waiting turns, blocks premature finish, and auto-settles final text", async () => {
    const db = openBrowzzerDatabase({ inMemory: true });
    const doneSpy = vi.fn();
    const coordinator = new TaskCoordinator({ database: db, onTaskDone: doneSpy });

    try {
      const started = await coordinator.execute({
        action: "start",
        title: "Draft Release Email",
        doneWhen: "Email ready",
        threadId: "thread-rev",
      });
      const t = started.task as { id: string; turnId: string; sessionId: string; revision: number };

      // Seed a waiting turn, pending approval, and open card interaction tied to session
      const waitTurnId = crypto.randomUUID();
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, session_id, task_id, task_revision, source, prompt, status)
         VALUES (?, 'owner-local', 'thread-rev', ?, ?, 1, 'task', 'wait', 'waiting')`,
        waitTurnId,
        t.sessionId,
        t.id,
      );
      db.primary.run(
        `INSERT INTO messages(id, owner_id, role, text, thread_id, turn_id)
         VALUES ('msg-user-1', 'owner-local', 'user', 'Also add CC to ops@example.com', 'thread-rev', ?)`,
        waitTurnId,
      );
      db.primary.run(
        `INSERT INTO approvals(id, owner_id, thread_id, turn_id, action, args_json, status)
         VALUES ('app-1', 'owner-local', 'thread-rev', ?, 'send_email', '{}', 'pending')`,
        waitTurnId,
      );
      db.primary.run(
        `INSERT INTO card_interactions(id, owner_id, thread_id, message_id, turn_id, session_id, task_id, options_json, status)
         VALUES ('card-1', 'owner-local', 'thread-rev', 'msg-user-1', ?, ?, ?, '[]', 'open')`,
        waitTurnId,
        t.sessionId,
        t.id,
      );

      // Owner reply arrives -> resolves task and bumps revision via execute({ action: "reply" })
      const replyRes = await coordinator.execute({
        action: "reply",
        threadId: "thread-rev",
        ids: ["msg-user-1"],
      });
      const delivered = replyRes.delivered as Array<{ taskId: string; revision: number }>;
      expect(delivered[0]?.revision).toBe(2);

      // Verify old approval expired, old card superseded, old waiting turn cancelled
      const appRow = db.primary.get<{ status: string }>(
        "SELECT status FROM approvals WHERE id = 'app-1'",
      );
      const cardRow = db.primary.get<{ status: string }>(
        "SELECT status FROM card_interactions WHERE id = 'card-1'",
      );
      const oldWaitRow = db.primary.get<{ status: string }>(
        "SELECT status FROM turns WHERE id = ?",
        waitTurnId,
      );
      expect(appRow?.status).toBe("expired");
      expect(cardRow?.status).toBe("superseded");
      expect(oldWaitRow?.status).toBe("cancelled");

      // Premature finish MUST be blocked while applied_revision (1) < revision (2)
      await expect(
        coordinator.execute({
          action: "finish",
          id: t.id,
          status: "done",
          result: "Premature summary",
        }),
      ).rejects.toThrow(/owner update to read|closed/);

      // Running the new revision's turn advances applied_revision -> finish & settle now succeed
      const latestTurn = db.primary.get<{ id: string }>(
        `SELECT id FROM turns WHERE session_id = ? AND status = 'queued' ORDER BY created_at DESC LIMIT 1`,
        t.sessionId,
      )!;
      coordinator.inheritTurn(latestTurn.id);
      const afterInherit = coordinator.readById(t.id)!;
      expect(afterInherit.revision).toBe(2);
      expect(afterInherit.appliedRevision).toBe(2);

      // Auto-settle when final answer delivers cleanly
      const settled = coordinator.settleTurn(latestTurn.id, "Email updated with CC to ops.");
      expect(settled).toBe(true);
      expect(doneSpy).toHaveBeenCalledWith(t.id);
      expect(coordinator.readById(t.id)?.state).toBe("done");
    } finally {
      db.close();
    }
  });

  it("evaluates wake_check outside transactions: stays asleep when unchanged, escalates on 3 consecutive errors, and wakes on change", async () => {
    const db = openBrowzzerDatabase({ inMemory: true });
    let evalMode: "unchanged" | "error" | "changed" = "unchanged";
    const sawOutsideTx: number[] = [];

    const coordinator = new TaskCoordinator({
      database: db,
      evaluateWakeCheck: async () => {
        sawOutsideTx.push(getTransactionDepth());
        if (evalMode === "unchanged") {
          return { changed: false, baseline: "digest-v1" };
        }
        if (evalMode === "error") {
          throw new Error("Upstream 503 Gateway Timeout");
        }
        return { changed: true, baseline: "digest-v2", summary: "Price dropped from $499 to $349" };
      },
    });

    try {
      // Validation rejects SSRF localhost, embedded credentials, and parent-dir traversal
      expect(() =>
        validateWakeCheck({ kind: "url_change", target: "http://example.com/insecure" }),
      ).toThrow(/HTTPS URL/);
      expect(() =>
        validateWakeCheck({ kind: "url_change", target: "https://user:secret@example.com/feed" }),
      ).toThrow(/embedded credentials/);
      expect(() =>
        validateWakeCheck({ kind: "url_change", target: "https://localhost/internal" }),
      ).toThrow(/public host/);
      expect(() =>
        validateWakeCheck({ kind: "file_exists", target: "../secrets.env" }),
      ).toThrow(/relative path/);

      const pastIso = new Date(Date.now() - 60_000).toISOString();
      const started = await coordinator.execute({
        action: "start",
        title: "Track Laptop Sale",
        doneWhen: "Notify when price drops",
        threadId: "thread-wake",
      });
      const task = started.task as { id: string; sessionId: string; turnId: string };

      // Mark queued turn succeeded so wake_check sees session idle & due
      db.primary.run("UPDATE turns SET status = 'succeeded' WHERE id = ?", task.turnId);
      await coordinator.execute({
        action: "update",
        id: task.id,
        nextCheck: pastIso,
        wakeCheck: {
          kind: "url_change",
          target: "https://store.example.com/laptop",
          intervalMinutes: 10,
        },
      });

      // 1) Unchanged baseline -> remains open/scheduled, no wake turn
      evalMode = "unchanged";
      expect(await coordinator.resumeDue("thread-wake")).toBe(false);
      expect(sawOutsideTx).toEqual([0]);
      expect(coordinator.readById(task.id)?.wakeCheck?.baseline).toBe("digest-v1");

      // Re-arm due timestamp cleanly for strike testing
      db.primary.run("UPDATE tasks SET next_check = ? WHERE id = ?", pastIso, task.id);

      // 2) Strike 1 -> failures=1, still sleeping
      evalMode = "error";
      expect(await coordinator.resumeDue("thread-wake")).toBe(false);
      expect(coordinator.readById(task.id)?.wakeCheck?.failures).toBe(1);

      // 3) Strike 2 -> failures=2, still sleeping
      db.primary.run("UPDATE tasks SET next_check = ? WHERE id = ?", pastIso, task.id);
      expect(await coordinator.resumeDue("thread-wake")).toBe(false);
      expect(coordinator.readById(task.id)?.wakeCheck?.failures).toBe(2);

      // 4) Strike 3 -> auto-escalates & wakes task turn with error summary!
      db.primary.run("UPDATE tasks SET next_check = ? WHERE id = ?", pastIso, task.id);
      expect(await coordinator.resumeDue("thread-wake")).toBe(true);
      const wakeTurn = db.primary.get<{ prompt: string; status: string }>(
        `SELECT prompt, status FROM turns
         WHERE session_id = ? AND source_id LIKE 'task-check:%'
         ORDER BY created_at DESC LIMIT 1`,
        task.sessionId,
      );
      expect(wakeTurn?.status).toBe("queued");
      expect(wakeTurn?.prompt).toContain("Wake check failed 3 times in a row");
      expect(coordinator.readById(task.id)?.wakeCheck).toBeNull();

      // 5) Positive change detection on next due timestamp wakes turn with diff summary
      const pastIsoChanged = new Date(Date.now() - 30_000).toISOString();
      db.primary.run("UPDATE turns SET status = 'succeeded' WHERE session_id = ?", task.sessionId);
      await coordinator.execute({
        action: "update",
        id: task.id,
        nextCheck: pastIsoChanged,
        wakeCheck: { kind: "url_change", target: "https://store.example.com/laptop", baseline: "digest-v1" },
      });
      evalMode = "changed";
      expect(await coordinator.resumeDue("thread-wake")).toBe(true);
      const diffTurn = db.primary.get<{ prompt: string }>(
        `SELECT prompt FROM turns
         WHERE session_id = ? AND source_id LIKE 'task-check:%'
         ORDER BY rowid DESC LIMIT 1`,
        task.sessionId,
      );
      expect(diffTurn?.prompt).toContain("Price dropped from $499 to $349");
    } finally {
      db.close();
    }
  });

  it("evaluates resemblesTaskAcknowledgement heuristics accurately across overlaps, negations, numbers, and asks", () => {
    expect(
      resemblesTaskAcknowledgement(
        "On it - checking the Kyoto train schedule for you now.",
        "Checking the Kyoto train schedule now",
      ),
    ).toBe(true);
    expect(
      resemblesTaskAcknowledgement(
        "I am not checking the Kyoto train schedule now.",
        "Checking the Kyoto train schedule now",
      ),
    ).toBe(false);
    expect(
      resemblesTaskAcknowledgement(
        "I'll book the ticket for $450 now.",
        "Book the Kyoto train ticket now",
      ),
    ).toBe(false);
    expect(
      resemblesTaskAcknowledgement(
        "Can you please confirm your departure city first?",
        "Book the Kyoto train ticket",
      ),
    ).toBe(false);
  });

  it("enforces StepAdmissions parallel abort when a sibling pauses, 5-failure toolProgress breaker, and withoutCard flattening", async () => {
    // 1) Direct StepAdmissions unit check: sibling pausing aborts delayed sibling
    const admissions = new StepAdmissions();
    const abortedSignals: boolean[] = [];

    const firstCall = admissions.run(async (sig) => {
      const gate = getCurrentAdmissionGate()!;
      await gate.admit(true);
      await new Promise((r) => setTimeout(r, 15));
      return `asked=${sig.aborted}`;
    });

    const secondCall = admissions.run(async (sig) => {
      const gate = getCurrentAdmissionGate()!;
      try {
        await gate.admit(false);
        return "mutated";
      } catch (err) {
        abortedSignals.push(sig.aborted);
        if (err instanceof AdmissionPausedError) {
          return "aborted_by_pause";
        }
        throw err;
      }
    });

    const [r1, r2] = await Promise.all([firstCall, secondCall]);
    expect(r1).toBe("asked=false");
    expect(r2).toBe("aborted_by_pause");
    expect(abortedSignals).toEqual([true]);

    // 2) Live AiAgentLoop parallel pause check via ToolExecutor + ask_user + tab_navigate
    const db = openBrowzzerDatabase({ inMemory: true });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-p6-adm-"));
    const navCalled = vi.fn();

    const mockExecutor = {
      execute: vi.fn(async (req: { name: string; signal?: AbortSignal }) => {
        const gate = getCurrentAdmissionGate();
        if (req.name === "ask_user") {
          await gate?.admit(true);
          return { output: "User approved." };
        }
        await gate?.admit(false);
        navCalled(req.signal?.aborted);
        return { output: "Navigated." };
      }),
      clearCache: () => {},
    } as unknown as ToolExecutor;

    const loop = new AiAgentLoop({
      tabPool: {
        getActiveTabId: () => null,
        getTab: () => undefined,
        listTabs: () => [],
      } as unknown as TabPoolManager,
      toolExecutor: mockExecutor,
      rateLimiter: { getPendingNoticesXml: () => "" } as unknown as AgentRateLimiter,
      getSettings: () =>
        ({
          ai: {
            provider: "compatible",
            apiKey: "test-key",
            model: "custom-model",
            baseUrl: `${baseUrl}/v1`,
            effort: "off",
            backups: [],
          },
        }) as unknown as BrowserSettings,
      onStateChanged: () => {},
      database: db,
      dataDir,
    });

    try {
      sseMode = "parallel_pause";
      callCounter = 0;
      await loop.sendUserMessage("Ask me before navigating");
      expect(navCalled).not.toHaveBeenCalled();

      // 3) 5-failure toolProgress breaker stops infinite invalid tool loop inside AiAgentLoop
      sseMode = "five_strike_invalid";
      callCounter = 0;
      const errExecutor = {
        execute: vi.fn(async () => ({
          output: "Unknown tool: missing_tool",
          isError: true,
        })),
        clearCache: () => {},
      } as unknown as ToolExecutor;
      const loopErr = new AiAgentLoop({
        tabPool: {
          getActiveTabId: () => null,
          getTab: () => undefined,
          listTabs: () => [],
        } as unknown as TabPoolManager,
        toolExecutor: errExecutor,
        rateLimiter: { getPendingNoticesXml: () => "" } as unknown as AgentRateLimiter,
        getSettings: () =>
          ({
            ai: {
              provider: "compatible",
              apiKey: "test-key",
              model: "custom-model",
              baseUrl: `${baseUrl}/v1`,
              effort: "off",
              backups: [],
            },
          }) as unknown as BrowserSettings,
        onStateChanged: () => {},
        database: db,
        dataDir,
      });
      await loopErr.sendUserMessage("Run invalid tool repeatedly");
      expect(errExecutor.execute).toHaveBeenCalledTimes(5);
      expect(loopErr.getState().status).toBe("error");
      expect(loopErr.getState().error).toContain("failed five times");

      // 4) Unit checks for createToolProgress & withoutCard
      const progress = createToolProgress(5);
      for (let i = 0; i < 4; i++) {
        expect(progress.stopped([{ name: "custom_tool", error: "Invalid arguments for tool custom_tool at /id" }])).toBe(false);
      }
      // Reset on success
      expect(progress.stopped([{ name: "custom_tool" }])).toBe(false);
      expect(progress.failureCount("custom_tool")).toBe(0);
      for (let i = 0; i < 5; i++) {
        progress.stopped([{ name: "custom_tool", error: "The workspace command did not run" }]);
      }
      expect(progress.failure()).toBeInstanceOf(ToolFailureError);

      const invProgress = createToolProgress(5);
      for (let i = 0; i < 5; i++) {
        invProgress.stopped([{ name: "bad_tool", error: "Validation failed for tool bad_tool: missing field" }]);
      }
      expect(invProgress.rejected("bad_tool")).toBe(true);
      expect(invProgress.failure()).toBeInstanceOf(InvalidToolCallsError);

      const flattened = withoutCard(
        { path: "/presentation", kind: "BrowzzerPresentation" },
        {
          text: "Flight options below:",
          presentation: {
            version: 1,
            type: "draft",
            id: "card-123",
            status: "bad-ignored",
            items: [{ title: "ANA NH-212", price: "$620" }],
          },
        },
      );
      expect(flattened?.presentation).toBeUndefined();
      expect(flattened?.text).toContain("Flight options below:");
      expect(flattened?.text).toContain("ANA NH-212");
      expect(flattened?.text).toContain("$620");
      expect(flattenCardText({ id: "skip", nested: "Keep" })).toBe("Keep");
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("enforces live send_message withoutCard retry fallback, task auto-settle, retry resume, duplicate-ack reuse, and handoff suppression", async () => {
    const db = openBrowzzerDatabase({ inMemory: true });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-p6-live-"));
    const clearedSessions: string[] = [];
    const coordinator = new TaskCoordinator({
      database: db,
      onClearSession: (sid) => {
        clearedSessions.push(sid);
      },
    });

    const realExecutor = new ToolExecutor({
      tabPool: {
        getActiveTabId: () => null,
        getTab: () => undefined,
        listTabs: () => [],
      } as unknown as TabPoolManager,
      userRequests: {} as unknown as UserRequestsManager,
      rateLimiter: { getPendingNoticesXml: () => "" } as unknown as AgentRateLimiter,
      getSettings: () =>
        ({
          ai: {
            provider: "compatible",
            apiKey: "test-key",
            model: "custom-model",
            baseUrl: `${baseUrl}/v1`,
            effort: "off",
            rateLimiterEnabled: true,
            backups: [],
          },
        }) as unknown as BrowserSettings,
      tasks: coordinator,
    });

    try {
      // 1) Duplicate-ack reuse & duplicate-task-in-turn rejection & retry resume & session clear
      const ackStart = await coordinator.execute({
        action: "start",
        title: "Check Flight Schedule",
        doneWhen: "Confirm departure",
        now: "Checking the flight schedule now",
        priorText: "On it - checking the flight schedule now.",
        threadId: "thread-live",
        turnId: "turn-coord-1",
      });
      expect(ackStart.reusedPriorAcknowledgement).toBe(true);
      const created = ackStart.task as { id: string; turnId: string; sessionId: string };

      await expect(
        coordinator.execute({
          action: "start",
          title: "Second Task Same Turn",
          doneWhen: "Done",
          threadId: "thread-live",
          turnId: created.turnId,
        }),
      ).rejects.toThrow(/already has a task/);

      // Finish cleanly -> onClearSession fires post-commit
      coordinator.inheritTurn(created.turnId);
      await coordinator.execute({
        action: "finish",
        id: created.id,
        status: "done",
        result: "Checked flight departure.",
      });
      expect(clearedSessions).toContain(created.sessionId);

      // Closed task reply via message without retry fails; with retry=true resumes task cleanly
      db.primary.run(
        `INSERT INTO messages(id, owner_id, role, text, thread_id, turn_id)
         VALUES ('msg-closed-1', 'owner-local', 'user', 'Check return leg too', 'thread-live', ?)`,
        created.turnId,
      );
      await expect(
        coordinator.execute({
          action: "reply",
          threadId: "thread-live",
          ids: ["msg-closed-1"],
        }),
      ).rejects.toThrow(/That task is closed/);

      const retried = await coordinator.execute({
        action: "reply",
        threadId: "thread-live",
        ids: [created.id],
        retry: true,
      });
      expect((retried.delivered as Array<{ revision: number }>)[0]?.revision).toBe(2);
      expect(coordinator.readById(created.id)?.state).toBe("open");

      // 2) Live AiAgentLoop + send_message withoutCard retry fallback + intent:'final' auto-settle
      const loop = new AiAgentLoop({
        tabPool: {
          getActiveTabId: () => null,
          getTab: () => undefined,
          listTabs: () => [],
        } as unknown as TabPoolManager,
        toolExecutor: realExecutor,
        rateLimiter: { getPendingNoticesXml: () => "" } as unknown as AgentRateLimiter,
        getSettings: () =>
          ({
            ai: {
              provider: "compatible",
              apiKey: "test-key",
              model: "custom-model",
              baseUrl: `${baseUrl}/v1`,
              effort: "off",
              rateLimiterEnabled: true,
              backups: [],
            },
          }) as unknown as BrowserSettings,
        onStateChanged: () => {},
        database: db,
        tasks: coordinator,
        dataDir,
      });

      sseMode = "send_message_without_card";
      callCounter = 0;
      await loop.sendUserMessage("Show me flights nicely");
      const lastMsg = loop.getState().messages[loop.getState().messages.length - 1];
      expect(lastMsg?.text).toContain("Flight comparison summary:");
      expect(lastMsg?.text).toContain("ANA NH-212");
      expect(lastMsg?.text).toContain("$640");

      // 3) Coordinator duplicate-output suppression after task handoff
      sseMode = "task_and_settle";
      callCounter = 0;
      const countBefore = loop.getState().messages.length;
      await loop.sendUserMessage("Track flight price drops");
      const allAfter = loop.getState().messages.slice(countBefore);
      expect(allAfter.some((m) => m.text.includes("Duplicate post-handoff chatter"))).toBe(false);
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("drains queued background task turns via fenced worker, respects start_after deferral, logs timeline events, reconciles crashes, and caps StepAdmissions read concurrency", async () => {
    const db = openBrowzzerDatabase({ inMemory: true });
    const workAdmission = createWorkAdmission();
    const coordinator = new TaskCoordinator({ database: db, workAdmission });

    try {
      // 1) IPv4 RFC1918 & IPv6 ULA SSRF rejection + polished flattenCardText bullet formatting
      expect(() =>
        validateWakeCheck({ kind: "url_change", target: "https://[::1]/admin" }),
      ).toThrow(/public host/);
      expect(() =>
        validateWakeCheck({ kind: "url_change", target: "https://[fc00::1]/metrics" }),
      ).toThrow(/public host/);
      expect(() =>
        validateWakeCheck({ kind: "url_change", target: "https://172.16.0.10/status" }),
      ).toThrow(/public host/);

      expect(flattenCardText([{ label: "Fare", value: "$640", sub: "nonstop" }])).toBe(
        "- Fare: $640 (nonstop)",
      );

      // 2) StepAdmissions bounded read concurrency (`maxConcurrentReads = 2`) + metrics
      const boundedAdmissions = new StepAdmissions(undefined, { maxConcurrentReads: 2 });
      let inFlightReads = 0;
      let peakReads = 0;
      await Promise.all(
        Array.from({ length: 6 }, () =>
          boundedAdmissions.run(async () => {
            const gate = getCurrentAdmissionGate()!;
            await gate.admit(false, true);
            inFlightReads += 1;
            peakReads = Math.max(peakReads, inFlightReads);
            await new Promise((r) => setTimeout(r, 8));
            inFlightReads -= 1;
          }),
        ),
      );
      expect(peakReads).toBe(2);
      expect(boundedAdmissions.metrics().completed).toBe(6);

      // 3) Background task worker draining + start_after deferral + turn_events timeline + boot crash reconciliation
      const deferredStart = await coordinator.execute({
        action: "start",
        title: "Deferred Nightly Task",
        doneWhen: "Wait until future window",
        threadId: "thread-bg",
      });
      const deferredTask = deferredStart.task as { id: string; turnId: string };
      const futureIso = new Date(Date.now() + 600_000).toISOString();
      db.primary.run("UPDATE turns SET start_after = ? WHERE id = ?", futureIso, deferredTask.turnId);

      const readyStart = await coordinator.execute({
        action: "start",
        title: "Immediate Summary Task",
        doneWhen: "Summarize target docs",
        threadId: "thread-bg",
      });
      const readyTask = readyStart.task as { id: string; turnId: string };

      const executedPrompts: string[] = [];
      coordinator.registerWorker(async (ctx) => {
        executedPrompts.push(`${ctx.task.id}:${ctx.prompt}`);
        return { result: "Summarized target docs cleanly." };
      });

      const drained = await coordinator.drainQueuedTurns("thread-bg", 5);
      expect(drained).toBe(1);
      expect(executedPrompts).toEqual([`${readyTask.id}:Summarize target docs`]);
      expect(coordinator.readById(readyTask.id)?.state).toBe("done");
      expect(coordinator.readById(readyTask.id)?.result).toBe("Summarized target docs cleanly.");
      expect(coordinator.readById(deferredTask.id)?.status).toBe("queued");

      const timeline = coordinator.getTimeline(readyTask.id);
      expect(timeline.map((e) => e.type)).toEqual([
        "task_started",
        "step",
        "task_completed",
      ]);

      // Crash reconciliation resets orphaned running background turns cleanly on restart
      const orphanId = crypto.randomUUID();
      db.primary.run(
        `INSERT INTO turns(id, owner_id, thread_id, session_id, task_id, source, prompt, status, background)
         VALUES (?, 'owner-local', 'thread-bg', ?, ?, 'task', 'orphan', 'running', 1)`,
        orphanId,
        deferredTask.id,
        deferredTask.id,
      );
      const reconciled = coordinator.reconcileOnBoot();
      expect(reconciled).toBe(1);
      const orphanRow = db.primary.get<{ status: string; error: string | null }>(
        "SELECT status, error FROM turns WHERE id = ?",
        orphanId,
      );
      expect(orphanRow?.status).toBe("failed");
      expect(orphanRow?.error).toContain("Interrupted by application restart");
    } finally {
      coordinator.stopScheduler();
      db.close();
    }
  });

  it("wires TaskCoordinator in composition root and meets Phase 6 throughput benchmarks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-p6-comp-"));
    try {
      const app = createBrowzzerApplication({ dataDir: tmpDir, ephemeral: true });
      expect(app.tasks).toBeDefined();

      const coordinator = app.tasks as TaskCoordinator;
      const t0 = performance.now();
      for (let i = 0; i < 500; i++) {
        resemblesTaskAcknowledgement(
          "On it — checking the Kyoto hotel prices now.",
          "Checking the Kyoto hotel prices now",
        );
      }
      const ackMs = performance.now() - t0;

      const t1 = performance.now();
      const tracker = createToolProgress(5);
      for (let i = 0; i < 200; i++) {
        tracker.stopped([{ name: "bench_tool" }]);
      }
      const progMs = performance.now() - t1;

      await coordinator.execute({
        action: "start",
        title: "Benchmark Task",
        doneWhen: "Indexed",
        threadId: "thread-bench",
      });
      const t2 = performance.now();
      for (let i = 0; i < 100; i++) {
        await coordinator.read("thread-bench");
      }
      const readMs = performance.now() - t2;

      console.log(
        `[BENCHMARK][Phase 6] 500x taskAck: ${ackMs.toFixed(1)}ms | 200x toolProgress: ${progMs.toFixed(1)}ms | 100x SQLite task read: ${readMs.toFixed(1)}ms`,
      );

      expect(ackMs).toBeLessThan(1500);
      expect(progMs).toBeLessThan(500);
      expect(readMs).toBeLessThan(2000);
      await app.shutdown();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
