import type { BrowzzerDatabasePort } from "../ports/storage";
import {
  hasOwnerInstructions,
  validateSavedInstructions,
  type OwnerInstructions,
} from "./ownerInstructions";

export interface OwnedTurn {
  turnId: string;
  threadId: string;
}

export class OwnerAuthorizationError extends Error {
  readonly statusCode = 403;
  readonly code = "OWNER_START_REQUIRED";

  constructor(message: string) {
    super(message);
    this.name = "OwnerAuthorizationError";
  }
}

/**
 * Verifies that a turn (including any child/delegate turn chain) was initiated directly
 * by an authenticated owner message or a validated owner-authorized schedule — never from
 * a proactive/event trigger — returning the root turn ID or throwing HTTP 403 equivalent.
 */
export function assertStartedByOwner(
  database: BrowzzerDatabasePort,
  ownerId: string,
  turn: OwnedTurn | undefined,
  refusal: string,
): string {
  if (!turn?.turnId || !turn?.threadId) {
    throw new OwnerAuthorizationError(refusal);
  }

  const rows = database.primary.all<{
    id: string;
    parent_turn_id: string | null;
    source: string;
    message_id: string | null;
    proactive: number;
    depth: number;
  }>(
    `WITH RECURSIVE lineage(id, parent_turn_id, source, message_id, proactive, depth) AS (
       SELECT id, parent_turn_id, source, message_id, proactive, 0
       FROM turns
       WHERE id = ? AND owner_id = ? AND thread_id = ?
       UNION ALL
       SELECT p.id, p.parent_turn_id, p.source, p.message_id, p.proactive, c.depth + 1
       FROM turns p
       JOIN lineage c ON c.parent_turn_id = p.id
       WHERE p.owner_id = ? AND p.thread_id = ? AND c.depth < 100
     )
     SELECT id, parent_turn_id, source, message_id,
            MAX(CASE WHEN proactive != 0 THEN 1 ELSE 0 END) OVER () AS proactive,
            depth
     FROM lineage
     ORDER BY depth DESC
     LIMIT 1`,
    turn.turnId,
    ownerId,
    turn.threadId,
    ownerId,
    turn.threadId,
  );

  const root = rows[0];
  let scheduleAuthority: OwnerInstructions | null = null;
  if (root?.source === "schedule") {
    const run = database.primary.get<{ authority_json: string | null }>(
      `SELECT authority_json FROM schedule_runs WHERE turn_id = ? AND owner_id = ?`,
      root.id,
      ownerId,
    );
    if (run?.authority_json) {
      try {
        scheduleAuthority = JSON.parse(run.authority_json) as OwnerInstructions;
      } catch {
        scheduleAuthority = null;
      }
    }
  }

  const owned = Boolean(
    root &&
      !root.parent_turn_id &&
      Number(root.proactive) === 0 &&
      ((root.source === "user" && Boolean(root.message_id)) ||
        hasOwnerInstructions(scheduleAuthority)),
  );

  if (owned && scheduleAuthority) {
    validateSavedInstructions(scheduleAuthority);
  }

  if (!owned || !root) {
    throw new OwnerAuthorizationError(refusal);
  }
  return root.id;
}
