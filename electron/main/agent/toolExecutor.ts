import crypto from "node:crypto";
import fsp from "node:fs/promises";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import type { WebContents } from "electron";
import type { BrowserSettings } from "../../../shared/types";
import type { AgentToolDefinition, TaskPort, ToolExecutionOutput } from "../ports";
import { pageIsProtected } from "../core/driveStateMachine";
import { BrowserTargetChangedError } from "../browser/cdpSession";
import type { TabPoolManager, TabRuntime } from "../browser/tabManager";
import { createTabPageDiffer } from "../browser/pageDiff";
import { assertSafeUrlForLLM, redactSensitiveUrlParams } from "../browser/urlUtils";
import { getCurrentAdmissionGate } from "./admissions";
import {
  BrowserScriptWritesError,
  runBrowserScript,
  stepCommitsState,
  type BrowserRunAction,
} from "./browserRun";
import {
  DownloadQuarantine,
  MAX_BROWSER_DOWNLOAD_BYTES,
  waitForElectronDownloadItem,
  type TabWaitOptions,
} from "./browserWatch";
import type { AgentRateLimiter } from "./rateLimiter";
import { TaskCoordinator } from "./tasks";
import { withoutCard } from "./toolProgress";
import type { UserRequestsManager } from "./userRequests";

export type { AgentToolDefinition, ToolExecutionOutput };

const BLOB_DOWNLOAD_CHUNK_BYTES = 4 * 1024 * 1024;

async function readPageBlobDownload(
  webContents: WebContents,
  blobUrl: string,
  expectedOrigin: string,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; mimeType: string } | { tooLarge: true }> {
  signal?.throwIfAborted();
  const key = `__bwz_download_${crypto.randomUUID().replace(/-/g, "")}`;
  try {
    const metadata = await webContents.executeJavaScript(`(async () => {
      if (location.origin !== ${JSON.stringify(expectedOrigin)}) throw new Error("Page origin changed.");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      try {
        const response = await fetch(${JSON.stringify(blobUrl)}, { signal: controller.signal });
        if (!response.ok) throw new Error("Blob URL is no longer available.");
        const declaredLength = Number(response.headers.get("content-length"));
        if (Number.isFinite(declaredLength) && declaredLength > ${MAX_BROWSER_DOWNLOAD_BYTES}) {
          return { tooLarge: true };
        }
        const blob = await response.blob();
        if (blob.size > ${MAX_BROWSER_DOWNLOAD_BYTES}) return { tooLarge: true };
        const bytes = new Uint8Array(await blob.arrayBuffer());
        Object.defineProperty(globalThis, ${JSON.stringify(key)}, {
          value: bytes, configurable: true, enumerable: false,
        });
        return { size: bytes.byteLength, mimeType: blob.type || "application/octet-stream" };
      } finally {
        clearTimeout(timer);
      }
  })()`) as { size?: unknown; mimeType?: unknown; tooLarge?: unknown };

    signal?.throwIfAborted();
    if (metadata?.tooLarge === true) return { tooLarge: true };
    if (
      !metadata ||
      !Number.isSafeInteger(metadata.size) ||
      (metadata.size as number) < 0 ||
      (metadata.size as number) > MAX_BROWSER_DOWNLOAD_BYTES
    ) {
      throw new Error("The browser returned invalid blob download metadata.");
    }

    const expectedSize = metadata.size as number;
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < expectedSize; offset += BLOB_DOWNLOAD_CHUNK_BYTES) {
      signal?.throwIfAborted();
      const expectedChunkBytes = Math.min(
        BLOB_DOWNLOAD_CHUNK_BYTES,
        expectedSize - offset,
      );
      const encoded = (await webContents.executeJavaScript(`(() => {
        const bytes = globalThis[${JSON.stringify(key)}];
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== ${expectedSize}) {
          throw new Error("Blob download data expired.");
        }
        const part = bytes.subarray(${offset}, ${offset + BLOB_DOWNLOAD_CHUNK_BYTES});
        let binary = "";
        for (let index = 0; index < part.length; index += 32768) {
          binary += String.fromCharCode(...part.subarray(index, index + 32768));
        }
        return btoa(binary);
      })()`)) as unknown;
      if (typeof encoded !== "string") throw new Error("The browser returned an invalid blob chunk.");
      if (encoded.length > Math.ceil(expectedChunkBytes / 3) * 4) {
        throw new Error("The browser returned an oversized blob chunk.");
      }
      const chunk = Buffer.from(encoded, "base64");
      if (chunk.byteLength !== expectedChunkBytes) {
        throw new Error("Blob download chunk size check failed.");
      }
      chunks.push(chunk);
    }
    signal?.throwIfAborted();
    const bytes = Buffer.concat(chunks);
    if (bytes.byteLength !== expectedSize) throw new Error("Blob download size check failed.");
    return {
      bytes,
      mimeType:
        typeof metadata.mimeType === "string" ? metadata.mimeType : "application/octet-stream",
    };
  } finally {
    if (!webContents.isDestroyed()) {
      await webContents.executeJavaScript(`delete globalThis[${JSON.stringify(key)}]`).catch(() => {});
    }
  }
}

