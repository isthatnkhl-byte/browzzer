import { BrowserWindow, WebContentsView } from "electron";
import type { LayoutViewportRect } from "../../../shared/types";

export interface TabHoverPreviewPayload {
  title: string;
  url: string;
  faviconUrl?: string;
  imageDataUrl?: string;
  statusBadge?: string;
  memoryLabel?: string;
  isInternal?: boolean;
  isHibernated?: boolean;
  isGroup?: boolean;
  groupSummary?: string[];
  theme: "dark" | "light";
  accentHex: string;
}

const PREVIEW_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    font-family: "Inter", "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif;
    -webkit-font-smoothing: antialiased;
    user-select: none;
  }
  .card {
    width: 100%;
    height: 100%;
    border-radius: 12px;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: #171820;
    color: #f4f4f6;
    border: 1px solid rgba(255, 255, 255, 0.13);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.48);
    opacity: 0;
    transform: translate3d(-4px, 0, 0);
    transition: opacity 110ms cubic-bezier(0.16, 1, 0.3, 1), transform 130ms cubic-bezier(0.16, 1, 0.3, 1);
  }
  .card.visible {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
  .card.light {
    background: #ffffff;
    color: #141417;
    border-color: rgba(0, 0, 0, 0.12);
    box-shadow: 0 12px 28px rgba(15, 23, 42, 0.14);
  }
  .thumb-wrap {
    position: relative;
    width: 100%;
    flex: 1;
    min-height: 0;
    background: #101116;
    overflow: hidden;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .card.light .thumb-wrap {
    background: #f4f4f7;
    border-bottom-color: rgba(0, 0, 0, 0.08);
  }
  .thumb-wrap.hidden {
    display: none;
  }
  .thumb-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: top center;
    display: block;
  }
  .thumb-placeholder {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 14px;
    text-align: center;
  }
  .thumb-placeholder-icon {
    width: 34px;
    height: 34px;
    border-radius: 10px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.1);
  }
  .card.light .thumb-placeholder-icon {
    background: rgba(0, 0, 0, 0.04);
    border-color: rgba(0, 0, 0, 0.08);
  }
  .thumb-placeholder-icon img {
    width: 18px;
    height: 18px;
    object-fit: contain;
    border-radius: 4px;
  }
  .thumb-placeholder-label {
    font-size: 11px;
    font-weight: 500;
    color: rgba(255, 255, 255, 0.52);
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .card.light .thumb-placeholder-label {
    color: rgba(20, 20, 23, 0.56);
  }
  .group-list {
    width: 100%;
    height: 100%;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 5px;
  }
  .group-row {
    font-size: 11px;
    color: rgba(255, 255, 255, 0.78);
    padding: 4px 8px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.05);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .card.light .group-row {
    color: rgba(20, 20, 23, 0.8);
    background: rgba(0, 0, 0, 0.045);
  }
  .meta {
    padding: 9px 11px;
    display: flex;
    flex-direction: column;
    gap: 3px;
    flex-shrink: 0;
  }
  .meta-top {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  .favicon {
    width: 14px;
    height: 14px;
    border-radius: 3px;
    object-fit: contain;
    flex-shrink: 0;
  }
  .favicon-fallback {
    width: 14px;
    height: 14px;
    border-radius: 4px;
    flex-shrink: 0;
    border: 1.5px solid currentColor;
    opacity: 0.45;
  }
  .title {
    flex: 1;
    min-width: 0;
    font-size: 12px;
    font-weight: 600;
    line-height: 1.25;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .badge {
    font-size: 9.5px;
    font-weight: 600;
    padding: 1.5px 6px;
    border-radius: 999px;
    flex-shrink: 0;
    letter-spacing: 0.02em;
  }
  .url {
    font-size: 10.5px;
    color: #9ca3af;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    padding-left: 21px;
  }
  .card.light .url {
    color: #6b7280;
  }
</style>
</head>
<body>
  <div id="card" class="card">
    <div id="thumbWrap" class="thumb-wrap">
      <img id="thumbImg" class="thumb-img" alt="" style="display:none" />
      <div id="thumbPlaceholder" class="thumb-placeholder" style="display:none">
        <div class="thumb-placeholder-icon" id="phIcon"></div>
        <div class="thumb-placeholder-label" id="phLabel"></div>
      </div>
      <div id="groupList" class="group-list" style="display:none"></div>
    </div>
    <div class="meta">
      <div class="meta-top">
        <img id="faviconImg" class="favicon" alt="" style="display:none" />
        <span id="faviconFallback" class="favicon-fallback"></span>
        <span id="titleEl" class="title"></span>
        <span id="badgeEl" class="badge" style="display:none"></span>
      </div>
      <div id="urlEl" class="url"></div>
    </div>
  </div>
  <script>
    window.__setPreview = function(data) {
      var card = document.getElementById("card");
      var thumbWrap = document.getElementById("thumbWrap");
      var thumbImg = document.getElementById("thumbImg");
      var thumbPh = document.getElementById("thumbPlaceholder");
      var phIcon = document.getElementById("phIcon");
      var phLabel = document.getElementById("phLabel");
      var groupList = document.getElementById("groupList");
      var favImg = document.getElementById("faviconImg");
      var favFb = document.getElementById("faviconFallback");
      var titleEl = document.getElementById("titleEl");
      var badgeEl = document.getElementById("badgeEl");
      var urlEl = document.getElementById("urlEl");

      if (!data) {
        card.classList.remove("visible");
        return;
      }

      card.classList.toggle("light", data.theme === "light");
      titleEl.textContent = data.title || "Untitled";
      urlEl.textContent = data.memoryLabel ? (data.url ? data.url + "  •  " + data.memoryLabel : data.memoryLabel) : (data.url || "");

      if (data.statusBadge) {
        badgeEl.textContent = data.statusBadge;
        badgeEl.style.display = "inline-block";
        badgeEl.style.color = data.accentHex || "#8b5cf6";
        badgeEl.style.background = (data.accentHex || "#8b5cf6") + "24";
      } else {
        badgeEl.style.display = "none";
      }

      var hasFav = typeof data.faviconUrl === "string" && (data.faviconUrl.startsWith("data:") || data.faviconUrl.startsWith("http://") || data.faviconUrl.startsWith("https://"));
      if (hasFav) {
        favImg.src = data.faviconUrl;
        favImg.style.display = "block";
        favFb.style.display = "none";
      } else {
        favImg.style.display = "none";
        favFb.style.display = "inline-block";
      }

      if (data.imageDataUrl && data.imageDataUrl.startsWith("data:image/")) {
        thumbWrap.classList.remove("hidden");
        thumbImg.src = data.imageDataUrl;
        thumbImg.style.display = "block";
        thumbPh.style.display = "none";
        groupList.style.display = "none";
      } else if (data.isGroup && Array.isArray(data.groupSummary) && data.groupSummary.length > 0) {
        thumbWrap.classList.remove("hidden");
        thumbImg.style.display = "none";
        thumbPh.style.display = "none";
        groupList.style.display = "flex";
        groupList.textContent = "";
        for (var i = 0; i < data.groupSummary.length; i++) {
          var row = document.createElement("div");
          row.className = "group-row";
          row.textContent = data.groupSummary[i];
          groupList.appendChild(row);
        }
      } else {
        thumbWrap.classList.remove("hidden");
        thumbImg.style.display = "none";
        groupList.style.display = "none";
        thumbPh.style.display = "flex";
        phIcon.textContent = "";
        if (hasFav) {
          var img = document.createElement("img");
          img.src = data.faviconUrl;
          img.alt = "";
          phIcon.appendChild(img);
        } else {
          var dot = document.createElement("span");
          dot.style.width = "10px";
          dot.style.height = "10px";
          dot.style.borderRadius = "999px";
          dot.style.background = data.accentHex || "#8b5cf6";
          phIcon.appendChild(dot);
        }
        phLabel.textContent = data.isHibernated
          ? "Sleeping tab"
          : data.isInternal
            ? "Browzzer page"
            : "Preview available once viewed";
      }

      requestAnimationFrame(function() {
        card.classList.add("visible");
      });
    };
  </script>
</body>
</html>`;

export class TabHoverPreviewController {
  private readonly window: BrowserWindow;
  private view: WebContentsView | null = null;
  private readyPromise: Promise<void> | null = null;
  private isLoaded = false;
  private isVisible = false;
  private requestSeq = 0;
  private lastBoundsKey = "";

  constructor(window: BrowserWindow) {
    this.window = window;
  }

  private ensureView(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    if (this.window.isDestroyed()) return Promise.resolve();

    const view = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    if (typeof view.setBackgroundColor === "function") {
      view.setBackgroundColor("#00000000");
    }
    if (typeof view.setBorderRadius === "function") {
      view.setBorderRadius(12);
    }
    view.setVisible(false);
    this.view = view;
    this.window.contentView.addChildView(view);

    this.readyPromise = new Promise<void>((resolve) => {
      const finish = () => {
        this.isLoaded = true;
        resolve();
      };
      view.webContents.once("did-finish-load", finish);
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(PREVIEW_HTML)}`;
      void view.webContents.loadURL(dataUrl).catch(finish);
    });

    return this.readyPromise;
  }

  warmUp(): void {
    if (this.window.isDestroyed()) return;
    void this.ensureView();
  }

  beginRequest(): number {
    this.requestSeq += 1;
    return this.requestSeq;
  }

  isRequestCurrent(seq: number): boolean {
    return seq === this.requestSeq;
  }

  async show(
    seq: number,
    anchorRect: LayoutViewportRect,
    payload: TabHoverPreviewPayload,
    placement: "right" | "bottom" = "right",
  ): Promise<void> {
    if (this.window.isDestroyed() || seq !== this.requestSeq) return;
    await this.ensureView();
    if (this.window.isDestroyed() || seq !== this.requestSeq || !this.view) return;

    const { width: winW, height: winH } = this.window.getContentBounds();
    const cardW = 264;
    const cardH = payload.imageDataUrl || payload.isGroup ? 196 : 162;

    const rawX =
      placement === "bottom"
        ? Math.round(anchorRect.x)
        : Math.round(anchorRect.x + anchorRect.width + 10);
    const x = Math.max(8, Math.min(rawX, Math.max(8, winW - cardW - 12)));
    const rawY =
      placement === "bottom"
        ? Math.round(anchorRect.y + anchorRect.height + 8)
        : Math.round(anchorRect.y + anchorRect.height / 2 - cardH / 2);
    const y = Math.max(8, Math.min(rawY, Math.max(8, winH - cardH - 12)));

    const boundsKey = `${x},${y},${cardW},${cardH}`;
    try {
      this.window.contentView.addChildView(this.view);
      if (boundsKey !== this.lastBoundsKey) {
        this.view.setBounds({ x, y, width: cardW, height: cardH });
        this.lastBoundsKey = boundsKey;
      }
      if (this.isLoaded && !this.view.webContents.isDestroyed()) {
        await this.view.webContents.executeJavaScript(
          `window.__setPreview(${JSON.stringify(payload)});`,
          true,
        );
      }
      if (seq !== this.requestSeq || this.window.isDestroyed() || !this.view) return;
      if (!this.isVisible) {
        this.view.setVisible(true);
        this.isVisible = true;
      }
    } catch {
      // Ignore transient errors if window closed during hover
    }
  }

  hide(): void {
    this.requestSeq += 1;
    if (!this.view || !this.isVisible) return;
    this.isVisible = false;
    try {
      this.view.setVisible(false);
      if (this.isLoaded && !this.view.webContents.isDestroyed()) {
        void this.view.webContents.executeJavaScript("window.__setPreview(null);", true).catch(() => {});
      }
    } catch {
      // Ignore if view/window already destroyed
    }
  }

  destroy(): void {
    this.requestSeq += 1;
    this.isVisible = false;
    const view = this.view;
    this.view = null;
    this.readyPromise = null;
    if (!view) return;
    try {
      if (!this.window.isDestroyed()) {
        this.window.contentView.removeChildView(view);
      }
      if (!view.webContents.isDestroyed()) {
        view.webContents.close();
      }
    } catch {
      // Ignore
    }
  }
}
