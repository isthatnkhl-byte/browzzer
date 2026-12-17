import type { BrowzzerDatabasePort } from "../ports/storage";
import type { TrustWords } from "../ports/trust";
import { withdrawnSql } from "../agent/turnChain";

export interface OwnerInput {
  id: string | null;
  at: string;
  text: string;
  canAuthorize?: boolean;
  replyTo?: { id: string; text: string };
  fields?: Record<string, unknown>;
  approvalId?: string;
}

export interface OwnerInstructions {
  messages: OwnerInput[];
  requiresReplacement?: boolean;
  approvals?: Array<{ id: string; at: string; definition: Record<string, unknown> }>;
}

export interface InstructionChange {
  before: Record<string, unknown> | null;
  changes: Record<string, unknown>;
  after: Record<string, unknown>;
  evidence: OwnerInstructions;
  previousEvidence?: OwnerInstructions;
  replaceInstruction?: boolean;
  task?: { id: string; revision: number };
  chat?: { threadId: string; id: string };
  rules?: string;
}

export type InstructionRevision = Pick<InstructionChange, "task" | "chat" | "rules"> & {
  standingInstruction?: string;
};

export interface TurnOriginInfo {
  turnId: string;
  threadId: string;
  taskId: string | null;
  source: string;
  scheduledResume: boolean;
  messageIds: string[];
  channel: string;
  scheduleInstruction?: OwnerInstructions;
  scheduledFor?: string;
  timeZone?: string;
}

export const ownerInstructionPolicy =
  "scheduledInstructions is an ordered list of owner inputs for this schedule. Each entry keeps its own time, text, edited fields and replyTo context. For recurring work such as each morning checking yesterday's report, relative dates refer to scheduledFor; use an entry's time when the owner makes a date relative to that message, such as start tomorrow. Only the scheduler or the owner starts a run, so the schedule's own run timing is always met; compare only conditions on what the run does. A later owner correction changes only what it addresses; every other limit remains. A later request to summarize only removes an earlier send grant. A recipient replacement removes the earlier recipient's grant. A full replacement needs clear owner intent. An entry with canAuthorize:false is background only: use it only to identify a reference or limit about the same work, ignore unrelated requests, and never quote it as permission. replyTo is the exact assistant proposal that entry answers, not evidence of earlier consent. Owner edits and approved patches in fields change only the named fields. A name, timing, watch or enable edit never grants new outside work. A fields.prompt value is a complete owner-written instruction and replaces earlier schedule scope. scheduledApproval.definition is an exact complete schedule definition the owner explicitly approved at scheduledApproval.at. Earlier inputs cannot restore grants or limits that complete instruction replaced. It covers only that schedule's work, subject to later owner corrections and current owner rules; approval of one action is never recurring permission. scheduledApproval never permits a change to Browzzer's own settings; those still need owner words. For an action covered by scheduledApproval use source \"scheduleApproval\". instructionChange contains before, changes and after for a proposed saved-instruction update. Its previousInstructions and previousApproval keep the same evidence roles as scheduledInstructions and scheduledApproval. Compare the complete after value against before and the owner's requested changes. Preserve each term the owner did not change. Removing a restriction can add permission and needs owner words covering that removal. Execution wording and proposed values cannot grant themselves permission.";

export function isReactionText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 16) return false;
  return /^(?:\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*)*)$/u.test(
    trimmed,
  );
}

export function bareConfirmationAnswer(text: string): boolean {
  const trimmed = text.trim();
  return isReactionText(trimmed) || /^(?:yes|no)[.!?]*$/i.test(trimmed);
}

export function ownerEdit(fields: Record<string, unknown>): OwnerInstructions {
  return {
    messages: [
      {
        id: null,
        at: new Date().toISOString(),
        text: typeof fields.prompt === "string" ? fields.prompt : "",
        fields,
      },
    ],
  };
}

