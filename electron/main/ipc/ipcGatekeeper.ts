import crypto from "node:crypto";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type {
  IpcMain,
  IpcMainEvent,
  IpcMainInvokeEvent,
  WebContents,
} from "electron";
import type {
  DendriteInvokeChannel,
  DendriteInvokeMap,
  IPCStateSnapshotMap,
  IPCStateTopic,
} from "../../../shared/types";
import { afterCommit, isInsideTransaction } from "../storage/transaction";

export const MAX_CHAT_TEXT_CHARS = 32_000;
export const MAX_DOCUMENT_TEXT_CHARS = 512_000;
export const MAX_URL_CHARS = 16_384;
export const MAX_IPC_GENERAL_JSON_CHARS = 8 * 1024 * 1024;
export const DEFAULT_IPC_RATE_LIMIT_MAX = 120;
export const DEFAULT_IPC_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * Disallows ASCII C0 control characters (except \t, \n, \r) and DEL (0x7F).
 */
const DISALLOWED_CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DEFAULT_TRUSTED_DIST_DIR = path.resolve(__dirname, "../../../dist");

type InvokeHandler<K extends DendriteInvokeChannel> = (
  payload: DendriteInvokeMap[K],
  event: IpcMainInvokeEvent,
) => Promise<unknown> | unknown;

export interface TrustedOriginOptions {
  trustedDistDir?: string | null;
  devShellOrigin?: string | null;
}

export interface IpcGatekeeperOptions extends TrustedOriginOptions {
  maxChatTextChars?: number;
  maxPayloadBytes?: number;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  now?: () => number;
  shellCapabilityToken?: string;
  ipcMain?: Pick<IpcMain, "handle" | "on">;
  onRejected?: (info: {
    reason: string;
    channel?: string;
    senderOrigin?: string;
    senderId?: number;
  }) => void;
}

function resolveElectronIpcMain(): Pick<IpcMain, "handle" | "on"> | null {
  try {
    const anchor =
      typeof __filename === "string" ? __filename : path.join(process.cwd(), "package.json");
    const req = createRequire(anchor);
    const electronMod = req("electron") as { ipcMain?: Pick<IpcMain, "handle" | "on"> } | string;
    if (typeof electronMod === "object" && electronMod?.ipcMain) {
      return electronMod.ipcMain;
    }
  } catch {
    // Non-Electron environment (e.g., standalone Node tests)
  }
  return null;
}

function normalizeFsPathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function resolveDefaultDevShellOrigin(
  viteDevServerUrl = process.env.VITE_DEV_SERVER_URL,
): string | null {
  if (!viteDevServerUrl) return null;
  try {
    const parsed = new URL(viteDevServerUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Verifies that an IPC sender frame URL belongs strictly to Browzzer's
 * production index.html, configured Vite dev origin, or canonical browzzer shell URL.
 * Blocks remote file:// UNC shares (`file://host/share/...`) and directory escapes.
 */
export function isTrustedShellOrigin(
  senderUrl: string | undefined | null,
  options?: TrustedOriginOptions,
): boolean {
  if (typeof senderUrl !== "string" || senderUrl.trim().length === 0) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(senderUrl);
  } catch {
    return false;
  }

  if (parsed.protocol === "browzzer:") {
    return (
      parsed.hostname === "shell" &&
      parsed.pathname === "/index.html" &&
      parsed.search === "" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.port === ""
    );
  }

  const devOrigin =
    options?.devShellOrigin !== undefined
      ? options.devShellOrigin
      : resolveDefaultDevShellOrigin();

  if (
    devOrigin &&
    parsed.origin === devOrigin &&
    parsed.username === "" &&
    parsed.password === ""
  ) {
    return true;
  }

  if (parsed.protocol === "file:") {
    // Reject Windows UNC/SMB hosts like file://evil-host/share/...
    if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") {
      return false;
    }
    const distDir =
      options?.trustedDistDir !== undefined
        ? options.trustedDistDir
        : DEFAULT_TRUSTED_DIST_DIR;
    if (!distDir) return false;
    try {
      const targetFile = normalizeFsPathForCompare(fileURLToPath(parsed));
      const expectedShellFile = normalizeFsPathForCompare(path.join(distDir, "index.html"));
      return targetFile === expectedShellFile;
    } catch {
      return false;
    }
  }

  return false;
}

export function timingSafeTokenEqual(expected: string, actual: unknown): boolean {
  if (typeof actual !== "string") return false;
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");
  return (
    expectedBuf.length === actualBuf.length &&
    crypto.timingSafeEqual(expectedBuf, actualBuf)
  );
}

/**
 * Validates incoming IPC text inputs against control-byte injection and max length limits.
 */
export function validateRequestText(
  text: unknown,
  options?: {
    maxLength?: number;
    fieldName?: string;
    allowEmpty?: boolean;
  },
): string {
  const fieldName = options?.fieldName ?? "text";
  const maxLength = options?.maxLength ?? MAX_CHAT_TEXT_CHARS;
  const allowEmpty = options?.allowEmpty ?? false;

  if (typeof text !== "string") {
    throw new Error(`Validation failed: ${fieldName} must be a string`);
  }
  if (DISALLOWED_CONTROL_CHAR_RE.test(text)) {
    throw new Error(
      `Validation failed: ${fieldName} contains disallowed control characters`,
    );
  }
  if (text.length > maxLength) {
    throw new Error(
      `Validation failed: ${fieldName} exceeds maximum length of ${maxLength} characters`,
    );
  }
  if (!allowEmpty && text.trim().length === 0) {
    throw new Error(`Validation failed: ${fieldName} must be non-empty`);
  }
  return text;
}

/**
 * Global recursive guard applied to every incoming IPC payload (strings and object keys)
 * verifying zero prototype-pollution keys and zero control/null-byte injection.
 */
export function validateRequestTextTree(
  root: unknown,
  options?: { maxDepth?: number; maxTotalStringBytes?: number },
): void {
  const maxDepth = options?.maxDepth ?? 16;
  const maxTotalBytes = options?.maxTotalStringBytes ?? MAX_IPC_GENERAL_JSON_CHARS;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let totalChars = 0;

  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (depth > maxDepth) {
      throw new Error("Validation failed: IPC payload exceeds maximum object nesting depth");
    }
    if (typeof value === "string") {
      if (DISALLOWED_CONTROL_CHAR_RE.test(value)) {
        throw new Error(
          "Validation failed: payload contains disallowed control characters",
        );
      }
      totalChars += value.length;
      if (totalChars > maxTotalBytes) {
        throw new Error("Validation failed: IPC payload exceeds size budget");
      }
      continue;
    }
    if (value === null || typeof value !== "object" || ArrayBuffer.isView(value)) {
      continue;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        stack.push({ value: value[i], depth: depth + 1 });
      }
      continue;
    }
    const record = value as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(record)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new Error(`Validation failed: forbidden key "${key}" in IPC payload`);
      }
      if (DISALLOWED_CONTROL_CHAR_RE.test(key)) {
        throw new Error(
          "Validation failed: object key contains disallowed control characters",
        );
      }
      totalChars += key.length;
      if (totalChars > maxTotalBytes) {
        throw new Error("Validation failed: IPC payload exceeds size budget");
      }
      stack.push({ value: record[key], depth: depth + 1 });
    }
  }
}

export function assertNoPrototypePollution(value: unknown, depth = 0): void {
  validateRequestTextTree(value, { maxDepth: Math.max(8, 16 - depth) });
}

function assertPlainRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Validation failed: ${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function validateSafeFileName(fileName: unknown, fieldName = "fileName"): string {
  const valid = validateRequestText(fileName, {
    maxLength: 255,
    fieldName,
  });
  if (valid.includes("/") || valid.includes("\\") || valid.includes("..")) {
    throw new Error(
      `Validation failed: ${fieldName} contains illegal path traversal characters`,
    );
  }
  return valid;
}

/**
 * Runtime schema verification across all security-sensitive IPC channels.
 */
export function validateIpcPayload(
  channel: DendriteInvokeChannel,
  payload: unknown,
  options?: { maxChatTextChars?: number; maxPayloadBytes?: number },
): void {
  validateRequestTextTree(payload, {
    maxTotalStringBytes:
      channel === "doc-studio:summarize-ai"
        ? 32 * 1024 * 1024
        : (options?.maxPayloadBytes ?? MAX_IPC_GENERAL_JSON_CHARS),
  });
  const maxChatChars = options?.maxChatTextChars ?? MAX_CHAT_TEXT_CHARS;

  switch (channel) {
    case "chat:send": {
      const obj = assertPlainRecord(payload, "chat:send");
      validateRequestText(obj.prompt, {
        fieldName: "prompt",
        maxLength: maxChatChars,
      });
      if (obj.tabId !== undefined && obj.tabId !== null) {
        validateRequestText(obj.tabId, {
          fieldName: "tabId",
          maxLength: 256,
        });
      }
      return;
    }
    case "chat:steer": {
      const obj = assertPlainRecord(payload, "chat:steer");
      validateRequestText(obj.instruction, {
        fieldName: "instruction",
        maxLength: maxChatChars,
      });
      return;
    }
    case "userRequests:answer": {
      const obj = assertPlainRecord(payload, "userRequests:answer");
      validateRequestText(obj.requestId, {
        fieldName: "requestId",
        maxLength: 256,
      });
      assertPlainRecord(obj.answer, "userRequests:answer.answer");
      return;
    }
    case "tabs:create": {
      if (payload === undefined) return;
      const obj = assertPlainRecord(payload, "tabs:create");
      if (obj.url !== undefined) {
        validateRequestText(obj.url, {
          fieldName: "url",
          maxLength: MAX_URL_CHARS,
          allowEmpty: true,
        });
      }
      if (obj.workspaceId !== undefined) {
        validateRequestText(obj.workspaceId, {
          fieldName: "workspaceId",
          maxLength: 256,
        });
      }
      return;
    }
    case "tabs:navigate": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.tabId, {
        fieldName: "tabId",
        maxLength: 256,
      });
      validateRequestText(obj.input, {
        fieldName: "input",
        maxLength: MAX_URL_CHARS,
        allowEmpty: true,
      });
      return;
    }
    case "tabs:allow-http-once": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.tabId, {
        fieldName: "tabId",
        maxLength: 256,
      });
      validateRequestText(obj.url, {
        fieldName: "url",
        maxLength: MAX_URL_CHARS,
      });
      return;
    }
    case "tabs:focus":
    case "tabs:close":
    case "tabs:back":
    case "tabs:forward":
    case "tabs:reload": {
      const obj = assertPlainRecord(payload, channel);
      validateRequestText(obj.tabId, {
        fieldName: "tabId",
        maxLength: 256,
      });
      return;
    }
    case "apps:install-url": {
      const obj = assertPlainRecord(payload, "apps:install-url");
      validateRequestText(obj.url, {
        fieldName: "url",
        maxLength: MAX_URL_CHARS,
      });
      return;
    }
    case "extensions:install-webstore": {
      const obj = assertPlainRecord(payload, "extensions:install-webstore");
      validateRequestText(obj.urlOrId, {
        fieldName: "urlOrId",
        maxLength: MAX_URL_CHARS,
      });
      return;
    }
    case "vpn:import-wireguard": {
      if (payload === undefined) return;
      const obj = assertPlainRecord(payload, "vpn:import-wireguard");
      if (obj.rawConfig !== undefined) {
        validateRequestText(obj.rawConfig, {
          fieldName: "rawConfig",
          maxLength: 65_536,
          allowEmpty: true,
        });
      }
      if (obj.name !== undefined) {
        validateSafeFileName(obj.name, "name");
      }
      return;
    }
    case "doc-studio:load": {
      const obj = assertPlainRecord(payload, "doc-studio:load");
      validateRequestText(obj.source, {
        fieldName: "source",
        maxLength: MAX_URL_CHARS,
      });
      return;
    }
    case "doc-studio:export-notes": {
      const obj = assertPlainRecord(payload, "doc-studio:export-notes");
      validateSafeFileName(obj.fileName, "fileName");
      validateRequestText(obj.markdown, {
        fieldName: "markdown",
        maxLength: MAX_DOCUMENT_TEXT_CHARS,
        allowEmpty: true,
      });
      return;
    }
    case "doc-studio:summarize-ai": {
      const obj = assertPlainRecord(payload, "doc-studio:summarize-ai");
      validateSafeFileName(obj.fileName, "fileName");
      validateRequestText(obj.content, {
        fieldName: "content",
        maxLength: MAX_DOCUMENT_TEXT_CHARS,
        allowEmpty: true,
      });
      if (obj.question !== undefined) {
        validateRequestText(obj.question, {
          fieldName: "question",
          maxLength: maxChatChars,
          allowEmpty: true,
        });
      }
      if (obj.pageImages !== undefined) {
        if (!Array.isArray(obj.pageImages) || obj.pageImages.length > 32) {
          throw new Error(
            "Validation failed: pageImages must be an array of at most 32 pages",
          );
        }
        for (let i = 0; i < obj.pageImages.length; i += 1) {
          const img = assertPlainRecord(obj.pageImages[i], `pageImages[${i}]`);
          if (img.mimeType !== "image/jpeg" && img.mimeType !== "image/png") {
            throw new Error(
              `Validation failed: pageImages[${i}].mimeType must be image/jpeg or image/png`,
            );
          }
          if (typeof img.base64 !== "string" || img.base64.length > 8_000_000) {
            throw new Error(
              `Validation failed: pageImages[${i}].base64 exceeds 8MB base64 limit`,
            );
          }
        }
      }
      return;
    }
    case "settings:update": {
      assertPlainRecord(payload, "settings:update");
      return;
    }
    default:
      return;
  }
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();

  constructor(
    private readonly maxRequests = DEFAULT_IPC_RATE_LIMIT_MAX,
    private readonly windowMs = DEFAULT_IPC_RATE_LIMIT_WINDOW_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  consume(
    bucketKey: string,
  ):
    | { allowed: true; remaining: number; resetMs: number }
    | { allowed: false; retryAfterMs: number } {
    const now = this.now();
    const cutoff = now - this.windowMs;
    let timestamps = this.buckets.get(bucketKey);
    if (!timestamps) {
      timestamps = [];
      this.buckets.set(bucketKey, timestamps);
    }

    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift();
    }

    if (timestamps.length >= this.maxRequests) {
      const retryAfterMs = Math.max(1, timestamps[0] + this.windowMs - now);
      return { allowed: false, retryAfterMs };
    }

    timestamps.push(now);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - timestamps.length),
      resetMs: Math.max(0, timestamps[0] + this.windowMs - now),
    };
  }

  remaining(bucketKey: string): number {
    const now = this.now();
    const cutoff = now - this.windowMs;
    const timestamps = this.buckets.get(bucketKey);
    if (!timestamps) return this.maxRequests;
    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift();
    }
    return Math.max(0, this.maxRequests - timestamps.length);
  }

  reset(bucketKey?: string): void {
    if (bucketKey) {
      this.buckets.delete(bucketKey);
    } else {
      this.buckets.clear();
    }
  }
}

