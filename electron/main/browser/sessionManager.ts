import fs from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import {
  app,
  desktopCapturer,
  session,
  type DisplayMediaRequestHandlerHandlerRequest,
  type DownloadItem,
  type Session,
  type Streams,
  type WebContents,
} from "electron";
import type { DohPreset, PermissionDecision, SitePermissionKind, VpnBackendKind, WorkspaceNetworkConfig } from "../../../shared/types";
import type { AdblockEngine } from "./adblockEngine";
import { applyOnionHeaderHygiene, buildTunnelProxyConfig } from "../network/leakGuard";
import {
  assertPublicAgentUrl,
  isLiteralPrivateOrLocalUrl,
  isPublicAddress,
  type AddressResolver,
} from "../network/ssrfGuard";

export const DOH_PRESET_TEMPLATES: Record<Exclude<DohPreset, "system" | "custom">, string[]> = {
  cloudflare: ["https://cloudflare-dns.com/dns-query"],
  quad9: ["https://dns.quad9.net/dns-query"],
  google: ["https://dns.google/dns-query{?dns}"],
  nextdns: ["https://dns.nextdns.io/dns-query"],
};

export function resolveDohHostResolverConfig(
  config?: WorkspaceNetworkConfig,
  anyActiveTunnel = false,
): {
  enableBuiltInResolver: boolean;
  secureDnsMode: "off" | "automatic" | "secure";
  secureDnsServers: string[];
} {
  // When any workspace/Incognito SOCKS5 VPN/Onion tunnel is active, force Chromium to delegate
  // hostname resolution over SOCKS5 rather than probing external DoH endpoints directly.
  if (anyActiveTunnel || (config?.vpnMode && config.vpnMode !== "off")) {
    return {
      enableBuiltInResolver: false,
      secureDnsMode: "off",
      secureDnsServers: [],
    };
  }
  const preset = config?.dohPreset ?? "system";
  if (preset === "system") {
    return {
      enableBuiltInResolver: true,
      secureDnsMode: "automatic",
      secureDnsServers: [
        "https://dns.google/dns-query{?dns}",
        "https://cloudflare-dns.com/dns-query{?dns}",
      ],
    };
  }
  if (preset === "custom") {
    const custom = (config?.dohCustomUrl || "").trim();
    if (custom.startsWith("https://")) {
      return {
        enableBuiltInResolver: true,
        secureDnsMode: "secure",
        secureDnsServers: [custom],
      };
    }
    return {
      enableBuiltInResolver: true,
      secureDnsMode: "automatic",
      secureDnsServers: ["https://cloudflare-dns.com/dns-query"],
    };
  }
  return {
    enableBuiltInResolver: true,
    secureDnsMode: "secure",
    secureDnsServers: [...DOH_PRESET_TEMPLATES[preset]],
  };
}

export async function applyWorkspaceProxy(
  targetSession: Session,
  config?: WorkspaceNetworkConfig,
  activeVpnSocksPort?: number,
): Promise<void> {
  if (!targetSession || typeof targetSession.setProxy !== "function") return;
  try {
    if (typeof activeVpnSocksPort === "number" && activeVpnSocksPort > 0) {
      await targetSession.setProxy(buildTunnelProxyConfig(activeVpnSocksPort));
      return;
    }
    // Fail closed: if workspace expects a VPN tunnel and no port is active yet,
    // never silently fall back to "direct".
    if (config?.vpnMode && config.vpnMode !== "off") {
      return;
    }
    if (config?.proxyMode === "manual" && config.proxyRules?.trim()) {
      await targetSession.setProxy({
        mode: "fixed_servers",
        proxyRules: config.proxyRules.trim(),
        proxyBypassRules: (config.proxyBypassRules || "localhost,127.0.0.1,<local>").trim(),
      });
    } else {
      await targetSession.setProxy({ mode: "direct" });
    }
  } catch {
    // Ignore invalid proxy string
  }
}