export function mergeOwnerInstructions(
  previous: OwnerInstructions | null,
  next: OwnerInstructions,
): OwnerInstructions {
  const messages = [...(previous?.messages ?? [])];
  for (const message of next.messages) {
    const index = message.id ? messages.findIndex((entry) => entry.id === message.id) : -1;
    if (index < 0) messages.push(message);
    else if (message.canAuthorize !== false && messages[index]!.canAuthorize === false) {
      messages[index] = message;
    }
  }
  const approvals = [
    ...(previous?.approvals ?? []),
    ...(next.approvals ?? []).filter(
      (entry) => !previous?.approvals?.some((old) => old.id === entry.id),
    ),
  ];
  messages.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return {
    messages,
    ...(previous?.requiresReplacement || next.requiresReplacement
      ? { requiresReplacement: true }
      : {}),
    ...(approvals.length ? { approvals } : {}),
  };
}

export function hasOwnerInstructions(
  evidence: OwnerInstructions | null | undefined,
): evidence is OwnerInstructions {
  return Boolean(
    evidence &&
      (evidence.approvals?.length ||
        evidence.messages.some((message) => message.canAuthorize !== false && message.text.trim())),
  );
}

export function validateScheduledInstructions(
  evidence: OwnerInstructions | null | undefined,
): void {
  if (evidence) validateSavedInstructions(evidence);
  if (!hasOwnerInstructions(evidence)) {
    throw Object.assign(
      new Error(
        "The schedule has no saved owner instruction. Supply a complete replacement instruction.",
      ),
      { notRun: true, code: "owner_instruction_unavailable" },
    );
  }
}

export function scheduledTexts(
  input: Pick<TrustWords, "scheduledInstructions" | "scheduledApproval">,
): string[] {
  const schedList = (input.scheduledInstructions ?? []) as ReadonlyArray<{
    text?: unknown;
    replyTo?: { text?: unknown };
    fields?: { prompt?: unknown };
  }>;
  const approval = input.scheduledApproval as
    | { definition?: { prompt?: unknown } }
    | undefined;
  return [
    ...schedList.flatMap((message) => [
      typeof message?.text === "string" ? message.text : undefined,
      typeof message?.replyTo?.text === "string" ? message.replyTo.text : undefined,
      typeof message?.fields?.prompt === "string" ? message.fields.prompt : undefined,
    ]),
    typeof approval?.definition?.prompt === "string" ? approval.definition.prompt : undefined,
  ].filter((value): value is string => typeof value === "string" && Boolean(value));
}

export function validateSavedInstructions(evidence: OwnerInstructions): void {
  if (evidence.requiresReplacement) {
    throw Object.assign(
      new Error(
        "The saved owner instruction has changes without source records. Supply a complete replacement instruction.",
      ),
      { notRun: true, code: "owner_instruction_unavailable" },
    );
  }
}

export function instructionSourceMessageIds(evidence: OwnerInstructions): string[] {
  return [
    ...new Set(
      evidence.messages.flatMap((message) =>
        [message.id, message.replyTo?.id].filter((id): id is string => Boolean(id)),
      ),
    ),
  ];
}

export function validateInstructionSources(
  database: BrowzzerDatabasePort,
  ownerId: string,
  ids: string[],
): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(",");
  const rows = database.primary.all<{ id: string }>(
    `SELECT m.id FROM messages m
     WHERE m.owner_id = ? AND m.id IN (${placeholders})
       AND m.hidden_at IS NULL AND NOT ${withdrawnSql("m")}`,
    ownerId,
    ...ids,
  );
  if (rows.length !== ids.length) {
    throw Object.assign(
      new Error(
        "The saved owner instruction contains a withdrawn or unavailable message. Supply a complete replacement instruction.",
      ),
      { notRun: true, code: "owner_instruction_unavailable" },
    );
  }
}

export function validateOwnerInstructions(
  database: BrowzzerDatabasePort,
  ownerId: string,
  evidence: OwnerInstructions,
): void {
  validateSavedInstructions(evidence);
  validateInstructionSources(database, ownerId, instructionSourceMessageIds(evidence));
}

export function instructionMessages(evidence: OwnerInstructions): Array<{
  at: string;
  text: string;
  canAuthorize?: boolean;
  fields?: Record<string, unknown>;
  replyTo?: { text: string };
}> {
  return evidence.messages.map(({ id: _id, approvalId: _approvalId, replyTo, ...message }) => ({
    ...message,
    ...(replyTo ? { replyTo: { text: replyTo.text } } : {}),
  }));
}

const RECENT_MESSAGES = 20;