export function getRateLimitBucketForChannel(
  channel: string,
): string | null {
  if (channel === "chat:send" || channel === "chat:steer") {
    return "prompt";
  }
  if (channel.startsWith("audio:") || channel.startsWith("speech:")) {
    return "audio";
  }
  if (
    channel === "doc-studio:load" ||
    channel === "doc-studio:export-notes" ||
    channel === "doc-studio:summarize-ai" ||
    channel.startsWith("artifacts:") ||
    channel.startsWith("uploads:")
  ) {
    return "artifact";
  }
  return null;
}

export interface DispatchInvokeEventLike {
  sender: Pick<WebContents, "id"> & { getURL?: () => string };
  senderFrame?: { url?: string } | null;
  capabilityToken?: string;
}

/**
 * Browzzer zero-trust `dendrite-invoke` & `ipc:state` broker.
 * Authorizes only the attached shell WebContents from trusted chrome origins,
 * enforces global control-byte & schema validation across all IPC channels,
 * and applies sliding rate limits (`120/min`) on prompts, audio, and artifacts.
 */
export class IpcGatekeeper {
  private shellWebContents: WebContents | null = null;
  private readonly handlers = new Map<DendriteInvokeChannel, InvokeHandler<never>>();
  private readonly latestState = new Map<IPCStateTopic, unknown>();
  private readonly subscriptions = new Set<IPCStateTopic>();
  private readonly rateLimiter: SlidingWindowRateLimiter;
  private originOptions: TrustedOriginOptions;

