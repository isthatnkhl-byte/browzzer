import fs from "node:fs";
import path from "node:path";
import { desktopCapturer, session, type Session, type WebContents, type DownloadItem } from "electron";
import type { AdblockEngine } from "./adblockEngine";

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

export const ALLOWED_PERMISSIONS = new Set([
  "media",                      // audio/video playback and getUserMedia
  "mediaKeySystem",             // EME / Widevine DRM (Spotify, YouTube Premium)
  "protected-media-identifier", // Required by Chromium on Windows for Widevine DRM
  "geolocation",
  "notifications",
  "midi",
  "midiSysex",
  "pointerLock",
  "fullscreen",
  "openExternal",
  "clipboard-read",
  "clipboard-sanitized-write",
  "display-capture",
]);

export interface SessionHookOptions {
  adblock: AdblockEngine;
  uiShellWcId: number;
  normalizeUserAgent: (raw: string) => string;
  onDownload: (event: any, item: DownloadItem, webContents: WebContents) => void;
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

  // Attach adblocker
  opts.adblock.attachToSession(targetSession, opts.uiShellWcId);

  // Permission handling
  targetSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission));
  });
  targetSession.setPermissionCheckHandler((_webContents, permission) => {
    return ALLOWED_PERMISSIONS.has(permission);
  });
  targetSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ["screen", "window"] });
      const primary = sources[0];
      if (!primary) {
        callback({});
        return;
      }
      callback({
        video: primary,
        ...(process.platform === "win32" ? { audio: "loopback" as const } : {}),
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
    callback(mutated ? { requestHeaders: mutated } : { cancel: false });
  });

  // Downloads
  targetSession.on("will-download", opts.onDownload);
}
