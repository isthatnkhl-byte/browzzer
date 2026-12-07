import { EventEmitter } from "node:events";
import fs from "node:fs";
import type https from "node:https";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  buildFallbackReleasePayloadFromTag,
  downloadBinaryWithProgress,
  extractTagFromReleaseRedirectUrl,
  isNewerSemver,
  normalizeVersionLabel,
  parseSemverTuple,
  resolveExtractedAppRoot,
  selectReleaseAsset,
  selectReleaseSetupAsset,
} from "../electron/main/browser/appUpdater";
import { AppStore } from "../electron/main/storage/appStore";

describe("In-App GitHub Updater & Top/Left Tab Layout", () => {
  it("parses and compares SemVer release tags accurately", () => {
    expect(parseSemverTuple("v1.2.2")).toEqual([1, 2, 2]);
    expect(normalizeVersionLabel("v1.2.0-beta.1")).toBe("1.2.0");

    expect(isNewerSemver("v1.2.2", "1.2.1")).toBe(true);
    expect(isNewerSemver("v1.3.0", "1.2.9")).toBe(true);
    expect(isNewerSemver("v2.0.0", "1.99.99")).toBe(true);
    expect(isNewerSemver("v1.2.2", "1.2.2")).toBe(false);
    expect(isNewerSemver("v1.2.1", "1.2.2")).toBe(false);
  });

  it("selects Browzzer-win32-x64.zip over setup executables and resolves extracted root", () => {
    const picked = selectReleaseAsset([
      { name: "BrowzzerSetup.exe", browser_download_url: "https://example.com/BrowzzerSetup.exe", size: 39000 },
      { name: "Browzzer-win32-x64.zip", browser_download_url: "https://example.com/Browzzer-win32-x64.zip", size: 141000000 },
    ]);
    expect(picked?.name).toBe("Browzzer-win32-x64.zip");

    const fallback = selectReleaseAsset([
      { name: "BrowzzerSetup.exe", browser_download_url: "https://example.com/BrowzzerSetup.exe" },
    ]);
    expect(fallback?.name).toBe("BrowzzerSetup.exe");
    expect(
      selectReleaseSetupAsset([
        { name: "Browzzer-win32-x64.zip", browser_download_url: "https://example.com/zip.zip" },
        { name: "BrowzzerSetup.exe", browser_download_url: "https://example.com/BrowzzerSetup.exe" },
      ])?.name,
    ).toBe("BrowzzerSetup.exe");
    expect(selectReleaseAsset([])).toBeNull();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-extract-"));
    try {
      const nested = path.join(tmpDir, "Browzzer-win32-x64");
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(path.join(nested, "Browzzer.exe"), "MZ");
      expect(resolveExtractedAppRoot(tmpDir)).toBe(nested);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("defaults tabLayout to left and persists top layout preference in AppStore", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-layout-"));
    try {
      const store = new AppStore(tmpDir);
      expect(store.getSettings().tabLayout).toBe("left");

      const updated = store.updateSettings({ tabLayout: "top" });
      expect(updated.tabLayout).toBe("top");
      store.flushSync();

      const reloaded = new AppStore(tmpDir);
      expect(reloaded.getSettings().tabLayout).toBe("top");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects stalled or truncated mid-stream update downloads instead of hanging at 28%", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-upd-stall-"));
    try {
      const stalledDest = path.join(tmpDir, "stalled.zip");
      const fakeStallGet = ((_url: string, _opts: unknown, cb: (res: unknown) => void) => {
        const req = new EventEmitter() as EventEmitter & { destroy: (e?: Error) => void };
        req.destroy = (err?: Error) => {
          if (err) req.emit("error", err);
        };
        const res = new PassThrough() as PassThrough & {
          statusCode: number;
          headers: Record<string, string>;
          complete: boolean;
        };
        res.statusCode = 200;
        res.headers = { "content-length": "1000" };
        res.complete = false;
        setTimeout(() => {
          cb(res);
          res.write(Buffer.alloc(280, 0x50)); // 28% sent then silently stops
        }, 10);
        return req;
      }) as unknown as typeof https.get;

      await expect(
        downloadBinaryWithProgress(
          "https://github.com/isthatnkhl-byte/browzzer/releases/download/v1.4.0/Browzzer-win32-x64.zip",
          stalledDest,
          "Browzzer/1.3.5",
          () => {},
          1,
          { idleTimeoutMs: 120, httpsGet: fakeStallGet },
        ),
      ).rejects.toThrow(/stalled/i);
      expect(fs.existsSync(stalledDest)).toBe(false);

      // Also verify premature close / incomplete content-length rejects cleanly
      const truncatedDest = path.join(tmpDir, "truncated.zip");
      const fakeTruncatedGet = ((_url: string, _opts: unknown, cb: (res: unknown) => void) => {
        const req = new EventEmitter() as EventEmitter & { destroy: (e?: Error) => void };
        req.destroy = () => {};
        const res = new PassThrough() as PassThrough & {
          statusCode: number;
          headers: Record<string, string>;
          complete: boolean;
        };
        res.statusCode = 200;
        res.headers = { "content-length": "1000" };
        res.complete = false;
        setTimeout(() => {
          cb(res);
          res.write(Buffer.alloc(280, 0x50));
          res.emit("aborted");
        }, 10);
        return req;
      }) as unknown as typeof https.get;

      await expect(
        downloadBinaryWithProgress(
          "https://github.com/isthatnkhl-byte/browzzer/releases/download/v1.4.0/Browzzer-win32-x64.zip",
          truncatedDest,
          "Browzzer/1.3.5",
          () => {},
          1,
          { idleTimeoutMs: 500, httpsGet: fakeTruncatedGet },
        ),
      ).rejects.toThrow(/aborted/i);
      expect(fs.existsSync(truncatedDest)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("extracts release tag from GitHub web redirect fallback when REST API returns HTTP 403", () => {
    expect(
      extractTagFromReleaseRedirectUrl("https://github.com/isthatnkhl-byte/browzzer/releases/tag/v1.4.2"),
    ).toBe("v1.4.2");
    expect(extractTagFromReleaseRedirectUrl("/isthatnkhl-byte/browzzer/releases/tag/v1.4.2")).toBe("v1.4.2");
    expect(extractTagFromReleaseRedirectUrl("https://github.com/isthatnkhl-byte/browzzer/releases")).toBeNull();

    const payload = buildFallbackReleasePayloadFromTag("v1.4.2");
    expect(payload.tag_name).toBe("v1.4.2");
    expect(selectReleaseAsset(payload.assets)?.url).toBe(
      "https://github.com/isthatnkhl-byte/browzzer/releases/download/v1.4.2/Browzzer-win32-x64.zip",
    );
    expect(selectReleaseSetupAsset(payload.assets)?.url).toBe(
      "https://github.com/isthatnkhl-byte/browzzer/releases/download/v1.4.2/BrowzzerSetup.exe",
    );
  });
});