export const AGENT_TOOL_DEFINITIONS: AgentToolDefinition[] = [
  {
    name: "tab_list",
    description: "List all open browser tabs with IDs, titles, URLs, and current control mode.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "tab_open",
    description: "Open a new browser tab at a given HTTPS/HTTP URL and claim AI drive control.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Target URL to open." },
        focus: { type: "boolean", description: "Whether to focus the new tab immediately." },
      },
      required: ["url"],
    },
  },
  {
    name: "tab_navigate",
    description: "Navigate an existing tab to a new URL, paced by the domain rate limiter.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        url: { type: "string" },
      },
      required: ["tabId", "url"],
    },
  },
  {
    name: "tab_focus",
    description: "Switch the visible active tab in the browser window.",
    parameters: {
      type: "object",
      properties: { tabId: { type: "string" } },
      required: ["tabId"],
    },
  },
  {
    name: "tab_close",
    description: "Close an existing tab by tabId.",
    parameters: {
      type: "object",
      properties: { tabId: { type: "string" } },
      required: ["tabId"],
    },
  },
  {
    name: "tab_read",
    description:
      "Read the Accessibility tree semantic elements with @eN refs (zero DOM mutation), focused element info, visible text excerpt, and a viewport screenshot.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        selector: { type: "string" },
        includeScreenshot: { type: "boolean" },
        full: { type: "boolean" },
        diff: { type: "boolean" },
        offset: { type: "number" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_diff",
    description:
      "Inspect an incremental LCS line diff of a tab's interactive controls and text since the previous read/diff (returns unchanged notice or only Added/Removed lines unless full=true).",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        full: { type: "boolean" },
        includeScreenshot: { type: "boolean" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_read_markdown",
    description:
      "Extract clean readable Markdown from the main article/body of a tab.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_find_by_text",
    description: "Search visible page text lines by substring or regex with surrounding context.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        text: { type: "string" },
        ignoreCase: { type: "boolean" },
      },
      required: ["tabId", "text"],
    },
  },
  {
    name: "tab_click",
    description: "Click by semantic ref (`@e12`), an exact accessible role and name from the latest tab_read (unique match or explicit zero-based index), or viewport coordinates via native trusted CDP input.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        role: { type: "string", description: "Exact accessibility role, such as button or textbox." },
        name: { type: "string", description: "Exact accessible name from the latest tab_read." },
        index: { type: "integer", minimum: 0, description: "Zero-based index when the exact role and name match multiple controls." },
        expectedVersion: { type: "number" },
        x: { type: "number" },
        y: { type: "number" },
        doubleClick: { type: "boolean" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_hover",
    description: "Move pointer to a semantic ref, an exact accessible role and name from the latest tab_read, or viewport coordinates.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        index: { type: "integer", minimum: 0 },
        expectedVersion: { type: "number" },
        x: { type: "number" },
        y: { type: "number" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_type",
    description: "Type into an input by semantic ref or exact accessible role and name from the latest tab_read. Never read passwords back.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        index: { type: "integer", minimum: 0 },
        expectedVersion: { type: "number" },
        text: { type: "string" },
        replace: { type: "boolean" },
      },
      required: ["tabId", "text"],
    },
  },
  {
    name: "tab_select",
    description: "Select an option on a <select> element addressed by semantic ref or exact accessible role and name from the latest tab_read.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        index: { type: "integer", minimum: 0 },
        expectedVersion: { type: "number" },
        option: { type: "string" },
      },
      required: ["tabId", "option"],
    },
  },
  {
    name: "tab_scroll",
    description: "Smoothly scroll the viewport or a scrollable container addressed by semantic ref or exact accessible role and name.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        deltaY: { type: "number" },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        index: { type: "integer", minimum: 0 },
      },
      required: ["tabId", "deltaY"],
    },
  },
  {
    name: "tab_wait",
    description:
      "Wait deterministically for load, domcontentloaded, networkidle, URL pattern, visible text, selector presence, or fixed milliseconds.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        load: { type: "string", enum: ["load", "domcontentloaded", "networkidle"] },
        url: { type: "string" },
        text: { type: "string" },
        selector: { type: "string" },
        waitMs: { type: "number" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_evaluate",
    description:
      "Evaluate JavaScript on the page. Always probes read-only first (throwOnSideEffect=true); requests Trust approval if DOM/state writes occur.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        script: { type: "string" },
      },
      required: ["tabId", "script"],
    },
  },
  {
    name: "tab_press_key",
    description: "Dispatch a native trusted key press, optionally focusing a semantic ref or exact accessible role and name.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        key: { type: "string" },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        index: { type: "integer", minimum: 0 },
        expectedVersion: { type: "number" },
        modifiers: { type: "number" },
      },
      required: ["tabId", "key"],
    },
  },
  {
    name: "tab_check",
    description: "Check or uncheck a checkbox or switch by semantic ref or exact accessible role and name from the latest tab_read.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        index: { type: "integer", minimum: 0 },
        checked: { type: "boolean" },
        expectedVersion: { type: "number" },
      },
      required: ["tabId", "checked"],
    },
  },
  {
    name: "tab_drag",
    description:
      "Drag between semantic refs or exact accessible role and name pairs from the latest tab_read using native trusted mouse events. Use indexes when a name is repeated.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        index: { type: "integer", minimum: 0 },
        targetElementId: { type: "string" },
        targetRole: { type: "string" },
        targetName: { type: "string" },
        targetIndex: { type: "integer", minimum: 0 },
        expectedVersion: { type: "number" },
        targetExpectedVersion: { type: "number" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_download",
    description:
      "Download a file by URL, link/button control addressed by semantic ref or exact accessible role/name from the latest tab_read, or the PDF currently open in the tab into DownloadQuarantine (<= 50 MiB, SHA-256 verified, Windows Mark-of-the-Web stamped). Same-origin blob links are supported. `name` optionally sets the saved filename.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        url: { type: "string" },
        elementId: { type: "string" },
        linkRole: { type: "string", description: "Accessible role of the link or download control, such as link or button." },
        linkName: { type: "string", description: "Exact accessible name of the link or download control from the latest tab_read." },
        linkIndex: { type: "integer", minimum: 0, description: "Zero-based match index when this exact role and name occur more than once." },
        expectedVersion: { type: "number" },
        name: { type: "string" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_upload",
    description:
      "Upload a local file (<= 50 MiB, regular non-symlink file) into an `<input type=\"file\">` addressed by semantic ref, exact accessible role/name from the latest tab_read, or CSS selector after Trust commit approval.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        elementId: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        index: { type: "integer", minimum: 0 },
        selector: { type: "string" },
        filePath: { type: "string" },
        expectedVersion: { type: "number" },
      },
      required: ["tabId", "filePath"],
    },
  },
  {
    name: "tab_accept_dialog",
    description: "Accept an open JavaScript alert/confirm/prompt dialog via native CDP (`Page.handleJavaScriptDialog`).",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        text: { type: "string" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_dismiss_dialog",
    description: "Dismiss an open JavaScript alert/confirm/prompt dialog via native CDP (`Page.handleJavaScriptDialog`).",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "tab_run",
    description:
      "Execute multi-step browser automation loops (pagination, table extraction, multi-filter sequences) in one isolated zero-network, zero-codegen VM script using frozen `page` RPC methods (max 20 steps, 60s timeout).",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        code: { type: "string" },
      },
      required: ["tabId", "code"],
    },
  },
  {
    name: "tab_request_takeover",
    description: "Hand control of a tab temporarily to the human user and wait until handed back.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        reason: { type: "string" },
      },
      required: ["tabId", "reason"],
    },
  },
  {
    name: "tab_request_sign_in",
    description:
      "Trigger a protected HTTPS sign-in takeover. Passwords & OTP inputs are wiped before hand-back.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        reason: { type: "string" },
      },
      required: ["tabId", "reason"],
    },
  },
  {
    name: "tab_request_payment",
    description:
      "Trigger a protected HTTPS payment takeover. Payment document is cleared to blank on hand-back.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        reason: { type: "string" },
      },
      required: ["tabId", "reason"],
    },
  },
  {
    name: "ask_user",
    description: "Ask the user a structured question with choices and pause attached tab automation.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        options: { type: "array", items: { type: "string" } },
        tabId: { type: "string" },
      },
      required: ["prompt"],
    },
  },
  {
    name: "task",
    description:
      "Create, update, finish, list, reply to, or stop persistent background tasks with revision locks and wake_check monitors.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["start", "update", "finish", "list", "reply", "stop"],
        },
        id: { type: "string" },
        title: { type: "string" },
        doneWhen: { type: "string" },
        key: { type: "string" },
        now: { type: "string" },
        brief: { type: "string" },
        steps: { type: "array", items: { type: "string" } },
        stepIndex: { type: "number" },
        waitingFor: { type: "array", items: { type: "object" } },
        nextCheck: { type: "string" },
        wakeCheck: { type: "object" },
        status: { type: "string", enum: ["done", "cancelled"] },
        result: { type: "string" },
        verified: { type: "string" },
        ids: { type: "array", items: { type: "string" } },
        retry: { type: "boolean" },
      },
      required: ["action"],
    },
  },
  {
    name: "send_message",
    description:
      "Deliver a final result, progress update, or handoff acknowledgement to the owner. `intent: 'final'` auto-settles completed tasks cleanly.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string" },
        intent: { type: "string", enum: ["update", "final", "handoff"] },
        replyToMessageId: { type: "string" },
        presentation: { type: "object" },
      },
    },
  },
];

const PRESENTATION_TYPES = new Set([
  "items",
  "compare",
  "schedule",
  "facts",
  "draft",
  "flights",
]);

/**
 * Validates structured `presentation` cards strictly at `/presentation/*` before
 * delivery; invalid repeats trigger `withoutCard` plain-text fallback.
 */
export function validateSendMessagePresentation(presentation: unknown): string[] {
  if (!presentation || typeof presentation !== "object" || Array.isArray(presentation)) {
    return ["/presentation: must be an object"];
  }
  const obj = presentation as Record<string, unknown>;
  const issues: string[] = [];
  if (obj.version !== 1) issues.push("/presentation/version: expected 1");
  if (typeof obj.type !== "string" || !PRESENTATION_TYPES.has(obj.type)) {
    issues.push("/presentation/type: unsupported card type");
  }
  if (typeof obj.title !== "string" || !obj.title.trim()) {
    issues.push("/presentation/title: non-empty string required");
  }
  if (obj.type === "items" && (!Array.isArray(obj.items) || obj.items.length === 0)) {
    issues.push("/presentation/items: non-empty array required");
  }
  if (obj.type === "schedule" && (!Array.isArray(obj.items) || obj.items.length === 0)) {
    issues.push("/presentation/items: non-empty array required");
  }
  if (obj.type === "flights" && (!Array.isArray(obj.options) || obj.options.length === 0)) {
    issues.push("/presentation/options: non-empty array required");
  }
  if (
    obj.type === "compare" &&
    (!Array.isArray(obj.columns) || obj.columns.length === 0 || !Array.isArray(obj.rows))
  ) {
    issues.push("/presentation/columns: columns and rows arrays required");
  }
  if (obj.type === "facts" && !Array.isArray(obj.stats) && !Array.isArray(obj.items)) {
    issues.push("/presentation/stats: stats or items array required");
  }
  return issues.slice(0, 5);
}

type ToolAdmissionMode = "read" | "pause" | "mutate";

const TOOL_ADMISSION_MODES: Record<string, ToolAdmissionMode> = {
  tab_list: "read",
  tab_read: "read",
  tab_diff: "read",
  tab_wait: "read",
  tab_read_markdown: "read",
  tab_find_by_text: "read",
  tab_request_takeover: "pause",
  tab_request_sign_in: "pause",
  tab_request_payment: "pause",
  ask_user: "pause",
};

export function wrapUntrusted(tag: string, content: string): string {
  const safe = content.replace(/<\/?[a-zA-Z0-9_-]+>/g, (m) => m.replace("<", "&lt;"));
  return `<untrusted_${tag}>\n${safe}\n</untrusted_${tag}>`;
}

/**
 * Browzzer `executeTabBuiltin` + `ToolExecutor`:
 * Enforces URL safety, takeover protection (`pageIsProtected`), rate-limiting,
 * and idempotent tool-call caching per toolCallId.
 */
