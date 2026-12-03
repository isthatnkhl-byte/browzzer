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
    setBounds() {}
    setVisible() {}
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

import { AppStore } from "../electron/main/storage/appStore";
import {
  parseChromiumBookmarksJson,
  parseNetscapeBookmarksHtml,
  parsePasswordsCsv,
} from "../electron/main/browser/importer";
import { generateStrongPassword } from "../electron/main/browser/autofillPopover";
import { mapSitePermissionKind } from "../electron/main/browser/sessionManager";
import { TabPoolManager } from "../electron/main/browser/tabManager";
import type { AdblockEngine } from "../electron/main/browser/adblockEngine";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-p1-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Feature 1: Granular Site Permissions", () => {
  it("persists per-origin permissions per workspace and resets cleanly", () => {
    const dir = makeTempDir();
    const store = new AppStore(dir);

    expect(store.getSitePermission("https://meet.example.com", "media", "ws-general")).toBe("ask");
    store.setSitePermission("https://meet.example.com", "media", "allow", "ws-general");
    store.setSitePermission("https://meet.example.com", "geolocation", "block", "ws-general");
    expect(store.getSitePermission("https://meet.example.com", "media", "ws-general")).toBe("allow");
    expect(store.getSitePermission("https://meet.example.com", "geolocation", "ws-general")).toBe("block");
    expect(store.getSitePermission("https://meet.example.com", "media", "ws-research")).toBe("ask");

    store.flushSync();
    const reloaded = new AppStore(dir);
    expect(reloaded.getSitePermission("https://meet.example.com", "media", "ws-general")).toBe("allow");

    reloaded.setSitePermission("https://meet.example.com", "media", "ask", "ws-general");
    expect(reloaded.getSitePermission("https://meet.example.com", "media", "ws-general")).toBe("ask");
    reloaded.clearSitePermissionsForOrigin("https://meet.example.com", "ws-general");
    expect(reloaded.getSitePermission("https://meet.example.com", "geolocation", "ws-general")).toBe("ask");
  });

  it("maps Electron permission names cleanly", () => {
    expect(mapSitePermissionKind("media")).toBe("media");
    expect(mapSitePermissionKind("midiSysex")).toBe("midi");
    expect(mapSitePermissionKind("display-capture")).toBe("display-capture");
    expect(mapSitePermissionKind("unknown-perm")).toBeNull();
  });
});

describe("Feature 2: Importer, Bookmark Folders & Speed Dial", () => {
  it("parses Chromium Bookmarks JSON and Netscape HTML preserving folders", () => {
    const chromeJson = JSON.stringify({
      roots: {
        bookmark_bar: {
          type: "folder",
          name: "Bookmarks Bar",
          children: [
            { type: "url", name: "GitHub", url: "https://github.com" },
            {
              type: "folder",
              name: "Docs",
              children: [{ type: "url", name: "MDN", url: "https://developer.mozilla.org" }],
            },
          ],
        },
      },
    });
    const jsonItems = parseChromiumBookmarksJson(chromeJson);
    expect(jsonItems).toEqual([
      { url: "https://github.com", title: "GitHub", folder: "Bookmarks Bar" },
      { url: "https://developer.mozilla.org", title: "MDN", folder: "Docs" },
    ]);

    const html = `
      <!DOCTYPE NETSCAPE-Bookmark-file-1>
      <DL><p>
        <DT><H3>Work &amp; Tools</H3>
        <DL><p>
          <DT><A HREF="https://linear.app">Linear</A>
        </DL><p>
      </DL><p>
    `;
    const htmlItems = parseNetscapeBookmarksHtml(html);
    expect(htmlItems).toEqual([
      { url: "https://linear.app", title: "Linear", folder: "Work & Tools" },
    ]);
  });

  it("parses CSV passwords including quoted fields and normalizes origins", () => {
    const csv = [
      "name,url,username,password",
      '"GitHub, Inc.",https://github.com/login,dev@example.com,"p@ss""word,123"',
      "Invalid,javascript:alert(1),bad,pass",
    ].join("\n");
    const parsed = parsePasswordsCsv(csv);
    expect(parsed).toEqual([
      {
        origin: "https://github.com",
        username: "dev@example.com",
        password: 'p@ss"word,123',
      },
    ]);
  });

  it("supports bookmark folders, speed dial pinning, and deduplicated imports", () => {
    const dir = makeTempDir();
    const store = new AppStore(dir);
    store.toggleBookmark("https://github.com", "GitHub", "ws-general", "Dev");
    const res = store.importBookmarks(
      [
        { url: "https://github.com", title: "Duplicate", folder: "Other" },
        { url: "https://news.ycombinator.com", title: "HN", folder: "Reading" },
      ],
      "ws-general",
    );
    expect(res.added).toBe(1);
    expect(res.bookmarks).toHaveLength(2);

    store.updateBookmark("https://news.ycombinator.com", { pinnedToSpeedDial: true }, "ws-general");
    expect(store.getBookmarks("ws-general").find((b) => b.url === "https://news.ycombinator.com")?.pinnedToSpeedDial).toBe(true);

    store.renameBookmarkFolder("Reading", "Tech News", "ws-general");
    expect(store.getBookmarks("ws-general").find((b) => b.url === "https://news.ycombinator.com")?.folder).toBe("Tech News");
  });
});

describe("Feature 3: Tab Reordering & Cross-Workspace Move", () => {
  it("reorders tabs within a workspace and moves tabs across workspaces cleanly", () => {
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

    const pool = new TabPoolManager({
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

    const t1 = pool.createTab({ url: "https://a.example", workspaceId: "ws-general", focus: true });
    const t2 = pool.createTab({ url: "https://b.example", workspaceId: "ws-general", focus: false });
    const t3 = pool.createTab({ url: "https://c.example", workspaceId: "ws-general", focus: false });

    expect(pool.listTabs().map((t) => t.id)).toEqual([t1.id, t2.id, t3.id]);
    expect(pool.reorderTab(t3.id, t1.id, "before")).toBe(true);
    expect(pool.listTabs().map((t) => t.id)).toEqual([t3.id, t1.id, t2.id]);

    expect(pool.moveTabToWorkspace(t1.id, "ws-research")).toBe(true);
    expect(pool.getTab(t1.id)?.workspaceId).toBe("ws-research");
    expect(pool.getActiveTabId()).not.toBe(t1.id);
    expect(pool.getWorkspaceTabCount("ws-general")).toBe(2);
    expect(pool.getWorkspaceTabCount("ws-research")).toBe(1);
  });
});

describe("Feature 4: Strong Password Generator", () => {
  it("generates passwords with mixed character classes and requested length", () => {
    const pw = generateStrongPassword(18);
    expect(pw).toHaveLength(18);
    expect(/[a-z]/.test(pw)).toBe(true);
    expect(/[A-Z]/.test(pw)).toBe(true);
    expect(/[0-9]/.test(pw)).toBe(true);
    expect(/[!@#$%^&*\-_=+]/.test(pw)).toBe(true);
    expect(generateStrongPassword(18)).not.toBe(pw);
  });
});
