import crypto from "node:crypto";
import type { WebContents } from "electron";
import type { BrowserHandoffInput } from "../../../shared/browserHandoff";
import type { AgentCursorState } from "../../../shared/types";
import type { TabOperationsGuard } from "../core/tabOperations";
import {
  BrowserScriptWritesError,
} from "../agent/browserRun";
import {
  waitForPageCondition,
  type TabWaitOptions,
  type TabWaitResult,
} from "../agent/browserWatch";
import {
  createPageDiffer,
  type PageDifferFormatResult,
} from "./pageDiff";
import {
  ACTION_SNAPSHOT_MAX_CHARS,
  BrowserTargetChangedError,
  CdpSessionController,
  SNAPSHOT_MAX_CHARS,
  clipBrowserOutput,
  redactBrowserText,
  redactBrowserUrl,
  type CdpAXNode,
  type CdpAccessibilityTreeBundle,
  type CdpDebuggerLike,
} from "./cdpSession";

export {
  ACTION_SNAPSHOT_MAX_CHARS,
  BrowserTargetChangedError,
  SNAPSHOT_MAX_CHARS,
  clipBrowserOutput,
  redactBrowserText,
  redactBrowserUrl,
};

export class BrowserLockedError extends Error {
  readonly statusCode = 423;
  constructor(message = "Browser observations are paused while a private document is active.") {
    super(message);
    this.name = "BrowserLockedError";
  }
}

export interface HandoffTypedLogin {
  origin: string;
  username: string;
  password: string;
}

export interface IndexedElement {
  elementId: string;
  refVersion?: number;
  tag: string;
  role?: string;
  name?: string;
  placeholder?: string;
  href?: string;
  type?: string;
  isSensitive?: boolean;
  isContentEditable?: boolean;
  disabled?: boolean;
  checked?: boolean | "mixed";
  expanded?: boolean;
  focused?: boolean;
  selected?: boolean;
  valuePreview?: string;
  scroll?: { x: number; y: number; maxX: number; maxY: number };
  bounds: { x: number; y: number; width: number; height: number };
}

export interface SemanticRefEntry {
  ref: string;
  version: number;
  backendNodeId?: number;
  sessionId?: string;
  frameId: string;
  loaderId: string;
  role: string;
  name: string;
  value?: string;
  checked?: boolean | "mixed";
  disabled?: boolean;
  expanded?: boolean;
  focused?: boolean;
  selected?: boolean;
  isSensitive?: boolean;
  controlBox?: { x: number; y: number; width: number; height: number };
  fallbackKey?: string;
}