const excerpt = (text: string, limit: number): string => {
  const characters = Array.from(text);
  return characters.length > limit
    ? `${characters.slice(0, Math.floor(limit / 2)).join("")}\n...\n${characters.slice(-Math.floor(limit / 2)).join("")}`
    : text;
};

function presentationSummaryText(rawJson: string | null): string {
  if (!rawJson) return "";
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof parsed.title === "string" && parsed.title.trim()) parts.push(parsed.title.trim());
    if (typeof parsed.summary === "string" && parsed.summary.trim()) parts.push(parsed.summary.trim());
    if (typeof parsed.question === "string" && parsed.question.trim()) parts.push(parsed.question.trim());
    if (typeof parsed.body === "string" && parsed.body.trim()) parts.push(parsed.body.trim());
    if (Array.isArray(parsed.options)) {
      const opts = parsed.options
        .map((o) => (typeof o === "string" ? o : typeof (o as { label?: unknown })?.label === "string" ? String((o as { label: string }).label) : ""))
        .filter(Boolean);
      if (opts.length) parts.push(opts.join(" | "));
    }
    return parts.join("\n").slice(0, 1500);
  } catch {
    return "";
  }
}

/**
 * Pure owner-message extractor backed strictly by SQLite `messages` where `role = 'user'`.
 * Filters hidden, withdrawn, approval-answer, and task-suggestion messages, and attaches only
 * concrete prior assistant proposal text via `replyTo`. Zero DOM/HTML/email/JSON body text enters.
 */
