import path from "node:path";
import { BrowserWindow, WebContentsView } from "electron";

const PIP_BAR_HEIGHT = 28;

export const DETECT_PLAYING_VIDEO_SCRIPT = `(() => {
  try {
    const vids = Array.from(document.querySelectorAll("video"));
    return vids.some((v) => !v.paused && !v.ended && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0);
  } catch {
    return false;
  }
})()`;

export function shouldAutoDockPip(opts: {
  nextTabId: string | null;
  autoPipTabId: string | null;
  currentPipTabId: string | null;
}): boolean {
  return Boolean(
    opts.nextTabId &&
      opts.autoPipTabId === opts.nextTabId &&
      opts.currentPipTabId === opts.nextTabId,
  );
}

export function canTriggerAutoPip(opts: {
  enabled: boolean;
  prevTabId: string | null;
  nextTabId: string | null;
  isInternal: boolean;
  isHibernated: boolean;
  isVisibleInStage: boolean;
  isDismissed: boolean;
  currentPipTabId: string | null;
}): boolean {
  if (!opts.enabled || !opts.prevTabId || opts.prevTabId === opts.nextTabId) return false;
  if (opts.isInternal || opts.isHibernated || opts.isVisibleInStage || opts.isDismissed) {
    return false;
  }
  return !opts.currentPipTabId;
}

const PIP_CHROME_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: #101116;
    color: #f4f4f6;
    font-family: "Inter", "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif;
    user-select: none;
  }
  .bar {
    height: 28px;
    width: 100%;
    background: #15161f;
    border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 8px 0 10px;
    gap: 8px;
    -webkit-app-region: drag;
  }
  .title {
    font-size: 11px;
    font-weight: 600;
    color: rgba(244, 244, 246, 0.86);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    flex: 1;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 4px;
    -webkit-app-region: no-drag;
  }
  .btn {
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.06);
    color: #f4f4f6;
    border-radius: 6px;
    padding: 2px 8px;
    font-size: 10.5px;
    font-weight: 500;
    cursor: pointer;
  }
  .btn:hover { background: rgba(139, 92, 246, 0.25); border-color: rgba(139, 92, 246, 0.6); }
</style>
</head>
<body>
  <div class="bar">
    <span id="titleEl" class="title">Picture-in-Picture</span>
    <div class="actions">
      <button id="returnBtn" class="btn">Return to Tab</button>
    </div>
  </div>
  <script>
    document.getElementById("returnBtn").addEventListener("click", function() {
      if (window.__browzzerPopover) {
        window.__browzzerPopover.sendAction({ scope: "pip", type: "return" });
      }
    });
    window.__setPipTitle = function(t) {
      document.getElementById("titleEl").textContent = t || "Picture-in-Picture";
    };
  </script>
</body>
</html>`;

export class PipWindowController {
  private readonly mainWindow: BrowserWindow;
  private readonly preloadPath: string;
  private readonly onReturnRequested: (tabId: string) => void;
  private pipWin: BrowserWindow | null = null;
  private barView: WebContentsView | null = null;
  private activeTabId: string | null = null;
  private activeTabView: WebContentsView | null = null;

  constructor(opts: {
    mainWindow: BrowserWindow;
    preloadPath: string;
    onReturnRequested: (tabId: string) => void;
  }) {
    this.mainWindow = opts.mainWindow;
    this.preloadPath = opts.preloadPath;
    this.onReturnRequested = opts.onReturnRequested;
  }

  get currentTabId(): string | null {
    return this.activeTabId;
  }

  get barWebContentsId(): number | null {
    if (!this.barView) return null;
    try {
      return this.barView.webContents.isDestroyed() ? null : this.barView.webContents.id;
    } catch {
      return null;
    }
  }

  open(tabId: string, tabView: WebContentsView, title: string): void {
    if (this.activeTabId && this.activeTabId !== tabId) {
      this.onReturnRequested(this.activeTabId);
    }
    if (this.mainWindow.isDestroyed()) return;

    this.activeTabId = tabId;
    this.activeTabView = tabView;

    if (!this.pipWin || this.pipWin.isDestroyed()) {
      const pipWin = new BrowserWindow({
        width: 440,
        height: 276,
        minWidth: 300,
        minHeight: 196,
        frame: false,
        alwaysOnTop: true,
        resizable: true,
        skipTaskbar: false,
        icon: path.join(__dirname, "../../../assets/browzzer.ico"),
        backgroundColor: "#101116",
        title: "Browzzer Picture-in-Picture",
      });
      pipWin.setAlwaysOnTop(true, "floating");
      this.pipWin = pipWin;

      const barView = new WebContentsView({
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          preload: this.preloadPath,
        },
      });
      this.barView = barView;
      pipWin.contentView.addChildView(barView);
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(PIP_CHROME_HTML)}`;
      barView.webContents.once("did-finish-load", () => {
        if (!barView.webContents.isDestroyed()) {
          void barView.webContents
            .executeJavaScript(`window.__setPipTitle(${JSON.stringify(title)});`, true)
            .catch(() => {});
        }
      });
      void barView.webContents.loadURL(dataUrl).catch(() => {});

      const syncBounds = () => {
        if (!this.pipWin || this.pipWin.isDestroyed()) return;
        const { width, height } = this.pipWin.getContentBounds();
        this.barView?.setBounds({ x: 0, y: 0, width, height: PIP_BAR_HEIGHT });
        if (this.activeTabView) {
          this.activeTabView.setBounds({
            x: 0,
            y: PIP_BAR_HEIGHT,
            width: Math.max(100, width),
            height: Math.max(100, height - PIP_BAR_HEIGHT),
          });
          this.activeTabView.setVisible(true);
        }
      };

      pipWin.on("resize", syncBounds);
      pipWin.on("closed", () => {
        const prevId = this.activeTabId;
        this.pipWin = null;
        this.barView = null;
        if (prevId) {
          this.onReturnRequested(prevId);
        }
      });
    }

    try {
      this.mainWindow.contentView.removeChildView(tabView);
    } catch {
      // Ignore if not currently attached
    }

    if (this.pipWin && !this.pipWin.isDestroyed()) {
      this.pipWin.contentView.addChildView(tabView);
      const { width, height } = this.pipWin.getContentBounds();
      this.barView?.setBounds({ x: 0, y: 0, width, height: PIP_BAR_HEIGHT });
      tabView.setBounds({
        x: 0,
        y: PIP_BAR_HEIGHT,
        width: Math.max(100, width),
        height: Math.max(100, height - PIP_BAR_HEIGHT),
      });
      tabView.setVisible(true);
      if (this.barView && !this.barView.webContents.isDestroyed()) {
        void this.barView.webContents
          .executeJavaScript(`window.__setPipTitle(${JSON.stringify(title)});`, true)
          .catch(() => {});
      }
      this.pipWin.show();
    }
  }

  closeAndDetach(): WebContentsView | null {
    const view = this.activeTabView;
    this.activeTabId = null;
    this.activeTabView = null;

    if (this.pipWin && !this.pipWin.isDestroyed()) {
      if (view) {
        try {
          this.pipWin.contentView.removeChildView(view);
        } catch {
          // Ignore
        }
      }
      const winToClose = this.pipWin;
      this.pipWin = null;
      this.barView = null;
      try {
        winToClose.destroy();
      } catch {
        // Ignore
      }
    }
    return view;
  }
}
