import fs from "node:fs";
import path from "node:path";
import type { Session } from "electron";
import type {
  DiskStorageEntry,
  DiskStorageReport,
  FreeDiskStorageResult,
  Workspace,
} from "../../../shared/types";

const TOP_LEVEL_CACHE_DIRS = [
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "ShaderCache",
  "GrShaderCache",
  "blob_storage",
  "logs",
];

const WORKSPACE_CACHE_SUBDIRS = [
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
];

const PROFILE_EXCLUDE_NAMES = new Set([
  "Partitions",
  "browzzer-data",
  ...TOP_LEVEL_CACHE_DIRS,
]);

export function computePathSizeBytes(targetPath: string): number {
  try {
    if (!fs.existsSync(targetPath)) return 0;
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) return 0;
    if (st.isFile()) return st.size;
    if (!st.isDirectory()) return 0;

    let total = 0;
    const entries = fs.readdirSync(targetPath, { withFileTypes: true });
    for (const entry of entries) {
      const child = path.join(targetPath, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        total += computePathSizeBytes(child);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(child).size;
        } catch {
          // Skip transient locked files
        }
      }
    }
    return total;
  } catch {
    return 0;
  }
}

export function inspectBrowzzerDiskUsage(opts: {
  userDataDir: string;
  dataDir: string;
  workspaces: Workspace[];
}): DiskStorageReport {
  const { userDataDir, dataDir, workspaces } = opts;
  const entries: DiskStorageEntry[] = [];
  let cacheBytes = 0;
  let workspaceBytes = 0;
  let profileBytes = 0;

  // 1. Top-level HTTP/code/GPU/shader caches
  let topCacheTotal = 0;
  for (const name of TOP_LEVEL_CACHE_DIRS) {
    topCacheTotal += computePathSizeBytes(path.join(userDataDir, name));
  }
  entries.push({
    id: "cache:root",
    label: "Browser HTTP, Code & GPU Caches",
    category: "cache",
    path: userDataDir,
    bytes: topCacheTotal,
    description: "Disposable web asset, JS bytecode, and shader caches",
  });
  cacheBytes += topCacheTotal;

  // 2. Per-workspace isolated partitions (cookies, LocalStorage, IndexedDB, workspace cache)
  const partitionsRoot = path.join(userDataDir, "Partitions");
  const seenWsDirs = new Set<string>();
  for (const ws of workspaces) {
    const dirName = `ws-${ws.id}`;
    seenWsDirs.add(dirName);
    const wsPath = path.join(partitionsRoot, dirName);
    let wsCacheSub = 0;
    for (const sub of WORKSPACE_CACHE_SUBDIRS) {
      wsCacheSub += computePathSizeBytes(path.join(wsPath, sub));
    }
    const wsTotal = computePathSizeBytes(wsPath);
    const wsSiteData = Math.max(0, wsTotal - wsCacheSub);
    cacheBytes += wsCacheSub;
    workspaceBytes += wsSiteData;
    entries.push({
      id: `ws:${ws.id}`,
      label: `Workspace: ${ws.name}`,
      category: "workspace",
      path: wsPath,
      bytes: wsTotal,
      description: "Cookies, site logins, IndexedDB, and isolated cache",
      workspaceId: ws.id,
    });
  }

  // Remaining orphaned partitions on disk if any
  try {
    if (fs.existsSync(partitionsRoot)) {
      for (const dirEntry of fs.readdirSync(partitionsRoot, { withFileTypes: true })) {
        if (!dirEntry.isDirectory() || seenWsDirs.has(dirEntry.name)) continue;
        const pPath = path.join(partitionsRoot, dirEntry.name);
        const bytes = computePathSizeBytes(pPath);
        if (bytes > 0) {
          workspaceBytes += bytes;
          entries.push({
            id: `partition:${dirEntry.name}`,
            label: `Partition (${dirEntry.name})`,
            category: "workspace",
            path: pPath,
            bytes,
            description: "Additional Electron storage partition",
          });
        }
      }
    }
  } catch {
    // Ignore unreadable Partitions root
  }

  // 3. Browzzer core JSON state, password vault, adblock engine, and root Chromium profile data
  const appStateBytes = computePathSizeBytes(path.join(dataDir, "browzzer-app-state.json"));
  const vaultBytes = computePathSizeBytes(path.join(dataDir, "browzzer-vault.json"));
  const totalDataDirBytes = computePathSizeBytes(dataDir);
  const otherDataDirBytes = Math.max(0, totalDataDirBytes - appStateBytes - vaultBytes);

  let chromiumProfileBytes = 0;
  try {
    if (fs.existsSync(userDataDir)) {
      for (const entry of fs.readdirSync(userDataDir, { withFileTypes: true })) {
        if (PROFILE_EXCLUDE_NAMES.has(entry.name)) continue;
        chromiumProfileBytes += computePathSizeBytes(path.join(userDataDir, entry.name));
      }
    }
  } catch {
    // Ignore
  }

  entries.push({
    id: "profile:state",
    label: "History, Bookmarks & Workspaces DB",
    category: "profile",
    path: path.join(dataDir, "browzzer-app-state.json"),
    bytes: appStateBytes,
    description: "Visited URLs, saved bookmarks, browse time, and settings",
  });
  entries.push({
    id: "profile:vault",
    label: "Encrypted Password & 2FA Vault",
    category: "profile",
    path: path.join(dataDir, "browzzer-vault.json"),
    bytes: vaultBytes,
    description: "OS-keychain encrypted credentials & TOTP secrets",
  });
  if (otherDataDirBytes > 0) {
    entries.push({
      id: "profile:adblock",
      label: "Adblock Rules & Extension Data",
      category: "extensions",
      path: dataDir,
      bytes: otherDataDirBytes,
      description: "Filter lists, unpacked/CRX extensions & metadata",
    });
  }
  entries.push({
    id: "profile:chromium",
    label: "Default Session & Preferences",
    category: "profile",
    path: userDataDir,
    bytes: chromiumProfileBytes,
    description: "Default cookies, Local Storage, and Chromium state",
  });

  profileBytes += totalDataDirBytes + chromiumProfileBytes;
  const totalBytes = cacheBytes + workspaceBytes + profileBytes;

  entries.sort((a, b) => b.bytes - a.bytes);

  return {
    userDataDir,
    dataDir,
    totalBytes,
    cacheBytes,
    workspaceBytes,
    profileBytes,
    entries,
    scannedAt: Date.now(),
  };
}