export interface PageReadResult {
  url: string;
  title: string;
  loaderId?: string;
  summaryLines: string[];
  formattedSnapshot?: string;
  diffResult?: PageDifferFormatResult;
  truncated?: boolean;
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

const INTERACTIVE_AX_ROLES = new Set<string>([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "slider",
  "spinbutton",
  "treeitem",
  "listbox",
  "scrollbar",
]);

const SKIPPED_AX_ROLES = new Set<string>([
  "none",
  "generic",
  "StaticText",
  "InlineTextBox",
  "LineBreak",
  "RootWebArea",
  "Ignored",
]);

function getAxProperty(node: CdpAXNode, propName: string): unknown {
  const prop = node.properties?.find((p) => p.name === propName);
  return prop?.value?.value;
}

function isSensitiveAxNode(node: CdpAXNode, role: string, name: string): boolean {
  if (getAxProperty(node, "protected") === true) return true;
  if (role === "textbox" && /password|passcode|otp|cvv|card number|secret/i.test(name)) {
    return true;
  }
  return false;
}

/**
 * Pure extractor turning CDP `Accessibility.getFullAXTree` bundles (main + child frames)
 * into semantic refs (`@e1..@eN`) and concise formatted lines without touching DOM attributes.
 */
export function buildSemanticRefsFromAXTrees(
  bundles: CdpAccessibilityTreeBundle[],
  secrets: Iterable<string> = [],
): {
  refs: SemanticRefEntry[];
  summaryLines: string[];
  focusedIndex?: number;
} {
  const refs: SemanticRefEntry[] = [];
  const summaryLines: string[] = [];
  const seenKeys = new Set<string>();
  let seq = 0;
  let focusedIndex: number | undefined;

  for (const bundle of bundles) {
    for (const node of bundle.nodes) {
      if (node.ignored) continue;
      const role = String(node.role?.value ?? "").trim();
      if (!role || SKIPPED_AX_ROLES.has(role)) continue;

      const focusable = getAxProperty(node, "focusable") === true;
      if (!INTERACTIVE_AX_ROLES.has(role) && !focusable) continue;
      if (!node.backendDOMNodeId) continue;

      const dedupeKey = `${bundle.sessionId ?? "root"}:${node.backendDOMNodeId}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const rawName = String(node.name?.value ?? "").replace(/\s+/g, " ").trim();
      const safeName = redactBrowserText(rawName, secrets).slice(0, 120);
      const sensitive = isSensitiveAxNode(node, role, safeName);

      const rawVal = node.value?.value !== undefined ? String(node.value.value) : undefined;
      const safeVal =
        rawVal !== undefined && rawVal !== ""
          ? sensitive
            ? "[REDACTED]"
            : redactBrowserText(rawVal.replace(/\s+/g, " "), secrets).slice(0, 80)
          : undefined;

      const checkedProp = getAxProperty(node, "checked");
      const checked: boolean | "mixed" | undefined =
        checkedProp === "mixed"
          ? "mixed"
          : checkedProp === "true" || checkedProp === true
            ? true
            : checkedProp === "false" || checkedProp === false
              ? false
              : undefined;
      const disabled = getAxProperty(node, "disabled") === true ? true : undefined;
      const expandedProp = getAxProperty(node, "expanded");
      const expanded = typeof expandedProp === "boolean" ? expandedProp : undefined;
      const focused = getAxProperty(node, "focused") === true ? true : undefined;
      const selected = getAxProperty(node, "selected") === true ? true : undefined;
      const required = getAxProperty(node, "required") === true ? true : undefined;
      const readonly = getAxProperty(node, "readonly") === true ? true : undefined;

      const resolvedFrameId = node.frameId ?? bundle.frameId;
      const resolvedLoaderId =
        bundle.frameLoaderById?.get(resolvedFrameId) ?? bundle.loaderId;

      seq += 1;
      const ref = `@e${seq}`;

      const entry: SemanticRefEntry = {
        ref,
        version: seq,
        backendNodeId: node.backendDOMNodeId,
        sessionId: bundle.sessionId,
        frameId: resolvedFrameId,
        loaderId: resolvedLoaderId,
        role,
        name: safeName,
        value: safeVal,
        checked,
        disabled,
        expanded,
        focused,
        selected,
        isSensitive: sensitive || undefined,
      };
      refs.push(entry);
      if (focused) {
        focusedIndex = refs.length - 1;
      }

      const attrs: string[] = [role];
      if (safeName) attrs.push(JSON.stringify(safeName));
      if (safeVal !== undefined) attrs.push(`value=${JSON.stringify(safeVal)}`);
      if (checked === true) attrs.push("checked");
      else if (checked === "mixed") attrs.push("checked=mixed");
      if (expanded !== undefined) attrs.push(expanded ? "expanded" : "collapsed");
      if (selected) attrs.push("selected");
      if (required) attrs.push("required");
      if (readonly) attrs.push("readonly");
      if (disabled) attrs.push("disabled");
      if (focused) attrs.push("focused");
      attrs.push(ref);

      summaryLines.push(`[${attrs.join(" ")}]`);
      if (seq >= 360) break;
    }
    if (seq >= 360) break;
  }

  return { refs, summaryLines, focusedIndex };
}

/**
 * Read-only non-mutating fallback indexer (used ONLY when CDP Accessibility tree is
 * unavailable or for non-ARIA canvas widgets). Stores element references inside an
 * in-page Map/WeakRef lookup — ZERO DOM `bwz-*` attributes written onto React/Vue nodes!
 */
function buildReadonlyDomSnapshotScript(scopeSelector?: string): string {
  const scopeLiteral = scopeSelector ? JSON.stringify(scopeSelector) : "null";
  return `(() => {
  const scopeSel = ${scopeLiteral};
  let scopeEl = document;
  if (scopeSel) {
    try {
      scopeEl = document.querySelector(scopeSel);
    } catch (err) {
      return { selectorError: 'Invalid selector ' + JSON.stringify(scopeSel) + ': SyntaxError: ' + String(err && err.message || err) };
    }
    if (!scopeEl) {
      return { selectorError: 'Selector ' + JSON.stringify(scopeSel) + ' did not match any element' };
    }
  }
  const roots = [scopeEl];
  for (let i = 0; i < roots.length; i++) {
    const r = roots[i];
    if (!r || !r.querySelectorAll) continue;
    for (const el of r.querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
  }
  const store = scopeSel && globalThis.__bwzReadonlyNodes instanceof Map
    ? globalThis.__bwzReadonlyNodes
    : (globalThis.__bwzReadonlyNodes = new Map());
  let seq = store.size + 1;
  const clip = (txt, max = 90) => {
    const flat = String(txt || '').replace(/\\s+/g, ' ').trim();
    return flat.length > max ? flat.slice(0, max - 1) + '...' : flat;
  };
  const isSensitiveInput = (el) => {
    const t = (el.getAttribute('type') || '').toLowerCase();
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    return t === 'password' || ac.includes('one-time-code') || ac.includes('cc-');
  };
  const interactiveSelector = [
    'a[href]', 'button', 'input', 'textarea', 'select', 'summary', 'canvas[tabindex]',
    '[onclick]', '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]',
    '[role="option"]', '[role="treeitem"]', '[role="gridcell"]',
    '[role="checkbox"]', '[role="radio"]', '[role="switch"]', '[role="combobox"]',
    '[contenteditable="true"]', '[tabindex]'
  ].join(',');

  const seen = new Set();
  const elements = [];
  const pushDomEl = (el, opts) => {
    if (seen.has(el)) return;
    seen.add(el);
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return;
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') return;
    const fallbackKey = (scopeSel ? 'ro-s-' : 'ro-') + (seq++);
    store.set(fallbackKey, el);
    const sensitive = isSensitiveInput(el);
    const role = opts.forceRole || el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'input' ? 'textbox' : tag);
    const rawName = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('placeholder') || el.innerText || el.textContent || '';
    const val = (tag === 'input' || tag === 'textarea' || tag === 'select') && !sensitive ? (el.value ?? '') : '';
    elements.push({
      fallbackKey,
      tag,
      role,
      name: clip(rawName, 70) || undefined,
      type: el.getAttribute('type') || undefined,
      isSensitive: sensitive || undefined,
      isContentEditable: el.isContentEditable || undefined,
      disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true' || undefined,
      checked: typeof el.checked === 'boolean' ? el.checked : undefined,
      valuePreview: sensitive ? (el.value ? '[REDACTED]' : undefined) : (val ? clip(val, 60) : undefined),
      scrollHint: opts.scrollHint || undefined,
      bounds: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      }
    });
  };

  for (const root of roots) {
    for (const el of root.querySelectorAll(interactiveSelector)) {
      const canScrollX = el.scrollWidth > el.clientWidth + 6 && el !== document.documentElement && el !== document.body;
      const canScrollY = el.scrollHeight > el.clientHeight + 6 && el !== document.documentElement && el !== document.body;
      const parts = [];
      if (canScrollX) parts.push('scrollX=' + Math.round(el.scrollLeft) + '/' + Math.max(0, el.scrollWidth - el.clientWidth));
      if (canScrollY) parts.push('scrollY=' + Math.round(el.scrollTop) + '/' + Math.max(0, el.scrollHeight - el.clientHeight));
      pushDomEl(el, { scrollHint: parts.length ? parts.join(' ') : undefined });
      if (elements.length >= 300) break;
    }
    if (elements.length >= 300) break;
  }

  if (elements.length < 320) {
    for (const root of roots) {
      if (!root.querySelectorAll) continue;
      for (const el of root.querySelectorAll('div, span, li, td, section, aside, nav, main')) {
        if (elements.length >= 340) break;
        if (seen.has(el) || el === document.documentElement || el === document.body) continue;
        const canScrollX = el.scrollWidth > el.clientWidth + 12;
        const canScrollY = el.scrollHeight > el.clientHeight + 12;
        const style = getComputedStyle(el);
        const isCursorClick = style.cursor === 'pointer' && el.children.length <= 4 && (el.innerText || el.getAttribute('aria-label') || '').trim().length > 0;
        const isOverflowScroller = (canScrollX && (style.overflowX === 'auto' || style.overflowX === 'scroll')) || (canScrollY && (style.overflowY === 'auto' || style.overflowY === 'scroll'));
        if (!isCursorClick && !isOverflowScroller) continue;
        const parts = [];
        if (canScrollX) parts.push('scrollX=' + Math.round(el.scrollLeft) + '/' + Math.max(0, el.scrollWidth - el.clientWidth));
        if (canScrollY) parts.push('scrollY=' + Math.round(el.scrollTop) + '/' + Math.max(0, el.scrollHeight - el.clientHeight));
        pushDomEl(el, {
          forceRole: isOverflowScroller && !isCursorClick ? 'scroll_region' : 'clickable',
          scrollHint: parts.length ? parts.join(' ') : undefined,
        });
      }
      if (elements.length >= 340) break;
    }
  }

  const docEl = document.documentElement || document.body;
  const maxX = docEl ? Math.max(0, Math.round((docEl.scrollWidth || 0) - window.innerWidth)) : 0;
  const maxY = docEl ? Math.max(0, Math.round((docEl.scrollHeight || 0) - window.innerHeight)) : 0;

  let focused = null;
  const ae = document.activeElement;
  if (ae && ae !== document.body && ae !== document.documentElement) {
    const sens = isSensitiveInput(ae);
    focused = {
      tag: ae.tagName.toLowerCase(),
      role: ae.getAttribute('role') || undefined,
      label: clip(ae.getAttribute('aria-label') || ae.getAttribute('placeholder') || ae.textContent || ''),
      sensitive: sens || undefined
    };
  }

  const textRoot = scopeSel && scopeEl && scopeEl !== document ? scopeEl : document.body;
  const bodyText = clip(textRoot ? (textRoot.innerText || textRoot.textContent || '') : '', 12000);
  return {
    elements,
    focused,
    bodyText,
    scroll: {
      x: Math.round(window.scrollX || 0),
      y: Math.round(window.scrollY || 0),
      maxX,
      maxY,
    },
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      deviceScaleFactor: window.devicePixelRatio || 1
    }
  };
})()`;
}

function filterAxBundlesBySubtree(
  bundles: CdpAccessibilityTreeBundle[],
  rootBackendNodeId: number,
): CdpAccessibilityTreeBundle[] {
  const out: CdpAccessibilityTreeBundle[] = [];
  for (const bundle of bundles) {
    const rootNode = bundle.nodes.find((n) => n.backendDOMNodeId === rootBackendNodeId);
    if (!rootNode) continue;
    const byId = new Map(bundle.nodes.map((n) => [n.nodeId, n]));
    const allowed = new Set<string>();
    const stack = [rootNode.nodeId];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (allowed.has(id)) continue;
      allowed.add(id);
      const node = byId.get(id);
      if (node?.childIds?.length) {
        for (const cid of node.childIds) stack.push(cid);
      } else {
        for (const candidate of bundle.nodes) {
          if (candidate.parentId === id) stack.push(candidate.nodeId);
        }
      }
    }
    const filteredNodes = bundle.nodes.filter((n) => allowed.has(n.nodeId));
    if (filteredNodes.length > 0) {
      out.push({ ...bundle, nodes: filteredNodes });
    }
  }
  return out;
}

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

/**
 * Browzzer Native CDP Accessibility & Semantic `@eN` Engine:
 * - Zero DOM attribute mutation (`Accessibility.getFullAXTree` across main + OOP iframes)
 * - Main-process `@eN` ref map with monotonic `refVersions` & `browser_target_changed` guard
 * - Native trusted `DOM.scrollIntoViewIfNeeded`, `DOM.getBoxModel`, `Input.dispatch*` events
 * - Reversible pre-snapshot secret masking & deterministic `40,000` / `10,000` clipping + redaction
 */
export class AgentDomService {
  private readonly host: AgentDomHost;
  private readonly cdp: CdpSessionController;
  private readonly refs = new Map<string, SemanticRefEntry>();
  private readonly refVersions = new Map<string, number>();
  private readonly secrets = new Set<string>();
  private readonly differ = createPageDiffer();
  private diffResetGeneration = 0;
  private refSequence = 0;
  private lastCursorPos: { x: number; y: number } | null = null;
  private fileChooserInterceptEnabled = false;

  isCdpAttached(): boolean {
    return this.cdp.isAttached();
  }

  onCdpEvent(
    listener: (method: string, params: Record<string, unknown>, sessionId?: string) => void,
  ): () => void {
    return this.cdp.onEvent(listener);
  }

  evalInOverlayWorld(
    expression: string,
    bindingName = "__bwzOverlayAction",
  ): Promise<number | null> {
    return this.cdp.evalInOverlayWorld(expression, bindingName);
  }
  private privateDocumentOrigin: string | undefined;
  private handoffAccounts: Array<{ value: string; origin: string; at: number }> = [];
  private handoffTyped:
    | { value: string; origin: string; field: number; fresh: boolean; at: number }
    | undefined;
  private handoffPageSize: [number, number] | undefined;

  constructor(host: AgentDomHost, cdpController?: CdpSessionController | CdpDebuggerLike) {
    this.host = host;
    if (cdpController instanceof CdpSessionController) {
      this.cdp = cdpController;
    } else if (cdpController) {
      this.cdp = new CdpSessionController(cdpController);
    } else {
      this.cdp = new CdpSessionController(host.webContents);
    }
  }

  getCdpController(): CdpSessionController {
    return this.cdp;
  }

  addSecrets(values: Iterable<string>): void {
    for (const v of values) {
      if (v) this.secrets.add(v);
    }
  }

  clearSecrets(): void {
    this.secrets.clear();
  }

  setPrivateDocument(originOrUrl?: string): void {
    if (!originOrUrl) {
      this.privateDocumentOrigin = undefined;
      return;
    }
    try {
      this.privateDocumentOrigin = new URL(originOrUrl).origin;
    } catch {
      this.privateDocumentOrigin = originOrUrl;
    }
  }

  isPrivateDocumentLocked(): boolean {
    return Boolean(this.privateDocumentOrigin);
  }

  recordHandoffInputField(read: [string, string, number | null] | null): void {
    if (!read || !read[1]) return;
    const [origin, value, field] = read;
    if (field === null) {
      this.handoffAccounts = [
        ...this.handoffAccounts,
        { value, origin, at: Date.now() },
      ].slice(-5);
      return;
    }
    const earlier = this.handoffTyped;
    if (
      earlier?.fresh &&
      earlier.origin === origin &&
      earlier.field === field &&
      value.startsWith(earlier.value)
    ) {
      this.secrets.delete(earlier.value);
    }
    this.handoffTyped = {
      value,
      origin,
      field,
      fresh: !this.secrets.has(value),
      at: Date.now(),
    };
    this.secrets.add(value);
  }

  getTypedLogin(since: number): HandoffTypedLogin | undefined {
    const typed = this.handoffTyped;
    if (!typed || typed.at < since) return undefined;
    let account: { value: string; origin: string; at: number } | undefined;
    for (let i = this.handoffAccounts.length - 1; i >= 0; i -= 1) {
      const candidate = this.handoffAccounts[i]!;
      if (candidate.origin === typed.origin && candidate.at >= since && candidate.at <= typed.at) {
        account = candidate;
        break;
      }
    }
    return {
      origin: typed.origin,
      username: account?.value ?? "",
      password: typed.value,
    };
  }

  clearTypedLogin(): void {
    this.handoffAccounts = [];
    this.handoffTyped = undefined;
  }

  async dispatchHandoffInput(
    input: BrowserHandoffInput,
    signal?: AbortSignal,
  ): Promise<string | void> {
    if (this.privateDocumentOrigin) {
      throw new BrowserLockedError();
    }
    const wc = this.host.webContents;
    if (wc.isDestroyed()) {
      throw new Error("The browser tab was closed.");
    }
    await this.cdp.ensureAttached(signal);

    if (input.type === "copy") {
      return await this.cdp.copySelectionText(signal);
    }

    const size =
      this.handoffPageSize ??
      (await this.cdp.getViewportSize(signal)) ?? [
        Math.max(1, this.host.getViewportBounds().width || 1280),
        Math.max(1, this.host.getViewportBounds().height || 800),
      ];
    this.handoffPageSize = size;

    if (input.type === "mouse") {
      const px = Math.round(input.x * size[0]);
      const py = Math.round(input.y * size[1]);
      await this.cdp.dispatchHandoffMouse(input.event, px, py, input.button ?? "left", signal);
      return;
    }

    if (input.type === "wheel") {
      const cx = Math.round(size[0] * 0.5);
      const cy = Math.round(size[1] * 0.5);
      await this.cdp.dispatchHandoffWheel(cx, cy, input.deltaX, input.deltaY, signal);
      return;
    }

    if (input.type === "text") {
      await this.cdp.dispatchHandoffText(input.text, signal);
    } else if (input.type === "key") {
      await this.cdp.dispatchHandoffKeyCombo(input.key, signal);
    }

    const activeField = await this.cdp.readActiveInputField(signal).catch(() => null);
    this.recordHandoffInputField(activeField);
  }

  async captureActiveDomInputsForLogin(): Promise<void> {
    const wc = this.host.webContents;
    if (wc.isDestroyed()) return;
    const probeScript = `(() => {
      try {
        const origin = location.origin;
        const roots = [document];
        for (let i = 0; i < roots.length; i++) {
          const r = roots[i];
          if (!r || !r.querySelectorAll) continue;
          for (const el of r.querySelectorAll('*')) {
            if (el.shadowRoot) roots.push(el.shadowRoot);
          }
        }
        const accounts = [];
        const passwords = [];
        for (const r of roots) {
          for (const input of r.querySelectorAll('input')) {
            const val = typeof input.value === 'string' ? input.value : '';
            if (!val) continue;
            const type = (input.type || '').toLowerCase();
            if (type === 'password') {
              passwords.push({ val, idx: passwords.length });
              continue;
            }
            const auto = (input.getAttribute('autocomplete') || '').toLowerCase();
            const mode = (input.getAttribute('inputmode') || '').toLowerCase();
            const nameHint = (input.name || input.id || '').toLowerCase();
            if (
              type === 'email' ||
              mode === 'email' ||
              auto.includes('username') ||
              auto.includes('email') ||
              (type === 'text' && /(email|user|login|account|phone)/.test(nameHint))
            ) {
              accounts.push(val);
            }
          }
        }
        return { origin, accounts: accounts.slice(-5), passwords: passwords.slice(-2) };
      } catch {
        return null;
      }
    })()`;

    const frames = wc.mainFrame?.framesInSubtree;
    if (Array.isArray(frames) && frames.length > 0) {
      for (const frame of frames) {
        const probed = (await frame.executeJavaScript(probeScript, true).catch(() => null)) as
          | { origin?: string; accounts?: string[]; passwords?: Array<{ val: string; idx: number }> }
          | null;
        if (!probed?.origin) continue;
        for (const acc of probed.accounts ?? []) {
          this.recordHandoffInputField([probed.origin, acc, null]);
        }
        for (const pw of probed.passwords ?? []) {
          this.recordHandoffInputField([probed.origin, pw.val, pw.idx]);
        }
      }
      return;
    }

    const active = await this.cdp.readActiveInputField().catch(() => null);
    if (active) this.recordHandoffInputField(active);
  }

  async captureHandoffFrame(
    signal?: AbortSignal,
  ): Promise<{ dataUrl: string; width: number; height: number; origin?: string; hash: string } | null> {
    if (this.privateDocumentOrigin) {
      throw new BrowserLockedError();
    }
    const wc = this.host.webContents;
    if (wc.isDestroyed()) return null;

    let origin: string | undefined;
    try {
      const u = new URL(wc.getURL());
      if (u.protocol === "http:" || u.protocol === "https:") origin = u.origin;
    } catch {
      origin = undefined;
    }

    const cssSize =
      (await this.cdp.getViewportSize(signal).catch(() => null)) ??
      (() => {
        const b = this.host.getViewportBounds();
        return b.width > 0 && b.height > 0 ? ([b.width, b.height] as [number, number]) : null;
      })();

    try {
      const img = await withTimeout(wc.capturePage(), 2500, "handoffCapture");
      const rawSize = img.getSize();
      if (rawSize.width > 0 && rawSize.height > 0) {
        const resized = rawSize.width > 1200 ? img.resize({ width: 1200 }) : img;
        const size = resized.getSize();
        // Always record logical CSS viewport size so HiDPI mouse mapping stays accurate on 125%-200% displays.
        this.handoffPageSize = cssSize ?? [rawSize.width, rawSize.height];
        const jpeg = resized.toJPEG(72);
        const hash = crypto.createHash("sha1").update(jpeg).digest("hex");
        return {
          dataUrl: `data:image/jpeg;base64,${jpeg.toString("base64")}`,
          width: size.width,
          height: size.height,
          ...(origin ? { origin } : {}),
          hash,
        };
      }
    } catch {
      // Fallback to CDP captureScreenshot
    }

    await this.cdp.ensureAttached(signal);
    const shot = await this.cdp
      .send<{ data?: string }>(
        "Page.captureScreenshot",
        { format: "jpeg", quality: 72 },
        undefined,
        3_500,
        signal,
      )
      .catch(() => null);
    if (!shot?.data) return null;
    const size = cssSize ?? (await this.cdp.getViewportSize(signal));
    if (size) this.handoffPageSize = size;
    const bounds = this.host.getViewportBounds();
    const hash = crypto.createHash("sha1").update(shot.data).digest("hex");
    return {
      dataUrl: `data:image/jpeg;base64,${shot.data}`,
      width: size?.[0] || bounds.width || 1280,
      height: size?.[1] || bounds.height || 800,
      ...(origin ? { origin } : {}),
      hash,
    };
  }

  getRef(refOrVersioned: string): SemanticRefEntry | undefined {
    const { ref } = this.parseRefToken(refOrVersioned);
    return this.refs.get(ref);
  }

  getRefVersion(refOrVersioned: string): number | undefined {
    const { ref } = this.parseRefToken(refOrVersioned);
    return this.refVersions.get(ref);
  }

  listRefs(): SemanticRefEntry[] {
    return [...this.refs.values()];
  }

  resolveAccessibleTarget(query: {
    role: string;
    name: string;
    index?: number;
  }): { ref: string; version: number } {
    if (query.role.length > 80 || query.name.length > 120) {
      throw new Error("Accessible target role must be at most 80 characters and name at most 120 characters.");
    }
    const role = query.role.trim().toLowerCase();
    const name = query.name.replace(/\s+/g, " ").trim();
    if (!role || !name) {
      throw new Error("Accessible targets require a valid role and non-empty name.");
    }
    if (query.index !== undefined && (!Number.isInteger(query.index) || query.index < 0)) {
      throw new Error("Accessible target index must be a non-negative integer.");
    }
    const normalizedName = name.toLowerCase();
    const matches = [...this.refs.values()].filter(
      (entry) =>
        entry.role.trim().toLowerCase() === role &&
        entry.name.replace(/\s+/g, " ").trim().toLowerCase() === normalizedName,
    );
    if (matches.length === 0) {
      throw new BrowserTargetChangedError(
        `No current accessibility ref matches role ${JSON.stringify(role)} and name ${JSON.stringify(name)}. Read the page again before retrying.`,
      );
    }
    if (query.index === undefined && matches.length !== 1) {
      const candidates = matches
        .slice(0, 8)
        .map((entry, index) => `${index}: ${entry.ref}`)
        .join(", ");
      throw new Error(
        `Accessible target is ambiguous (${matches.length} exact matches). Choose a zero-based index from 0 to ${matches.length - 1}; the first matches are: ${candidates}.`,
      );
    }
    const entry = matches[query.index ?? 0];
    if (!entry) {
      throw new Error(`Accessible target index ${query.index} is outside ${matches.length} matches.`);
    }
    return { ref: entry.ref, version: entry.version };
  }

  resetDiffState(): void {
    this.diffResetGeneration += 1;
    this.differ.reset();
  }

  getDiffResetGeneration(): number {
    return this.diffResetGeneration;
  }

  getPageDiffer() {
    return this.differ;
  }

  dispose(): void {
    this.refs.clear();
    this.refVersions.clear();
    this.differ.reset();
    this.cdp.dispose();
  }

  private assertActive(signal?: AbortSignal): void {
    if (signal?.aborted || !this.host.isControlActiveForAgent()) {
      throw new DOMException("Execution stopped by control change or abort.", "AbortError");
    }
    if (this.host.webContents.isDestroyed()) {
      throw new DOMException("Tab WebContents is destroyed.", "AbortError");
    }
  }

  private parseRefToken(token: string): { ref: string; inlineVersion?: number } {
    const match = /^(@e\d+|(?:f\d+:)?ro-\d+)(?:#v(\d+))?$/.exec(token.trim());
    if (match) {
      return {
        ref: match[1],
        inlineVersion: match[2] ? Number(match[2]) : undefined,
      };
    }
    return { ref: token.trim() };
  }

  private syncRefsRegistry(entries: SemanticRefEntry[], preserveExisting = false): void {
    const incomingSet = new Set(entries.map((e) => e.ref));
    if (!preserveExisting) {
      for (const staleRef of [...this.refs.keys()]) {
        if (!incomingSet.has(staleRef)) {
          this.refs.delete(staleRef);
          this.refVersions.delete(staleRef);
        }
      }
    }

    for (const entry of entries) {
      const prev = this.refs.get(entry.ref);
      const changed =
        !prev ||
        prev.backendNodeId !== entry.backendNodeId ||
        prev.loaderId !== entry.loaderId ||
        prev.sessionId !== entry.sessionId ||
        prev.role !== entry.role ||
        prev.name !== entry.name;

      if (changed || !this.refVersions.has(entry.ref)) {
        this.refSequence += 1;
        this.refVersions.set(entry.ref, this.refSequence);
      }
      entry.version = this.refVersions.get(entry.ref)!;
      this.refs.set(entry.ref, entry);
    }
  }

  private async resolveAndValidateTarget(
    targetToken: string,
    opts: { expectedVersion?: number; signal?: AbortSignal } = {},
  ): Promise<SemanticRefEntry> {
    const { ref, inlineVersion } = this.parseRefToken(targetToken);
    const expectedVersion = opts.expectedVersion ?? inlineVersion;
    const entry = this.refs.get(ref);

    if (!entry) {
      throw new BrowserTargetChangedError(`Reference ${ref} is not present in current snapshot.`);
    }
    if (expectedVersion !== undefined && entry.version !== expectedVersion) {
      throw new BrowserTargetChangedError(
        `Reference ${ref} expected v${expectedVersion}, current is v${entry.version}.`,
      );
    }

    if (entry.backendNodeId && this.cdp.isAttached()) {
      if (entry.loaderId) {
        const liveFrames = await this.cdp.getAllFrames(opts.signal).catch(() => []);
        if (
          liveFrames.length > 0 &&
          !liveFrames.some((f) => f.loaderId === entry.loaderId)
        ) {
          throw new BrowserTargetChangedError(
            `Frame navigated after ${ref} was captured.`,
          );
        }
      }
      const alive = await this.cdp.verifyBackendNodeLive(
        entry.backendNodeId,
        entry.sessionId,
        opts.signal,
      );
      if (!alive) {
        throw new BrowserTargetChangedError(
          `DOM element for ${ref} was removed or detached.`,
        );
      }
    }

    return entry;
  }

  async captureScreenshotWithHiddenFallback(signal?: AbortSignal): Promise<{
    base64: string;
    width: number;
    height: number;
  } | null> {
    if (this.privateDocumentOrigin) {
      throw new BrowserLockedError();
    }
    this.assertActive(signal);
    const wc = this.host.webContents;
    if (wc.isDestroyed()) return null;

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
      // Fall back to CDP hidden capture
    }

    try {
      await this.cdp.ensureAttached(signal);
      const metrics = await this.cdp.send<{
        cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
      }>("Page.getLayoutMetrics", {}, undefined, 2500, signal);
      const vp = metrics?.cssLayoutViewport;
      const bounds = this.host.getViewportBounds();
      if (!vp || !vp.clientWidth || !vp.clientHeight) {
        await this.cdp.send(
          "Emulation.setDeviceMetricsOverride",
          {
            width: bounds.width || 1280,
            height: bounds.height || 800,
            deviceScaleFactor: 1,
            mobile: false,
          },
          undefined,
          2000,
          signal,
        );
        await this.cdp.send(
          "Emulation.setFocusEmulationEnabled",
          { enabled: true },
          undefined,
          2000,
          signal,
        );
      }
      const shot = await this.cdp.send<{ data?: string }>(
        "Page.captureScreenshot",
        { format: "jpeg", quality: 80 },
        undefined,
        4000,
        signal,
      );
      if (!shot?.data) return null;
      return {
        base64: shot.data,
        width: vp?.clientWidth || bounds.width || 1280,
        height: vp?.clientHeight || bounds.height || 800,
      };
    } catch {
      return null;
    }
  }

  async readPage(
    includeScreenshot = true,
    signal?: AbortSignal,
    opts: { full?: boolean; offset?: number; diff?: boolean; selector?: string } = {},
  ): Promise<PageReadResult> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(signal);
      const wc = this.host.webContents;
      const scopeSelector = opts.selector?.trim() || undefined;

      // Apply secret masking before Accessibility & screenshot capture, then restore cleanly
      let masked = false;
      try {
        try {
          await this.cdp.ensureAttached(signal);
          await this.cdp.maskSensitiveDom(
            this.secrets,
            { allPasswordFields: true, snapshotMode: true },
            signal,
          );
          masked = true;
        } catch {
          // CDP debugger unavailable (e.g., restricted context or pure JS fallback host)
        }

        let entries: SemanticRefEntry[] = [];
        let summaryLines: string[] = [];
        let focusedElement: Record<string, unknown> | null = null;
        let bodyText = "";
        let viewport = {
          width: this.host.getViewportBounds().width || 1280,
          height: this.host.getViewportBounds().height || 800,
          deviceScaleFactor: 1,
        };

        // Primary path: Zero-mutation CDP Accessibility.getFullAXTree
        if (this.cdp.isAttached()) {
          let axBundles = await this.cdp.fetchAllAccessibilityTrees(signal).catch(() => []);
          if (scopeSelector && axBundles.length > 0) {
            const rootBackendId = await this.cdp
              .querySelectorBackendNode(scopeSelector, undefined, signal)
              .catch(() => null);
            axBundles = rootBackendId
              ? filterAxBundlesBySubtree(axBundles, rootBackendId)
              : [];
          }
          if (axBundles.length > 0) {
            const parsed = buildSemanticRefsFromAXTrees(axBundles, this.secrets);
            entries = parsed.refs;
            summaryLines = parsed.summaryLines;
            if (parsed.focusedIndex !== undefined && entries[parsed.focusedIndex]) {
              const f = entries[parsed.focusedIndex];
              focusedElement = {
                ref: f.ref,
                version: f.version,
                role: f.role,
                label: f.name,
                sensitive: f.isSensitive,
              };
            }
          }
        }

        // Always capture visible text, viewport scroll bounds, and supplemental non-ARIA clickable/scrollable elements
        const domSnippet = (await withTimeout(
          wc.executeJavaScript(buildReadonlyDomSnapshotScript(scopeSelector), true),
          8_000,
          "readPage.textSnapshot",
        ).catch(() => null)) as {
          selectorError?: string;
          elements?: Array<{
            fallbackKey: string;
            tag: string;
            role?: string;
            name?: string;
            type?: string;
            isSensitive?: boolean;
            isContentEditable?: boolean;
            disabled?: boolean;
            checked?: boolean;
            valuePreview?: string;
            scrollHint?: string;
            bounds: { x: number; y: number; width: number; height: number };
          }>;
          focused?: Record<string, unknown> | null;
          bodyText?: string;
          scroll?: { x: number; y: number; maxX: number; maxY: number };
          viewport?: { width: number; height: number; deviceScaleFactor: number };
        } | null;

        if (domSnippet?.selectorError) {
          throw new Error(domSnippet.selectorError);
        }

        if (domSnippet?.viewport) {
          viewport = domSnippet.viewport;
        }
        if (domSnippet?.scroll && (domSnippet.scroll.maxX > 0 || domSnippet.scroll.maxY > 0)) {
          const s = domSnippet.scroll;
          const dirs: string[] = [];
          if (s.x > 4) dirs.push("left");
          if (s.x < s.maxX - 4) dirs.push("right");
          if (s.y > 4) dirs.push("up");
          if (s.y < s.maxY - 4) dirs.push("down");
          summaryLines.unshift(
            `[viewport_scroll x=${s.x}/${s.maxX}px y=${s.y}/${s.maxY}px${dirs.length ? ` can_scroll=${dirs.join(",")}` : ""}]`,
          );
        }
        if (domSnippet?.bodyText) {
          bodyText = redactBrowserText(domSnippet.bodyText, this.secrets);
        }

        // Supplement CDP AXTree with non-ARIA clickable cards and scrollable containers
        if (Array.isArray(domSnippet?.elements)) {
          const existingSignature = new Set(
            entries.map((e) => `${e.role}:${e.name.toLowerCase()}`),
          );
          let seq = scopeSelector ? this.refs.size : entries.length;
          for (const el of domSnippet.elements) {
            if (seq >= 420) break;
            const role = el.role || el.tag;
            const name = redactBrowserText(el.name ?? "", this.secrets);
            const sig = `${role}:${name.toLowerCase()}`;
            if (
              entries.length > 0 &&
              !el.scrollHint &&
              role !== "clickable" &&
              role !== "scroll_region" &&
              existingSignature.has(sig)
            ) {
              continue;
            }
            if (entries.length > 0 && role !== "clickable" && role !== "scroll_region" && !el.scrollHint && el.tag !== "input" && el.tag !== "button" && el.tag !== "a") {
              continue;
            }
            seq += 1;
            const ref = `@e${seq}`;
            const val =
              el.isSensitive && el.valuePreview
                ? "[REDACTED]"
                : el.valuePreview
                  ? redactBrowserText(el.valuePreview, this.secrets)
                  : undefined;
            const entry: SemanticRefEntry = {
              ref,
              version: seq,
              frameId: "main",
              loaderId: "",
              role,
              name,
              value: val,
              checked: el.checked,
              disabled: el.disabled,
              isSensitive: el.isSensitive,
              controlBox: el.bounds,
              fallbackKey: el.fallbackKey,
            };
            entries.push(entry);
            existingSignature.add(sig);
            const attrs: string[] = [role];
            if (name) attrs.push(JSON.stringify(name));
            if (val !== undefined) attrs.push(`value=${JSON.stringify(val)}`);
            if (el.checked) attrs.push("checked");
            if (el.disabled) attrs.push("disabled");
            if (el.scrollHint) attrs.push(el.scrollHint);
            attrs.push(ref);
            summaryLines.push(`[${attrs.join(" ")}]`);
          }
          if (domSnippet.focused && !focusedElement) {
            focusedElement = domSnippet.focused;
          }
        }

        this.syncRefsRegistry(entries, Boolean(scopeSelector));

        const elements: IndexedElement[] = entries.map((e) => ({
          elementId: e.ref,
          refVersion: e.version,
          tag: e.role,
          role: e.role,
          name: e.name || undefined,
          isSensitive: e.isSensitive,
          disabled: e.disabled,
          checked: e.checked,
          expanded: e.expanded,
          focused: e.focused,
          selected: e.selected,
          valuePreview: e.value,
          bounds: e.controlBox ?? { x: 0, y: 0, width: 0, height: 0 },
        }));

        const mode = opts.full === false ? "action" : "full";
        const joinedSummary = summaryLines.join("\n");
        const clipped = clipBrowserOutput(joinedSummary, mode, opts.offset ?? 0);
        const clippedBody = clipBrowserOutput(bodyText, mode === "action" ? 4000 : 12000);

        const safeUrl = redactBrowserUrl(wc.getURL(), this.secrets);
        const safeTitle = redactBrowserText(wc.getTitle(), this.secrets);
        const loaderId = entries[0]?.loaderId ?? "";
        let diffResult: PageDifferFormatResult | undefined;
        if (opts.diff) {
          const diffSource = [
            `Title: ${safeTitle}`,
            `Interactive elements (${elements.length}):`,
            clipped.text || "(none)",
            ...(clippedBody.text ? [`Visible text:`, clippedBody.text] : []),
          ].join("\n");
          diffResult = this.differ.formatDetailed(safeUrl, diffSource, {
            full: false,
            loaderId,
          });
        }

        this.assertActive(signal);
        const shot = includeScreenshot
          ? await this.captureScreenshotWithHiddenFallback(signal)
          : null;

        return {
          url: safeUrl,
          title: safeTitle,
          loaderId,
          summaryLines: clipped.text ? clipped.text.split("\n") : [],
          formattedSnapshot: clipped.text,
          ...(opts.diff ? { diffResult } : {}),
          truncated: clipped.truncated,
          elements,
          textSnippet: clippedBody.text,
          focusedElement,
          viewport,
          screenshotBase64: shot?.base64,
        };
      } finally {
        if (masked) {
          await this.cdp.restoreSensitiveDom().catch(() => {});
        }
      }
    });
  }

  async diffPage(
    opts: { full?: boolean; includeScreenshot?: boolean; offset?: number } = {},
    signal?: AbortSignal,
  ): Promise<{ result: PageReadResult; diff: PageDifferFormatResult }> {
    const result = await this.readPage(Boolean(opts.includeScreenshot), signal, {
      full: Boolean(opts.full),
      offset: opts.offset ?? 0,
      diff: !opts.full,
    });
    const diff: PageDifferFormatResult = result.diffResult ?? {
      text: `URL: ${result.url}\n${result.formattedSnapshot ?? result.summaryLines.join("\n")}`,
      kind: "full",
      reason: opts.full ? "forced_full" : "first_view",
      bytesSaved: 0,
    };
    return { result, diff };
  }

  async findByText(
    query: string,
    opts: { ignoreCase?: boolean; limit?: number; regexp?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<{ matches: Array<{ index: number; line: string; context: string }> }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(signal);
      const rawText = (await this.host.webContents.executeJavaScript(
        `document.body ? document.body.innerText : ""`,
        true,
      )) as string;
      const bodyText = redactBrowserText(String(rawText || ""), this.secrets);
      const lines = bodyText.split(/\r?\n/);
      const flags = opts.ignoreCase !== false ? "i" : "";
      const re = opts.regexp
        ? new RegExp(query, flags)
        : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
      const limit = Math.min(50, Math.max(1, opts.limit ?? 15));
      const matches: Array<{ index: number; line: string; context: string }> = [];
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          const ctx = lines
            .slice(Math.max(0, i - 1), Math.min(lines.length, i + 2))
            .join(" | ");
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
    const targetX = Math.round(x);
    const targetY = Math.round(y);
    const start = this.lastCursorPos ?? {
      x: Math.max(14, targetX - 68),
      y: Math.max(14, targetY - 42),
    };
    this.assertActive(signal);
    const dist = Math.hypot(targetX - start.x, targetY - start.y);
    const glideMs =
      dist < 4 ? 8 : Math.min(68, Math.max(14, Math.round(12 + dist * 0.055)));
    this.lastCursorPos = { x: targetX, y: targetY };
    this.host.setAgentCursor({ x: targetX, y: targetY, label, visible: true });
    await sleepAbortable(glideMs, signal);
  }

  async clickElement(
    elementId: string,
    opts: {
      doubleClick?: boolean;
      rightClick?: boolean;
      expectedVersion?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      const target = await this.resolveAndValidateTarget(elementId, {
        expectedVersion: opts.expectedVersion,
        signal: opts.signal,
      });

      if (target.backendNodeId && this.cdp.isAttached()) {
        const box = await this.cdp.scrollIntoViewAndGetBox(target.backendNodeId, {
          sessionId: target.sessionId,
          frameId: target.frameId,
          signal: opts.signal,
        });
        if (!box) {
          throw new BrowserTargetChangedError(
            `Target ${target.ref} has no visible layout box.`,
          );
        }
        target.controlBox = { x: box.x, y: box.y, width: box.width, height: box.height };
        await this.animateCursorTo(
          box.centerX,
          box.centerY,
          opts.rightClick ? "Right click" : "Click",
          opts.signal,
        );
        this.host.setAgentCursor({
          x: box.centerX,
          y: box.centerY,
          label: "Clicking",
          clicking: true,
          visible: true,
        });
        try {
          await this.cdp.dispatchTrustedMouseClick(box.centerX, box.centerY, {
            button: opts.rightClick ? "right" : "left",
            clickCount: opts.doubleClick ? 2 : 1,
            signal: opts.signal,
          });
        } finally {
          this.host.setAgentCursor({
            x: box.centerX,
            y: box.centerY,
            label: "Click",
            clicking: false,
            visible: true,
          });
        }
        return {
          success: true,
          message: `Clicked ${target.ref} at (${box.centerX}, ${box.centerY})`,
        };
      }

      if (target.fallbackKey) {
        const located = (await this.host.webContents.executeJavaScript(
          `(() => {
            const el = globalThis.__bwzReadonlyNodes?.get(${JSON.stringify(target.fallbackKey)});
            if (!el || !el.isConnected) return { found: false };
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            const r = el.getBoundingClientRect();
            return { found: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`,
          true,
        )) as { found: boolean; x?: number; y?: number };

        if (!located?.found || located.x === undefined || located.y === undefined) {
          throw new BrowserTargetChangedError(`Fallback node ${target.ref} is detached.`);
        }
        await this.animateCursorTo(located.x, located.y, "Click", opts.signal);
        await this.clickAtAbsoluteInternal(located.x, located.y, opts);
        return {
          success: true,
          message: `Clicked ${target.ref} at (${located.x}, ${located.y})`,
        };
      }

      throw new BrowserTargetChangedError(`No runnable locator found for ${elementId}`);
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
      this.host.setAgentCursor({
        x: Math.round(x),
        y: Math.round(y),
        label: "Click",
        clicking: true,
        visible: true,
      });
      try {
        if (this.cdp.isAttached()) {
          await this.cdp.dispatchTrustedMouseClick(x, y, {
            button: opts.rightClick ? "right" : "left",
            clickCount: opts.doubleClick ? 2 : 1,
            signal: opts.signal,
          });
        } else {
          await this.clickAtAbsoluteInternal(x, y, opts);
        }
      } finally {
        this.host.setAgentCursor({
          x: Math.round(x),
          y: Math.round(y),
          label: "Click",
          clicking: false,
          visible: true,
        });
      }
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
    await sleepAbortable(8, opts.signal);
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
    target: { elementId?: string; x?: number; y?: number; expectedVersion?: number },
    signal?: AbortSignal,
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(signal);
      let x = target.x;
      let y = target.y;

      if (target.elementId) {
        const entry = await this.resolveAndValidateTarget(target.elementId, {
          expectedVersion: target.expectedVersion,
          signal,
        });
        if (entry.backendNodeId && this.cdp.isAttached()) {
          const box = await this.cdp.scrollIntoViewAndGetBox(entry.backendNodeId, {
            sessionId: entry.sessionId,
            frameId: entry.frameId,
            signal,
          });
          if (!box) {
            throw new BrowserTargetChangedError(`Target ${entry.ref} is not visible.`);
          }
          x = box.centerX;
          y = box.centerY;
        } else if (entry.fallbackKey) {
          const pt = (await this.host.webContents.executeJavaScript(
            `(() => {
              const el = globalThis.__bwzReadonlyNodes?.get(${JSON.stringify(entry.fallbackKey)});
              if (!el || !el.isConnected) return null;
              el.scrollIntoView({ block: 'center', behavior: 'instant' });
              const r = el.getBoundingClientRect();
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`,
            true,
          )) as { x: number; y: number } | null;
          if (!pt) {
            throw new BrowserTargetChangedError(`Fallback target ${entry.ref} detached.`);
          }
          x = pt.x;
          y = pt.y;
        }
      }

      if (x === undefined || y === undefined) {
        return { success: false, message: "Hover requires elementId or x/y coordinates." };
      }

      await this.animateCursorTo(x, y, "Hover", signal);
      if (this.cdp.isAttached()) {
        await this.cdp.dispatchTrustedMouseMove(x, y, signal);
      } else {
        this.host.webContents.sendInputEvent({ type: "mouseMove", x: Math.round(x), y: Math.round(y) });
      }
      return { success: true, message: `Hovered at (${Math.round(x)}, ${Math.round(y)})` };
    });
  }

  async typeText(
    text: string,
    opts: { elementId?: string; replace?: boolean; expectedVersion?: number; signal?: AbortSignal } = {},
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      if (opts.elementId) {
        const entry = await this.resolveAndValidateTarget(opts.elementId, {
          expectedVersion: opts.expectedVersion,
          signal: opts.signal,
        });
        if (entry.backendNodeId && this.cdp.isAttached()) {
          const box = await this.cdp
            .scrollIntoViewAndGetBox(entry.backendNodeId, {
              sessionId: entry.sessionId,
              frameId: entry.frameId,
              signal: opts.signal,
            })
            .catch(() => null);
          if (box) {
            await this.animateCursorTo(box.centerX, box.centerY, "Typing", opts.signal);
            this.host.setAgentCursor({
              x: box.centerX,
              y: box.centerY,
              label: "Typing",
              clicking: true,
              visible: true,
            });
          }
          await this.cdp.focusAndTypeBackendNode(entry.backendNodeId, text, {
            replace: opts.replace,
            sessionId: entry.sessionId,
            signal: opts.signal,
          });
          if (box) {
            this.host.setAgentCursor({
              x: box.centerX,
              y: box.centerY,
              label: "Typing",
              clicking: false,
              visible: true,
            });
          }
          return {
            success: true,
            message: `Typed ${text.length} chars into ${entry.ref}`,
          };
        }
        if (entry.fallbackKey) {
          const located = (await this.host.webContents.executeJavaScript(
            `(() => {
              const el = globalThis.__bwzReadonlyNodes?.get(${JSON.stringify(entry.fallbackKey)});
              if (!el || !el.isConnected) return { ok: false };
              el.scrollIntoView({ block: 'center', behavior: 'instant' });
              el.focus();
              const r = el.getBoundingClientRect();
              if (${Boolean(opts.replace)}) {
                if ('value' in el) el.value = '';
                else if (el.isContentEditable) el.textContent = '';
              }
              return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`,
            true,
          )) as { ok: boolean; x?: number; y?: number };
          if (!located?.ok) {
            throw new BrowserTargetChangedError(`Input ${entry.ref} is detached.`);
          }
          if (typeof located.x === "number" && typeof located.y === "number") {
            await this.animateCursorTo(located.x, located.y, "Typing", opts.signal);
          }
          await this.host.webContents.insertText(text);
          return {
            success: true,
            message: `Typed ${text.length} chars into ${entry.ref}`,
          };
        }
      }

      if (this.cdp.isAttached()) {
        if (opts.replace) {
          const mod = process.platform === "darwin" ? 4 : 2;
          await this.cdp.dispatchTrustedKeyPress("a", {
            code: "KeyA",
            windowsVirtualKeyCode: 65,
            modifiers: mod,
            signal: opts.signal,
          });
          await this.cdp.dispatchTrustedKeyPress("Backspace", {
            code: "Backspace",
            windowsVirtualKeyCode: 8,
            signal: opts.signal,
          });
        }
        if (text.length > 0) {
          await this.cdp.send("Input.insertText", { text }, undefined, 5_000, opts.signal);
        }
        return { success: true, message: `Typed ${text.length} chars` };
      }

      const wc = this.host.webContents;
      if (opts.replace) {
        const mod = process.platform === "darwin" ? "meta" : "control";
        wc.sendInputEvent({ type: "keyDown", keyCode: "A", modifiers: [mod] });
        wc.sendInputEvent({ type: "keyUp", keyCode: "A", modifiers: [mod] });
        wc.sendInputEvent({ type: "keyDown", keyCode: "Backspace" });
        wc.sendInputEvent({ type: "keyUp", keyCode: "Backspace" });
      }
      await wc.insertText(text);
      return { success: true, message: `Typed ${text.length} chars` };
    });
  }

  async selectOption(
    elementId: string,
    option: string | number,
    signal?: AbortSignal,
    expectedVersion?: number,
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(signal);
      const entry = await this.resolveAndValidateTarget(elementId, {
        expectedVersion,
        signal,
      });

      if (entry.backendNodeId && this.cdp.isAttached()) {
        const box = await this.cdp
          .scrollIntoViewAndGetBox(entry.backendNodeId, {
            sessionId: entry.sessionId,
            frameId: entry.frameId,
            signal,
          })
          .catch(() => null);
        if (box) {
          await this.animateCursorTo(box.centerX, box.centerY, "Select", signal);
          this.host.setAgentCursor({
            x: box.centerX,
            y: box.centerY,
            label: "Select",
            clicking: true,
            visible: true,
          });
        }
        const res = await this.cdp.selectOptionBackendNode(
          entry.backendNodeId,
          option,
          entry.sessionId,
          signal,
        );
        if (box) {
          this.host.setAgentCursor({
            x: box.centerX,
            y: box.centerY,
            label: "Select",
            clicking: false,
            visible: true,
          });
        }
        return res.ok
          ? { success: true, message: `Selected ${JSON.stringify(res.selected)} on ${entry.ref}` }
          : { success: false, message: res.error || "Select failed" };
      }

      if (entry.fallbackKey) {
        const res = (await this.host.webContents.executeJavaScript(
          `(() => {
            const el = globalThis.__bwzReadonlyNodes?.get(${JSON.stringify(entry.fallbackKey)});
            if (!el || !el.isConnected || el.tagName.toLowerCase() !== 'select') return { ok: false, error: 'Not a select element' };
            const r = el.getBoundingClientRect();
            const opts = Array.from(el.options);
            const wanted = ${JSON.stringify(option)};
            const idx = typeof wanted === 'number' ? wanted : opts.findIndex(o => o.value === wanted || o.text.trim() === wanted);
            if (idx < 0 || idx >= opts.length) return { ok: false, error: 'Option not found' };
            el.selectedIndex = idx;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true, selected: opts[idx].text, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`,
          true,
        )) as { ok: boolean; error?: string; selected?: string; x?: number; y?: number };
        if (res.ok && typeof res.x === "number" && typeof res.y === "number") {
          await this.animateCursorTo(res.x, res.y, "Select", signal);
        }
        return res.ok
          ? { success: true, message: `Selected "${res.selected}" on ${entry.ref}` }
          : { success: false, message: res.error || "Select failed" };
      }

      throw new BrowserTargetChangedError(`Select target ${elementId} is unavailable.`);
    });
  }

  async scrollSmooth(
    deltaY: number,
    opts: {
      deltaX?: number;
      elementId?: string;
      selector?: string;
      x?: number;
      y?: number;
      expectedVersion?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      const dx = Math.round(opts.deltaX ?? 0);
      const dy = Math.round(deltaY);
      let targetX = opts.x;
      let targetY = opts.y;

      const scrollLabel =
        Math.abs(dx) > Math.abs(dy)
          ? dx >= 0
            ? "Scroll right"
            : "Scroll left"
          : dy >= 0
            ? "Scroll down"
            : "Scroll up";

      if (opts.selector && !opts.elementId) {
        const res = (await this.host.webContents.executeJavaScript(
          `(() => {
            const el = document.querySelector(${JSON.stringify(opts.selector)});
            if (!el) return null;
            const r = el.getBoundingClientRect();
            el.scrollBy({ left: ${dx}, top: ${dy}, behavior: 'smooth' });
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`,
          true,
        )) as { x: number; y: number } | null;
        if (res) {
          await this.animateCursorTo(res.x, res.y, scrollLabel, opts.signal);
          return {
            success: true,
            message: `Scrolled selector ${opts.selector} by (${dx}, ${dy})px`,
          };
        }
      }

      if (opts.elementId) {
        const entry = await this.resolveAndValidateTarget(opts.elementId, {
          expectedVersion: opts.expectedVersion,
          signal: opts.signal,
        });
        if (entry.fallbackKey) {
          const pt = (await this.host.webContents.executeJavaScript(
            `(() => {
              const el = globalThis.__bwzReadonlyNodes?.get(${JSON.stringify(entry.fallbackKey)});
              if (!el) return null;
              const r = el.getBoundingClientRect();
              el.scrollBy({ left: ${dx}, top: ${dy}, behavior: 'smooth' });
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`,
            true,
          )) as { x: number; y: number } | null;
          if (pt) {
            await this.animateCursorTo(pt.x, pt.y, scrollLabel, opts.signal);
          }
          return {
            success: true,
            message: `Scrolled container ${entry.ref} by (${dx}, ${dy})px`,
          };
        }
        if (entry.backendNodeId && this.cdp.isAttached()) {
          const resolved = (await this.cdp
            .send<{ object?: { objectId?: string } }>(
              "DOM.resolveNode",
              { backendNodeId: entry.backendNodeId },
              entry.sessionId,
              3_000,
              opts.signal,
            )
            .catch(() => null)) as { object?: { objectId?: string } } | null;
          if (resolved?.object?.objectId) {
            await this.cdp
              .send(
                "Runtime.callFunctionOn",
                {
                  objectId: resolved.object.objectId,
                  functionDeclaration: `function(l, t) {
                    let cur = this;
                    while (cur && cur !== document.body && cur !== document.documentElement) {
                      if ((l !== 0 && cur.scrollWidth > cur.clientWidth + 4) || (t !== 0 && cur.scrollHeight > cur.clientHeight + 4)) {
                        cur.scrollBy({ left: l, top: t, behavior: 'smooth' });
                        return true;
                      }
                      cur = cur.parentElement;
                    }
                    return false;
                  }`,
                  arguments: [{ value: dx }, { value: dy }],
                },
                entry.sessionId,
                3_000,
                opts.signal,
              )
              .catch(() => null);
          }
          const box = await this.cdp.scrollIntoViewAndGetBox(entry.backendNodeId, {
            sessionId: entry.sessionId,
            frameId: entry.frameId,
            signal: opts.signal,
          });
          if (box) {
            targetX = box.centerX;
            targetY = box.centerY;
          }
        }
      }

      const bounds = this.host.getViewportBounds();
      const sx = targetX ?? Math.round(bounds.width * 0.5);
      const sy = targetY ?? Math.round(bounds.height * 0.5);
      await this.animateCursorTo(sx, sy, scrollLabel, opts.signal);

      if (this.cdp.isAttached()) {
        await this.cdp.send(
          "Input.dispatchMouseEvent",
          {
            type: "mouseWheel",
            x: Math.round(sx),
            y: Math.round(sy),
            deltaX: dx,
            deltaY: dy,
          },
          undefined,
          3_000,
          opts.signal,
        );
        return { success: true, message: `Scrolled viewport by (${dx}, ${dy})px` };
      }

      const wc = this.host.webContents;
      const maxMag = Math.max(Math.abs(dx), Math.abs(dy));
      const steps = Math.min(12, Math.max(3, Math.ceil(maxMag / 140)));
      let remX = dx;
      let remY = dy;
      for (let i = 0; i < steps && (remX !== 0 || remY !== 0); i++) {
        this.assertActive(opts.signal);
        const chunkX = i === steps - 1 ? remX : Math.round(remX / (steps - i));
        const chunkY = i === steps - 1 ? remY : Math.round(remY / (steps - i));
        remX -= chunkX;
        remY -= chunkY;
        wc.sendInputEvent({
          type: "mouseWheel",
          x: sx,
          y: sy,
          deltaX: -chunkX,
          deltaY: -chunkY,
          hasPreciseScrollingDeltas: true,
          canScroll: true,
        });
        await sleepAbortable(18, opts.signal);
      }
      return { success: true, message: `Scrolled viewport by (${dx}, ${dy})px` };
    });
  }

  async pressKey(
    key: string,
    opts: { modifiers?: number; elementId?: string; expectedVersion?: number; signal?: AbortSignal } = {},
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      if (opts.elementId) {
        const entry = await this.resolveAndValidateTarget(opts.elementId, {
          expectedVersion: opts.expectedVersion,
          signal: opts.signal,
        });
        if (entry.backendNodeId && this.cdp.isAttached()) {
          await this.cdp.send("DOM.focus", { backendNodeId: entry.backendNodeId }, entry.sessionId, 3_000, opts.signal);
        } else if (entry.fallbackKey) {
          await this.host.webContents.executeJavaScript(
            `(() => { const el = globalThis.__bwzReadonlyNodes?.get(${JSON.stringify(entry.fallbackKey)}); el?.focus?.(); })()`,
            true,
          );
        }
      }

      // Support compound chords like "Control+a", "Ctrl+Shift+Z", "Meta+c"
      let resolvedKey = key;
      let resolvedMods = opts.modifiers ?? 0;
      if (key.includes("+") && key.length > 1) {
        const parts = key.split("+").map((p) => p.trim()).filter(Boolean);
        resolvedKey = parts.pop() || key;
        for (const mod of parts) {
          const lower = mod.toLowerCase();
          if (lower === "alt" || lower === "option") resolvedMods |= 1;
          else if (lower === "control" || lower === "ctrl") resolvedMods |= 2;
          else if (lower === "meta" || lower === "cmd" || lower === "command") resolvedMods |= 4;
          else if (lower === "shift") resolvedMods |= 8;
        }
      }

      if (this.cdp.isAttached()) {
        await this.cdp.dispatchTrustedKeyPress(resolvedKey, {
          modifiers: resolvedMods,
          signal: opts.signal,
        });
      } else {
        this.host.webContents.sendInputEvent({ type: "keyDown", keyCode: resolvedKey });
        this.host.webContents.sendInputEvent({ type: "keyUp", keyCode: resolvedKey });
      }
      return { success: true, message: `Pressed key ${key}` };
    });
  }

  async editText(
    action: "select_all" | "select_range" | "copy" | "cut" | "paste" | "delete" | "clear" | "replace_selection",
    opts: {
      elementId?: string;
      text?: string;
      startOffset?: number;
      endOffset?: number;
      expectedVersion?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ success: boolean; message: string; text?: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      let isSensitive = false;
      if (opts.elementId) {
        const entry = await this.resolveAndValidateTarget(opts.elementId, {
          expectedVersion: opts.expectedVersion,
          signal: opts.signal,
        });
        isSensitive = Boolean(entry.isSensitive);
        if (entry.backendNodeId && this.cdp.isAttached()) {
          const box = await this.cdp
            .scrollIntoViewAndGetBox(entry.backendNodeId, {
              sessionId: entry.sessionId,
              frameId: entry.frameId,
              signal: opts.signal,
            })
            .catch(() => null);
          if (box) {
            await this.animateCursorTo(box.centerX, box.centerY, `Edit: ${action}`, opts.signal);
          }
          await this.cdp.send("DOM.focus", { backendNodeId: entry.backendNodeId }, entry.sessionId, 3_000, opts.signal);
        } else if (entry.fallbackKey) {
          await this.host.webContents.executeJavaScript(
            `(() => { const el = globalThis.__bwzReadonlyNodes?.get(${JSON.stringify(entry.fallbackKey)}); el?.scrollIntoView?.({ block: 'center' }); el?.focus?.(); })()`,
            true,
          );
        }
      }

      if ((action === "copy" || action === "cut") && isSensitive) {
        return { success: false, message: "Cannot copy or cut from a password/sensitive input." };
      }

      const wc = this.host.webContents;
      const mod = process.platform === "darwin" ? 4 : 2;

      if (action === "select_all") {
        if (this.cdp.isAttached()) {
          await this.cdp.dispatchTrustedKeyPress("a", {
            code: "KeyA",
            windowsVirtualKeyCode: 65,
            modifiers: mod,
            signal: opts.signal,
          });
        } else {
          await wc.executeJavaScript(`(() => {
            const ae = document.activeElement;
            if (ae && typeof ae.select === 'function') ae.select();
            else document.execCommand?.('selectAll');
          })()`, true);
        }
        return { success: true, message: "Selected all text." };
      }

      if (action === "select_range") {
        const start = Math.max(0, Math.floor(opts.startOffset ?? 0));
        const end = Math.max(start, Math.floor(opts.endOffset ?? start));
        const selected = (await wc.executeJavaScript(
          `(() => {
            const ae = document.activeElement;
            if (ae && typeof ae.setSelectionRange === 'function') {
              ae.setSelectionRange(${start}, ${end});
              return String(ae.value ?? '').slice(${start}, ${end});
            }
            return '';
          })()`,
          true,
        )) as string;
        return {
          success: true,
          message: `Selected range [${start}, ${end}] (${selected.length} chars).`,
          text: isSensitive ? "[REDACTED]" : redactBrowserText(selected, this.secrets),
        };
      }

      if (action === "copy") {
        const copied = (await wc.executeJavaScript(
          `(() => {
            const ae = document.activeElement;
            if (ae && (ae.type || '').toLowerCase() === 'password') return null;
            if (ae && typeof ae.selectionStart === 'number' && typeof ae.selectionEnd === 'number' && typeof ae.value === 'string') {
              return ae.value.slice(ae.selectionStart, ae.selectionEnd);
            }
            return String(window.getSelection?.()?.toString?.() ?? '');
          })()`,
          true,
        )) as string | null;
        if (copied === null) {
          return { success: false, message: "Cannot copy from a password field." };
        }
        const safeCopied = redactBrowserText(copied, this.secrets);
        try {
          const { clipboard } = await import("electron");
          clipboard.writeText(safeCopied);
        } catch {
          // Ignore clipboard unavailable in headless unit tests
        }
        return {
          success: true,
          message: `Copied ${safeCopied.length} chars.`,
          text: safeCopied,
        };
      }

      if (action === "cut") {
        const cutRes = (await wc.executeJavaScript(
          `(() => {
            const ae = document.activeElement;
            if (ae && (ae.type || '').toLowerCase() === 'password') return { blocked: true };
            if (ae && typeof ae.selectionStart === 'number' && typeof ae.selectionEnd === 'number' && typeof ae.value === 'string') {
              const s = ae.selectionStart;
              const e = ae.selectionEnd;
              const text = ae.value.slice(s, e);
              ae.setRangeText('', s, e, 'start');
              ae.dispatchEvent(new Event('input', { bubbles: true }));
              ae.dispatchEvent(new Event('change', { bubbles: true }));
              return { text };
            }
            const sel = window.getSelection?.();
            const text = sel ? sel.toString() : '';
            if (sel && sel.rangeCount > 0) sel.deleteFromDocument();
            return { text };
          })()`,
          true,
        )) as { blocked?: boolean; text?: string };
        if (cutRes.blocked) {
          return { success: false, message: "Cannot cut from a password field." };
        }
        const safeCut = redactBrowserText(cutRes.text ?? "", this.secrets);
        try {
          const { clipboard } = await import("electron");
          clipboard.writeText(safeCut);
        } catch {
          // Ignore clipboard unavailable
        }
        return {
          success: true,
          message: `Cut ${safeCut.length} chars.`,
          text: safeCut,
        };
      }

      if (action === "delete" || action === "clear") {
        if (action === "clear" && this.cdp.isAttached()) {
          await this.cdp.dispatchTrustedKeyPress("a", {
            code: "KeyA",
            windowsVirtualKeyCode: 65,
            modifiers: mod,
            signal: opts.signal,
          });
        }
        if (this.cdp.isAttached()) {
          await this.cdp.dispatchTrustedKeyPress("Backspace", {
            code: "Backspace",
            windowsVirtualKeyCode: 8,
            signal: opts.signal,
          });
        } else {
          await wc.executeJavaScript(`(() => {
            const ae = document.activeElement;
            if (!ae) return;
            if ('value' in ae) {
              if (${action === "clear"}) ae.value = '';
              else if (typeof ae.selectionStart === 'number' && typeof ae.selectionEnd === 'number') {
                ae.setRangeText('', Math.max(0, ae.selectionStart === ae.selectionEnd ? ae.selectionStart - 1 : ae.selectionStart), ae.selectionEnd, 'start');
              }
              ae.dispatchEvent(new Event('input', { bubbles: true }));
            } else if (ae.isContentEditable && ${action === "clear"}) {
              ae.textContent = '';
            }
          })()`, true);
        }
        return {
          success: true,
          message: action === "clear" ? "Cleared text field." : "Deleted selected text.",
        };
      }

      // paste or replace_selection
      let pasteText = opts.text;
      if (pasteText === undefined) {
        try {
          const { clipboard } = await import("electron");
          pasteText = await Promise.resolve(clipboard.readText());
        } catch {
          pasteText = "";
        }
      }
      if (!pasteText) {
        return { success: false, message: "No text supplied or available on clipboard to paste." };
      }
      if (this.cdp.isAttached()) {
        await this.cdp.send("Input.insertText", { text: pasteText }, undefined, 4_000, opts.signal);
      } else {
        await wc.insertText(pasteText);
      }
      return {
        success: true,
        message: `Pasted ${pasteText.length} chars.`,
      };
    });
  }

  async resolveControlsAtPoint(
    x: number,
    y: number,
    signal?: AbortSignal,
  ): Promise<{ backendNodeId: number; controls: Array<{ role: string; name: string }> } | null> {
    if (!this.cdp.isAttached()) {
      await this.cdp.ensureAttached(signal);
    }
    const found = await this.cdp.resolveControlsAtPoint(x, y, signal);
    if (!found) return null;
    return {
      backendNodeId: found.backendNodeId,
      controls: found.controls.map((c) => ({
        role: c.role,
        name: redactBrowserText(c.name, this.secrets).slice(0, 300),
      })),
    };
  }

  /**
   * Inspects target semantic control + identity + ancestor `<form>` submission target (`{ method, to }`)
   * before committing actions so `ToolExecutor` can bind and verify HMAC `expectTarget` anti-TOCTOU tokens.
   */
  async inspectTarget(
    query: {
      selector?: string;
      x?: number;
      y?: number;
      enter?: boolean;
      focused?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<{
    controls: Array<{ role: string; name: string }>;
    identity: Record<string, unknown> | null;
    submits?: { method: string; to: string } | null;
    isSensitive?: boolean;
  }> {
    this.assertActive(signal);
    const enter = Boolean(query.enter);

    if (query.selector) {
      const { ref } = this.parseRefToken(query.selector);
      const entry = this.refs.get(ref);
      if (entry) {
        let submits: { method: string; to: string } | null | undefined;
        if (entry.backendNodeId && this.cdp.isAttached()) {
          submits = await this.cdp.inspectFormSubmits(entry.backendNodeId, {
            enter,
            sessionId: entry.sessionId,
            signal,
          });
        }
        return {
          controls: [{ role: entry.role, name: redactBrowserText(entry.name, this.secrets).slice(0, 300) }],
          identity: {
            ref: entry.ref,
            version: entry.version,
            ...(entry.backendNodeId ? { backendNodeId: entry.backendNodeId } : {}),
            ...(entry.loaderId ? { loaderId: entry.loaderId } : {}),
          },
          ...(submits ? { submits: { method: submits.method, to: redactBrowserUrl(submits.to, this.secrets) } } : {}),
          ...(entry.isSensitive ? { isSensitive: true } : {}),
        };
      }
      if (this.cdp.isAttached()) {
        const backendNodeId = await this.cdp
          .querySelectorBackendNode(query.selector, undefined, signal)
          .catch(() => null);
        if (backendNodeId) {
          const submits = await this.cdp.inspectFormSubmits(backendNodeId, { enter, signal });
          return {
            controls: [],
            identity: { selector: query.selector, backendNodeId },
            ...(submits ? { submits: { method: submits.method, to: redactBrowserUrl(submits.to, this.secrets) } } : {}),
          };
        }
      }
      return { controls: [], identity: null };
    }

    if (typeof query.x === "number" && typeof query.y === "number" && Number.isFinite(query.x) && Number.isFinite(query.y)) {
      const found = await this.resolveControlsAtPoint(query.x, query.y, signal).catch(() => null);
      if (!found) return { controls: [], identity: null };
      const submits = await this.cdp.inspectFormSubmits(found.backendNodeId, { enter, signal });
      return {
        controls: found.controls,
        identity: { backendNodeId: found.backendNodeId, x: Math.round(query.x), y: Math.round(query.y) },
        ...(submits ? { submits: { method: submits.method, to: redactBrowserUrl(submits.to, this.secrets) } } : {}),
      };
    }

    return { controls: [], identity: { kind: "page" } };
  }

  /**
   * Resolves a link or control `href` safely for `tab_download`, or returns `null` when non-link control.
   */
  async resolveLinkHref(selectorOrRef: string, signal?: AbortSignal): Promise<string | null> {
    this.assertActive(signal);
    const { ref } = this.parseRefToken(selectorOrRef);
    const entry = this.refs.get(ref);
    if (entry?.backendNodeId && this.cdp.isAttached()) {
      const resolved = await this.cdp
        .send<{ object?: { objectId?: string } }>(
          "DOM.resolveNode",
          { backendNodeId: entry.backendNodeId },
          entry.sessionId,
          3_000,
          signal,
        )
        .catch(() => null);
      const objectId = resolved?.object?.objectId;
      if (objectId) {
        const call = await this.cdp
          .send<{ result?: { value?: unknown } }>(
            "Runtime.callFunctionOn",
            {
              objectId,
              returnByValue: true,
              functionDeclaration: `function() { return this && this.href ? String(this.href) : (this && this.getAttribute ? this.getAttribute('href') : null); }`,
            },
            entry.sessionId,
            3_000,
            signal,
          )
          .catch(() => null);
        return typeof call?.result?.value === "string" && call.result.value.trim()
          ? call.result.value.trim()
          : null;
      }
    }
    const raw = (await this.host.webContents
      .executeJavaScript(
        `(() => {
          const el = ${entry?.fallbackKey ? `globalThis.__bwzReadonlyNodes?.get(${JSON.stringify(entry.fallbackKey)})` : `document.querySelector(${JSON.stringify(selectorOrRef)})`};
          if (!el) return null;
          return el.href || el.getAttribute?.('href') || null;
        })()`,
        true,
      )
      .catch(() => null)) as unknown;
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  }

  /**
   * Attaches local file(s) onto a `<input type="file">` via CDP `DOM.setFileInputFiles`.
   */
  async uploadFile(
    selectorOrRef: string,
    filePaths: string[],
    opts: { expectedVersion?: number; signal?: AbortSignal } = {},
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      await this.cdp.ensureAttached(opts.signal);
      let backendNodeId: number | undefined;
      let sessionId: string | undefined;

      const parsed = this.parseRefToken(selectorOrRef);
      if (this.refs.has(parsed.ref)) {
        const entry = await this.resolveAndValidateTarget(selectorOrRef, {
          expectedVersion: opts.expectedVersion,
          signal: opts.signal,
        });
        backendNodeId = entry.backendNodeId;
        sessionId = entry.sessionId;
      } else {
        const found = await this.cdp.querySelectorBackendNode(selectorOrRef, undefined, opts.signal);
        if (found) backendNodeId = found;
      }

      if (!backendNodeId) {
        throw new BrowserTargetChangedError(`File upload target ${selectorOrRef} not found.`);
      }
      await this.cdp.setFileInputFiles(backendNodeId, filePaths, sessionId, opts.signal);
      return {
        success: true,
        message: `Attached ${filePaths.length} file(s) to ${selectorOrRef}`,
      };
    });
  }

  async evaluateScript(
    script: string,
    opts: { readOnly?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ value: unknown; text: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      const readOnly = opts.readOnly ?? true;
      await this.cdp.ensureAttached(opts.signal);

      const res = await this.cdp.send<{
        result?: { subtype?: string; value?: unknown };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(
        "Runtime.evaluate",
        readOnly
          ? {
              expression: script,
              throwOnSideEffect: true,
              returnByValue: true,
              awaitPromise: false,
              timeout: 5_000,
            }
          : {
              expression: script,
              returnByValue: true,
              awaitPromise: true,
              timeout: 15_000,
            },
        undefined,
        readOnly ? 6_000 : 16_000,
        opts.signal,
      );

      if (readOnly && (res?.exceptionDetails || res?.result?.subtype === "promise")) {
        throw new BrowserScriptWritesError(
          "Script modified DOM/state or requires async execution during read-only probe.",
        );
      }
      if (res?.exceptionDetails) {
        const msg =
          res.exceptionDetails.exception?.description ??
          res.exceptionDetails.text ??
          "Script evaluation failed.";
        throw new Error(redactBrowserText(msg, this.secrets));
      }

      const serialized = JSON.stringify(res?.result?.value ?? null) ?? "null";
      const safe = redactBrowserText(serialized, this.secrets);
      return {
        value: res?.result?.value,
        text: `Script result (JSON):\n${safe}`,
      };
    });
  }

  async checkCheckbox(
    elementId: string,
    checked: boolean,
    opts: { expectedVersion?: number; signal?: AbortSignal } = {},
  ): Promise<{ success: boolean; message: string }> {
    const entry = await this.resolveAndValidateTarget(elementId, {
      expectedVersion: opts.expectedVersion,
      signal: opts.signal,
    });
    if (entry.checked === checked) {
      return {
        success: true,
        message: `${entry.ref} is already ${checked ? "checked" : "unchecked"}`,
      };
    }
    const clicked = await this.clickElement(entry.ref, {
      expectedVersion: entry.version,
      signal: opts.signal,
    });
    entry.checked = checked;
    return {
      success: clicked.success,
      message: clicked.success
        ? `${checked ? "Checked" : "Unchecked"} ${entry.ref}`
        : clicked.message,
    };
  }

  async dragElement(
    source: string | { x: number; y: number },
    destination: string | { x: number; y: number },
    opts: { expectedVersion?: number; signal?: AbortSignal } = {},
  ): Promise<{ success: boolean; message: string }> {
    const rev = this.host.agentOperations.getGeneration();
    return this.host.agentOperations.run(rev, async () => {
      this.assertActive(opts.signal);
      const resolvePoint = async (
        target: string | { x: number; y: number },
        ver?: number,
      ): Promise<{ x: number; y: number; label: string }> => {
        if (typeof target !== "string") {
          return { x: target.x, y: target.y, label: `(${target.x}, ${target.y})` };
        }
        const entry = await this.resolveAndValidateTarget(target, {
          expectedVersion: ver,
          signal: opts.signal,
        });
        if (entry.backendNodeId && this.cdp.isAttached()) {
          const box = await this.cdp.scrollIntoViewAndGetBox(entry.backendNodeId, {
            sessionId: entry.sessionId,
            frameId: entry.frameId,
            signal: opts.signal,
          });
          if (!box) throw new BrowserTargetChangedError(`Drag target ${entry.ref} has no box.`);
          return { x: box.centerX, y: box.centerY, label: entry.ref };
        }
        if (entry.controlBox && entry.controlBox.width > 0) {
          return {
            x: Math.round(entry.controlBox.x + entry.controlBox.width / 2),
            y: Math.round(entry.controlBox.y + entry.controlBox.height / 2),
            label: entry.ref,
          };
        }
        throw new BrowserTargetChangedError(`Drag target ${entry.ref} has no coordinates.`);
      };

      const start = await resolvePoint(source, opts.expectedVersion);
      const end = await resolvePoint(destination);
      await this.animateCursorTo(start.x, start.y, "Drag", opts.signal);
      await this.cdp.ensureAttached(opts.signal).catch(() => {});

      if (this.cdp.isAttached()) {
        await this.cdp.dispatchTrustedMouseMove(start.x, start.y, opts.signal);
        this.host.setAgentCursor({ x: start.x, y: start.y, label: "Drag", clicking: true, visible: true });
        await this.cdp.send(
          "Input.dispatchMouseEvent",
          { type: "mousePressed", x: start.x, y: start.y, button: "left", clickCount: 1, buttons: 1 },
          undefined,
          3_000,
          opts.signal,
        );
        const steps = 6;
        for (let i = 1; i <= steps; i += 1) {
          const mx = Math.round(start.x + ((end.x - start.x) * i) / steps);
          const my = Math.round(start.y + ((end.y - start.y) * i) / steps);
          this.host.setAgentCursor({ x: mx, y: my, label: "Drag", clicking: true, visible: true });
          await this.cdp.dispatchTrustedMouseMove(mx, my, opts.signal);
        }
        await this.cdp.send(
          "Input.dispatchMouseEvent",
          { type: "mouseReleased", x: end.x, y: end.y, button: "left", clickCount: 1, buttons: 0 },
          undefined,
          3_000,
          opts.signal,
        );
        this.host.setAgentCursor({ x: end.x, y: end.y, label: "Drag", clicking: false, visible: true });
      } else {
        const wc = this.host.webContents;
        this.host.setAgentCursor({ x: start.x, y: start.y, label: "Drag", clicking: true, visible: true });
        wc.sendInputEvent({ type: "mouseMove", x: start.x, y: start.y });
        wc.sendInputEvent({ type: "mouseDown", x: start.x, y: start.y, button: "left", clickCount: 1 });
        this.host.setAgentCursor({ x: end.x, y: end.y, label: "Drag", clicking: true, visible: true });
        wc.sendInputEvent({ type: "mouseMove", x: end.x, y: end.y });
        wc.sendInputEvent({ type: "mouseUp", x: end.x, y: end.y, button: "left", clickCount: 1 });
        this.host.setAgentCursor({ x: end.x, y: end.y, label: "Drag", clicking: false, visible: true });
      }
      return {
        success: true,
        message: `Dragged ${start.label} -> ${end.label}`,
      };
    });
  }

  async waitFor(options: TabWaitOptions, signal?: AbortSignal): Promise<TabWaitResult> {
    this.assertActive(signal);
    return await waitForPageCondition(this.host.webContents, this.cdp, options, signal);
  }

  getActiveDialog(): { type: string; message: string } | null {
    const dlg = this.cdp.getActiveDialog();
    if (!dlg) return null;
    return {
      type: dlg.type,
      message: redactBrowserText(dlg.message, this.secrets),
    };
  }

  async acceptDialog(
    promptText?: string,
    signal?: AbortSignal,
  ): Promise<{ success: boolean; message: string }> {
    this.assertActive(signal);
    await this.cdp.handleJavaScriptDialog(true, promptText, signal);
    return { success: true, message: "Accepted active browser dialog." };
  }

  async dismissDialog(signal?: AbortSignal): Promise<{ success: boolean; message: string }> {
    this.assertActive(signal);
    await this.cdp.handleJavaScriptDialog(false, undefined, signal);
    return { success: true, message: "Dismissed active browser dialog." };
  }

  async enableFileChooserInterception(): Promise<void> {
    if (this.fileChooserInterceptEnabled) return;
    const wc = this.host.webContents;
    if (wc.isDestroyed()) return;
    await this.cdp.ensureAttached();
    await this.cdp.send("Page.setInterceptFileChooserDialog", { enabled: true });
    this.fileChooserInterceptEnabled = true;
  }

  async disableFileChooserInterception(): Promise<void> {
    if (!this.fileChooserInterceptEnabled) return;
    this.fileChooserInterceptEnabled = false;
    const wc = this.host.webContents;
    if (!wc.isDestroyed() && this.cdp.isAttached()) {
      await this.cdp
        .send("Page.setInterceptFileChooserDialog", { enabled: false })
        .catch(() => {});
    }
  }

  async setWithoutPasskeysInitScript(enabled: boolean, source: string): Promise<void> {
    const wc = this.host.webContents;
    if (wc.isDestroyed()) return;
    if (enabled && !this.cdp.isAttached()) {
      await this.cdp.ensureAttached().catch(() => {});
    }
    await this.cdp.setWithoutPasskeysEnabled(enabled, source).catch(() => {});
  }
}
