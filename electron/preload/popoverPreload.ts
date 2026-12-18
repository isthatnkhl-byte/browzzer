import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("__vizzardPopover", {
  sendAction(action: Record<string, unknown>) {
    ipcRenderer.send("vizzard:popover-action", action);
  },
});