export function recentOwnerWords(
  database: BrowzzerDatabasePort,
  ownerId: string,
  threadId: string,
  requestIds: string[],
  taskId: string | null = null,
): {
  words: Pick<TrustWords, "userMessages">;
  evidence: (messageId?: string) => OwnerInstructions;
} {
  const safeIds = requestIds.filter(Boolean);
  const reqIdSet = new Set(safeIds);
  const cutoff24h = new Date(Date.now() - 24 * 60 * 60_000).toISOString();

  const clearedRow = database.primary.get<{ at: string | null }>(
    `SELECT chat_cleared_at AS at FROM threads WHERE id = ? AND owner_id = ?`,
    threadId,
    ownerId,
  );
  const clearedAt = clearedRow?.at ?? "1970-01-01T00:00:00.000Z";

  // Gather candidate visible user messages cleanly anchored by requestIds or recent 24h chat/task window
  const rawRows = database.primary.all<{
    id: string;
    text: string;
    created_at: string;
    turn_id: string | null;
    reply_to_message_id: string | null;
    channel: string | null;
  }>(
    `SELECT m.id, m.text, m.created_at, m.turn_id, m.reply_to_message_id, u.channel AS channel
     FROM messages m
     LEFT JOIN turns u ON u.id = m.turn_id AND u.owner_id = m.owner_id
     WHERE m.owner_id = ?
       AND m.thread_id = ?
       AND m.role = 'user'
       AND m.text <> ''
       AND m.hidden_at IS NULL
       AND m.approval_answer IS NULL
       AND NOT ${withdrawnSql("m")}
       AND m.text NOT IN (
         SELECT COALESCE(json_extract(task_item.value, '$.title'), '')
         FROM messages offer, json_each(offer.suggestions_json, '$.tasks') task_item
         WHERE offer.owner_id = ? AND offer.thread_id = ? AND offer.suggestions_json IS NOT NULL
       )
     ORDER BY m.created_at ASC, m.id ASC`,
    ownerId,
    threadId,
    ownerId,
    threadId,
  );

  // Filter strictly to recent window / task linkage / explicit anchor messageIds
  let anchorTimes: string[] = [];
  if (taskId) {
    const taskRow = database.primary.get<{ created_at: string }>(
      `SELECT created_at FROM tasks WHERE id = ? AND owner_id = ?`,
      taskId,
      ownerId,
    );
    if (taskRow?.created_at) anchorTimes = [taskRow.created_at];
  } else if (safeIds.length > 0) {
    anchorTimes = rawRows.filter((r) => reqIdSet.has(r.id)).map((r) => r.created_at);
  }

  const taskLinkedMsgIds = new Set<string>();
  if (taskId) {
    const linked = database.primary.all<{ id: string }>(
      `SELECT DISTINCT tm.id
       FROM turns tu
       JOIN messages tm ON tm.owner_id = tu.owner_id
         AND (tm.id = tu.message_id OR tm.turn_id = tu.id)
       WHERE tu.owner_id = ? AND tu.task_id = ? AND tm.role = 'user'`,
      ownerId,
      taskId,
    );
    for (const row of linked) taskLinkedMsgIds.add(row.id);
  } else {
    const taskMsgs = database.primary.all<{ id: string }>(
      `SELECT DISTINCT m.id
       FROM messages m
       JOIN turns tt ON tt.owner_id = m.owner_id
         AND (tt.id = m.turn_id OR tt.message_id = m.id)
         AND tt.task_id IS NOT NULL
       WHERE m.owner_id = ? AND m.thread_id = ?`,
      ownerId,
      threadId,
    );
    for (const row of taskMsgs) taskLinkedMsgIds.add(row.id);
  }

  const selectedRows = rawRows.filter((row) => {
    if (reqIdSet.has(row.id)) return true;
    if (taskId) {
      if (taskLinkedMsgIds.has(row.id)) return true;
      return anchorTimes.some((a) => row.created_at <= a && row.created_at >= clearedAt);
    }
    if (taskLinkedMsgIds.has(row.id)) return false;
    const inRecent = row.created_at >= clearedAt && row.created_at >= cutoff24h;
    const inAnchorWindow = anchorTimes.some(
      (a) =>
        row.created_at <= a &&
        row.created_at >= (a >= clearedAt ? clearedAt : "1970-01-01T00:00:00.000Z"),
    );
    return inRecent || inAnchorWindow;
  });

  const sliced = selectedRows.slice(-RECENT_MESSAGES);
  const messages = sliced.map((row) => {
    const answerRow = database.primary.get<{ hit: number }>(
      `SELECT 1 AS hit
       FROM approvals p
       JOIN turns e ON e.id = p.execution_turn_id AND e.owner_id = p.owner_id
       WHERE p.owner_id = ? AND e.message_id = ?
       LIMIT 1`,
      ownerId,
      row.id,
    );
    const isApprovalAnswer = Boolean(answerRow?.hit);

    let replyRow:
      | {
          id: string;
          text: string;
          presentation_json: string | null;
          withdrawn: number;
        }
      | undefined;

    if (row.reply_to_message_id) {
      replyRow = database.primary.get<{
        id: string;
        text: string;
        presentation_json: string | null;
        withdrawn: number;
      }>(
        `SELECT a.id, a.text, a.presentation_json,
                CASE WHEN ${withdrawnSql("a")} THEN 1 ELSE 0 END AS withdrawn
         FROM messages a
         WHERE a.id = ? AND a.owner_id = ? AND a.thread_id = ? AND a.role = 'assistant'
           AND a.hidden_at IS NULL AND (a.text <> '' OR a.presentation_json IS NOT NULL)`,
        row.reply_to_message_id,
        ownerId,
        threadId,
      );
    } else {
      replyRow = database.primary.get<{
        id: string;
        text: string;
        presentation_json: string | null;
        withdrawn: number;
      }>(
        `SELECT a.id, a.text, a.presentation_json,
                CASE WHEN ${withdrawnSql("a")} THEN 1 ELSE 0 END AS withdrawn
         FROM messages a
         LEFT JOIN turns t ON t.id = a.turn_id AND t.owner_id = a.owner_id
         WHERE a.owner_id = ? AND a.thread_id = ? AND a.role = 'assistant'
           AND a.hidden_at IS NULL AND (a.text <> '' OR a.presentation_json IS NOT NULL)
           AND (a.created_at < ? OR (a.created_at = ? AND a.id < ?))
           AND a.created_at >= CASE WHEN ? >= ? THEN ? ELSE '1970-01-01T00:00:00.000Z' END
           AND a.turn_id IS NOT NULL
           AND (COALESCE(t.channel, a.delivered_channel, 'web') = COALESCE(?, 'web'))
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT 1`,
        ownerId,
        threadId,
        row.created_at,
        row.created_at,
        row.id,
        row.created_at,
        clearedAt,
        clearedAt,
        row.channel ?? "web",
      );
    }

    const validReply = replyRow && !replyRow.withdrawn ? replyRow : undefined;
    const replyText = validReply
      ? [validReply.text || "", presentationSummaryText(validReply.presentation_json)]
          .filter(Boolean)
          .join("\n\n")
      : "";

    return {
      id: row.id,
      at: row.created_at,
      text: row.text,
      answer: isApprovalAnswer,
      ...(validReply?.id && replyText ? { replyTo: { id: validReply.id, text: replyText } } : {}),
    };
  });

  return {
    words: {
      userMessages: messages.map(({ replyTo, answer, ...message }) => ({
        ...message,
        ...(answer ? { canAuthorize: false } : {}),
        ...(replyTo ? { replyTo: excerpt(replyTo.text, 2000) } : {}),
      })),
    },
    evidence: (messageId?: string): OwnerInstructions => ({
      messages: messages
        .filter((message) => !message.answer && message.id === messageId)
        .map(({ id, at, text, replyTo }) => ({
          id,
          at,
          text,
          ...(replyTo ? { replyTo } : {}),
        })),
    }),
  };
}

