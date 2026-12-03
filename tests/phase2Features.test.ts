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
    private currentTitle = "New Tab";
    navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false,
    };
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
      return this.currentTitle;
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
    BrowserWindow: class {
      contentView = { addChildView: vi.fn(), removeChildView: vi.fn() };
      isDestroyed() {
        return false;
      }
      getContentSize() {
        return [1280, 800];
      }
      on() {}
      once() {}
      close() {}
      focus() {}
      show() {}
      setBounds() {}
      setAlwaysOnTop() {}
      setSkipTaskbar() {}
      setMenuBarVisibility() {}
    },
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
    screen: {
      getPrimaryDisplay: () => ({ displayFrequency: 60 }),
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    },
    shell: {},
    desktopCapturer: { getSources: vi.fn(async () => []) },
    session: { fromPartition: vi.fn(() => ({})) },
  };
});

import { AppStore } from "../electron/main/storage/appStore";
import { CommandPaletteController } from "../electron/main/browser/commandPalette";
import { PipWindowController } from "../electron/main/browser/pipWindow";
import { TabPoolManager } from "../electron/main/browser/tabManager";
import type { AdblockEngine } from "../electron/main/browser/adblockEngine";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-p2-test-"));
  tempDirs.push(dir);
  return dir;
}

function createPool(activeWs = "ws-general") {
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
    getActiveWorkspaceId: () => activeWs,
    onTabsChanged: vi.fn(),
    onNavigationCommitted: vi.fn(),
    onZoomPersisted: vi.fn(),
    onFoundInPage: vi.fn(),
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Feature 6: Persistent Tab Groups & Saved Sessions", () => {
  it("persists tab groups and saved workspace session collections in AppStore", () => {
    const dir = makeTempDir();
    const store = new AppStore(dir);

    store.setPersistedTabs(
      [
        { url: "https://a.example", title: "A", workspaceId: "ws-general", isPinned: false },
        { url: "https://b.example", title: "B", workspaceId: "ws-general", isPinned: false },
      ],
      { "ws-general": 0 },
      [
        {
          workspaceId: "ws-general",
          tabIndices: [0, 1],
          layout: "rows",
          ratios: { col: 0.4, row: 0.6 },
        },
      ],
    );

    const saved = store.saveSessionCollection("ws-general", {
      name: "Morning Research",
      tabs: [
        { url: "https://docs.example", title: "Docs" },
        { url: "https://notes.example", title: "Notes" },
      ],
      groups: [
        { tabIndices: [0, 1], layout: "columns", ratios: { col: 0.55, row: 0.5 } },
      ],
    });
    expect(saved.name).toBe("Morning Research");
    expect(store.getSavedSessions("ws-general")).toHaveLength(1);
    expect(store.getSavedSessions("ws-research")).toHaveLength(0);
    store.flushSync();

    const reloaded = new AppStore(dir);
    const persisted = reloaded.getPersistedTabs();
    expect(persisted.tabGroups).toEqual([
      {
        workspaceId: "ws-general",
        tabIndices: [0, 1],
        layout: "rows",
        ratios: { col: 0.4, row: 0.6 },
      },
    ]);
    const sessions = reloaded.getSavedSessions("ws-general");
    expect(sessions).toHaveLength(1);
    expect(sessions[0].groups?.[0].layout).toBe("columns");

    reloaded.deleteSavedSession("ws-general", saved.id);
    expect(reloaded.getSavedSessions("ws-general")).toHaveLength(0);
  });

  it("exports and restores split tab groups & saved sessions via TabPoolManager", async () => {
    const pool = createPool("ws-general");
    pool.createTab({ url: "https://one.example", workspaceId: "ws-general", focus: true });
    const t2 = pool.createTab({ url: "https://two.example", workspaceId: "ws-general", focus: false });
    pool.addToGroup(t2.id, { position: "bottom" });
    pool.setGroupRatios({ col: 0.35, row: 0.65 });

    const exported = pool.exportPersistedTabs();
    expect(exported.tabs).toHaveLength(2);
    expect(exported.tabGroups).toEqual([
      {
        workspaceId: "ws-general",
        tabIndices: [0, 1],
        layout: "rows",
        ratios: { col: 0.35, row: 0.65 },
        isActive: true,
      },
    ]);

    const pool2 = createPool("ws-general");
    const created = exported.tabs.map((st, i) =>
      pool2.createTab({
        url: st.url,
        workspaceId: st.workspaceId,
        focus: i === 0,
        isPinned: st.isPinned,
      }),
    );
    pool2.restorePersistedTabGroups(created, exported.tabGroups);
    const payload = pool2.getStatePayload();
    expect(payload.tabGroups).toHaveLength(1);
    expect(payload.tabGroups[0].layout).toBe("rows");
    expect(payload.tabGroups[0].ratios).toEqual({ col: 0.35, row: 0.65 });
    expect(payload.groupedTabIds).toHaveLength(2);

    const sessionSnap = pool2.exportWorkspaceSession("ws-general");
    const restoredCountBefore = pool2.getWorkspaceTabCount("ws-general");
    pool2.restoreSessionCollection({
      id: "col-1",
      name: "Snapshot",
      workspaceId: "ws-general",
      tabs: sessionSnap.tabs,
      groups: sessionSnap.groups,
      createdAt: Date.now(),
    });
    expect(pool2.getWorkspaceTabCount("ws-general")).toBe(restoredCountBefore + 2);
  });
});

describe("Feature 8, 9 & 10: PiP State, Download Settings & Reopen Closed At Index", () => {
  it("skips setViewportBounds for tabs popped into PiP and reopens closed tabs by index", async () => {
    const pool = createPool("ws-general");
    const t1 = pool.createTab({ url: "https://video.example", workspaceId: "ws-general", focus: true });
    const t2 = pool.createTab({ url: "https://other.example", workspaceId: "ws-general", focus: false });

    t1.setInPip(true);
    expect(t1.getSnapshot().isInPip).toBe(true);
    const boundsSpy = t1.view?.setBounds as ReturnType<typeof vi.fn>;
    boundsSpy.mockClear();
    pool.setViewportRects({ x: 0, y: 0, width: 800, height: 600 }, null);
    expect(boundsSpy).not.toHaveBeenCalled();

    t1.setInPip(false);
    await pool.closeTab(t2.id);
    const recent = pool.getStatePayload().recentClosedTabs;
    expect(recent).toHaveLength(1);
    expect(recent[0].url).toBe("https://other.example");

    const reopened = pool.reopenClosedTabAt(0);
    expect(reopened?.currentUrl).toBe("https://other.example");
    expect(pool.getStatePayload().recentClosedTabs).toHaveLength(0);
  });

  it("persists askDownloadLocation setting in AppStore and constructs controllers safely", () => {
    const dir = makeTempDir();
    const store = new AppStore(dir);
    expect(store.getSettings().askDownloadLocation).toBe(false);
    store.updateSettings({ askDownloadLocation: true });
    expect(store.getSettings().askDownloadLocation).toBe(true);

    const mockMainWindow = {
      isDestroyed: () => false,
      getContentSize: () => [1280, 800],
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    } as never;
    const palette = new CommandPaletteController(mockMainWindow, "");
    palette.hide();
    palette.destroy();

    const pip = new PipWindowController({
      mainWindow: mockMainWindow,
      preloadPath: "",
      onReturnRequested: vi.fn(),
    });
    expect(pip.currentTabId).toBeNull();
    expect(pip.closeAndDetach()).toBeNull();
  });
});