async function waitForTabReady(
  tab: TabRuntime,
  maxWaitMs = 4500,
  signal?: AbortSignal,
): Promise<void> {
  const wc = tab.view?.webContents;
  if (!wc || wc.isDestroyed() || !wc.isLoadingMainFrame()) return;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      wc.off("did-stop-loading", finish);
      wc.off("did-fail-load", finish);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, maxWaitMs);
    wc.once("did-stop-loading", finish);
    wc.once("did-fail-load", finish);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

export interface CommitStepVerificationRequest {
  tab: TabRuntime;
  step: BrowserRunAction;
  sessionId: string;
  readOnlyFailed?: boolean;
  page?: {
    origin: string;
    url: string;
    target: string;
    controls: Array<{ role: string; name: string }>;
    submits?: { method: string; to: string } | null;
  };
  typed?: string[];
}

function isPublicDownloadHost(hostnameRaw: string): boolean {
  const host = hostnameRaw.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return false;
  }
  const family = isIP(host);
  if (family === 4) {
    const [a, b] = host.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0)
    );
  }
  if (family === 6) {
    const clean = host.split("%")[0];
    if (clean.startsWith("::ffff:")) {
      const mapped = clean.slice("::ffff:".length);
      if (isIP(mapped) === 4) return isPublicDownloadHost(mapped);
    }
    const halves = clean.split("::");
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves.length > 1 && halves[1] ? halves[1].split(":") : [];
    const groups = [
      ...left,
      ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"),
      ...right,
    ];
    if (groups.length !== 8) return false;
    const first = parseInt(groups[0], 16);
    return first >= 0x2000 && first < 0x4000 && !(first === 0x2001 && parseInt(groups[1], 16) === 0x0db8);
  }
  return true;
}

function assertSafeDownloadUrl(url: string): { ok: true; normalized: string } | { ok: false; reason: string } {
  const base = assertSafeUrlForLLM(url);
  if (!base.ok) return base;
  try {
    const parsed = new URL(base.normalized);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, reason: `Download requires an HTTP(S) URL (got ${parsed.protocol}).` };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, reason: "Download URLs cannot include embedded credentials." };
    }
    if (!isPublicDownloadHost(parsed.hostname)) {
      return { ok: false, reason: "Private or local network download targets are blocked." };
    }
    return { ok: true, normalized: parsed.toString() };
  } catch {
    return { ok: false, reason: "Invalid download URL." };
  }
}

function pageKeyForUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl;
  }
}

function resolveToolElementRef(
  tab: TabRuntime,
  input: Record<string, unknown>,
  target = false,
): string | undefined {
  const idKey = target ? "targetElementId" : "elementId";
  const roleKey = target ? "targetRole" : "role";
  const nameKey = target ? "targetName" : "name";
  const indexKey = target ? "targetIndex" : "index";
  const rawId = typeof input[idKey] === "string" ? String(input[idKey]).trim() : "";
  const role = input[roleKey];
  const name = input[nameKey];
  const roleProvided = role !== undefined;
  const nameProvided = name !== undefined;
  const indexProvided = input[indexKey] !== undefined;
  if (rawId && (roleProvided || nameProvided)) {
    throw new Error(`Provide ${idKey} or ${roleKey}/${nameKey}, not both.`);
  }
  if (!roleProvided && !nameProvided) {
    if (indexProvided) throw new Error(`${indexKey} requires an accessible role and name.`);
    return rawId || undefined;
  }
  if (typeof role !== "string" || typeof name !== "string") {
    throw new Error(`Accessible targeting requires both ${roleKey} and ${nameKey}.`);
  }
  const index = input[indexKey];
  if (index !== undefined && typeof index !== "number") {
    throw new Error(`${indexKey} must be a non-negative integer.`);
  }
  const result = tab.agentDOM.resolveAccessibleTarget({
    role,
    name,
    ...(typeof index === "number" ? { index } : {}),
  });
  const expectedVersion = input[target ? "targetExpectedVersion" : "expectedVersion"];
  if (typeof expectedVersion === "number" && expectedVersion !== result.version) {
    throw new BrowserTargetChangedError(
      `Accessible target changed: expected v${expectedVersion}, current is v${result.version}.`,
    );
  }
  return `${result.ref}#v${result.version}`;
}

export class ToolExecutor {
  private readonly tabPool: TabPoolManager;
  private readonly userRequests: UserRequestsManager;
  private readonly rateLimiter: AgentRateLimiter;
  private readonly getSettings: () => BrowserSettings;
  private readonly tasks?: TaskPort;
  private readonly confirmCommitStep?: (
    req: CommitStepVerificationRequest,
  ) => Promise<{ approved: boolean; pauseOutput?: unknown }>;
  private readonly downloadQuarantine: DownloadQuarantine;
  private readonly fetchImpl?: typeof fetch;
  private readonly targetHmacKey: Buffer;
  private readonly typedByTab = new Map<
    string,
    { pageKey: string; entries: string[]; pressing: boolean }
  >();
  private readonly pageDiffer = createTabPageDiffer();
  private readonly lastDiffResetGen = new Map<string, number>();
  private readonly resultCache = new Map<string, ToolExecutionOutput>();

  private computeTargetDigest(input: {
    url: string;
    action: string;
    key?: string;
    details: {
      controls: Array<{ role: string; name: string }>;
      identity: Record<string, unknown> | null;
      submits?: { method: string; to: string } | null;
    } | null;
  }): string {
    return crypto
      .createHmac("sha256", this.targetHmacKey)
      .update(
        JSON.stringify({
          url: input.url,
          action: input.action,
          key: input.key,
          details: input.details,
        }),
      )
      .digest("hex");
  }

  private getTypedForTab(tab: TabRuntime): string[] {
    const state = this.typedByTab.get(tab.id);
    if (!state) return [];
    const currentKey = pageKeyForUrl(tab.currentUrl);
    return state.pageKey === currentKey ? [...state.entries] : [];
  }

  private recordTypedInput(
    tab: TabRuntime,
    action: "type" | "fill" | "select" | "press",
    value: string,
    isSensitive?: boolean,
  ): void {
    if (isSensitive || !value) return;
    const currentKey = pageKeyForUrl(tab.currentUrl);
    let state = this.typedByTab.get(tab.id);
    if (!state || (state.pageKey && state.pageKey !== currentKey)) {
      state = { pageKey: currentKey, entries: [], pressing: false };
      this.typedByTab.set(tab.id, state);
    }
    const singleKey = action === "press" && [...value].length === 1 ? value : undefined;
    if (singleKey) {
      if (state.pressing && state.entries.length > 0) {
        state.entries[state.entries.length - 1] =
          `${state.entries[state.entries.length - 1]}${singleKey}`.slice(0, 500);
      } else {
        state.entries = [...state.entries, singleKey].slice(-10);
      }
      state.pressing = true;
      return;
    }
    state.pressing = false;
    state.entries = [...state.entries, value.slice(0, 500)].slice(-10);
  }

  private async verifyCommit(
    tab: TabRuntime,
    step: BrowserRunAction,
    sessionId: string,
    readOnlyFailed = false,
  ): Promise<{ approved: true } | { approved: false; output: unknown }> {
    if (!this.confirmCommitStep) return { approved: true };
    if (!readOnlyFailed && !stepCommitsState(step)) return { approved: true };

    const inspectLiveTarget = async () => {
      const safeUrl = redactSensitiveUrlParams(tab.currentUrl);
      let origin = "";
      try {
        origin = new URL(tab.currentUrl).origin;
      } catch {
        origin = "";
      }
      const enter =
        (step.action === "press" && /^(?:Enter|Return)$/i.test(step.key ?? "")) ||
        (step.action === "type" && /[\r\n]/.test(step.text ?? ""));
      const inspected =
        typeof tab.agentDOM.inspectTarget === "function"
          ? await tab.agentDOM
              .inspectTarget(
                {
                  selector: step.selector,
                  x: step.x,
                  y: step.y,
                  enter,
                  focused: step.action === "press" && !step.selector,
                },
                undefined,
              )
              .catch(() => null)
          : null;
      const digest = this.computeTargetDigest({
        url: safeUrl,
        action: step.action,
        key: step.key,
        details: inspected
          ? {
              controls: inspected.controls,
              identity: inspected.identity,
              ...(inspected.submits ? { submits: inspected.submits } : {}),
            }
          : null,
      });
      return { safeUrl, origin, inspected, digest };
    };

    const before = await inspectLiveTarget();
    const verdict = await this.confirmCommitStep({
      tab,
      step,
      sessionId,
      readOnlyFailed,
      page: {
        origin: before.origin,
        url: before.safeUrl,
        target: before.digest,
        controls: before.inspected?.controls ?? [],
        ...(before.inspected?.submits ? { submits: before.inspected.submits } : {}),
      },
      typed: this.getTypedForTab(tab),
    });
    if (!verdict.approved) {
      return {
        approved: false,
        output: verdict.pauseOutput ?? `Action "${step.action}" requires owner confirmation.`,
      };
    }

    // Anti-TOCTOU post-confirmation re-check whenever initial DOM identity resolved
    if (before.inspected !== null && before.inspected.identity !== null) {
      const after = await inspectLiveTarget();
      if (
        after.origin !== before.origin ||
        after.safeUrl !== before.safeUrl ||
        after.inspected?.identity === null ||
        after.digest !== before.digest
      ) {
        throw new BrowserTargetChangedError(
          "Target control, form submission destination, or page URL changed during confirmation.",
        );
      }
    }

    return { approved: true };
  }

