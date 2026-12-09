export interface ChainTurnRef {
  threadId: string;
  turnId: string;
  browserId?: string;
}

export const browserOf = (turn: ChainTurnRef): string => turn.browserId ?? turn.threadId;

export const taskMessageSql =
  "(t.message_id = m.id OR mt.task_id = t.id OR m.reply_to_message_id = t.message_id OR pt.task_id = t.id)";

export function supersededSql(alias: string, newerPredicate: string): string {
  return `EXISTS (
    SELECT 1 FROM turns newer
    WHERE newer.owner_id = ${alias}.owner_id
      AND newer.session_id = ${alias}.session_id
      AND newer.id <> ${alias}.id
      AND ${newerPredicate}
  )`;
}

export function waitingTurnSql(
  alias: string,
  reason?: "credentials" | "question" | "approval",
): string {
  const reasonFilter = reason ? ` AND ${alias}.waiting_reason = '${reason}'` : "";
  return `${alias}.status = 'waiting'${reasonFilter}
    AND EXISTS (
      SELECT 1 FROM threads wt
      WHERE wt.id = ${alias}.thread_id
        AND wt.owner_id = ${alias}.owner_id
        AND wt.archived_at IS NULL
    )
    AND NOT ${supersededSql(alias, `newer.started_at >= ${alias}.started_at`)}`;
}

export const laterSupersedingTurnSql = `EXISTS (
  SELECT 1 FROM turns n
  WHERE n.owner_id = u.owner_id
    AND n.session_id = u.session_id
    AND (n.created_at > u.created_at OR (n.created_at = u.created_at AND n.id > u.id))
    AND NOT (
      n.status = 'succeeded'
      AND n.started_at IS NULL
      AND n.message_id IS NOT NULL
      AND n.source IN ('user', 'task')
    )
)`;

export const withdrawnSql = (messageAlias: string): string =>
  `EXISTS (
    SELECT 1 FROM turns w
    WHERE w.owner_id = ${messageAlias}.owner_id
      AND w.withdrawn != 0
      AND (w.id = ${messageAlias}.turn_id OR w.message_id = ${messageAlias}.id)
  )`;

export const reactionReplySql = (messageAlias: string): string =>
  `EXISTS (
    SELECT 1 FROM turns reaction_turn
    WHERE reaction_turn.owner_id = ${messageAlias}.owner_id
      AND reaction_turn.message_id = ${messageAlias}.id
      AND reaction_turn.source_id LIKE 'reaction-reply:%'
  )`;

/**
 * Recursive SQLite CTE walking ancestor `parent_turn_id` edges from a turn back to root turn.
 */
export function turnChainCteSql(): string {
  return `WITH RECURSIVE chain(id, next, thread_id) AS (
    SELECT u.id, u.parent_turn_id, u.thread_id
    FROM turns u
    WHERE u.id = ? AND u.owner_id = ? AND u.thread_id = ?
    UNION
    SELECT u.id, u.parent_turn_id, u.thread_id
    FROM chain c
    JOIN turns u ON u.id = c.next AND u.owner_id = ? AND u.thread_id = c.thread_id
  )`;
}

export function workKindCaseSql(rowAlias: string, threadExpr = `${rowAlias}.thread_id`): string {
  return `CASE
    WHEN ${rowAlias}.session_id = ${threadExpr} THEN 'chat'
    WHEN work_task.activity_key IS NOT NULL THEN 'background'
    WHEN work_origin.source = 'schedule' THEN 'schedule'
    WHEN work_origin.source = 'event' THEN 'background'
    ELSE 'chat'
  END`;
}