export function applyGlobalDohConfig(config?: WorkspaceNetworkConfig, anyActiveTunnel = false): void {
  const hostApi = app as unknown as {
    configureHostResolver?: (opts: {
      enableBuiltInResolver?: boolean;
      secureDnsMode?: "off" | "automatic" | "secure";
      secureDnsServers?: string[];
    }) => void;
  };
  if (typeof hostApi?.configureHostResolver !== "function") return;
  try {
    hostApi.configureHostResolver(resolveDohHostResolverConfig(config, anyActiveTunnel));
  } catch {
    // Ignore unsupported platform call
  }
}

const initializedSessions = new WeakSet<Session>();
const initializedPartitions = new Set<string>();
const touchedWorkspaceIds = new Set<string>();

/**
 * Fallback localStorage entries captured from open source-workspace tabs when syncing,
 * applied once per origin if LevelDB log files were locked on Windows during partition copy.
 */
const pendingOriginLocalStorage = new Map<string, Map<string, Array<[string, string]>>>();

const STORAGE_SUBDIRS_TO_COPY = [
  "Local Storage",
  "Session Storage",
  "IndexedDB",
  "WebStorage",
  "Service Worker",
  "SharedStorage",
  "blob_storage",
];

const STORAGE_FILES_TO_COPY = [
  "Preferences",
  "TransportSecurity",
];

const SKIP_FILE_NAMES = new Set(["LOCK", "LOG", "LOG.old"]);

export function getWorkspaceSession(workspaceId: string): Session {
  touchedWorkspaceIds.add(workspaceId);
  return session.fromPartition(`persist:ws-${workspaceId}`);
}

let activeIncognitoPartition = `browzzer-incognito-${Date.now()}-init`;

/** Ephemeral in-memory Chromium session partition (no `persist:` => zero disk cookies/cache/IndexedDB). */
export function getIncognitoSession(): Session {
  return session.fromPartition(activeIncognitoPartition);
}

