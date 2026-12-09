import { powerSaveBlocker, shell } from "electron";
import {
  logFailure,
  logRepeatedFailure,
  type FailureLogPort,
  type FailureLogSink,
  type KeepAwakePort,
  type TrashPort,
} from "../ports";

export function createDesktopTrash(): TrashPort {
  return {
    async ready(): Promise<boolean> {
      return typeof shell?.trashItem === "function";
    },
    async put(filePath: string, signal?: AbortSignal): Promise<void> {
      signal?.throwIfAborted();
      if (typeof shell?.trashItem !== "function") {
        throw new Error("The Trash needs Electron desktop shell support.");
      }
      await shell.trashItem(filePath);
    },
  };
}

export function createDesktopKeepAwake(): KeepAwakePort & { dispose(): void } {
  const activeReasons = new Map<string, number>();
  let explicitWorking = false;
  let blockerId: number | null = null;

  function syncBlocker(): void {
    const shouldStayAwake = explicitWorking || activeReasons.size > 0;
    if (shouldStayAwake && blockerId === null) {
      try {
        const started = powerSaveBlocker?.start?.("prevent-app-suspension");
        if (typeof started === "number" && started >= 0) {
          blockerId = started;
        }
      } catch {
        // Safe fallback under headless Vitest runs without Electron powerSaveBlocker
      }
    } else if (!shouldStayAwake && blockerId !== null) {
      const current = blockerId;
      blockerId = null;
      try {
        if (powerSaveBlocker?.isStarted?.(current)) {
          powerSaveBlocker.stop(current);
        }
      } catch {
        // Ignore shutdown teardown races
      }
    }
  }

  return {
    set(working: boolean): void {
      explicitWorking = working;
      syncBlocker();
    },
    acquire(reason: string): () => void {
      const token = `${reason}:${Date.now()}:${Math.random()}`;
      activeReasons.set(token, 1);
      syncBlocker();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        activeReasons.delete(token);
        syncBlocker();
      };
    },
    dispose(): void {
      explicitWorking = false;
      activeReasons.clear();
      syncBlocker();
    },
  };
}

export function createConsoleFailureLog(customSink?: FailureLogSink): FailureLogPort & {
  recordRepeated(event: string, key: string, error: unknown, context?: Record<string, unknown>): void;
  getSink(): FailureLogSink;
} {
  const sink: FailureLogSink = (event, error, context) => {
    if (customSink) {
      customSink(event, error, context);
      return;
    }
    const detail = error instanceof Error ? error.message : String(error);
    if (context) {
      console.warn(`[Browzzer][${event}]`, detail, context);
    } else {
      console.warn(`[Browzzer][${event}]`, detail);
    }
  };

  return {
    getSink: () => sink,
    record(tag: string, error: unknown, context?: Record<string, unknown>): void {
      sink(tag, error, context);
      logFailure(tag, error, context);
    },
    recordRepeated(
      event: string,
      key: string,
      error: unknown,
      context?: Record<string, unknown>,
    ): void {
      logRepeatedFailure(event, key, error, context);
    },
    close(): void {
      // Console sink requires no async flush
    },
  };
}
