import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("__browzzerPopover", {
  sendAction(action: Record<string, unknown>) {
    ipcRenderer.send("browzzer:popover-action", action);
  },
});