  private syncAndFormatTabDiff(
    tab: TabRuntime,
    read: {
      url: string;
      title: string;
      loaderId?: string;
      summaryLines: string[];
      formattedSnapshot?: string;
      elements: unknown[];
      textSnippet: string;
    },
    full: boolean,
  ) {
    const gen = tab.agentDOM.getDiffResetGeneration?.() ?? 0;
    const prevGen = this.lastDiffResetGen.get(tab.id) ?? 0;
    if (gen !== prevGen) {
      this.pageDiffer.reset(tab.id);
      this.lastDiffResetGen.set(tab.id, gen);
    }
    const snapshotText = read.formattedSnapshot ?? read.summaryLines.join("\n");
    const safeUrl = redactSensitiveUrlParams(read.url);
    const canonicalPageText = [
      `Title: ${read.title}`,
      `Interactive elements (${read.elements.length}):`,
      snapshotText || "(none)",
      `Visible page text excerpt:`,
      read.textSnippet,
    ].join("\n");
    const diffOut = this.pageDiffer.formatDetailed(tab.id, safeUrl, canonicalPageText, {
      full,
      loaderId: read.loaderId,
    });
    return { diffOut, safeUrl, snapshotText };
  }

  constructor(opts: {
    tabPool: TabPoolManager;
    userRequests: UserRequestsManager;
    rateLimiter: AgentRateLimiter;
    getSettings: () => BrowserSettings;
    tasks?: TaskPort;
    downloadQuarantine?: DownloadQuarantine;
    downloadsDir?: string;
    fetchFn?: typeof fetch;
    targetHmacKey?: Buffer;
    confirmCommitStep?: (
      req: CommitStepVerificationRequest,
    ) => Promise<{ approved: boolean; pauseOutput?: unknown }>;
  }) {
    this.tabPool = opts.tabPool;
    this.userRequests = opts.userRequests;
    this.rateLimiter = opts.rateLimiter;
    this.getSettings = opts.getSettings;
    this.tasks = opts.tasks;
    this.confirmCommitStep = opts.confirmCommitStep;
    this.downloadQuarantine =
      opts.downloadQuarantine ??
      new DownloadQuarantine(opts.downloadsDir ?? path.join(os.tmpdir(), "browzzer-downloads"));
    this.fetchImpl = opts.fetchFn;
    this.targetHmacKey = opts.targetHmacKey ?? crypto.randomBytes(32);
  }

  clearCache(): void {
    this.resultCache.clear();
  }

  async execute(opts: {
    toolCallId: string;
    sessionId: string;
    name: string;
    input: Record<string, unknown>;
    turnId?: string;
    threadId?: string;
    priorText?: string;
    priorHandoff?: boolean;
    flattenPresentationOnRetry?: boolean;
    onDeliverMessage?: (delivery: {
      text: string;
      intent: "update" | "final" | "handoff";
      presentation?: unknown;
      flattened?: boolean;
    }) => void;
    signal?: AbortSignal;
  }): Promise<ToolExecutionOutput> {
    const cached = this.resultCache.get(opts.toolCallId);
    if (cached) return cached;

    const result = await this.executeInner(opts);
    if (!opts.signal?.aborted) {
      this.resultCache.set(opts.toolCallId, result);
    }
    return result;
  }

  private resolveControllableTab(
    tabId: string | undefined,
    sessionId: string,
  ): { ok: true; tab: TabRuntime } | { ok: false; error: string } {
    if (!tabId) return { ok: false, error: "tabId is required." };
    const tab = this.tabPool.getTab(tabId);
    if (!tab) return { ok: false, error: `Tab "${tabId}" not found.` };
    if (pageIsProtected(tab.pageControl)) {
      this.pageDiffer.reset(tabId);
      tab.agentDOM.resetDiffState?.();
      return {
        ok: false,
        error: `Tab "${tabId}" was taken over by the user. Wait for hand-back or pick another tab.`,
      };
    }
    const urlCheck = assertSafeUrlForLLM(tab.currentUrl);
    if (!urlCheck.ok) {
      return { ok: false, error: urlCheck.reason };
    }
    if (tab.pageControl.kind !== "agent" || tab.pageControl.agentId !== sessionId) {
      const claimed = tab.driveForAgent(sessionId, sessionId);
      if (!claimed) {
        return { ok: false, error: `Tab "${tabId}" is claimed by another agent or protected.` };
      }
    }
    return { ok: true, tab };
  }