function emptyDirectoryContentsSafely(dirPath: string): void {
  try {
    if (!fs.existsSync(dirPath)) return;
    const st = fs.lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    for (const item of fs.readdirSync(dirPath)) {
      const child = path.join(dirPath, item);
      try {
        fs.rmSync(child, { recursive: true, force: true });
      } catch {
        // Locked by active Chromium handle — skip safely
      }
    }
  } catch {
    // Ignore
  }
}

export async function freeBrowzzerStorage(opts: {
  userDataDir: string;
  dataDir: string;
  workspaces: Workspace[];
  sessions: Session[];
  clearCaches?: boolean;
  workspaceIds?: string[];
  clearWorkspaceStorageFn?: (workspaceId: string) => Promise<void>;
}): Promise<FreeDiskStorageResult> {
  const before = inspectBrowzzerDiskUsage({
    userDataDir: opts.userDataDir,
    dataDir: opts.dataDir,
    workspaces: opts.workspaces,
  });

  if (opts.clearCaches !== false) {
    for (const ses of opts.sessions) {
      try {
        await ses.clearCache();
      } catch {
        // Ignore session cache clear failure
      }
    }
    for (const name of TOP_LEVEL_CACHE_DIRS) {
      emptyDirectoryContentsSafely(path.join(opts.userDataDir, name));
    }
    const partitionsRoot = path.join(opts.userDataDir, "Partitions");
    for (const ws of opts.workspaces) {
      for (const sub of WORKSPACE_CACHE_SUBDIRS) {
        emptyDirectoryContentsSafely(path.join(partitionsRoot, `ws-${ws.id}`, sub));
      }
    }
  }

  if (Array.isArray(opts.workspaceIds) && opts.clearWorkspaceStorageFn) {
    for (const wsId of opts.workspaceIds) {
      await opts.clearWorkspaceStorageFn(wsId).catch(() => {});
    }
  }

  const after = inspectBrowzzerDiskUsage({
    userDataDir: opts.userDataDir,
    dataDir: opts.dataDir,
    workspaces: opts.workspaces,
  });

  return {
    freedBytes: Math.max(0, before.totalBytes - after.totalBytes),
    report: after,
  };
}
