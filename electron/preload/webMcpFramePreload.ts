import { ipcRenderer, webFrame } from "electron";

// Minimal WebMCP subframe preload: exposes zero IPC channels or Node APIs;
// synchronously installs `document.modelContext` / `navigator.modelContext` before frame scripts run.
try {
  const url = typeof location !== "undefined" ? location.href : "";
  if (url && !url.startsWith("browzzer://")) {
    const webMcpScript = ipcRenderer.sendSync("browzzer:get-webmcp-script") as string;
    if (typeof webMcpScript === "string" && webMcpScript.length > 0) {
      void webFrame.executeJavaScript(webMcpScript, false).catch(() => {});
    }
  }
} catch {
  // Ignore if main handler is unavailable
}
