import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => {
  class MockWebContents {
    id = Math.floor(Math.random() * 100000);
    private listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    private destroyed = false;
    private muted = false;
    private currentUrl = "about:blank";
    navigationHistory = { canGoBack: () => false, canGoForward: () => false };
    session = {};
    mainFrame = { framesInSubtree: [] };
    on(ev: string, fn: (...args: unknown[]) => void) {
      const arr = this.listeners.get(ev) ?? [];
      arr.push(fn);
      this.listeners.set(ev, arr);
      return this;
    }
    once(ev: string, fn: (...args: unknown[]) => void) {
      return this.on(ev, fn);
    }
    isDestroyed() {
      return this.destroyed;
    }
    isLoadingMainFrame() {
      return false;
    }
    close() {
      this.destroyed = true;
    }
    setUserAgent() {}
    getUserAgent() {
      return "Mozilla/5.0 Chrome/134.0.0.0";
    }
    setZoomFactor() {}
    setAudioMuted(m: boolean) {
      this.muted = m;
    }
    isAudioMuted() {
      return this.muted;
    }
    setWindowOpenHandler() {}
    async loadURL(url: string) {
      this.currentUrl = url;
    }
    getURL() {
      return this.currentUrl;
    }
    getTitle() {
      return "";
    }
    send() {}
    async executeJavaScript() {
      return undefined;
    }
    stopFindInPage() {}
    findInPage() {}
    focus() {}
    reload() {}
    print() {}
    goBack() {}
    goForward() {}
    capturePage() {
      return Promise.resolve({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) });
    }
  }
  class MockWebContentsView {
    webContents = new MockWebContents();
    setBounds = vi.fn();
    setVisible = vi.fn();
  }
  return {
    app: { getPath: () => os.tmpdir() },
    BrowserWindow: class {},
    WebContentsView: MockWebContentsView,
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (s: string) => Buffer.from(s),
      decryptString: (b: Buffer) => b.toString("utf8"),
    },
    clipboard: { writeText: vi.fn(), readText: vi.fn(() => ""), clear: vi.fn() },
    dialog: {},
    Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
    net: {},
    screen: { getPrimaryDisplay: () => ({ displayFrequency: 60 }), getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    shell: {},
    desktopCapturer: { getSources: vi.fn(async () => []) },
    session: { fromPartition: vi.fn(() => ({})) },
  };
});

import type { AdblockEngine } from "../electron/main/browser/adblockEngine";
import { TabPoolManager } from "../electron/main/browser/tabManager";
import { AppStore } from "../electron/main/storage/appStore";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-org-test-"));
  tempDirs.push(dir);
  return dir;
}

function createPool() {
  const mockWin = {
    isDestroyed: () => false,
    once: vi.fn(),
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  };
  const mockAdblock = {
    resetTabCounter: vi.fn(),
    applyPageProtections: vi.fn(async () => {}),
    setWebContentsAgentControlled: vi.fn(),
  } as unknown as AdblockEngine;

  return new TabPoolManager({
    window: mockWin as never,
    tabPreloadPath: "",
    adblock: mockAdblock,
    getSettings: () => ({
      theme: "dark",
      accentPreset: "violet",
      searchEngine: "google",
      showBookmarksBar: false,
      adblockEnabled: true,
      adBlockExceptedSites: [],
      websiteZoom: {},
      mobileEmulation: "none",
      hibernationTimeoutMinutes: 20,
      askDownloadLocation: false,
      ai: {
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        apiKey: "",
        includeActiveTabScreenshot: true,
        rateLimiterEnabled: true,
      },
    }),
    getActiveWorkspaceId: () => "ws-general",
    onTabsChanged: vi.fn(),
    onNavigationCommitted: vi.fn(),
    onZoomPersisted: vi.fn(),
    onFoundInPage: vi.fn(),
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Feature D: Tab Auto-Organizer (Deduplicate, Domain Group & Archive Stale)", () => {
  it("deduplicates identical URLs, groups tabs by domain, and archives stale tabs to Saved Sessions", async () => {
    const dir = makeTempDir();
    const store = new AppStore(dir);
    const pool = createPool();

    const active = pool.createTab({ url: "https://github.com/org/repo", workspaceId: "ws-general", focus: true });
    pool.createTab({ url: "https://github.com/org/repo#section", workspaceId: "ws-general", focus: false }); // duplicate of active
    const gh2 = pool.createTab({ url: "https://github.com/pulls", workspaceId: "ws-general", focus: false });
    const pinnedDup = pool.createTab({ url: "https://github.com/org/repo", workspaceId: "ws-general", focus: false, isPinned: true });
    const stale = pool.createTab({ url: "https://stale.example/article", workspaceId: "ws-general", focus: false });

    // Mark `stale` as idle 90 minutes ago
    stale.lastActiveAt = Date.now() - 90 * 60_000;
    // Mark `gh2` fresh so it groups with `active` rather than being archived
    gh2.lastActiveAt = Date.now();

    const result = await pool.cleanupWorkspaceTabs({
      workspaceId: "ws-general",
      deduplicate: true,
      groupByDomain: true,
      archiveStaleMinutes: 30,
      onArchiveStale: (tabs) => {
        const saved = store.saveSessionCollection("ws-general", {
          name: "Archived Idle Tabs",
          tabs,
          groups: [],
        });
        return { id: saved.id, name: saved.name };
      },
    });

    expect(result.duplicatesClosed).toBe(1);
    expect(result.staleArchived).toBe(1);
    expect(result.domainsGrouped).toBe(1);
    expect(result.savedSessionName).toBe("Archived Idle Tabs");

    // Active, non-duplicate github tab, and pinned tab remain; duplicate & stale were closed
    const remainingIds = pool.listTabs().map((t) => t.id);
    expect(remainingIds).toContain(active.id);
    expect(remainingIds).toContain(gh2.id);
    expect(remainingIds).toContain(pinnedDup.id);
    expect(remainingIds).not.toContain(stale.id);

    // Same-domain unpinned tabs (`active` and `gh2`) were bundled into a split tab group
    const payload = pool.getStatePayload();
    expect(payload.tabGroups).toHaveLength(1);
    expect(payload.tabGroups[0].tabIds).toContain(active.id);
    expect(payload.tabGroups[0].tabIds).toContain(gh2.id);

    // Archived stale tab was preserved safely in Saved Sessions
    const savedSessions = store.getSavedSessions("ws-general");
    expect(savedSessions).toHaveLength(1);
    expect(savedSessions[0].tabs).toEqual([
      expect.objectContaining({ url: "https://stale.example/article" }),
    ]);
  });
});
