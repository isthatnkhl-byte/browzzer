import type { BrowzzerDatabasePort, DatabaseClientPort } from "../ports/storage";
import { afterCommit } from "../storage/transaction";
import { laterSupersedingTurnSql } from "./turnChain";

const operations = new Map<string, Set<AbortController>>();
const activeTurnControllers = new Map<string, AbortController>();

export function registerTurnController(
  turnId: string,
  controller: AbortController,
): () => void {
  activeTurnControllers.set(turnId, controller);
  return () => {
    if (activeTurnControllers.get(turnId) === controller) {
      activeTurnControllers.delete(turnId);
    }
  };
}

export function getActiveTurnController(turnId: string): AbortController | undefined {
  return activeTurnControllers.get(turnId);
}

/**
 * Registers an in-flight HTTP, CDP, or child operation under `turnId` so Stop/Abort
 * cancels it synchronously (<100ms).
 */
export async function withTurnCancellation<T>(
  turnId: string,
  operation: (signal: AbortSignal) => Promise<T>,
  parentSignal?: AbortSignal,
): Promise<T> {
  if (parentSignal?.aborted) {
    throw parentSignal.reason;
  }
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });

  const active = operations.get(turnId) ?? new Set<AbortController>();
  operations.set(turnId, active);
  active.add(controller);

  try {
    return await operation(controller.signal);
  } finally {
    parentSignal?.removeEventListener("abort", onParentAbort);
    active.delete(controller);
    if (!active.size) {
      operations.delete(turnId);
    }
  }
}

/**
 * Aborts all nested operations registered via `withTurnCancellation` for the given turn IDs.
 */
export function cancelTurnOperations(
  turnIds: Iterable<string> = [...operations.keys()],
  reason: unknown = new DOMException("Turn cancelled", "AbortError"),
): number {
  let aborted = 0;
  for (const id of turnIds) {
    for (const controller of operations.get(id) ?? []) {
      if (!controller.signal.aborted) {
        controller.abort(reason);
        aborted += 1;
      }
    }
  }
  return aborted;
}

/**
 * Synchronously aborts both nested turn operations and top-level active turn loops.
 */
export function abortTurns(
  turnIds: Iterable<string>,
  reason: unknown = new DOMException("Turn aborted", "AbortError"),
): number {
  const list = [...turnIds];
  let aborted = cancelTurnOperations(list, reason);
  for (const id of list) {
    const ctrl = activeTurnControllers.get(id);
    if (ctrl && !ctrl.signal.aborted) {
      ctrl.abort(reason);
      aborted += 1;
    }
  }
  return aborted;
}

export interface CancelTurnsScope {
  threadId: string;
  ownerId?: string;
  sessionId?: string | null;
  backgroundOnly?: boolean;
  withdrawRequest?: boolean;
  withdrawWholeRequest?: boolean;
  /**
   * When true (default, matching nod's `withdraw(..., requireOwnerWords = true)`),
   * only mark turns `withdrawn = 1` if their ancestor/target lineage actually contains
   * owner words (`message_id IS NOT NULL`, `source = 'user'`, or a `'user'` row in `messages`).
   */
  requireOwnerWords?: boolean;
}

export interface CancelTurnsResult {
  ids: string[];
  cancelledTaskIds: string[];
  sessions: string[];
}

/**
 * Cancels active (`queued`, `running`, `waiting`) turns inside an atomic transaction,
 * bumps `fence_token` so stale heartbeats/writers fail immediately, cancels linked open tasks,
 * and schedules immediate + post-commit AbortController cancellation.
 */
