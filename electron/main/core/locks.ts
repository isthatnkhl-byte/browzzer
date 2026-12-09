import {
  TURN_HEARTBEAT_MS,
  TURN_LEASE_MS,
  TURN_MAX_WALL_CLOCK_MS,
  type LockPort,
  type TurnLeaseHandle,
  type TurnLockOptions,
} from "../ports/locks";
import type {
  BrowzzerDatabasePort,
  DatabaseClientPort,
  SqlBindValue,
} from "../ports/storage";
import { runSavepointSync } from "../storage/transaction";

export type FencedLockErrorCode =
  | "TURN_STOPPED"
  | "FENCE_MISMATCH"
  | "LEASE_EXPIRED"
  | "WALL_CLOCK_TIMEOUT";

export class FencedTurnLockError extends Error {
  readonly code: FencedLockErrorCode;
  readonly statusCode = 409;

  constructor(code: FencedLockErrorCode, message = "This turn is no longer active.") {
    super(message);
    this.name = "FencedTurnLockError";
    this.code = code;
  }
}

export const TURN_MAX_READ_ONLY_RETRIES = 1;
export const TURN_READ_ONLY_RETRY_DELAY_MS = 2_000;

export const LOCKS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS locks (
    key TEXT PRIMARY KEY,
    owner_id TEXT,
    fence_token INTEGER NOT NULL DEFAULT 0,
    lease_expires_at TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )
`;

function futureIso(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

/**
 * Acquires a monotonic fenced row lock inside an active SQLite transaction.
 */
export function lockKey(
  tx: DatabaseClientPort,
  key: string,
  ownerId = "owner-local",
  leaseMs?: number,
): number {
  const nowIso = new Date().toISOString();
  const leaseExpiresAt = leaseMs !== undefined ? futureIso(leaseMs) : null;
  const row = tx.get<{ fence_token: number }>(
    `INSERT INTO locks(key, owner_id, fence_token, lease_expires_at, updated_at)
     VALUES (?, ?, 1, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       owner_id = excluded.owner_id,
       fence_token = locks.fence_token + 1,
       lease_expires_at = excluded.lease_expires_at,
       updated_at = excluded.updated_at
     RETURNING fence_token`,
    key,
    ownerId,
    leaseExpiresAt,
    nowIso,
  );
  return Number(row?.fence_token ?? 1);
}

/**
 * Acquires the owner-scoped proactivity lock (`proactivity:${ownerId}`).
 */
export function lockProactivity(tx: DatabaseClientPort, ownerId = "owner-local"): number {
  return lockKey(tx, `proactivity:${ownerId}`, ownerId);
}

/**
 * Idempotently ensures the `locks` table exists inside a savepoint and acquires the keyed lock.
 */
export function lockSetup(
  tx: DatabaseClientPort,
  key: string,
  ownerId = "owner-local",
): number {
  runSavepointSync(tx, "locks_setup", () => {
    tx.exec(LOCKS_TABLE_SQL);
  });
  return lockKey(tx, key, ownerId);
}

export interface AssertTurnFenceInput {
  turnId: string;
  ownerId?: string;
  expectedFence?: number;
  signal?: AbortSignal;
  renewExpiredMs?: number;
}

/**
 * Verifies turn status `'running'`, exact `fence_token`, non-archived thread, and active lease.
 */
export function assertTurnFence(
  client: DatabaseClientPort,
  input: AssertTurnFenceInput,
): { fenceToken: number; leaseExpiresAt: string | null } {
  if (input.signal?.aborted) {
    throw new FencedTurnLockError("TURN_STOPPED");
  }
  const ownerId = input.ownerId ?? "owner-local";
  const nowIso = new Date().toISOString();

  const row = client.get<{
    status: string;
    fence_token: number;
    lease_expires_at: string | null;
    archived_at: string | null;
  }>(
    `SELECT u.status, u.fence_token, u.lease_expires_at, th.archived_at
     FROM turns u
     JOIN threads th ON th.id = u.thread_id
     WHERE u.id = ? AND u.owner_id = ?`,
    input.turnId,
    ownerId,
  );

  if (!row || row.archived_at !== null || row.status !== "running") {
    throw new FencedTurnLockError("TURN_STOPPED");
  }

  if (input.expectedFence !== undefined && row.fence_token !== input.expectedFence) {
    throw new FencedTurnLockError(
      "FENCE_MISMATCH",
      `Fence mismatch for turn ${input.turnId}: expected ${input.expectedFence}, found ${row.fence_token}.`,
    );
  }

  const expired = row.lease_expires_at !== null && row.lease_expires_at <= nowIso;
  if (expired) {
    if (input.renewExpiredMs && input.expectedFence !== undefined && !input.signal?.aborted) {
      const nextLease = futureIso(input.renewExpiredMs);
      const renewed = client.run(
        `UPDATE turns
         SET lease_expires_at = ?
         WHERE id = ? AND owner_id = ? AND status = 'running' AND fence_token = ?`,
        nextLease,
        input.turnId,
        ownerId,
        input.expectedFence,
      );
      if (Number(renewed.changes) > 0) {
        return { fenceToken: row.fence_token, leaseExpiresAt: nextLease };
      }
      throw new FencedTurnLockError("FENCE_MISMATCH");
    }
    throw new FencedTurnLockError("LEASE_EXPIRED");
  }

  return { fenceToken: row.fence_token, leaseExpiresAt: row.lease_expires_at };
}

/**
 * Executes a turn-row mutation fenced strictly with `AND fence_token = ?`.
 * Fails immediately with `FencedTurnLockError("FENCE_MISMATCH")` if stale.
 */
export function updateTurnFenced(
  tx: DatabaseClientPort,
  opts: {
    turnId: string;
    ownerId?: string;
    fenceToken: number;
    setClause: string;
    params?: SqlBindValue[];
    requireRunning?: boolean;
  },
): void {
  const ownerId = opts.ownerId ?? "owner-local";
  const statusGuard = opts.requireRunning === false ? "" : " AND status = 'running'";
  const res = tx.run(
    `UPDATE turns
     SET ${opts.setClause}
     WHERE id = ? AND owner_id = ?${statusGuard} AND fence_token = ?`,
    ...(opts.params ?? []),
    opts.turnId,
    ownerId,
    opts.fenceToken,
  );
  if (Number(res.changes) === 0) {
    throw new FencedTurnLockError(
      "FENCE_MISMATCH",
      `Fenced write rejected for turn ${opts.turnId} (stale fence ${opts.fenceToken}).`,
    );
  }
}

/**
 * Checks if an interrupted/failed read-only turn can safely retry without duplicating
 * external side effects, confirmed approvals, or spawned background tasks,
 * and atomically requeues it under `AND fence_token = ?`.
 */
export function requeueReadOnlyTurnFenced(
  tx: DatabaseClientPort,
  opts: {
    turnId: string;
    threadId: string;
    ownerId?: string;
    fenceToken: number;
    retryDelayMs?: number;
    maxRetries?: number;
  },
): boolean {
  const ownerId = opts.ownerId ?? "owner-local";
  const maxRetries = Math.max(0, Math.floor(opts.maxRetries ?? TURN_MAX_READ_ONLY_RETRIES));
  const retryDelayMs = Math.max(0, Math.floor(opts.retryDelayMs ?? TURN_READ_ONLY_RETRY_DELAY_MS));

  const eligible = tx.get<{ id: string }>(
    `WITH RECURSIVE chain(id, next, thread_id) AS (
       SELECT u.id, u.parent_turn_id, u.thread_id
       FROM turns u
       WHERE u.id = ? AND u.owner_id = ? AND u.thread_id = ?
       UNION
       SELECT u.id, u.parent_turn_id, u.thread_id
       FROM chain c
       JOIN turns u ON u.id = c.next AND u.owner_id = ? AND u.thread_id = c.thread_id
     )
     SELECT u.id
     FROM turns u
     WHERE u.id = ?
       AND u.owner_id = ?
       AND u.status = 'running'
       AND u.fence_token = ?
       AND u.retry_count < ?
       AND u.outside_action_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM turns x JOIN chain c ON c.id = x.id
         WHERE x.outside_action_at IS NOT NULL
       )
       AND NOT EXISTS (
         SELECT 1 FROM approvals a JOIN chain c ON c.id IN (a.turn_id, a.execution_turn_id)
         WHERE a.owner_id = u.owner_id
           AND a.status IN ('confirmed', 'executing', 'uncertain', 'completed')
       )
       AND NOT EXISTS (
         SELECT 1 FROM tasks t
         WHERE t.owner_id = u.owner_id AND t.turn_id = u.id
       )`,
    opts.turnId,
    ownerId,
    opts.threadId,
    ownerId,
    opts.turnId,
    ownerId,
    opts.fenceToken,
    maxRetries,
  );

  if (!eligible) return false;

  const startAfterIso = new Date(Date.now() + retryDelayMs).toISOString();
  const res = tx.run(
    `UPDATE turns
     SET status = 'queued',
         retry_count = retry_count + 1,
         start_after = ?,
         lease_expires_at = NULL,
         fence_token = fence_token + 1
     WHERE id = ? AND owner_id = ? AND status = 'running' AND fence_token = ?`,
    startAfterIso,
    opts.turnId,
    ownerId,
    opts.fenceToken,
  );
  return Number(res.changes) > 0;
}

/**
 * Claims an active turn lease in SQLite, bumps `fence_token`, and drives the `20s` heartbeat
 * renewal + `30m` hard wall-clock timer (`60s` default lease).
 */
export function startTurnLease(
  db: BrowzzerDatabasePort,
  options: TurnLockOptions,
): TurnLeaseHandle {
  const ownerId = options.ownerId ?? "owner-local";
  const leaseMs = Math.max(50, Math.floor(options.leaseMs ?? TURN_LEASE_MS));
  const heartbeatMs = Math.max(15, Math.floor(options.heartbeatMs ?? TURN_HEARTBEAT_MS));
  const maxWallClockMs = Math.max(
    50,
    Math.floor(options.maxWallClockMs ?? TURN_MAX_WALL_CLOCK_MS),
  );

  const initialLeaseExpiresAt = futureIso(leaseMs);
  const nowIso = new Date().toISOString();

  const claimed = db.transactionSync((tx) => {
    if (options.preClaimedFenceToken !== undefined) {
      const existing = tx.get<{ fence_token: number }>(
        `UPDATE turns
         SET lease_expires_at = ?
         WHERE id = ? AND owner_id = ? AND status = 'running' AND fence_token = ?
         RETURNING fence_token`,
        initialLeaseExpiresAt,
        options.turnId,
        ownerId,
        options.preClaimedFenceToken,
      );
      if (!existing) {
        throw new FencedTurnLockError(
          "FENCE_MISMATCH",
          `Cannot attach lease for turn ${options.turnId} (stale fence ${options.preClaimedFenceToken}).`,
        );
      }
      return Number(existing.fence_token);
    }

    const updated = tx.get<{ fence_token: number }>(
      `UPDATE turns
       SET status = 'running',
           fence_token = fence_token + 1,
           lease_expires_at = ?,
           started_at = COALESCE(started_at, ?)
       WHERE id = ? AND owner_id = ? AND status IN ('queued','running','waiting')
       RETURNING fence_token`,
      initialLeaseExpiresAt,
      nowIso,
      options.turnId,
      ownerId,
    );
    if (!updated) {
      throw new FencedTurnLockError(
        "TURN_STOPPED",
        `Cannot acquire lease for turn ${options.turnId}: not active or missing.`,
      );
    }
    return Number(updated.fence_token);
  }, "immediate");

  const controller = new AbortController();
  let lost = false;
  let timedOut = false;
  let settled = false;
  let currentExpiresAt = initialLeaseExpiresAt;

  const triggerLoss = (
    reason: "fence_mismatch" | "expired" | "wall_clock" | "aborted",
  ) => {
    if (lost) return;
    lost = true;
    try {
      options.onLeaseLost?.(reason);
    } catch {
      // Isolate observer failures
    }
    if (!controller.signal.aborted) {
      const code: FencedLockErrorCode =
        reason === "wall_clock"
          ? "WALL_CLOCK_TIMEOUT"
          : reason === "fence_mismatch"
            ? "FENCE_MISMATCH"
            : "TURN_STOPPED";
      controller.abort(new FencedTurnLockError(code));
    }
  };

  const onParentAbort = () => triggerLoss("aborted");
  if (options.signal) {
    if (options.signal.aborted) {
      triggerLoss("aborted");
    } else {
      options.signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  const renew = (): boolean => {
    if (settled || controller.signal.aborted || db.isClosed()) {
      return false;
    }
    const nextExpiry = futureIso(leaseMs);
    try {
      const res = db.primary.run(
        `UPDATE turns
         SET lease_expires_at = ?
         WHERE id = ? AND owner_id = ? AND status = 'running' AND fence_token = ?`,
        nextExpiry,
        options.turnId,
        ownerId,
        claimed,
      );
      if (Number(res.changes) > 0) {
        currentExpiresAt = nextExpiry;
        return true;
      }
      triggerLoss("fence_mismatch");
      return false;
    } catch {
      return false;
    }
  };

  const heartbeatTimer = setInterval(() => {
    renew();
  }, heartbeatMs);
  heartbeatTimer.unref?.();

  const wallClockTimer = setTimeout(() => {
    timedOut = true;
    triggerLoss("wall_clock");
  }, maxWallClockMs);
  wallClockTimer.unref?.();

  const release = (
    status?: "succeeded" | "failed" | "cancelled",
    errorText?: string,
  ): void => {
    if (settled) return;
    settled = true;
    clearInterval(heartbeatTimer);
    clearTimeout(wallClockTimer);
    options.signal?.removeEventListener("abort", onParentAbort);

    if (status === "cancelled" && !controller.signal.aborted) {
      lost = true;
      controller.abort(new FencedTurnLockError("TURN_STOPPED", errorText ?? "Turn cancelled."));
    }

    if (status && !db.isClosed()) {
      const finishedAt = new Date().toISOString();
      try {
        db.transactionSync((tx) => {
          tx.run(
            `UPDATE turns
             SET status = ?,
                 error = COALESCE(?, error),
                 finished_at = COALESCE(finished_at, ?),
                 lease_expires_at = NULL
             WHERE id = ? AND owner_id = ? AND fence_token = ? AND status = 'running'`,
            status,
            errorText ?? null,
            finishedAt,
            options.turnId,
            ownerId,
            claimed,
          );
        }, "immediate");
      } catch {
        // Best-effort release if DB already shutting down
      }
    }
  };

  return {
    turnId: options.turnId,
    ownerId,
    fenceToken: claimed,
    signal: controller.signal,
    get leaseExpiresAt() {
      return currentExpiresAt;
    },
    isLost: () => lost,
    isTimedOut: () => timedOut,
    renew,
    release,
  };
}

/**
 * Executes an async operation inside a fenced, heartbeated turn lease (`withTurnLock`).
 */
export async function withTurnLock<T>(
  db: BrowzzerDatabasePort,
  turn: string | TurnLockOptions,
  fn: (lease: TurnLeaseHandle) => Promise<T>,
): Promise<T> {
  const options: TurnLockOptions = typeof turn === "string" ? { turnId: turn } : turn;
  const lease = startTurnLease(db, options);
  try {
    const result = await fn(lease);
    if (!lease.isLost() && !lease.signal.aborted) {
      lease.release("succeeded");
    } else {
      lease.release();
    }
    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    lease.release(lease.signal.aborted ? "cancelled" : "failed", msg);
    throw err;
  }
}

/**
 * Creates a hexagonal `LockPort` adapter backed by SQLite fenced locks and transactions.
 */
export function createTurnLockAdapter(
  db: BrowzzerDatabasePort,
  defaultOwnerId = "owner-local",
): LockPort {
  return {
    withLock: async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
      return db.transaction(async (tx) => {
        lockKey(tx, key, defaultOwnerId);
        return await fn();
      });
    },
    withTurnLock: async <T>(
      turnId: string,
      fn: (fenceToken: number, signal?: AbortSignal) => Promise<T>,
    ): Promise<T> => {
      return withTurnLock(db, { turnId, ownerId: defaultOwnerId }, (lease) =>
        fn(lease.fenceToken, lease.signal),
      );
    },
    lockProactivity: async <T>(fn: () => Promise<T>): Promise<T> => {
      return db.transaction(async (tx) => {
        lockProactivity(tx, defaultOwnerId);
        return await fn();
      });
    },
    lockSetup: async <T>(fn: () => Promise<T>): Promise<T> => {
      return db.transaction(async (tx) => {
        lockSetup(tx, `setup:${defaultOwnerId}`, defaultOwnerId);
        return await fn();
      });
    },
  };
}