  constructor(private readonly options: IpcGatekeeperOptions = {}) {
    this.originOptions = {
      trustedDistDir: options.trustedDistDir,
      devShellOrigin: options.devShellOrigin,
    };
    this.rateLimiter = new SlidingWindowRateLimiter(
      options.rateLimitMax ?? DEFAULT_IPC_RATE_LIMIT_MAX,
      options.rateLimitWindowMs ?? DEFAULT_IPC_RATE_LIMIT_WINDOW_MS,
      options.now,
    );
  }

  attachShell(webContents: WebContents, originOptions?: TrustedOriginOptions): void {
    this.shellWebContents = webContents;
    if (originOptions) {
      this.originOptions = {
        ...this.originOptions,
        ...originOptions,
      };
    }
  }

  getRateLimiter(): SlidingWindowRateLimiter {
    return this.rateLimiter;
  }

  consumeRateLimit(bucket: "prompt" | "audio" | "artifact" | (string & {})): void {
    const decision = this.rateLimiter.consume(bucket);
    if (!decision.allowed) {
      throw new Error(
        `Rate limit exceeded for ${bucket}: retry in ${decision.retryAfterMs}ms`,
      );
    }
  }

  registerHandlers(ipcOverride?: Pick<IpcMain, "handle" | "on">): void {
    const ipc = ipcOverride ?? this.options.ipcMain ?? resolveElectronIpcMain();
    if (!ipc) {
      throw new Error("Electron ipcMain is unavailable in this environment");
    }

    ipc.handle("dendrite-invoke", async (event, raw: { channel?: DendriteInvokeChannel; payload?: unknown; capabilityToken?: string }) => {
      return await this.dispatchInvoke(event, raw);
    });

    ipc.handle("ipc:state-snapshot", (event, raw: { topic?: IPCStateTopic }) => {
      if (!this.isAuthorizedShellSender(event)) {
        this.reportRejected("Unauthorized IPC state query", undefined, event);
        throw new Error("Unauthorized IPC state query");
      }
      validateRequestTextTree(raw);
      if (!raw?.topic) return null;
      return this.latestState.get(raw.topic) ?? null;
    });

    ipc.on("dendrite-event", (event: IpcMainEvent, raw: { channel?: string; topic?: IPCStateTopic }) => {
      if (!this.isAuthorizedShellSender(event)) {
        this.reportRejected("Unauthorized IPC event sender", raw?.channel, event);
        return;
      }
      try {
        validateRequestTextTree(raw);
      } catch {
        this.reportRejected("Malformed IPC event payload", raw?.channel, event);
        return;
      }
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

  /**
   * Executes the full zero-trust gatekeeper pipeline (sender + origin + optional token
   * verification, global control-char/prototype-pollution tree scan, schema check,
   * sliding window rate limit, and handler dispatch).
   */
  async dispatchInvoke(
    event: DispatchInvokeEventLike,
    raw: { channel?: DendriteInvokeChannel; payload?: unknown; capabilityToken?: string },
  ): Promise<unknown> {
    if (!this.isAuthorizedShellSender(event, raw?.capabilityToken)) {
      this.reportRejected("Unauthorized IPC sender", raw?.channel, event);
      throw new Error("Unauthorized IPC sender");
    }
    if (!raw || typeof raw.channel !== "string") {
      throw new Error("Malformed dendrite-invoke payload");
    }
    const handler = this.handlers.get(raw.channel);
    if (!handler) {
      throw new Error(`Unknown dendrite-invoke channel: ${raw.channel}`);
    }

    validateIpcPayload(raw.channel, raw.payload, {
      maxChatTextChars: this.options.maxChatTextChars ?? MAX_CHAT_TEXT_CHARS,
      maxPayloadBytes: this.options.maxPayloadBytes ?? MAX_IPC_GENERAL_JSON_CHARS,
    });

    const bucket = getRateLimitBucketForChannel(raw.channel);
    if (bucket) {
      const decision = this.rateLimiter.consume(bucket);
      if (!decision.allowed) {
        this.reportRejected(`Rate limit exceeded on bucket ${bucket}`, raw.channel, event);
        throw new Error(
          `Rate limit exceeded for ${raw.channel}: retry in ${decision.retryAfterMs}ms`,
        );
      }
    }

    return await (handler as (p: unknown, e: IpcMainInvokeEvent) => Promise<unknown>)(
      raw.payload,
      event as IpcMainInvokeEvent,
    );
  }

  handle<K extends DendriteInvokeChannel>(channel: K, handler: InvokeHandler<K>): void {
    this.handlers.set(channel, handler as InvokeHandler<never>);
  }

  publishState<T extends IPCStateTopic>(topic: T, state: IPCStateSnapshotMap[T]): void {
    const emit = () => {
      this.latestState.set(topic, state);
      if (this.subscriptions.has(topic)) {
        this.sendStateToShell(topic, state);
      }
    };
    if (isInsideTransaction()) {
      afterCommit(emit);
      return;
    }
    emit();
  }

  isAuthorizedShellSender(
    event: DispatchInvokeEventLike,
    presentedCapabilityToken?: string,
  ): boolean {
    if (!this.shellWebContents || this.shellWebContents.isDestroyed()) {
      return false;
    }
    if (event.sender.id !== this.shellWebContents.id) {
      return false;
    }
    if (this.options.shellCapabilityToken) {
      const token = event.capabilityToken ?? presentedCapabilityToken;
      if (!timingSafeTokenEqual(this.options.shellCapabilityToken, token)) {
        return false;
      }
    }
    const senderUrl = event.senderFrame?.url ?? event.sender.getURL?.() ?? "";
    return isTrustedShellOrigin(senderUrl, this.originOptions);
  }

  private sendStateToShell(topic: IPCStateTopic, state: unknown): void {
    const wc = this.shellWebContents;
    if (!wc || wc.isDestroyed()) return;
    wc.send("ipc:state", { topic, state });
  }

  private reportRejected(
    reason: string,
    channel: string | undefined,
    event: DispatchInvokeEventLike,
  ): void {
    this.options.onRejected?.({
      reason,
      channel,
      senderOrigin: event.senderFrame?.url ?? event.sender.getURL?.(),
      senderId: event.sender?.id,
    });
  }
}
