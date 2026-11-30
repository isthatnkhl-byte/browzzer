import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from "electron";
import type {
  DendriteInvokeChannel,
  DendriteInvokeMap,
  IPCStateSnapshotMap,
  IPCStateTopic,
} from "../../../shared/types";

type InvokeHandler<K extends DendriteInvokeChannel> = (
  payload: DendriteInvokeMap[K],
  event: IpcMainInvokeEvent,
) => Promise<unknown> | unknown;

/**
 * Browzzer `dendrite-invoke` & `ipc:state` broker.
 * Strictly authorizes only the main shell WebContents (`shellSenderId`).
 */
export class IpcGatekeeper {
  private shellWebContents: WebContents | null = null;
  private readonly handlers = new Map<DendriteInvokeChannel, InvokeHandler<never>>();
  private readonly latestState = new Map<IPCStateTopic, unknown>();
  private readonly subscriptions = new Set<IPCStateTopic>();

  attachShell(webContents: WebContents): void {
    this.shellWebContents = webContents;
  }

  registerHandlers(): void {
    ipcMain.handle("dendrite-invoke", async (event, raw: { channel?: DendriteInvokeChannel; payload?: unknown }) => {
      if (!this.isAuthorizedShellSender(event)) {
        throw new Error("Unauthorized IPC sender");
      }
      if (!raw || typeof raw.channel !== "string") {
        throw new Error("Malformed dendrite-invoke payload");
      }
      const handler = this.handlers.get(raw.channel);
      if (!handler) {
        throw new Error(`Unknown dendrite-invoke channel: ${raw.channel}`);
      }
      return await (handler as (p: unknown, e: IpcMainInvokeEvent) => Promise<unknown>)(raw.payload, event);
    });

    ipcMain.handle("ipc:state-snapshot", (event, raw: { topic?: IPCStateTopic }) => {
      if (!this.isAuthorizedShellSender(event)) {
        throw new Error("Unauthorized IPC state query");
      }
      if (!raw?.topic) return null;
      return this.latestState.get(raw.topic) ?? null;
    });

    ipcMain.on("dendrite-event", (event: IpcMainEvent, raw: { channel?: string; topic?: IPCStateTopic }) => {
      if (!this.isAuthorizedShellSender(event)) return;
      if (raw?.channel === "state:subscribe" && raw.topic) {
        this.subscriptions.add(raw.topic);
        const cached = this.latestState.get(raw.topic);
        if (cached !== undefined) {
          this.sendStateToShell(raw.topic, cached);
        }
      } else if (raw?.channel === "state:unsubscribe" && raw.topic) {
        this.subscriptions.delete(raw.topic);
      }
    });
  }

  handle<K extends DendriteInvokeChannel>(channel: K, handler: InvokeHandler<K>): void {
    this.handlers.set(channel, handler as InvokeHandler<never>);
  }

  publishState<T extends IPCStateTopic>(topic: T, state: IPCStateSnapshotMap[T]): void {
    this.latestState.set(topic, state);
    if (this.subscriptions.has(topic)) {
      this.sendStateToShell(topic, state);
    }
  }

  private sendStateToShell(topic: IPCStateTopic, state: unknown): void {
    const wc = this.shellWebContents;
    if (!wc || wc.isDestroyed()) return;
    wc.send("ipc:state", { topic, state });
  }

  private isAuthorizedShellSender(event: { sender: WebContents }): boolean {
    if (!this.shellWebContents || this.shellWebContents.isDestroyed()) {
      return false;
    }
    return event.sender.id === this.shellWebContents.id;
  }
}