export function cancelTurnsInTx(
  tx: DatabaseClientPort,
  scope: CancelTurnsScope,
): CancelTurnsResult {
  const ownerId = scope.ownerId ?? "owner-local";
  const nowIso = new Date().toISOString();
  const sessionParam = scope.sessionId ?? null;
  const bgFlag = scope.backgroundOnly ? 1 : 0;

  const candidates = tx.all<{
    id: string;
    status: string;
    session_id: string;
    task_id: string | null;
    message_id: string | null;
    is_live: number;
  }>(
    `SELECT u.id, u.status, u.session_id, u.task_id, u.message_id,
            CASE WHEN u.status <> 'waiting' OR NOT ${laterSupersedingTurnSql} THEN 1 ELSE 0 END AS is_live
     FROM turns u
     WHERE u.thread_id = ?
       AND u.owner_id = ?
       AND (? IS NULL OR u.session_id = ?)
       AND (? = 0 OR u.session_id <> ?)
       AND u.status IN ('queued', 'running', 'waiting')`,
    scope.threadId,
    ownerId,
    sessionParam,
    sessionParam,
    bgFlag,
    scope.threadId,
  );

  if (candidates.length === 0) {
    return { ids: [], cancelledTaskIds: [], sessions: [] };
  }

  const cancelledIds = candidates.map((c) => c.id);
  abortTurns(cancelledIds);
  afterCommit(tx, () => {
    abortTurns(cancelledIds);
  });

  const placeholders = cancelledIds.map(() => "?").join(", ");
  tx.run(
    `UPDATE turns
     SET status = 'cancelled',
         finished_at = COALESCE(finished_at, ?),
         lease_expires_at = NULL,
         fence_token = fence_token + 1
     WHERE id IN (${placeholders}) AND owner_id = ?`,
    nowIso,
    ...cancelledIds,
    ownerId,
  );

  if (scope.withdrawRequest !== false) {
    const liveIds = candidates.filter((c) => c.is_live === 1).map((c) => c.id);
    if (liveIds.length > 0) {
      const wPlaceholders = liveIds.map(() => "?").join(", ");
      const walkWhole = scope.withdrawWholeRequest !== false ? 1 : 0;
      const requireOwner = scope.requireOwnerWords !== false ? 1 : 0;

      if (walkWhole === 0 && requireOwner === 0) {
        tx.run(
          `UPDATE turns
           SET withdrawn = 1
           WHERE owner_id = ? AND id IN (${wPlaceholders})`,
          ownerId,
          ...liveIds,
        );
      } else {
        // Recursive parent_turn_id lineage walk across turns in the same session,
        // gated on owner words in the lineage when `requireOwnerWords` is enabled.
        tx.run(
          `WITH RECURSIVE line(id, parent, session_id, start_id) AS (
             SELECT id, parent_turn_id, session_id, id
             FROM turns
             WHERE owner_id = ? AND id IN (${wPlaceholders})
             UNION
             SELECT p.id, p.parent_turn_id, p.session_id, l.start_id
             FROM line l
             JOIN turns p ON ? = 1 AND p.id = l.parent AND p.owner_id = ? AND p.session_id = l.session_id
           )
           UPDATE turns
           SET withdrawn = 1
           WHERE owner_id = ? AND id IN (
             SELECT l.id FROM line l
             WHERE ? = 0 OR EXISTS (
               SELECT 1 FROM line said
               JOIN turns c ON c.id = said.id
               WHERE said.start_id = l.start_id
                 AND (
                   c.message_id IS NOT NULL
                   OR c.source = 'user'
                   OR EXISTS (
                     SELECT 1 FROM messages m
                     WHERE m.owner_id = c.owner_id AND m.turn_id = c.id AND m.role = 'user'
                   )
                 )
             )
           )`,
          ownerId,
          ...liveIds,
          walkWhole,
          ownerId,
          ownerId,
          requireOwner,
        );
      }
    }
  }

  const taskIds = [
    ...new Set(candidates.map((c) => c.task_id).filter((id): id is string => Boolean(id))),
  ];
  const cancelledTaskIds: string[] = [];
  if (taskIds.length > 0) {
    const tPlaceholders = taskIds.map(() => "?").join(", ");
    const cancelledTasks = tx.all<{ id: string }>(
      `UPDATE tasks
       SET state = 'cancelled',
           closed_at = COALESCE(closed_at, ?),
           updated_at = ?
       WHERE id IN (${tPlaceholders}) AND owner_id = ? AND state = 'open'
       RETURNING id`,
      nowIso,
      nowIso,
      ...taskIds,
      ownerId,
    );
    for (const row of cancelledTasks) {
      cancelledTaskIds.push(row.id);
    }
  }

  const sessions = [
    ...new Set(
      candidates
        .map((c) => c.session_id)
        .filter((sid) => Boolean(sid) && sid !== scope.threadId),
    ),
  ];

  return {
    ids: cancelledIds,
    cancelledTaskIds,
    sessions,
  };
}

/**
 * Cancels turns urgently over the unblocked `controlDb` handle (`cancellationTransaction`)
 * so `/stop` and dismissals complete immediately without queueing behind primary writers.
 */
export async function stopThreadUrgently(
  db: BrowzzerDatabasePort,
  scope: CancelTurnsScope,
): Promise<CancelTurnsResult> {
  const result = await db.cancellationTransaction((ctrl) =>
    cancelTurnsInTx(ctrl, scope),
  );
  abortTurns(result.ids);
  return result;
}