/** Wipe all in-memory storage/cookies/cache/auth from the active Incognito partition and rotate partition ID. */
export async function clearAndRotateIncognitoSession(): Promise<void> {
  const prev = session.fromPartition(activeIncognitoPartition);
  activeIncognitoPartition = `browzzer-incognito-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  await prev.clearStorageData().catch(() => {});
  await prev.clearCache().catch(() => {});
  await prev.clearAuthCache().catch(() => {});
  await prev.clearHostResolverCache().catch(() => {});
}

export function getWorkspacePartitionDir(userDataDir: string, workspaceId: string): string {
  return path.join(userDataDir, "Partitions", `ws-${workspaceId}`);
}

function copyDirResilient(srcDir: string, dstDir: string): void {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_FILE_NAMES.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirResilient(srcPath, dstPath);
    } else if (entry.isFile()) {
      try {
        fs.copyFileSync(srcPath, dstPath);
      } catch {
        // Windows may lock an active LevelDB .log file; cookies & open-tab fallback still preserve state.
      }
    }
  }
}

export async function clearWorkspaceSessionData(
  workspaceId: string,
  userDataDir?: string,
): Promise<void> {
  pendingOriginLocalStorage.delete(workspaceId);
  const ses = getWorkspaceSession(workspaceId);
  await ses.clearStorageData().catch(() => {});
  await ses.clearCache().catch(() => {});
  await ses.cookies.flushStore().catch(() => {});
  ses.flushStorageData();
  if (userDataDir && !touchedWorkspaceIds.has(workspaceId)) {
    const dir = getWorkspacePartitionDir(userDataDir, workspaceId);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore locked files
    }
  }
}

export async function copyWorkspacePartitionData(opts: {
  userDataDir: string;
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  openSourceWebContents?: WebContents[];
}): Promise<void> {
  const { userDataDir, sourceWorkspaceId, targetWorkspaceId, openSourceWebContents = [] } = opts;
  const sourceSession = getWorkspaceSession(sourceWorkspaceId);

  // 1. Flush source session cookies & storage to disk first
  await sourceSession.cookies.flushStore().catch(() => {});
  try {
    sourceSession.flushStorageData();
  } catch {
    // Ignore if unsupported
  }

  // 2. Capture in-memory localStorage from any open tabs in the source workspace
  const originEntries = new Map<string, Array<[string, string]>>();
  for (const wc of openSourceWebContents) {
    if (!wc || wc.isDestroyed()) continue;
    const url = wc.getURL();
    if (!url.startsWith("http://") && !url.startsWith("https://")) continue;
    try {
      const origin = new URL(url).origin;
      if (originEntries.has(origin)) continue;
      const entries = (await wc.executeJavaScript(
        `(() => { try { return Object.entries(window.localStorage); } catch { return []; } })()`,
        true,
      )) as unknown;
      if (Array.isArray(entries) && entries.length > 0) {
        originEntries.set(
          origin,
          entries.filter(
            (item): item is [string, string] =>
              Array.isArray(item) &&
              item.length === 2 &&
              typeof item[0] === "string" &&
              typeof item[1] === "string",
          ),
        );
      }
    } catch {
      // Ignore cross-origin or destroyed frame
    }
  }
  if (originEntries.size > 0) {
    pendingOriginLocalStorage.set(targetWorkspaceId, originEntries);
  } else {
    pendingOriginLocalStorage.delete(targetWorkspaceId);
  }

  // 3. Copy partition storage files on disk BEFORE instantiating targetSession if not yet touched
  const sourceDir = getWorkspacePartitionDir(userDataDir, sourceWorkspaceId);
  const targetDir = getWorkspacePartitionDir(userDataDir, targetWorkspaceId);
  if (fs.existsSync(sourceDir)) {
    if (!touchedWorkspaceIds.has(targetWorkspaceId) && fs.existsSync(targetDir)) {
      for (const sub of STORAGE_SUBDIRS_TO_COPY) {
        try {
          fs.rmSync(path.join(targetDir, sub), { recursive: true, force: true });
        } catch {
          // Ignore
        }
      }
    }
    fs.mkdirSync(targetDir, { recursive: true });
    for (const sub of STORAGE_SUBDIRS_TO_COPY) {
      copyDirResilient(path.join(sourceDir, sub), path.join(targetDir, sub));
    }
    for (const file of STORAGE_FILES_TO_COPY) {
      const srcFile = path.join(sourceDir, file);
      if (fs.existsSync(srcFile)) {
        try {
          fs.copyFileSync(srcFile, path.join(targetDir, file));
        } catch {
          // Ignore
        }
      }
    }
  }

  // 4. Copy all cookies in-memory via Electron Session.cookies API
  const targetSession = getWorkspaceSession(targetWorkspaceId);
  await targetSession.clearStorageData({ storages: ["cookies"] }).catch(() => {});
  try {
    const cookies = await sourceSession.cookies.get({});
    for (const c of cookies) {
      const cleanDomain = (c.domain || "").replace(/^\./, "");
      if (!cleanDomain) continue;
      const cookieUrl = `${c.secure ? "https" : "http"}://${cleanDomain}${c.path || "/"}`;
      await targetSession.cookies
        .set({
          url: cookieUrl,
          name: c.name,
          value: c.value,
          domain: c.hostOnly ? undefined : c.domain,
          path: c.path || "/",
          secure: c.secure,
          httpOnly: c.httpOnly,
          sameSite: c.sameSite,
          expirationDate: c.expirationDate,
        })
        .catch(() => {});
    }
    await targetSession.cookies.flushStore().catch(() => {});
    targetSession.flushStorageData();
  } catch {
    // Ignore cookie transfer error
  }
}

