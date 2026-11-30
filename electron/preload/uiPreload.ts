import { contextBridge, ipcRenderer } from "electron";
import type {
  DendriteInvokeChannel,
  DendriteInvokeMap,
  IPCStateSnapshotMap,
  IPCStateTopic,
  PreloadBridgeAPI,
} from "../../shared/types";

const stateCallbacks = new Map<IPCStateTopic, Set<(state: unknown) => void>>();
let stateTransportAttached = false;

function ensureStateTransport() {
  if (stateTransportAttached) return;
  stateTransportAttached = true;
  ipcRenderer.on(
    "ipc:state",
    (_event, message: { topic?: IPCStateTopic; state?: unknown }) => {
      if (!message?.topic) return;
      const listeners = stateCallbacks.get(message.topic);
      if (!listeners) return;
      for (const cb of listeners) {
        try {
          cb(message.state);
        } catch (err) {
          console.error("[uiPreload] ipc:state listener failed:", err);
        }
      }
    },
  );
}

// Pinch/ctrl-wheel zoom suppression inside chrome shell layer
window.addEventListener(
  "wheel",
  (event: WheelEvent) => {
    if (event.ctrlKey) {
      event.preventDefault();
    }
  },
  { capture: true, passive: false },
);

const api: PreloadBridgeAPI = {
  platform: process.platform,
  invoke<K extends DendriteInvokeChannel>(
    channel: K,
    payload: DendriteInvokeMap[K],
  ): Promise<unknown> {
    return ipcRenderer.invoke("dendrite-invoke", { channel, payload });
  },
  getStateSnapshot<T extends IPCStateTopic>(topic: T): Promise<IPCStateSnapshotMap[T]> {
    return ipcRenderer.invoke("ipc:state-snapshot", { topic });
  },
  subscribeState<T extends IPCStateTopic>(
    topic: T,
    callback: (state: IPCStateSnapshotMap[T]) => void,
  ): () => void {
    ensureStateTransport();
    let set = stateCallbacks.get(topic);
    if (!set) {
      set = new Set();
      stateCallbacks.set(topic, set);
      ipcRenderer.send("dendrite-event", { channel: "state:subscribe", topic });
    }
    const wrapped = callback as (state: unknown) => void;
    set.add(wrapped);
    return () => {
      const current = stateCallbacks.get(topic);
      if (!current) return;
      current.delete(wrapped);
      if (current.size === 0) {
        stateCallbacks.delete(topic);
        ipcRenderer.send("dendrite-event", { channel: "state:unsubscribe", topic });
      }
    };
  },
};

contextBridge.exposeInMainWorld("browzzerAPI", api);
