import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AppStore } from "../electron/main/storage/appStore";
import {
  computePathSizeBytes,
  freeBrowzzerStorage,
  inspectBrowzzerDiskUsage,
} from "../electron/main/storage/storageInspector";

describe("History & Data Usage: Selective Clearing and Disk Storage Controls", () => {
  it("clears history selectively by beforeTimestamp, sinceTimestamp, and specific grouped site", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-hist-"));
    try {
      const store = new AppStore(tmpDir);
      const t1 = 1_700_000_000_000;
      const t2 = 1_700_100_000_000;
      const t3 = 1_700_200_000_000;

      // Record visits with deterministic visitedAt overrides via clear+mock Date.now
      vi.spyOn(Date, "now").mockReturnValueOnce(t1);
      store.recordHistory("https://github.com/trending", "GitHub");
      vi.spyOn(Date, "now").mockReturnValueOnce(t2);
      store.recordHistory("https://www.youtube.com/watch?v=1", "YouTube 1");
      vi.spyOn(Date, "now").mockReturnValueOnce(t3);
      store.recordHistory("https://youtube.com/watch?v=2", "YouTube 2");
      vi.restoreAllMocks();

      expect(store.getHistory()).toHaveLength(3);

      // Clear only YouTube up to t2 (keeps t3 YouTube visit and t1 GitHub visit)
      const afterSiteCutoff = store.clearHistory(undefined, {
        host: "youtube.com",
        beforeTimestamp: t2,
      });
      expect(afterSiteCutoff.map((h) => h.url)).toEqual([
        "https://youtube.com/watch?v=2",
        "https://github.com/trending",
      ]);

      // Clear all remaining YouTube history (all-time for grouped site)
      const afterSiteAll = store.clearHistory(undefined, { host: "youtube.com" });
      expect(afterSiteAll.map((h) => h.url)).toEqual(["https://github.com/trending"]);

      // Clear all remaining history when no filters are given
      expect(store.clearHistory(undefined, {})).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("inspects on-disk personal caches, workspace partitions & profile data and frees cache space cleanly", async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-disk-"));
    const dataDir = path.join(userDataDir, "browzzer-data");
    try {
      fs.mkdirSync(path.join(userDataDir, "Cache"), { recursive: true });
      fs.mkdirSync(path.join(userDataDir, "GPUCache"), { recursive: true });
      fs.mkdirSync(path.join(userDataDir, "Partitions", "ws-default", "Cache"), { recursive: true });
      fs.mkdirSync(path.join(userDataDir, "Partitions", "ws-default", "IndexedDB"), { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });

      fs.writeFileSync(path.join(userDataDir, "Cache", "data_1"), Buffer.alloc(4096, 1));
      fs.writeFileSync(path.join(userDataDir, "GPUCache", "shader.bin"), Buffer.alloc(2048, 2));
      fs.writeFileSync(
        path.join(userDataDir, "Partitions", "ws-default", "Cache", "ws_cache"),
        Buffer.alloc(1024, 3),
      );
      fs.writeFileSync(
        path.join(userDataDir, "Partitions", "ws-default", "IndexedDB", "idb.dat"),
        Buffer.alloc(3072, 4),
      );
      fs.writeFileSync(path.join(dataDir, "browzzer-app-state.json"), Buffer.alloc(512, 5));

      const report = inspectBrowzzerDiskUsage({
        userDataDir,
        dataDir,
        workspaces: [{ id: "default", name: "Personal", accentHex: "#10b981" }],
      });

      expect(report.cacheBytes).toBe(4096 + 2048 + 1024);
      expect(report.workspaceBytes).toBe(3072);
      expect(report.profileBytes).toBeGreaterThanOrEqual(512);
      expect(report.totalBytes).toBeGreaterThanOrEqual(10752);

      const mockClearCache = vi.fn(async () => {});
      const freed = await freeBrowzzerStorage({
        userDataDir,
        dataDir,
        workspaces: [{ id: "default", name: "Personal", accentHex: "#10b981" }],
        sessions: [{ clearCache: mockClearCache } as any],
        clearCaches: true,
      });

      expect(mockClearCache).toHaveBeenCalledTimes(1);
      expect(freed.freedBytes).toBe(4096 + 2048 + 1024);
      expect(freed.report.cacheBytes).toBe(0);
      // Personal workspace IndexedDB and state JSON remain untouched
      expect(computePathSizeBytes(path.join(userDataDir, "Partitions", "ws-default", "IndexedDB"))).toBe(3072);
      expect(fs.existsSync(path.join(dataDir, "browzzer-app-state.json"))).toBe(true);
    } finally {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