export async function applyPendingOriginLocalStorage(
  workspaceId: string,
  wc: WebContents,
  pageUrl: string,
): Promise<void> {
  const byOrigin = pendingOriginLocalStorage.get(workspaceId);
  if (!byOrigin || byOrigin.size === 0 || wc.isDestroyed()) return;
  if (!pageUrl.startsWith("http://") && !pageUrl.startsWith("https://")) return;
  let origin: string;
  try {
    origin = new URL(pageUrl).origin;
  } catch {
    return;
  }
  const entries = byOrigin.get(origin);
  if (!entries || entries.length === 0) return;
  byOrigin.delete(origin);
  if (byOrigin.size === 0) {
    pendingOriginLocalStorage.delete(workspaceId);
  }
  try {
    const injected = (await wc.executeJavaScript(
      `(() => {
        try {
          const pairs = ${JSON.stringify(entries)};
          let wrote = false;
          for (const [k, v] of pairs) {
            if (window.localStorage.getItem(k) === null) {
              window.localStorage.setItem(k, v);
              wrote = true;
            }
          }
          return wrote;
        } catch {
          return false;
        }
      })()`,
      true,
    )) as boolean;
    if (injected && !wc.isDestroyed()) {
      wc.reload();
    }
  } catch {
    // Ignore
  }
}

export async function flushTouchedWorkspaceSessions(): Promise<void> {
  const ids = [...touchedWorkspaceIds];
  await Promise.allSettled(
    ids.map(async (wsId) => {
      const ses = session.fromPartition(`persist:ws-${wsId}`);
      await ses.cookies.flushStore().catch(() => {});
      try {
        ses.flushStorageData();
      } catch {
        // Ignore
      }
    }),
  );
}

export const AUTO_ALLOWED_PERMISSIONS = new Set([
  "mediaKeySystem",             // EME / Widevine DRM (Spotify, YouTube Premium)
  "protected-media-identifier", // Required by Chromium on Windows for Widevine DRM
  "pointerLock",
  "fullscreen",
  "openExternal",
  "clipboard-sanitized-write",
  "speaker-selection",          // Audio output device switching in calls (Discord, Meet)
  "window-management",          // Multi-screen popout placement
  "screen-wake-lock",           // Prevent sleep during calls/screen share
]);

export function mapSitePermissionKind(raw: string): SitePermissionKind | null {
  if (raw === "media" || raw === "audioCapture" || raw === "videoCapture") return "media";
  if (raw === "geolocation") return "geolocation";
  if (raw === "notifications") return "notifications";
  if (raw === "clipboard-read") return "clipboard-read";
  if (raw === "display-capture") return "display-capture";
  if (raw === "idle-detection") return "idle-detection";
  if (raw === "midi" || raw === "midiSysex") return "midi";
  return null;
}

export const ALLOWED_PERMISSIONS = new Set([
  ...AUTO_ALLOWED_PERMISSIONS,
  "media",
  "audioCapture",
  "videoCapture",
  "geolocation",
  "notifications",
  "midi",
  "midiSysex",
  "clipboard-read",
  "display-capture",
  "idle-detection",
]);

export interface SessionHookOptions {
  adblock: AdblockEngine;
  uiShellWcId: number;
  normalizeUserAgent: (raw: string) => string;
  getVpnMode?: (targetSession: Session) => VpnBackendKind;
  onDownload: (event: any, item: DownloadItem, webContents: WebContents) => void;
  checkPermission?: (params: {
    webContents: WebContents | null;
    origin: string;
    permission: SitePermissionKind;
  }) => PermissionDecision;
  onPermissionRequest?: (params: {
    webContents: WebContents;
    origin: string;
    permission: SitePermissionKind;
  }) => Promise<boolean>;
  onDisplayMediaRequest?: (request: DisplayMediaRequestHandlerHandlerRequest) => Promise<Streams>;
}

function extractPermissionOrigin(webContents: WebContents | null, requestingUrl?: string): string {
  const candidate = requestingUrl || (webContents && !webContents.isDestroyed() ? webContents.getURL() : "");
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // Fallback
  }
  return candidate || "unknown";
}

