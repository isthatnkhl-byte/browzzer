import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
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
});
