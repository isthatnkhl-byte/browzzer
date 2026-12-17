import type {
  DriveEvent,
  EffectiveControlMode,
  NextDriveResult,
  PageControl,
  PageMarker,
  TabDrive,
} from "../../../shared/types";

export function isSubagentSessionId(sessionId: string | undefined): boolean {
  return typeof sessionId === "string" && sessionId.includes("::subagent:");
}

export function getRootSessionId(sessionId: string): string {
  const idx = sessionId.indexOf("::subagent:");
  return idx >= 0 ? sessionId.slice(0, idx) : sessionId;
}

/**
 * `pageIsProtected(control)`:
 * Protected states isolate page DOM/screenshots from agents and block new grants.
 */
export function pageIsProtected(control: PageControl): boolean {
  return control.kind === "user" || control.kind === "sign-in";
}

/**
 * `samePageControl(a, b)`:
 * Checks exact structural equality including requestId for protected transitions.
 */
export function samePageControl(a: PageControl, b: PageControl): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === "available") return true;
  if (b.kind === "available" || a.agentId !== b.agentId) return false;
  if ((a.kind === "user" || a.kind === "sign-in") && (b.kind === "user" || b.kind === "sign-in")) {
    return a.requestId === b.requestId;
  }
  return true;
}

/**
 * `pageAgentMarker(control)`:
 * Produces UI tab badge indicator `{ agentId, paused? } | null`.
 */
export function pageAgentMarker(control: PageControl): PageMarker {
  switch (control.kind) {
    case "available":
      return null;
    case "agent":
      return { agentId: control.agentId };
    case "paused":
    case "user":
    case "sign-in":
      return { agentId: control.agentId, paused: true };
  }
}

/**
 * `resolveEffectiveControlMode(control)`:
 * Resolves effective runtime mode `"agent" | "takeover" | "human"`.
 */
export function resolveEffectiveControlMode(
  control: PageControl,
  fallbackTakeover = false,
): EffectiveControlMode {
  if (control.kind === "agent") return "agent";
  if (control.kind !== "available") return "takeover";
  return fallbackTakeover ? "takeover" : "human";
}

const NOT_ALLOWED: NextDriveResult = {
  ok: false,
  refusal: { kind: "not-allowed" },
};

/**
 * Canonical `nextDrive` pure tab control state reducer.
 * Enforces driver exclusivity, protected-tab refusal, and requestId matching.
 */
export function nextDrive(
  current: TabDrive | undefined,
  event: DriveEvent,
): NextDriveResult {
  if (event.kind === "grant") {
    if (!event.driver || event.driver.trim().length === 0) {
      return { ok: false, refusal: { kind: "unknown-driver" } };
    }
    const existingOwner = current?.driver ?? event.member;
    if (existingOwner !== undefined && existingOwner !== event.driver) {
      return { ok: false, refusal: { kind: "held", by: existingOwner } };
    }
    if (current && pageIsProtected(current.control)) {
      return { ok: false, refusal: { kind: "protected" } };
    }
    return {
      ok: true,
      drive: {
        driver: event.driver,
        control: { kind: "agent", agentId: event.agentId },
      },
    };
  }

  if (!current) return NOT_ALLOWED;

  const { driver, control } = current;
  const { agentId } = control;

  switch (event.kind) {
    case "pause":
      return control.kind !== "agent"
        ? NOT_ALLOWED
        : {
            ok: true,
            drive: { driver, control: { kind: "paused", agentId } },
          };

    case "take-over":
      return control.kind !== "agent" && control.kind !== "paused"
        ? NOT_ALLOWED
        : {
            ok: true,
            drive: {
              driver,
              control: { kind: "user", agentId, requestId: event.requestId },
            },
          };

    case "hand-back":
      if (control.kind !== "user") return NOT_ALLOWED;
      if (event.requestId && control.requestId !== event.requestId) {
        return NOT_ALLOWED;
      }
      return {
        ok: true,
        drive: { driver, control: { kind: "agent", agentId } },
      };

    case "begin-sign-in":
      return control.kind !== "agent" && control.kind !== "paused"
        ? NOT_ALLOWED
        : {
            ok: true,
            drive: {
              driver,
              control: { kind: "sign-in", agentId, requestId: event.requestId },
            },
          };

    case "take-over-sign-in":
      return control.kind !== "sign-in" || control.requestId !== event.requestId
        ? NOT_ALLOWED
        : {
            ok: true,
            drive: {
              driver,
              control: { ...control, kind: "user" },
            },
          };

    case "finish-sign-in":
      return control.kind !== "sign-in" || control.requestId !== event.requestId
        ? NOT_ALLOWED
        : {
            ok: true,
            drive: { driver, control: { kind: "agent", agentId } },
          };
  }
}

export class DriveController {
  private current: TabDrive | undefined;
  private currentFenceToken: number | undefined;
  private readonly onChanged?: (drive: TabDrive | undefined) => void;

  constructor(onChanged?: (drive: TabDrive | undefined) => void) {
    this.onChanged = onChanged;
  }

  get(): TabDrive | undefined {
    return this.current;
  }

  getFenceToken(): number | undefined {
    return this.currentFenceToken;
  }

  bindFence(fenceToken: number | undefined): void {
    this.currentFenceToken = fenceToken;
  }

  getPageControl(): PageControl {
    return this.current?.control ?? { kind: "available" };
  }

  getDriverId(): string | undefined {
    return this.current?.driver;
  }

  move(event: DriveEvent, fenceToken?: number): NextDriveResult {
    const res = nextDrive(this.current, event);
    if (!res.ok) return res;
    this.current = res.drive;
    if (fenceToken !== undefined) {
      this.currentFenceToken = fenceToken;
    }
    this.onChanged?.(this.current);
    return res;
  }

  release(): void {
    if (!this.current && this.currentFenceToken === undefined) return;
    this.current = undefined;
    this.currentFenceToken = undefined;
    this.onChanged?.(undefined);
  }

  /**
   * Releases the active drive only if it belongs to `fenceToken`, preventing an aborted
   * stale turn from accidentally releasing a newer turn's fresh tab hold.
   */
  releaseIfFence(fenceToken: number): boolean {
    if (!this.current) return false;
    if (this.currentFenceToken !== undefined && this.currentFenceToken !== fenceToken) {
      return false;
    }
    this.release();
    return true;
  }

  undoGrant(granted: TabDrive, previous: TabDrive | undefined): void {
    if (this.current === granted) {
      this.current = previous;
      this.onChanged?.(this.current);
    }
  }
}
