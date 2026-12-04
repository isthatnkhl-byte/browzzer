import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { INCOGNITO_WORKSPACE_ID, isIncognitoWorkspace } from "../shared/types";

const mockSessionState = vi.hoisted(() => {
  const clearCalls: string[] = [];
  const createdPartitions: string[] = [];
  const sessionsByPartition = new Map<string, any>();

  const makeSession = (partition: string) => {
    const existing = sessionsByPartition.get(partition);
    if (existing) return existing;
    const ses = {
      partition,
      clearStorageData: vi.fn(async () => {
        clearCalls.push(`storage:${partition}`);
      }),
      clearCache: vi.fn(async () => {
        clearCalls.push(`cache:${partition}`);
      }),
      clearAuthCache: vi.fn(async () => {
        clearCalls.push(`auth:${partition}`);
      }),
      clearHostResolverCache: vi.fn(async () => {
        clearCalls.push(`dns:${partition}`);
      }),
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setDisplayMediaRequestHandler: vi.fn(),
      setDownloadHandler: undefined,
      on: vi.fn(),
      cookies: { flushStore: vi.fn(async () => {}) },
      flushStorageData: vi.fn(),
      webRequest: { onBeforeSendHeaders: vi.fn(), onBeforeRequest: vi.fn() },
    };
    sessionsByPartition.set(partition, ses);
    createdPartitions.push(partition);
    return ses;
  };

  return { clearCalls, createdPartitions, makeSession };
});

vi.mock("electron", () => {
  class MockWebContentsView {
    public bounds = { x: 0, y: 0, width: 0, height: 0 };
    public visible = false;
    public webContents = {
      loadURL: vi.fn(async () => {}),
      executeJavaScript: vi.fn(async () => {}),
      once: vi.fn((event: string, cb: () => void) => {
        if (event === "did-finish-load") cb();
      }),
      isDestroyed: () => false,
      close: vi.fn(),
      setBackgroundColor: vi.fn(),
    };
    setBackgroundColor = vi.fn();
    setBounds = vi.fn((r: { x: number; y: number; width: number; height: number }) => {
      this.bounds = r;
    });
    setVisible = vi.fn((v: boolean) => {
      this.visible = v;
    });
  }

  return {
    app: {
      getPath: () => os.tmpdir(),
    },
    BrowserWindow: class {},
    WebContentsView: MockWebContentsView,
    session: {
      defaultSession: mockSessionState.makeSession("default"),
      fromPartition: (partition: string) => mockSessionState.makeSession(partition),
    },
  };
});

import { AppStore } from "../electron/main/storage/appStore";
import {
  clearAndRotateIncognitoSession,
  getIncognitoSession,
} from "../electron/main/browser/sessionManager";
import {
  buildIncognitoSpawnSpec,
  extractDeepLinkTargetFromArgv,
} from "../electron/main/browser/osIntegration";
import { TabHoverPreviewController } from "../electron/main/browser/tabHoverPreview";

