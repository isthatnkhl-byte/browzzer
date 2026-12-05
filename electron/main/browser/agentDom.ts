import type { WebContents } from "electron";
import type { AgentCursorState } from "../../../shared/types";
import type { TabOperationsGuard } from "../core/tabOperations";

export interface IndexedElement {
  elementId: string;
  tag: string;
  role?: string;
  name?: string;
  placeholder?: string;
  href?: string;
  type?: string;
  isSensitive?: boolean;
  isContentEditable?: boolean;
  disabled?: boolean;
  checked?: boolean;
  valuePreview?: string;
  scroll?: { x: number; y: number; maxX: number; maxY: number };
  bounds: { x: number; y: number; width: number; height: number };
}

export interface PageReadResult {
  url: string;
  title: string;
  summaryLines: string[];
  elements: IndexedElement[];
  textSnippet: string;
  focusedElement: Record<string, unknown> | null;
  viewport: { width: number; height: number; deviceScaleFactor: number };
  screenshotBase64?: string;
}

export interface AgentDomHost {
  id: string;
  webContents: WebContents;
  agentOperations: TabOperationsGuard;
  isControlActiveForAgent(): boolean;
  setAgentCursor(cursor: AgentCursorState | null): void;
  getViewportBounds(): { width: number; height: number };
}

const INDEXER_SCRIPT = `(() => {
  const roots = [document];
  for (let i = 0; i < roots.length; i++) {
    const r = roots[i];
    if (!r || !r.querySelectorAll) continue;
    for (const el of r.querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
  }
  window.__bwzElementMap = window.__bwzElementMap || new Map();
  let nextSeq = window.__bwzNextSeq || 1;
  const assignId = (el) => {
    let existing = el.getAttribute('bwz-id');
    if (!existing) {
      existing = 'bwz-' + (nextSeq++);
      el.setAttribute('bwz-id', existing);
    }
    window.__bwzElementMap.set(existing, el);
    return existing;
  };
  const clip = (txt, max = 90) => {
    const flat = String(txt || '').replace(/\\s+/g, ' ').trim();
    return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
  };
  const isSensitiveInput = (el) => {
    const t = (el.getAttribute('type') || '').toLowerCase();
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    return t === 'password' || ac.includes('one-time-code') || ac.includes('cc-');
  };
  const interactiveSelector = [
    'a[href]', 'button', 'input', 'textarea', 'select', 'summary',
    '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]',
    '[role="checkbox"]', '[role="radio"]', '[role="switch"]', '[role="combobox"]',
    '[contenteditable="true"]', '[tabindex]'
  ].join(',');

  const seen = new Set();
  const elements = [];
  for (const root of roots) {
    for (const el of root.querySelectorAll(interactiveSelector)) {
      if (seen.has(el)) continue;
      seen.add(el);
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none') continue;
      const tag = el.tagName.toLowerCase();
      if (tag === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') continue;
      const elementId = assignId(el);
      const sensitive = isSensitiveInput(el);
      const role = el.getAttribute('role') || undefined;
      const rawName = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || (tag === 'input' || tag === 'textarea' ? el.getAttribute('placeholder') : '') || el.innerText || el.textContent || '';
      const val = (tag === 'input' || tag === 'textarea' || tag === 'select') && !sensitive ? (el.value ?? '') : '';
      const scrollable = (el.scrollHeight - el.clientHeight > 8) || (el.scrollWidth - el.clientWidth > 8);
      elements.push({
        elementId,
        tag,
        role,
        name: clip(rawName) || undefined,
        placeholder: clip(el.getAttribute('placeholder') || '') || undefined,
        href: tag === 'a' ? (el.getAttribute('href') || undefined) : undefined,
        type: el.getAttribute('type') || undefined,
        isSensitive: sensitive || undefined,
        isContentEditable: el.isContentEditable || undefined,
        disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true' || undefined,
        checked: typeof el.checked === 'boolean' ? el.checked : undefined,
        valuePreview: sensitive ? (el.value ? '[REDACTED]' : undefined) : (val ? clip(val, 60) : undefined),
        scroll: scrollable ? {
          x: Math.round(el.scrollLeft),
          y: Math.round(el.scrollTop),
          maxX: Math.max(0, Math.round(el.scrollWidth - el.clientWidth)),
          maxY: Math.max(0, Math.round(el.scrollHeight - el.clientHeight)),
        } : undefined,
        bounds: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        }
      });
      if (elements.length >= 260) break;
    }
    if (elements.length >= 260) break;
  }
  window.__bwzNextSeq = nextSeq;

  let focused = null;
  const ae = document.activeElement;
  if (ae && ae !== document.body && ae !== document.documentElement) {
    const sens = isSensitiveInput(ae);
    focused = {
      tag: ae.tagName.toLowerCase(),
      elementId: ae.getAttribute('bwz-id') || undefined,
      role: ae.getAttribute('role') || undefined,
      label: clip(ae.getAttribute('aria-label') || ae.getAttribute('placeholder') || ae.textContent || ''),
      sensitive: sens || undefined
    };
  }

  const bodyText = clip(document.body ? document.body.innerText : '', 6000);
  return {
    elements,
    focused,
    bodyText,
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      deviceScaleFactor: window.devicePixelRatio || 1
    }
  };
})()`;