export function ownerChatRevision(
  database: BrowzzerDatabasePort,
  ownerId: string,
  threadId: string,
): string | undefined {
  const row = database.primary.get<{ id: string }>(
    `SELECT m.id
     FROM messages m
     WHERE m.owner_id = ? AND m.thread_id = ? AND m.role = 'user' AND m.hidden_at IS NULL
       AND EXISTS (
         SELECT 1 FROM turns s
         WHERE s.owner_id = ? AND s.thread_id = m.thread_id AND s.source = 'user'
           AND (s.message_id = m.id OR s.id = m.turn_id)
       )
       AND NOT EXISTS (
         SELECT 1 FROM turns u
         WHERE u.owner_id = ? AND (u.message_id = m.id OR u.id = m.turn_id)
           AND u.task_id IS NOT NULL
       )
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT 1`,
    ownerId,
    threadId,
    ownerId,
    ownerId,
  );
  return row?.id;
}

export function validateInstructionRevision(
  database: BrowzzerDatabasePort,
  ownerId: string,
  change: InstructionRevision,
): void {
  if (change.chat && ownerChatRevision(database, ownerId, change.chat.threadId) !== change.chat.id) {
    throw Object.assign(
      new Error(
        "The owner changed this request while the instruction was being checked. The earlier change did not run.",
      ),
      { notRun: true },
    );
  }
  if (change.rules !== undefined) {
    const row = database.primary.get<{ rules: string }>(
      `SELECT rules FROM preferences WHERE owner_id = ?`,
      ownerId,
    );
    if ((row?.rules?.trim() ?? "") !== change.rules) {
      throw Object.assign(
        new Error(
          "The owner rules changed while the instruction was being checked. The earlier change did not run.",
        ),
        { notRun: true },
      );
    }
  }
  if (change.standingInstruction !== undefined) {
    const row = database.primary.get<{ notification_rule: string }>(
      `SELECT notification_rule FROM preferences WHERE owner_id = ?`,
      ownerId,
    );
    if ((row?.notification_rule?.trim() ?? "") !== change.standingInstruction) {
      throw Object.assign(
        new Error(
          "The standing instruction changed while the action was being checked. The earlier change did not run.",
        ),
        { notRun: true },
      );
    }
  }
  if (change.task) {
    const row = database.primary.get<{ revision: number }>(
      `SELECT revision FROM tasks WHERE id = ? AND owner_id = ?`,
      change.task.id,
      ownerId,
    );
    if (row?.revision !== change.task.revision) {
      throw Object.assign(
        new Error(
          "The owner changed this task while the instruction was being checked. The earlier change did not run.",
        ),
        { notRun: true },
      );
    }
  }
}

export function validateInstructionChange(
  database: BrowzzerDatabasePort,
  ownerId: string,
  change: InstructionChange,
): void {
  validateOwnerInstructions(database, ownerId, change.evidence);
  if (change.previousEvidence) validateSavedInstructions(change.previousEvidence);
  validateInstructionRevision(database, ownerId, change);
}

/**
 * Resolves the root origin of a turn via SQLite recursive ancestor CTE (`parent_turn_id`),
 * extracting authorized user message IDs, schedule instructions, and task linkage.
 */