  private async executeInner(opts: {
    toolCallId: string;
    sessionId: string;
    name: string;
    input: Record<string, unknown>;
    turnId?: string;
    threadId?: string;
    priorText?: string;
    priorHandoff?: boolean;
    flattenPresentationOnRetry?: boolean;
    onDeliverMessage?: (delivery: {
      text: string;
      intent: "update" | "final" | "handoff";
      presentation?: unknown;
      flattened?: boolean;
    }) => void;
    signal?: AbortSignal;
  }): Promise<ToolExecutionOutput> {
    const { name, input, sessionId, signal } = opts;

    try {
      const gate = getCurrentAdmissionGate();
      const admissionMode = TOOL_ADMISSION_MODES[name] ?? "mutate";
      if (admissionMode === "read") {
        await gate?.admit(false, true);
      } else if (admissionMode === "mutate") {
        await gate?.admit(false, false);
      }

      if (name === "send_message") {
        const rawText = typeof input.text === "string" ? input.text.trim() : "";
        const intent =
          input.intent === "final" || input.intent === "handoff"
            ? input.intent
            : ("update" as const);
        let deliveredPresentation = input.presentation;
        let deliveredText = rawText;
        let flattened = false;

        if (deliveredPresentation !== undefined) {
          const issues = validateSendMessagePresentation(deliveredPresentation);
          if (issues.length > 0) {
            const problem = issues.join("; ");
            if (opts.flattenPresentationOnRetry) {
              const plainParams = withoutCard(
                { path: "/presentation", kind: "BrowzzerPresentation" },
                input,
              );
              if (plainParams && typeof plainParams.text === "string" && plainParams.text.trim()) {
                deliveredText = plainParams.text.trim();
                deliveredPresentation = undefined;
                flattened = true;
              }
            }
            if (!flattened) {
              return {
                output: `Invalid arguments for tool send_message at ${problem}. Correct the presentation card and retry.`,
                isError: true,
              };
            }
          }
        }

        if (!deliveredText && deliveredPresentation === undefined) {
          return {
            output: "Invalid arguments for tool send_message: A text answer or visual card is required.",
            isError: true,
          };
        }

        opts.onDeliverMessage?.({
          text: deliveredText,
          intent,
          presentation: deliveredPresentation,
          flattened,
        });

        let settledTask = false;
        if (intent === "final" && opts.turnId && this.tasks instanceof TaskCoordinator) {
          const summaryForTask = deliveredText || JSON.stringify(deliveredPresentation ?? "");
          settledTask = this.tasks.settleTurn(opts.turnId, summaryForTask);
        }

        const baseConfirmation = flattened
          ? `The message was delivered with the card's content as plain text because the presentation card remained invalid. Do not send it again.`
          : `Message delivered (intent=${intent}${settledTask ? ", task_settled=true" : ""}).`;
        return { output: baseConfirmation };
      }

      if (name === "task") {
        if (!this.tasks) {
          return { output: "Task coordinator is not configured.", isError: true };
        }
        const payload = await this.tasks.execute({
          ...input,
          action: String(input.action ?? ""),
          sessionId,
          ...(opts.turnId ? { turnId: opts.turnId } : {}),
          ...(opts.threadId ? { threadId: opts.threadId } : {}),
          ...(opts.priorText ? { priorText: opts.priorText } : {}),
          ...(opts.priorHandoff !== undefined ? { priorHandoff: opts.priorHandoff } : {}),
        });
        return { output: JSON.stringify(payload) };
      }

      if (name === "tab_list") {
        const tabs = this.tabPool.listTabs();
        const activeId = this.tabPool.getActiveTabId();
        const lines = tabs.map((t, i) => {
          const snap = t.getSnapshot();
          const url = redactSensitiveUrlParams(snap.url);
          return `${i + 1}. ${t.id === activeId ? "* " : ""}[${t.id}] ${snap.title || "Untitled"} (${snap.effectiveMode}) -> ${url}`;
        });
        return { output: `${tabs.length} open tab(s):\n${lines.join("\n")}` };
      }

      if (name === "tab_open") {
        const url = String(input.url || "").trim();
        const check = assertSafeUrlForLLM(url);
        if (!check.ok) return { output: check.reason, isError: true };
        const rate = await this.rateLimiter.waitForTurn(
          check.normalized,
          this.getSettings().ai.rateLimiterEnabled,
          signal,
          { holdLease: true },
        );
        try {
          const tab = this.tabPool.createTab({
            url: check.normalized,
            focus: input.focus !== false,
            controlledByAgent: { sessionId, agentId: sessionId },
          });
          await waitForTabReady(tab, 4500, signal);
          this.rateLimiter.recordRateLimitSuccess?.(check.normalized);
          return {
            output: `Opened tab ${tab.id} at ${redactSensitiveUrlParams(tab.currentUrl)}${rate.notice ? `\nNotice: ${rate.notice}` : ""}`,
          };
        } finally {
          rate.release?.();
        }
      }

      if (name === "tab_focus") {
        const tabId = String(input.tabId || "");
        const ok = this.tabPool.focusTab(tabId);
        return ok
          ? { output: `Focused tab ${tabId}` }
          : { output: `Tab ${tabId} not found`, isError: true };
      }

      if (name === "tab_close") {
        const tabId = String(input.tabId || "");
        const ok = await this.tabPool.closeTab(tabId);
        this.pageDiffer.delete(tabId);
        await this.userRequests.pageClosed(tabId);
        return ok
          ? { output: `Closed tab ${tabId}` }
          : { output: `Tab ${tabId} not found`, isError: true };
      }

      if (name === "tab_navigate") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const url = String(input.url || "").trim();
        const check = assertSafeUrlForLLM(url);
        if (!check.ok) return { output: check.reason, isError: true };
        const rate = await this.rateLimiter.waitForTurn(
          check.normalized,
          this.getSettings().ai.rateLimiterEnabled,
          signal,
          { holdLease: true },
        );
        try {
          this.pageDiffer.reset(resolved.tab.id);
          resolved.tab.agentDOM.resetDiffState?.();
          this.tabPool.navigateTab(resolved.tab.id, check.normalized);
          await waitForTabReady(resolved.tab, 4500, signal);
          this.rateLimiter.recordRateLimitSuccess?.(check.normalized);
          return {
            output: `Navigated ${resolved.tab.id} to ${redactSensitiveUrlParams(resolved.tab.currentUrl)}${rate.notice ? `\nNotice: ${rate.notice}` : ""}`,
          };
        } finally {
          rate.release?.();
        }
      }

      if (name === "tab_read" || name === "tab_diff") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        if (resolved.tab.isInternalPage()) {
          return {
            output: `Tab ${resolved.tab.id} is on internal page ${resolved.tab.currentUrl}. Open or navigate to an http/https URL to inspect live web content.`,
          };
        }
        const wantsDiff = name === "tab_diff" ? input.full !== true : input.diff === true;
        const read = await resolved.tab.agentDOM.readPage(
          name === "tab_diff" ? input.includeScreenshot === true : input.includeScreenshot !== false,
          signal,
          {
            full: input.full !== false,
            offset: typeof input.offset === "number" ? input.offset : 0,
            ...(typeof input.selector === "string" && input.selector.trim()
              ? { selector: input.selector.trim() }
              : {}),
          },
        );
        const { diffOut, safeUrl, snapshotText } = this.syncAndFormatTabDiff(
          resolved.tab,
          read,
          !wantsDiff,
        );

        if (wantsDiff) {
          return {
            output: wrapUntrusted("page_diff", diffOut.text),
            screenshotBase64: read.screenshotBase64,
          };
        }

        const body = [
          `URL: ${safeUrl}`,
          `Title: ${read.title}`,
          `Viewport: ${read.viewport.width}x${read.viewport.height}`,
          `Interactive elements (${read.elements.length}):`,
          wrapUntrusted("interactive_elements", snapshotText),
          `Visible page text excerpt:`,
          wrapUntrusted("page_text", read.textSnippet),
        ].join("\n\n");
        return { output: body, screenshotBase64: read.screenshotBase64 };
      }