describe("Chrome-grade Incognito mode & clean internal tab previews", () => {
  it("recognizes only the dedicated Incognito workspace ID", () => {
    expect(isIncognitoWorkspace(INCOGNITO_WORKSPACE_ID)).toBe(true);
    expect(isIncognitoWorkspace("ws-general")).toBe(false);
    expect(isIncognitoWorkspace(undefined)).toBe(false);
    expect(isIncognitoWorkspace(null)).toBe(false);
  });

  it("blocks history, browse time, permissions, bookmarks, and tabs from persisting in Incognito", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-incog-"));
    try {
      const store = new AppStore(tmpDir);

      // Verify getSettings / updateSettings work transiently without mutating disk store
      const incSettings = store.getSettings(INCOGNITO_WORKSPACE_ID);
      expect(incSettings.theme).toBe("dark");
      const updated = store.updateSettings({ searchEngine: "duckduckgo" }, INCOGNITO_WORKSPACE_ID);
      expect(updated.searchEngine).toBe("duckduckgo");
      expect(store.getSettings("ws-general").searchEngine).not.toBe("duckduckgo");

      // Record browsing activity under Incognito
      store.recordHistory("https://private-bank.example/login", "Private Bank", INCOGNITO_WORKSPACE_ID);
      store.recordBrowseVisit("private-bank.example", undefined, INCOGNITO_WORKSPACE_ID);
      store.recordBrowseTime("private-bank.example", 45_000, undefined, INCOGNITO_WORKSPACE_ID);
      store.setSitePermission("https://private-bank.example", "geolocation", "allow", INCOGNITO_WORKSPACE_ID);
      store.addFavorite(INCOGNITO_WORKSPACE_ID, {
        url: "https://private-bank.example",
        title: "Private",
      });
      store.saveSessionCollection(INCOGNITO_WORKSPACE_ID, {
        name: "Secret",
        tabs: [{ url: "https://private-bank.example", title: "Secret" }],
      });

      expect(store.getHistory(INCOGNITO_WORKSPACE_ID)).toEqual([]);
      expect(store.getBrowseTimeList(INCOGNITO_WORKSPACE_ID)).toEqual([]);
      expect(store.getSitePermissions(INCOGNITO_WORKSPACE_ID)).toEqual({});
      expect(store.getFavorites(INCOGNITO_WORKSPACE_ID)).toEqual([]);
      expect(store.getSavedSessions(INCOGNITO_WORKSPACE_ID)).toEqual([]);

      // Verify setPersistedTabs strips Incognito tabs, groups, and active tab index
      store.setPersistedTabs(
        [
          { url: "https://example.com", title: "Normal", workspaceId: "ws-general" },
          { url: "https://private-bank.example", title: "Secret", workspaceId: INCOGNITO_WORKSPACE_ID },
        ],
        { "ws-general": 0, [INCOGNITO_WORKSPACE_ID]: 0 },
        [
          {
            tabIndices: [1],
            layout: "rows",
            ratios: { col: 0.5, row: 0.5 },
            isActive: true,
            workspaceId: INCOGNITO_WORKSPACE_ID,
          },
        ],
      );
      store.flushSync();

      const rawJson = fs.readFileSync(path.join(tmpDir, "browzzer-store.json"), "utf8");
      expect(rawJson).not.toContain(INCOGNITO_WORKSPACE_ID);
      expect(rawJson).not.toContain("private-bank.example");

      const persisted = store.getPersistedTabs();
      expect(persisted.tabs).toHaveLength(1);
      expect(persisted.tabs[0].url).toBe("https://example.com");
      expect(persisted.tabGroups).toHaveLength(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("allocates a non-persistent in-memory Chromium partition for Incognito and wipes + rotates it on close", async () => {
    const firstSession = getIncognitoSession() as unknown as { partition: string };
    expect(firstSession.partition).toBeTruthy();
    expect(firstSession.partition.startsWith("persist:")).toBe(false);

    await clearAndRotateIncognitoSession();

    expect(mockSessionState.clearCalls).toContain(`storage:${firstSession.partition}`);
    expect(mockSessionState.clearCalls).toContain(`cache:${firstSession.partition}`);
    expect(mockSessionState.clearCalls).toContain(`auth:${firstSession.partition}`);
    expect(mockSessionState.clearCalls).toContain(`dns:${firstSession.partition}`);

    const rotatedSession = getIncognitoSession() as unknown as { partition: string };
    expect(rotatedSession.partition.startsWith("persist:")).toBe(false);
    expect(rotatedSession.partition).not.toBe(firstSession.partition);
  });

  it("renders compact metadata-only hover previews for internal Browzzer tabs without blank boxes", async () => {
    const childViews: any[] = [];
    const fakeWindow = {
      isDestroyed: () => false,
      getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
      contentView: {
        addChildView: (v: any) => {
          if (!childViews.includes(v)) childViews.push(v);
        },
        removeChildView: vi.fn(),
      },
    } as any;

    const controller = new TabHoverPreviewController(fakeWindow);
    const seqInternal = controller.beginRequest();
    await controller.show(
      seqInternal,
      { x: 10, y: 80, width: 42, height: 42 },
      {
        title: "New Tab",
        url: "browzzer://newtab",
        isInternal: true,
        theme: "dark",
        accentHex: "#8b5cf6",
      },
      "right",
    );
    expect(childViews).toHaveLength(1);
    expect(childViews[0].bounds.height).toBe(70);
    expect(childViews[0].webContents.executeJavaScript).toHaveBeenCalledWith(
      expect.stringContaining('"isInternal":true'),
      true,
    );

    const seqWeb = controller.beginRequest();
    await controller.show(
      seqWeb,
      { x: 10, y: 140, width: 42, height: 42 },
      {
        title: "Example",
        url: "https://example.com",
        imageDataUrl: "data:image/png;base64,iVBORw0KGgo=",
        theme: "dark",
        accentHex: "#8b5cf6",
      },
      "right",
    );
    expect(childViews[0].bounds.height).toBe(196);
  });

  it("spawns standalone --incognito OS process cleanly and keeps AppStore 100% RAM-only when ephemeral", () => {
    const packagedSpec = buildIncognitoSpawnSpec({
      isPackaged: true,
      execPath: "C:\\Program Files\\Browzzer\\Browzzer.exe",
      appPath: "C:\\Program Files\\Browzzer\\resources\\app",
    });
    expect(packagedSpec.args).toEqual(["--incognito"]);
    expect(extractDeepLinkTargetFromArgv(["Browzzer.exe", "--incognito"])).toBeNull();

    const devSpec = buildIncognitoSpawnSpec({
      isPackaged: false,
      execPath: "electron.exe",
      appPath: "C:\\work\\browzzer",
    });
    expect(devSpec.args).toEqual(["C:\\work\\browzzer", "--incognito"]);

    const ghostDir = path.join(os.tmpdir(), `browzzer-ephemeral-${Date.now()}`);
    const ephStore = new AppStore(ghostDir, {
      ephemeral: true,
      initialSettings: { searchEngine: "duckduckgo", theme: "dark", mechanicalKeySounds: false },
    });
    expect(ephStore.getSettings().searchEngine).toBe("duckduckgo");
    expect(ephStore.getSettings().mechanicalKeySounds).toBe(false);
    ephStore.recordHistory("https://ephemeral.example", "Ephemeral Page");
    ephStore.flushSync();
    expect(fs.existsSync(ghostDir)).toBe(false);
  });
});