export function turnOrigin(
  database: BrowzzerDatabasePort,
  ownerId: string,
  turnId: string,
): TurnOriginInfo | undefined {
  const chain = database.primary.all<{
    id: string;
    thread_id: string;
    parent_turn_id: string | null;
    source: string;
    source_id: string | null;
    message_id: string | null;
    task_id: string | null;
    channel: string;
    depth: number;
  }>(
    `WITH RECURSIVE chain(id, thread_id, parent_turn_id, source, source_id, message_id, task_id, channel, depth) AS (
       SELECT t.id, t.thread_id, t.parent_turn_id, t.source, t.source_id, t.message_id, t.task_id, t.channel, 0
       FROM turns t
       WHERE t.id = ? AND t.owner_id = ?
       UNION ALL
       SELECT p.id, p.thread_id, p.parent_turn_id, p.source, p.source_id, p.message_id, p.task_id, p.channel, c.depth + 1
       FROM turns p
       JOIN chain c ON c.parent_turn_id = p.id
       WHERE p.owner_id = ? AND p.thread_id = c.thread_id AND c.depth < 100
     )
     SELECT id, thread_id, parent_turn_id, source, source_id, message_id, task_id, channel, depth
     FROM chain
     ORDER BY depth ASC`,
    turnId,
    ownerId,
    ownerId,
  );

  const current = chain[0];
  const root = chain.at(-1);
  if (!current || !root) return undefined;

  let scheduleInstruction: OwnerInstructions | undefined;
  let scheduledFor: string | undefined;
  let timeZone: string | undefined;
  if (root.source === "schedule") {
    const run = database.primary.get<{
      authority_json: string | null;
      scheduled_for: string;
      time_zone: string;
    }>(
      `SELECT authority_json, scheduled_for, time_zone
       FROM schedule_runs
       WHERE turn_id = ? AND owner_id = ?`,
      root.id,
      ownerId,
    );
    if (run?.authority_json) {
      try {
        scheduleInstruction = JSON.parse(run.authority_json) as OwnerInstructions;
      } catch {
        scheduleInstruction = undefined;
      }
    }
    if (run) {
      scheduledFor = run.scheduled_for;
      timeZone = run.time_zone;
    }
  }

  const taskRow = current.task_id
    ? database.primary.get<{ source_message_id: string | null }>(
        `SELECT source_message_id FROM tasks WHERE id = ? AND owner_id = ?`,
        current.task_id,
        ownerId,
      )
    : undefined;

  const messageIds =
    root.source === "user"
      ? [
          ...new Set([
            ...chain.flatMap((t) => (t.message_id ? [t.message_id] : [])),
            ...(taskRow?.source_message_id ? [taskRow.source_message_id] : []),
          ]),
        ]
      : [];

  const scheduledResume =
    current.source === "resume" && String(current.source_id ?? "").startsWith("task-check:");

  return {
    turnId: current.id,
    threadId: current.thread_id,
    taskId: current.task_id,
    source: root.source,
    scheduledResume,
    messageIds,
    channel: current.channel || "web",
    ...(scheduleInstruction ? { scheduleInstruction } : {}),
    ...(scheduledFor ? { scheduledFor } : {}),
    ...(timeZone ? { timeZone } : {}),
  };
}

export function turnStartedSideEffect(
  database: BrowzzerDatabasePort,
  ownerId: string,
  turnId: string,
): boolean {
  const row = database.primary.get<{ started: number }>(
    `SELECT
       EXISTS (SELECT 1 FROM turns WHERE id = ? AND owner_id = ? AND outside_action_at IS NOT NULL)
       OR EXISTS (
         SELECT 1 FROM approvals
         WHERE owner_id = ? AND (turn_id = ? OR execution_turn_id = ?)
           AND status IN ('confirmed','executing','uncertain','completed')
       )
       OR EXISTS (SELECT 1 FROM messages WHERE owner_id = ? AND turn_id = ? AND role = 'assistant')
       AS started`,
    turnId,
    ownerId,
    ownerId,
    turnId,
    turnId,
    ownerId,
    turnId,
  );
  return Number(row?.started ?? 0) !== 0;
}