      if (name === "tab_read_markdown") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const md = await resolved.tab.extractMarkdown();
        return { output: wrapUntrusted("markdown", md) };
      }

      if (name === "tab_find_by_text") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const res = await resolved.tab.agentDOM.findByText(
          String(input.text || ""),
          { ignoreCase: input.ignoreCase !== false },
          signal,
        );
        return {
          output:
            res.matches.length === 0
              ? "No matches found."
              : wrapUntrusted(
                  "text_matches",
                  res.matches.map((m) => `L${m.index}: ${m.context}`).join("\n"),
                ),
        };
      }

      if (name === "tab_click") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const elementId = resolveToolElementRef(resolved.tab, input);
        if (elementId && (typeof input.x === "number" || typeof input.y === "number")) {
          return { output: "Choose an accessible target or coordinates, not both.", isError: true };
        }
        const commit = await this.verifyCommit(
          resolved.tab,
          {
            action: "click",
            selector: elementId,
            ...(typeof input.x === "number" ? { x: input.x } : {}),
            ...(typeof input.y === "number" ? { y: input.y } : {}),
          },
          sessionId,
        );
        if (!commit.approved) {
          return { output: String(commit.output), isError: true };
        }
        const expectedVersion =
          typeof input.expectedVersion === "number" ? input.expectedVersion : undefined;
        const clickRes = elementId
          ? await resolved.tab.agentDOM.clickElement(elementId, {
              doubleClick: Boolean(input.doubleClick),
              expectedVersion,
              signal,
            })
          : await resolved.tab.agentDOM.clickAtAbsolute(
              Number(input.x),
              Number(input.y),
              { doubleClick: Boolean(input.doubleClick), signal },
            );
        if (clickRes.success && input.observe === true && !resolved.tab.isInternalPage()) {
          const read = await resolved.tab.agentDOM.readPage(false, signal, { full: false });
          const { diffOut } = this.syncAndFormatTabDiff(resolved.tab, read, false);
          return {
            output: `${clickRes.message}\n\n${wrapUntrusted("page_diff", diffOut.text)}`,
          };
        }
        return { output: clickRes.message, isError: !clickRes.success };
      }

      if (name === "tab_hover") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const elementId = resolveToolElementRef(resolved.tab, input);
        const res = await resolved.tab.agentDOM.hoverElement(
          {
            elementId,
            expectedVersion:
              typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
            x: typeof input.x === "number" ? input.x : undefined,
            y: typeof input.y === "number" ? input.y : undefined,
          },
          signal,
        );
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_type") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const elementId = resolveToolElementRef(resolved.tab, input);
        const text = String(input.text ?? "");
        const commit = await this.verifyCommit(
          resolved.tab,
          {
            action: "type",
            selector: elementId,
            text,
          },
          sessionId,
        );
        if (!commit.approved) {
          return { output: String(commit.output), isError: true };
        }
        const res = await resolved.tab.agentDOM.typeText(text, {
          elementId,
          expectedVersion:
            typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
          replace: Boolean(input.replace),
          signal,
        });
        if (res.success) {
          const targetEntry =
            elementId
              ? resolved.tab.agentDOM.getRef?.(elementId)
              : undefined;
          this.recordTypedInput(
            resolved.tab,
            input.replace ? "fill" : "type",
            text,
            targetEntry?.isSensitive,
          );
        }
        if (res.success && input.observe === true && !resolved.tab.isInternalPage()) {
          const read = await resolved.tab.agentDOM.readPage(false, signal, { full: false });
          const { diffOut } = this.syncAndFormatTabDiff(resolved.tab, read, false);
          return {
            output: `${res.message}\n\n${wrapUntrusted("page_diff", diffOut.text)}`,
          };
        }
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_select") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const elementId = resolveToolElementRef(resolved.tab, input);
        if (!elementId) return { output: "Provide elementId or an exact accessible role and name.", isError: true };
        const commit = await this.verifyCommit(
          resolved.tab,
          {
            action: "select",
            selector: elementId,
            option: String(input.option ?? ""),
          },
          sessionId,
        );
        if (!commit.approved) {
          return { output: String(commit.output), isError: true };
        }
        const res = await resolved.tab.agentDOM.selectOption(
          elementId,
          String(input.option ?? ""),
          signal,
          typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
        );
        if (res.success) {
          this.recordTypedInput(resolved.tab, "select", String(input.option ?? ""));
        }
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_press_key") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const elementId = resolveToolElementRef(resolved.tab, input);
        const key = String(input.key || "");
        const commit = await this.verifyCommit(
          resolved.tab,
          {
            action: "press",
            key,
            selector: elementId,
          },
          sessionId,
        );
        if (!commit.approved) {
          return { output: String(commit.output), isError: true };
        }
        const res = await resolved.tab.agentDOM.pressKey(key, {
          modifiers: typeof input.modifiers === "number" ? input.modifiers : undefined,
          elementId,
          expectedVersion:
            typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
          signal,
        });
        if (res.success) {
          this.recordTypedInput(resolved.tab, "press", key);
        }
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_check") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const desired = Boolean(input.checked);
        const elementId = resolveToolElementRef(resolved.tab, input);
        if (!elementId) return { output: "Provide elementId or an exact accessible role and name.", isError: true };
        const commit = await this.verifyCommit(
          resolved.tab,
          { action: desired ? "check" : "uncheck", selector: elementId },
          sessionId,
        );
        if (!commit.approved) {
          return { output: String(commit.output), isError: true };
        }
        const res = await resolved.tab.agentDOM.checkCheckbox(elementId, desired, {
          expectedVersion:
            typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
          signal,
        });
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_drag") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const elementId = resolveToolElementRef(resolved.tab, input);
        const targetElementId = resolveToolElementRef(resolved.tab, input, true);
        if (!elementId || !targetElementId) {
          return { output: "Provide accessible target refs or role and name pairs for both drag ends.", isError: true };
        }
        const commit = await this.verifyCommit(
          resolved.tab,
          { action: "drag", selector: elementId, targetSelector: targetElementId },
          sessionId,
        );
        if (!commit.approved) {
          return { output: String(commit.output), isError: true };
        }
        const res = await resolved.tab.agentDOM.dragElement(elementId, targetElementId, {
          expectedVersion:
            typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
          signal,
        });
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_download") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
        const elementRef =
          resolveToolElementRef(resolved.tab, {
            elementId: input.elementId,
            role: input.linkRole,
            name: input.linkName,
            index: input.linkIndex,
            expectedVersion: input.expectedVersion,
          }) ?? "";
        const wantedName = typeof input.name === "string" ? input.name.trim() : undefined;
        if (rawUrl && elementRef) {
          return { output: "Choose either a download url or a link target, not both.", isError: true };
        }

        let targetUrl = rawUrl;
        if (!targetUrl && !elementRef) {
          const wc = resolved.tab.view?.webContents;
          const contentType =
            wc && !wc.isDestroyed()
              ? await wc.executeJavaScript("document.contentType").catch(() => "")
              : "";
          if (contentType === "application/pdf") targetUrl = resolved.tab.currentUrl;
          else {
            return {
              output: "Provide a url or accessible link target, or open a PDF in the tab first.",
              isError: true,
            };
          }
        }
        if (!targetUrl && elementRef) {
          const href = await resolved.tab.agentDOM.resolveLinkHref?.(elementRef, signal);
          if (href) {
            try {
              targetUrl = new URL(href, resolved.tab.currentUrl).href;
            } catch {
              targetUrl = href;
            }
          } else {
            const commit = await this.verifyCommit(
              resolved.tab,
              { action: "click", selector: elementRef },
              sessionId,
            );
            if (!commit.approved) {
              return { output: String(commit.output), isError: true };
            }
            const wc = resolved.tab.view?.webContents;
            const sessionEmitter = wc && !wc.isDestroyed() ? wc.session : undefined;
            const canCaptureDownload =
              sessionEmitter &&
              (typeof (sessionEmitter as { prependListener?: unknown }).prependListener === "function" ||
                typeof sessionEmitter.on === "function");
            if (!canCaptureDownload) {
              return {
                output: "The browser session cannot capture native download events for this control.",
                isError: true,
              };
            }
            const staging = await this.downloadQuarantine.allocateStagingFile();
            type DownloadEventItem = Parameters<typeof waitForElectronDownloadItem>[0] & {
              setSavePath?: (savePath: string) => void;
              __bwzQuarantineClaimed?: boolean;
            };
            let cleanupWait = () => {};
            const itemPromise = new Promise<DownloadEventItem>((resolveItem, rejectItem) => {
              let settled = false;
              const finish = (err?: Error, item?: DownloadEventItem) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                if (typeof sessionEmitter.off === "function") {
                  sessionEmitter.off("will-download", onWillDownload as never);
                } else if (typeof sessionEmitter.removeListener === "function") {
                  sessionEmitter.removeListener("will-download", onWillDownload as never);
                }
                if (err) rejectItem(err);
                else resolveItem(item!);
              };
              const onAbort = () => {
                finish(new DOMException("Download wait aborted", "AbortError") as Error);
              };
              const onWillDownload = (
                _ev: unknown,
                item: DownloadEventItem,
                itemWc?: WebContents,
              ) => {
                if (itemWc && wc && itemWc !== wc) return;
                item.__bwzQuarantineClaimed = true;
                try {
                  if (!item.getSavePath?.()) {
                    item.setSavePath?.(staging.filePath);
                  }
                } catch {
                  // Ignore if test mock sets save path independently
                }
                finish(undefined, item);
              };
              const timer = setTimeout(() => {
                finish(new Error("Clicked download control did not start a browser download within 8000ms."));
              }, 8_000);
              cleanupWait = () => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                if (typeof sessionEmitter.off === "function") {
                  sessionEmitter.off("will-download", onWillDownload as never);
                } else if (typeof sessionEmitter.removeListener === "function") {
                  sessionEmitter.removeListener("will-download", onWillDownload as never);
                }
              };
              signal?.addEventListener("abort", onAbort, { once: true });
              if (
                typeof (sessionEmitter as unknown as { prependListener?: unknown }).prependListener === "function"
              ) {
                (
                  sessionEmitter as unknown as {
                    prependListener: (ev: string, fn: (...a: unknown[]) => void) => unknown;
                  }
                ).prependListener("will-download", onWillDownload as never);
              } else {
                sessionEmitter.on("will-download", onWillDownload as never);
              }
            });
            try {
              const clicked = await resolved.tab.agentDOM.clickElement(elementRef, { signal });
              if (!clicked.success) {
                cleanupWait();
                void itemPromise.catch(() => {});
                return { output: clicked.message, isError: true };
              }
              const dlItem = await itemPromise;
              const quarantined = await waitForElectronDownloadItem(
                dlItem,
                this.downloadQuarantine,
                signal,
                30_000,
                wantedName,
              );
              return { output: JSON.stringify(quarantined) };
            } catch (err) {
              cleanupWait();
              return {
                output: err instanceof Error ? err.message : String(err),
                isError: true,
              };
            } finally {
              await fsp.rm(staging.dir, { recursive: true, force: true }).catch(() => {});
            }
          }
        }

        let blobOrigin: string | undefined;
        let sourceUrl = targetUrl;
        let blobTarget = false;
        try {
          const parsedTarget = new URL(targetUrl);
          if (parsedTarget.protocol === "blob:") {
            const blobOriginUrl = new URL(targetUrl.slice("blob:".length));
            const pageUrl = new URL(resolved.tab.currentUrl);
            if (
              !["http:", "https:"].includes(blobOriginUrl.protocol) ||
              !["http:", "https:"].includes(pageUrl.protocol) ||
              blobOriginUrl.username ||
              blobOriginUrl.password ||
              blobOriginUrl.origin !== pageUrl.origin
            ) {
              return { output: "Only same-origin HTTP(S) blob links can be downloaded.", isError: true };
            }
            blobTarget = true;
            blobOrigin = blobOriginUrl.origin;
            sourceUrl = resolved.tab.currentUrl;
          }
        } catch {
          // The shared URL validator below returns the user-facing invalid URL error.
        }
        const safeCheck = blobTarget
          ? { ok: true as const, normalized: targetUrl }
          : assertSafeDownloadUrl(targetUrl);
        if (!safeCheck.ok) {
          return { output: safeCheck.reason, isError: true };
        }
        const rate = await this.rateLimiter.waitForTurn(
          blobOrigin ?? safeCheck.normalized,
          this.getSettings().ai.rateLimiterEnabled,
          signal,
          { holdLease: true },
        );
        try {
          const wc = resolved.tab.view?.webContents;
          if (blobTarget) {
            if (!wc || wc.isDestroyed()) {
              return { output: "The browser tab is no longer available for this download.", isError: true };
            }
            const blob = await readPageBlobDownload(wc, safeCheck.normalized, blobOrigin!, signal);
            if ("tooLarge" in blob) {
              return { output: "Download exceeds 50 MiB safety limit.", isError: true };
            }
            const derivedName = wantedName || "download";
            const quarantined = await this.downloadQuarantine.ingestBuffer(blob.bytes, {
              name: derivedName,
              mimeType: blob.mimeType,
              sourceUrl: redactSensitiveUrlParams(sourceUrl),
            });
            this.rateLimiter.recordRateLimitSuccess?.(blobOrigin!);
            return { output: JSON.stringify(quarantined) };
          }
          const sessionFetch =
            wc && !wc.isDestroyed() ? wc.session.fetch.bind(wc.session) : undefined;
          const fetchImpl = this.fetchImpl ?? sessionFetch;
          if (!fetchImpl) {
            return {
              output: "The browser session is no longer available for this download.",
              isError: true,
            };
          }
          const timeoutSignal = AbortSignal.timeout(30_000);
          const downloadSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
          let currentUrl = safeCheck.normalized;
          let res: Response | undefined;
          for (let hop = 0; hop <= 5; hop++) {
            const candidate = await fetchImpl(currentUrl, {
              credentials: hop === 0 ? "include" : "same-origin",
              redirect: "manual",
              signal: downloadSignal,
            });
            if (candidate.status >= 300 && candidate.status < 400) {
              const loc = candidate.headers.get("location");
              await candidate.body?.cancel().catch(() => {});
              if (!loc || hop === 5) {
                return {
                  output: !loc
                    ? `Download redirect HTTP ${candidate.status} missing Location header.`
                    : "Download exceeded 5 redirect hops.",
                  isError: true,
                };
              }
              let resolvedNext = "";
              try {
                resolvedNext = new URL(loc, currentUrl).href;
              } catch {
                return { output: "Download redirect target URL is invalid.", isError: true };
              }
              const nextCheck = assertSafeDownloadUrl(resolvedNext);
              if (!nextCheck.ok) {
                return { output: nextCheck.reason, isError: true };
              }
              currentUrl = nextCheck.normalized;
              sourceUrl = currentUrl;
              continue;
            }
            res = candidate;
            break;
          }
          if (!res) {
            return { output: "Download failed without a final HTTP response.", isError: true };
          }
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            return { output: `Download failed with HTTP ${res.status}.`, isError: true };
          }
          const lengthHeader = res.headers.get("content-length");
          const declaredLength = lengthHeader === null ? undefined : Number(lengthHeader);
          if (
            declaredLength !== undefined &&
            Number.isFinite(declaredLength) &&
            declaredLength > MAX_BROWSER_DOWNLOAD_BYTES
          ) {
            await res.body?.cancel().catch(() => {});
            return { output: "Download exceeds 50 MiB safety limit.", isError: true };
          }
          if (!res.body) {
            return { output: "Download returned no file data.", isError: true };
          }
          const reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let totalBytes = 0;
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              totalBytes += part.value.byteLength;
              if (totalBytes > MAX_BROWSER_DOWNLOAD_BYTES) {
                await reader.cancel().catch(() => {});
                return { output: "Download exceeds 50 MiB safety limit.", isError: true };
              }
              chunks.push(part.value);
            }
          } catch (error) {
            await reader.cancel().catch(() => {});
            throw error;
          } finally {
            reader.releaseLock();
          }
          const buf = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), totalBytes);
          const derivedName =
            wantedName ||
            (() => {
              try {
                const seg = new URL(safeCheck.normalized).pathname.split("/").filter(Boolean).pop();
                return seg || "download";
              } catch {
                return "download";
              }
            })();
          const quarantined = await this.downloadQuarantine.ingestBuffer(buf, {
            name: derivedName,
            mimeType: res.headers.get("content-type") ?? undefined,
            sourceUrl: redactSensitiveUrlParams(sourceUrl),
          });
          this.rateLimiter.recordRateLimitSuccess?.(safeCheck.normalized);
          return { output: JSON.stringify(quarantined) };
        } finally {
          rate.release?.();
        }
      }

      if (name === "tab_upload") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const accessibleTarget = resolveToolElementRef(resolved.tab, input);
        const selector = typeof input.selector === "string" ? input.selector.trim() : "";
        if (accessibleTarget && selector) {
          return { output: "Choose an accessibility target or CSS selector, not both.", isError: true };
        }
        const target = accessibleTarget || selector;
        const rawPath = typeof input.filePath === "string" ? input.filePath : "";
        if (!target || !rawPath || rawPath.includes("\0")) {
          return { output: "Provide a valid file input ref, accessible role/name, CSS selector, and filePath.", isError: true };
        }
        const resolvedPath = path.resolve(rawPath);
        const st = await fsp.lstat(resolvedPath).catch(() => null);
        if (!st || st.isSymbolicLink() || !st.isFile() || st.size < 1 || st.size > MAX_BROWSER_DOWNLOAD_BYTES) {
          return {
            output: "Upload file must be an existing regular non-symlink file between 1 byte and 50 MiB.",
            isError: true,
          };
        }
        const commit = await this.verifyCommit(
          resolved.tab,
          { action: "upload", selector: target },
          sessionId,
        );
        if (!commit.approved) {
          return { output: String(commit.output), isError: true };
        }
        const res = await resolved.tab.agentDOM.uploadFile(target, [resolvedPath], {
          expectedVersion:
            typeof input.expectedVersion === "number" ? input.expectedVersion : undefined,
          signal,
        });
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_wait") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const waitOpts: TabWaitOptions = {
          ...(input.load === "load" ||
          input.load === "domcontentloaded" ||
          input.load === "networkidle"
            ? { load: input.load }
            : {}),
          ...(typeof input.url === "string" ? { url: input.url } : {}),
          ...(typeof input.text === "string" ? { text: input.text } : {}),
          ...(typeof input.selector === "string" ? { selector: input.selector } : {}),
          ...(typeof input.waitMs === "number" ? { waitMs: input.waitMs } : {}),
        };
        const res = await resolved.tab.agentDOM.waitFor(waitOpts, signal);
        return {
          output: `Wait matched=${res.matched} (${res.elapsedMs}ms)${res.unmet ? " [timed out]" : ""} -> ${redactSensitiveUrlParams(res.url)}`,
        };
      }

      if (name === "tab_evaluate") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const script = String(input.script ?? "");
        try {
          const readOnlyRes = await resolved.tab.agentDOM.evaluateScript(script, {
            readOnly: true,
            signal,
          });
          return { output: wrapUntrusted("script_result", readOnlyRes.text) };
        } catch (err) {
          if (!(err instanceof BrowserScriptWritesError)) {
            throw err;
          }
          const commit = await this.verifyCommit(
            resolved.tab,
            { action: "evaluate", script },
            sessionId,
            true,
          );
          if (!commit.approved) {
            return { output: String(commit.output), isError: true };
          }
          const mutatingRes = await resolved.tab.agentDOM.evaluateScript(script, {
            readOnly: false,
            signal,
          });
          return { output: wrapUntrusted("script_result", mutatingRes.text) };
        }
      }

      if (name === "tab_run") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const code = String(input.code ?? "");
        let activeTab: TabRuntime = resolved.tab;

        const readObs = async (
          targetTab: TabRuntime,
          fullSnapshot: boolean,
          stepSignal: AbortSignal,
          selectorScope?: string,
        ): Promise<{ url: string; text: string }> => {
          const read = await targetTab.agentDOM.readPage(false, stepSignal, {
            full: fullSnapshot,
            ...(selectorScope ? { selector: selectorScope } : {}),
          });
          const { diffOut, safeUrl } = this.syncAndFormatTabDiff(
            targetTab,
            read,
            fullSnapshot,
          );
          return { url: safeUrl, text: diffOut.text };
        };

        const runOutcome = await runBrowserScript(code, {
          signal: signal ?? new AbortController().signal,
          isSealed: () => pageIsProtected(activeTab.pageControl),
          format: (page, full) =>
            this.pageDiffer.format(activeTab.id, page.url, page.text, {
              full,
            }),
          screenshot: async (stepSignal) => {
            const shot = await activeTab.agentDOM.captureScreenshotWithHiddenFallback(stepSignal);
            return shot ? Buffer.from(shot.base64, "base64") : undefined;
          },
          act: async (step, started, optsAct) => {
            const stepSig = optsAct?.signal ?? signal;
            if (step.action === "evaluate") {
              try {
                started?.();
                const ro = await activeTab.agentDOM.evaluateScript(step.script ?? "", {
                  readOnly: true,
                  signal: stepSig,
                });
                return { page: { url: activeTab.currentUrl, text: ro.text } };
              } catch (err) {
                if (!(err instanceof BrowserScriptWritesError)) {
                  throw err;
                }
                const commit = await this.verifyCommit(activeTab, step, sessionId, true);
                if (!commit.approved) {
                  return { output: commit.output };
                }
                started?.();
                const mut = await activeTab.agentDOM.evaluateScript(step.script ?? "", {
                  readOnly: false,
                  signal: stepSig,
                });
                return { page: { url: activeTab.currentUrl, text: mut.text } };
              }
            }

            if (stepCommitsState(step)) {
              const commit = await this.verifyCommit(activeTab, step, sessionId, false);
              if (!commit.approved) {
                return { output: commit.output };
              }
            }

            started?.();
            const requireDomSuccess = (res: { success: boolean; message: string }) => {
              if (!res.success) throw new Error(res.message);
            };
            switch (step.action) {
              case "open": {
                const check = assertSafeUrlForLLM(String(step.url ?? ""));
                if (!check.ok) throw new Error(check.reason);
                this.pageDiffer.reset(activeTab.id);
                activeTab.agentDOM.resetDiffState?.();
                this.tabPool.navigateTab(activeTab.id, check.normalized);
                await waitForTabReady(activeTab, step.waitMs ?? 4500, stepSig);
                return { page: await readObs(activeTab, false, stepSig!) };
              }
              case "snapshot": {
                return { page: await readObs(activeTab, true, stepSig!, step.selector) };
              }
              case "click": {
                if (step.selector) {
                  requireDomSuccess(
                    await activeTab.agentDOM.clickElement(step.selector, { signal: stepSig }),
                  );
                } else if (step.x !== undefined && step.y !== undefined) {
                  requireDomSuccess(
                    await activeTab.agentDOM.clickAtAbsolute(step.x, step.y, { signal: stepSig }),
                  );
                } else {
                  throw new Error("Click step requires a selector or (x, y) coordinates.");
                }
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "fill":
              case "type": {
                requireDomSuccess(
                  await activeTab.agentDOM.typeText(step.text ?? "", {
                    elementId: step.selector,
                    replace: step.action === "fill",
                    signal: stepSig,
                  }),
                );
                const targetEntry = step.selector
                  ? activeTab.agentDOM.getRef?.(step.selector)
                  : undefined;
                this.recordTypedInput(
                  activeTab,
                  step.action === "fill" ? "fill" : "type",
                  step.text ?? "",
                  targetEntry?.isSensitive,
                );
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "press": {
                requireDomSuccess(
                  await activeTab.agentDOM.pressKey(step.key ?? "", {
                    elementId: step.selector,
                    signal: stepSig,
                  }),
                );
                this.recordTypedInput(activeTab, "press", step.key ?? "");
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "select": {
                requireDomSuccess(
                  await activeTab.agentDOM.selectOption(
                    step.selector ?? "",
                    step.option ?? "",
                    stepSig,
                  ),
                );
                this.recordTypedInput(activeTab, "select", step.option ?? "");
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "check":
              case "uncheck": {
                requireDomSuccess(
                  await activeTab.agentDOM.checkCheckbox(
                    step.selector ?? "",
                    step.action === "check",
                    { signal: stepSig },
                  ),
                );
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "hover": {
                requireDomSuccess(
                  await activeTab.agentDOM.hoverElement(
                    {
                      elementId: step.selector,
                      ...(typeof step.x === "number" ? { x: step.x } : {}),
                      ...(typeof step.y === "number" ? { y: step.y } : {}),
                    },
                    stepSig,
                  ),
                );
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "drag": {
                requireDomSuccess(
                  await activeTab.agentDOM.dragElement(
                    step.selector ?? "",
                    step.targetSelector ?? "",
                    { signal: stepSig },
                  ),
                );
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "scroll": {
                requireDomSuccess(
                  await activeTab.agentDOM.scrollSmooth(step.deltaY ?? 400, {
                    elementId: step.selector,
                    signal: stepSig,
                  }),
                );
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "back": {
                this.pageDiffer.reset(activeTab.id);
                activeTab.agentDOM.resetDiffState?.();
                activeTab.goBack();
                await waitForTabReady(activeTab, 4500, stepSig);
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "forward": {
                this.pageDiffer.reset(activeTab.id);
                activeTab.agentDOM.resetDiffState?.();
                activeTab.goForward();
                await waitForTabReady(activeTab, 4500, stepSig);
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "reload": {
                this.pageDiffer.reset(activeTab.id);
                activeTab.agentDOM.resetDiffState?.();
                activeTab.reload();
                await waitForTabReady(activeTab, 4500, stepSig);
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "wait": {
                const w = await activeTab.agentDOM.waitFor(
                  {
                    load: step.load,
                    url: step.url,
                    text: step.text,
                    selector: step.selector,
                    waitMs: step.waitMs,
                  },
                  stepSig,
                );
                return { page: { url: w.url, text: w.matched, unmet: w.unmet } };
              }
              case "tab_list": {
                const lines = this.tabPool.listTabs().map((t) => {
                  const snap = t.getSnapshot();
                  return `[${t.id}] ${snap.title || "Untitled"} -> ${redactSensitiveUrlParams(snap.url)}`;
                });
                return { page: { url: activeTab.currentUrl, text: lines.join("\n") } };
              }
              case "tab_switch": {
                const next = this.resolveControllableTab(step.tabId, sessionId);
                if (!next.ok) throw new Error(next.error);
                activeTab = next.tab;
                this.tabPool.focusTab(activeTab.id);
                return { page: { url: activeTab.currentUrl, text: "" } };
              }
              case "accept_dialog": {
                const res = await activeTab.agentDOM.acceptDialog(step.text, stepSig);
                requireDomSuccess(res);
                return { page: { url: activeTab.currentUrl, text: res.message } };
              }
              case "dismiss_dialog": {
                const res = await activeTab.agentDOM.dismissDialog(stepSig);
                requireDomSuccess(res);
                return { page: { url: activeTab.currentUrl, text: res.message } };
              }
              default:
                throw new Error(`Unsupported step action: ${step.action}`);
            }
          },
        });

        if (typeof runOutcome === "string") {
          return { output: runOutcome };
        }
        if ("paused" in runOutcome) {
          return {
            output: `${runOutcome.steps} ${runOutcome.stopped}\n${String(runOutcome.result ?? "")}`,
          };
        }
        return {
          output: runOutcome.text,
          screenshotBase64: runOutcome.screenshotBase64,
        };
      }

      if (name === "tab_accept_dialog") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const text = typeof input.text === "string" ? input.text : undefined;
        const commit = await this.verifyCommit(
          resolved.tab,
          { action: "accept_dialog", ...(text !== undefined ? { text } : {}) },
          sessionId,
        );
        if (!commit.approved) {
          return { output: String(commit.output), isError: true };
        }
        const res = await resolved.tab.agentDOM.acceptDialog(text, signal);
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_dismiss_dialog") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const res = await resolved.tab.agentDOM.dismissDialog(signal);
        return { output: res.message, isError: !res.success };
      }

      if (name === "tab_scroll") {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const elementId = resolveToolElementRef(resolved.tab, input);
        const res = await resolved.tab.agentDOM.scrollSmooth(Number(input.deltaY || 400), {
          elementId,
          signal,
        });
        return { output: res.message, isError: !res.success };
      }

      if (
        name === "tab_request_takeover" ||
        name === "tab_request_sign_in" ||
        name === "tab_request_payment"
      ) {
        const resolved = this.resolveControllableTab(String(input.tabId || ""), sessionId);
        if (!resolved.ok) return { output: resolved.error, isError: true };
        const purpose =
          name === "tab_request_sign_in"
            ? "sign-in"
            : name === "tab_request_payment"
              ? "payment"
              : "handoff";
        await gate?.admit(true);
        this.pageDiffer.reset(resolved.tab.id);
        resolved.tab.agentDOM.resetDiffState?.();
        this.tabPool.focusTab(resolved.tab.id);
        const outcome = await this.userRequests.requestPage({
          tab: resolved.tab,
          sessionId,
          toolCallId: opts.toolCallId,
          purpose,
          reason: String(input.reason || `Please complete ${purpose} and hand the tab back.`),
          signal,
        });
        return {
          output: `User takeover (${purpose}) finished with status: ${outcome.status}${outcome.reason ? ` (${outcome.reason})` : ""}`,
          isError: outcome.status === "failed",
        };
      }

      if (name === "ask_user") {
        await gate?.admit(true);
        const attached =
          typeof input.tabId === "string" ? this.tabPool.getTab(input.tabId) : undefined;
        const options = Array.isArray(input.options)
          ? input.options.map(String).filter(Boolean)
          : ["Continue", "Stop"];
        const res = await this.userRequests.requestQuestion({
          sessionId,
          toolCallId: opts.toolCallId,
          reason: String(input.prompt || "Need input to continue"),
          questions: [
            {
              id: "q1",
              prompt: String(input.prompt || "How would you like to proceed?"),
              options: options.length > 0 ? options : ["Continue", "Cancel"],
            },
          ],
          attachedTab: attached,
          signal,
        });
        return {
          output: `User question status=${res.status}${res.reply ? ` reply=${JSON.stringify(res.reply)}` : ""}`,
        };
      }

      return { output: `Unknown tool: ${name}`, isError: true };
    } catch (err) {
      return {
        output: err instanceof Error ? err.message : String(err),
        isError: true,
      };
    }
  }
}