const FIND_BY_BWZ_ID_HELPER = `
function resolveBwzElement(targetId) {
  const roots = [document];
  for (let i = 0; i < roots.length; i++) {
    const r = roots[i];
    if (!r || !r.querySelectorAll) continue;
    const hit = r.querySelector('[bwz-id="' + targetId.replace(/"/g, '\\\\"') + '"]');
    if (hit) return hit;
    for (const el of r.querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
  }
  return null;
}
`;

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Execution stopped", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Execution stopped", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Browzzer `AgentDOM` + `BrowzzerBridge`:
 * Combines safe isolated element indexing (`bwz-id` across Shadow DOM + frames),
 * click target occlusion checking (`guardElementClickTarget`), curved pointer motion,
 * smooth jittered mouseWheel scrolling, CDP 1.3 debugging, and upload interception.
 */
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class AgentDomService {
  private readonly host: AgentDomHost;
  private lastCursorPos: { x: number; y: number } | null = null;
  private fileChooserInterceptEnabled = false;

  constructor(host: AgentDomHost) {
    this.host = host;
  }

  private assertActive(signal?: AbortSignal): void {
    if (signal?.aborted || !this.host.isControlActiveForAgent()) {
      throw new DOMException("Execution stopped by control change or abort.", "AbortError");
    }
    if (this.host.webContents.isDestroyed()) {
      throw new DOMException("Tab WebContents is destroyed.", "AbortError");
    }
  }

  async captureScreenshotWithHiddenFallback(signal?: AbortSignal): Promise<{
    base64: string;
    width: number;
    height: number;
  } | null> {
    this.assertActive(signal);
    const wc = this.host.webContents;
    if (wc.isDestroyed()) return null;

    // Try fast Electron capturePage first; if empty/0x0 (hidden view), use CDP prepareHiddenCapture pattern
    try {
      const img = await withTimeout(wc.capturePage(), 2500, "capturePage");
      const size = img.getSize();
      if (size.width > 0 && size.height > 0) {
        return {
          base64: img.toJPEG(82).toString("base64"),
          width: size.width,
          height: size.height,
        };
      }
    } catch {
      // Fall back to CDP helper
    }

    let attachedHere = false;
    try {
      if (!wc.debugger.isAttached()) {
        wc.debugger.attach("1.3");
        attachedHere = true;
      }
      const metrics = (await withTimeout(
        wc.debugger.sendCommand("Page.getLayoutMetrics"),
        2500,
        "Page.getLayoutMetrics",
      )) as {
        cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
      };
      const vp = metrics?.cssLayoutViewport;
      const needsOverride = !vp || !vp.clientWidth || !vp.clientHeight;
      if (needsOverride) {
        const bounds = this.host.getViewportBounds();
        await withTimeout(
          wc.debugger.sendCommand("Emulation.setDeviceMetricsOverride", {
            width: bounds.width || 1280,
            height: bounds.height || 800,
            deviceScaleFactor: 1,
            mobile: false,
          }),
          2000,
          "Emulation.setDeviceMetricsOverride",
        );
        await withTimeout(
          wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true }),
          2000,
          "Emulation.setFocusEmulationEnabled",
        );
      }
      const shot = (await withTimeout(
        wc.debugger.sendCommand("Page.captureScreenshot", {
          format: "jpeg",
          quality: 80,
        }),
        4000,
        "Page.captureScreenshot",
      )) as { data?: string };
      if (!shot?.data) return null;
      const bounds = this.host.getViewportBounds();
      return {
        base64: shot.data,
        width: vp?.clientWidth || bounds.width || 1280,
        height: vp?.clientHeight || bounds.height || 800,
      };
    } catch {
      return null;
    } finally {
      if (attachedHere && !wc.isDestroyed() && wc.debugger.isAttached()) {
        try {
          wc.debugger.detach();
        } catch {
          // Ignore detach failure on closed tab
        }
      }
    }
  }

  async readPage(includeScreenshot = true, signal?: AbortSignal): Promise<PageReadResult> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(signal);
      const wc = this.host.webContents;
      const payload = (await withTimeout(
        wc.executeJavaScript(INDEXER_SCRIPT, true),
        10_000,
        "readPage.mainFrame",
      )) as {
        elements: IndexedElement[];
        focused: Record<string, unknown> | null;
        bodyText: string;
        viewport: { width: number; height: number; deviceScaleFactor: number };
      };

      // Also attempt cross-frame element indexing if child frames exist (OOPIF support)
      for (const frame of wc.mainFrame.framesInSubtree) {
        if (frame === wc.mainFrame || frame.detached || frame.isDestroyed()) continue;
        try {
          const frameData = (await withTimeout(
            frame.executeJavaScript(INDEXER_SCRIPT, true),
            1500,
            "readPage.childFrame",
          )) as {
            elements: IndexedElement[];
          };
          if (Array.isArray(frameData?.elements)) {
            for (const el of frameData.elements) {
              payload.elements.push({ ...el, elementId: `f${frame.frameTreeNodeId}:${el.elementId}` });
            }
          }
        } catch {
          // Restricted or navigating child frame
        }
      }

      this.assertActive(signal);
      const summaryLines = payload.elements.map((el) => {
        const parts = [`[${el.elementId}] <${el.tag}>`];
        if (el.role) parts.push(`role=${el.role}`);
        if (el.name) parts.push(`"${el.name}"`);
        if (el.valuePreview) parts.push(`val="${el.valuePreview}"`);
        if (el.checked !== undefined) parts.push(`checked=${el.checked}`);
        if (el.disabled) parts.push(`disabled`);
        if (el.scroll) {
          parts.push(`[scroll: y ${el.scroll.y}/${el.scroll.maxY}px, x ${el.scroll.x}/${el.scroll.maxX}px]`);
        }
        return parts.join(" ");
      });

      const shot = includeScreenshot ? await this.captureScreenshotWithHiddenFallback(signal) : null;
      return {
        url: wc.getURL(),
        title: wc.getTitle(),
        summaryLines,
        elements: payload.elements,
        textSnippet: payload.bodyText,
        focusedElement: payload.focused,
        viewport: payload.viewport,
        screenshotBase64: shot?.base64,
      };
    });
  }

  async findByText(
    query: string,
    opts: { ignoreCase?: boolean; limit?: number; regexp?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<{ matches: Array<{ index: number; line: string; context: string }> }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(signal);
      const bodyText = (await this.host.webContents.executeJavaScript(
        `document.body ? document.body.innerText : ""`,
        true,
      )) as string;
      const lines = String(bodyText || "").split(/\r?\n/);
      const flags = opts.ignoreCase !== false ? "i" : "";
      const re = opts.regexp
        ? new RegExp(query, flags)
        : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
      const limit = Math.min(50, Math.max(1, opts.limit ?? 15));
      const matches: Array<{ index: number; line: string; context: string }> = [];
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          const ctx = lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 2)).join(" | ");
          matches.push({ index: i + 1, line: lines[i].trim(), context: ctx.trim() });
          if (matches.length >= limit) break;
        }
      }
      return { matches };
    });
  }

  async animateCursorTo(
    x: number,
    y: number,
    label: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const start = this.lastCursorPos ?? { x: Math.max(40, x - 90), y: Math.max(40, y - 60) };
    const steps = 8;
    for (let i = 1; i <= steps; i++) {
      this.assertActive(signal);
      const t = i / steps;
      // Cubic ease-out with subtle arc
      const ease = 1 - Math.pow(1 - t, 3);
      const cx = Math.round(start.x + (x - start.x) * ease);
      const cy = Math.round(start.y + (y - start.y) * ease - Math.sin(t * Math.PI) * 8);
      this.host.setAgentCursor({ x: cx, y: cy, label, visible: true });
      await sleepAbortable(14, signal);
    }
    this.lastCursorPos = { x: Math.round(x), y: Math.round(y) };
    this.host.setAgentCursor({ x: Math.round(x), y: Math.round(y), label, visible: true });
  }

  private resolveTargetFrameAndId(elementId: string): {
    frame: Electron.WebFrameMain;
    localId: string;
  } {
    const match = /^f(\d+):(.+)$/.exec(elementId);
    const wc = this.host.webContents;
    if (match) {
      const nodeId = Number(match[1]);
      const localId = match[2];
      const hit = wc.mainFrame.framesInSubtree.find((f) => f.frameTreeNodeId === nodeId);
      if (hit && !hit.detached && !hit.isDestroyed()) {
        return { frame: hit, localId };
      }
    }
    return { frame: wc.mainFrame, localId: elementId };
  }

  async clickElement(
    elementId: string,
    opts: { doubleClick?: boolean; rightClick?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      const { frame, localId } = this.resolveTargetFrameAndId(elementId);
      const located = (await frame.executeJavaScript(
        `(() => {
          ${FIND_BY_BWZ_ID_HELPER}
          const el = resolveBwzElement(${JSON.stringify(localId)});
          if (!el) return { found: false };
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          const rect = el.getBoundingClientRect();
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          const topEl = document.elementFromPoint(cx, cy);
          const isOnTop = !topEl || topEl === el || el.contains(topEl) || topEl.contains(el);
          const editable = el.getAttribute('contenteditable') === 'true' || el.isContentEditable;
          return {
            found: true,
            isOnTop,
            editable,
            bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
            x: cx,
            y: cy
          };
        })()`,
        true,
      )) as {
        found: boolean;
        isOnTop?: boolean;
        editable?: boolean;
        bounds?: { x: number; y: number; width: number; height: number };
        x?: number;
        y?: number;
      };

      if (!located?.found || located.x === undefined || located.y === undefined) {
        return { success: false, message: `Element ${elementId} not found.` };
      }

      const x = Math.round(located.x);
      const y = Math.round(located.y);
      await this.animateCursorTo(x, y, opts.rightClick ? "Right click" : "Click", opts.signal);
      this.host.setAgentCursor({ x, y, label: "Clicking", clicking: true, visible: true });

      try {
        if (!located.isOnTop || located.editable) {
          // Direct DOM click + focus fallback when occluded or contenteditable
          await frame.executeJavaScript(
            `(() => {
              ${FIND_BY_BWZ_ID_HELPER}
              const el = resolveBwzElement(${JSON.stringify(localId)});
              if (!el) return false;
              el.click();
              if (el.getAttribute('contenteditable') === 'true' || el.isContentEditable) el.focus();
              return true;
            })()`,
            true,
          );
        } else {
          await this.clickAtAbsoluteInternal(x, y, opts);
        }
      } finally {
        this.host.setAgentCursor({ x, y, label: "Click", clicking: false, visible: true });
      }
      return { success: true, message: `Clicked ${elementId} at (${x}, ${y})` };
    });
  }

  async clickAtAbsolute(
    x: number,
    y: number,
    opts: { doubleClick?: boolean; rightClick?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      await this.animateCursorTo(x, y, "Click", opts.signal);
      await this.clickAtAbsoluteInternal(x, y, opts);
      return { success: true, message: `Clicked (${Math.round(x)}, ${Math.round(y)})` };
    });
  }

  private async clickAtAbsoluteInternal(
    x: number,
    y: number,
    opts: { doubleClick?: boolean; rightClick?: boolean; signal?: AbortSignal },
  ): Promise<void> {
    const wc = this.host.webContents;
    const button = opts.rightClick ? "right" : "left";
    const clickCount = opts.doubleClick ? 2 : 1;
    wc.sendInputEvent({ type: "mouseMove", x: Math.round(x), y: Math.round(y) });
    wc.sendInputEvent({
      type: "mouseDown",
      x: Math.round(x),
      y: Math.round(y),
      button,
      clickCount,
    });
    await sleepAbortable(65 + Math.floor(Math.random() * 35), opts.signal);
    this.assertActive(opts.signal);
    wc.sendInputEvent({
      type: "mouseUp",
      x: Math.round(x),
      y: Math.round(y),
      button,
      clickCount,
    });
  }

  async hoverElement(
    target: { elementId?: string; x?: number; y?: number },
    signal?: AbortSignal,
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(signal);
      let x = target.x;
      let y = target.y;
      if (target.elementId) {
        const { frame, localId } = this.resolveTargetFrameAndId(target.elementId);
        const pt = (await frame.executeJavaScript(
          `(() => {
            ${FIND_BY_BWZ_ID_HELPER}
            const el = resolveBwzElement(${JSON.stringify(localId)});
            if (!el) return null;
            el.scrollIntoView({ block: 'center', behavior: 'instant' });
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`,
          true,
        )) as { x: number; y: number } | null;
        if (!pt) return { success: false, message: `Element ${target.elementId} not found.` };
        x = pt.x;
        y = pt.y;
      }
      if (x === undefined || y === undefined) {
        return { success: false, message: "Hover requires elementId or x/y coordinates." };
      }
      await this.animateCursorTo(x, y, "Hover", signal);
      this.host.webContents.sendInputEvent({ type: "mouseMove", x, y });
      return { success: true, message: `Hovered at (${x}, ${y})` };
    });
  }

  async typeText(
    text: string,
    opts: { elementId?: string; replace?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      const wc = this.host.webContents;
      if (opts.elementId) {
        const { frame, localId } = this.resolveTargetFrameAndId(opts.elementId);
        const ok = (await frame.executeJavaScript(
          `(() => {
            ${FIND_BY_BWZ_ID_HELPER}
            const el = resolveBwzElement(${JSON.stringify(localId)});
            if (!el) return false;
            el.scrollIntoView({ block: 'center', behavior: 'instant' });
            el.focus();
            if (${Boolean(opts.replace)}) {
              if ('value' in el) el.value = '';
              else if (el.isContentEditable) el.textContent = '';
            }
            return true;
          })()`,
          true,
        )) as boolean;
        if (!ok) return { success: false, message: `Input ${opts.elementId} not found.` };
      } else if (opts.replace) {
        wc.sendInputEvent({ type: "keyDown", keyCode: "A", modifiers: [process.platform === "darwin" ? "meta" : "control"] });
        wc.sendInputEvent({ type: "keyUp", keyCode: "A", modifiers: [process.platform === "darwin" ? "meta" : "control"] });
        wc.sendInputEvent({ type: "keyDown", keyCode: "Backspace" });
        wc.sendInputEvent({ type: "keyUp", keyCode: "Backspace" });
      }
      this.assertActive(opts.signal);
      await wc.insertText(text);
      return {
        success: true,
        message: opts.elementId ? `Typed ${text.length} chars into ${opts.elementId}` : `Typed ${text.length} chars`,
      };
    });
  }

  async selectOption(
    elementId: string,
    option: string | number,
    signal?: AbortSignal,
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(signal);
      const { frame, localId } = this.resolveTargetFrameAndId(elementId);
      const res = (await frame.executeJavaScript(
        `(() => {
          ${FIND_BY_BWZ_ID_HELPER}
          const el = resolveBwzElement(${JSON.stringify(localId)});
          if (!el || el.tagName.toLowerCase() !== 'select') return { ok: false, error: 'Not a select element' };
          const opts = Array.from(el.options);
          const wanted = ${JSON.stringify(option)};
          let idx = -1;
          if (typeof wanted === 'number') idx = wanted;
          else idx = opts.findIndex(o => o.value === wanted || o.text.trim() === wanted);
          if (idx < 0 || idx >= opts.length) return { ok: false, error: 'Option not found' };
          el.selectedIndex = idx;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true, selected: opts[idx].text };
        })()`,
        true,
      )) as { ok: boolean; error?: string; selected?: string };
      return res.ok
        ? { success: true, message: `Selected "${res.selected}" on ${elementId}` }
        : { success: false, message: res.error || "Select failed" };
    });
  }

  /**
   * Smooth multi-step jittered wheel scrolling that aborts immediately if takeover starts or a frame navigation fires.
   */
  async scrollSmooth(
    deltaY: number,
    opts: { elementId?: string; x?: number; y?: number; signal?: AbortSignal } = {},
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      if (opts.elementId) {
        const { frame, localId } = this.resolveTargetFrameAndId(opts.elementId);
        await frame.executeJavaScript(
          `(() => {
            ${FIND_BY_BWZ_ID_HELPER}
            const el = resolveBwzElement(${JSON.stringify(localId)});
            if (!el) return;
            el.scrollBy({ top: ${Math.round(deltaY)}, behavior: 'smooth' });
          })()`,
          true,
        );
        return { success: true, message: `Scrolled container ${opts.elementId} by ${Math.round(deltaY)}px` };
      }

      const bounds = this.host.getViewportBounds();
      const targetX = opts.x ?? Math.round(bounds.width * 0.5);
      const targetY = opts.y ?? Math.round(bounds.height * 0.5);
      await this.animateCursorTo(targetX, targetY, "Scroll", opts.signal);

      const wc = this.host.webContents;
      const steps = Math.min(12, Math.max(3, Math.ceil(Math.abs(deltaY) / 140)));
      let remaining = Math.round(deltaY);
      for (let i = 0; i < steps && remaining !== 0; i++) {
        this.assertActive(opts.signal);
        const chunk = i === steps - 1 ? remaining : Math.round(remaining / (steps - i));
        remaining -= chunk;
        wc.sendInputEvent({
          type: "mouseWheel",
          x: targetX,
          y: targetY,
          deltaX: 0,
          deltaY: -chunk,
          hasPreciseScrollingDeltas: true,
          canScroll: true,
        });
        await sleepAbortable(18 + Math.floor(Math.random() * 14), opts.signal);
      }
      return { success: true, message: `Scrolled viewport by ${Math.round(deltaY)}px` };
    });
  }

  async enableFileChooserInterception(): Promise<void> {
    if (this.fileChooserInterceptEnabled) return;
    const wc = this.host.webContents;
    if (wc.isDestroyed()) return;
    if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
    await wc.debugger.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true });
    this.fileChooserInterceptEnabled = true;
  }

  async disableFileChooserInterception(): Promise<void> {
    if (!this.fileChooserInterceptEnabled) return;
    this.fileChooserInterceptEnabled = false;
    const wc = this.host.webContents;
    if (!wc.isDestroyed() && wc.debugger.isAttached()) {
      await wc.debugger.sendCommand("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
    }
  }
}