export function ensureSessionHooks(
  targetSession: Session,
  opts: SessionHookOptions,
  partitionKey?: string,
): void {
  if (initializedSessions.has(targetSession)) return;
  if (partitionKey && initializedPartitions.has(partitionKey)) return;

  initializedSessions.add(targetSession);
  if (partitionKey) initializedPartitions.add(partitionKey);

  // Register WebMCP frame-level preload across main frames & nested iframes on HTTP(S) pages
  try {
    const framePreloadPath = path.join(__dirname, "../../preload/webMcpFramePreload.js");
    if (typeof targetSession.registerPreloadScript === "function" && fs.existsSync(framePreloadPath)) {
      targetSession.registerPreloadScript({
        id: "browzzer-webmcp-frame",
        type: "frame",
        filePath: framePreloadPath,
        matches: ["http://*/*", "https://*/*"],
      });
    }
  } catch {
    // Ignore duplicate registration or test-mock session without registerPreloadScript
  }

  // Attach adblocker
  opts.adblock.attachToSession(targetSession, opts.uiShellWcId);

  // Permission handling
  targetSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (AUTO_ALLOWED_PERMISSIONS.has(permission)) {
      callback(true);
      return;
    }
    const mapped = mapSitePermissionKind(permission);
    if (!mapped) {
      callback(false);
      return;
    }
    const detailObj = details as { requestingUrl?: string; securityOrigin?: string } | undefined;
    const reqUrl = detailObj?.requestingUrl || detailObj?.securityOrigin;
    const origin = extractPermissionOrigin(webContents, reqUrl);
    if (origin === "unknown") {
      callback(mapped === "display-capture");
      return;
    }
    const decision = opts.checkPermission
      ? opts.checkPermission({ webContents, origin, permission: mapped })
      : "allow";
    if (decision === "allow") {
      callback(true);
      return;
    }
    if (decision === "block") {
      callback(false);
      return;
    }
    if (!opts.onPermissionRequest) {
      callback(false);
      return;
    }
    void opts
      .onPermissionRequest({ webContents, origin, permission: mapped })
      .then((granted) => callback(Boolean(granted)))
      .catch(() => callback(false));
  });
  targetSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    if (AUTO_ALLOWED_PERMISSIONS.has(permission)) return true;
    const mapped = mapSitePermissionKind(permission);
    if (!mapped) return false;
    const origin = extractPermissionOrigin(webContents, requestingOrigin);
    if (origin === "unknown") {
      // Allow interactive display-capture picker / call popout windows that open via about:blank.
      return mapped === "display-capture";
    }
    const decision = opts.checkPermission
      ? opts.checkPermission({ webContents, origin, permission: mapped })
      : "allow";
    return decision !== "block";
  });
  targetSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      if (opts.onDisplayMediaRequest) {
        const streams = await opts.onDisplayMediaRequest(request);
        callback(streams ?? {});
        return;
      }
      const sources = await desktopCapturer.getSources({ types: ["screen", "window"] });
      const primary = sources[0];
      if (!primary) {
        callback({});
        return;
      }
      callback({
        video: primary,
        ...(process.platform === "win32" && request.audioRequested ? { audio: "loopback" as const } : {}),
      });
    } catch {
      callback({});
    }
  });

  // User-Agent and sec-ch-ua normalization
  targetSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const reqHeaders = details.requestHeaders;
    let mutated: Record<string, string | string[]> | null = null;
    for (const headerKey of Object.keys(reqHeaders)) {
      const lower = headerKey.toLowerCase();
      const val = reqHeaders[headerKey];
      if (lower === "user-agent" && typeof val === "string" && /Electron|Browzzer/i.test(val)) {
        mutated ??= { ...reqHeaders };
        mutated[headerKey] = opts.normalizeUserAgent(val);
      } else if (lower === "sec-ch-ua" && typeof val === "string") {
        const match = val.match(/"Chromium";v="(\d+)"/);
        const chromeMajor = match ? match[1] : "134";
        mutated ??= { ...reqHeaders };
        mutated[headerKey] = val.replace(/"Electron";v="[^"]*"/gi, `"Google Chrome";v="${chromeMajor}"`);
      }
    }
    const vpnMode = opts.getVpnMode ? opts.getVpnMode(targetSession) : "off";
    const onionHeaders = applyOnionHeaderHygiene(mutated ?? reqHeaders, vpnMode, details.url);
    if (onionHeaders) {
      mutated = onionHeaders;
    }
    callback(mutated ? { requestHeaders: mutated } : { cancel: false });
  });

  // Downloads
  targetSession.on("will-download", opts.onDownload);
}

/**
 * Creates a DNS-time SSRF + Keep-Out `webRequest.onBeforeRequest` guard for agent-controlled
 * tabs (`agentControlledWcIds`). Respects per-session VPN/Tor SOCKS5 DNS routing while blocking
 * literal private/loopback/metadata/Keep-Out URLs and resolving remote domain names before
 * socket connect when traffic exits directly.
 */
export function createAgentNetworkRequestGuard(opts: {
  getVpnMode?: (targetSession: Session) => VpnBackendKind;
  isKeepOutBlocked?: (url: string) => boolean;
  resolver?: AddressResolver;
  blockedHostsRegistry?: Set<string>;
}) {
  return (
    targetSession: Session,
    details: { url: string; resourceType?: string; webContentsId?: number },
  ): boolean | Promise<boolean> => {
    const rawUrl = details.url;
    if (!rawUrl) return false;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return false;
    }
    const isHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
    const isWs = parsed.protocol === "ws:" || parsed.protocol === "wss:";
    if (!isHttp && !isWs) {
      return false;
    }

    const httpEquivalent = isWs
      ? `${parsed.protocol === "wss:" ? "https:" : "http:"}//${parsed.host}${parsed.pathname}${parsed.search}`
      : parsed.href;

    if (opts.isKeepOutBlocked?.(httpEquivalent)) {
      return true;
    }
    if (isLiteralPrivateOrLocalUrl(rawUrl)) {
      return true;
    }
    const cleanHost = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (opts.blockedHostsRegistry?.has(cleanHost)) {
      return true;
    }

    const vpnActive = opts.getVpnMode ? opts.getVpnMode(targetSession) !== "off" : false;
    if (vpnActive || isIP(cleanHost)) {
      return false;
    }

    return assertPublicAgentUrl(httpEquivalent, {
      vpnActive: false,
      resolver: opts.resolver,
    })
      .then((res) => {
        if (!res.ok) {
          opts.blockedHostsRegistry?.add(cleanHost);
        }
        return !res.ok;
      })
      .catch(() => true);
  };
}

/**
 * Post-connect defense-in-depth handler for `webRequest.onResponseStarted` on agent tabs:
 * detects rare 2ms 0-TTL DNS rebinding to non-public IPs, blacklists the offending host, and
 * evicts Chromium's host resolver cache for the session.
 */
export function createAgentResolvedIpGuard(opts: {
  getVpnMode?: (targetSession: Session) => VpnBackendKind;
  blockedHostsRegistry: Set<string>;
}) {
  return (
    targetSession: Session,
    details: { url: string; ip?: string; resourceType?: string; webContentsId?: number },
  ): void => {
    const ip = details.ip?.trim();
    if (!ip) return;
    const vpnActive = opts.getVpnMode ? opts.getVpnMode(targetSession) !== "off" : false;
    if (vpnActive) return;
    if (!isPublicAddress(ip)) {
      try {
        const host = new URL(details.url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
        if (host) opts.blockedHostsRegistry.add(host);
      } catch {
        // Ignore invalid URL
      }
      void targetSession.clearHostResolverCache?.().catch(() => {});
    }
  };
}
