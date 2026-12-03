import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { createdWindows } = vi.hoisted(() => ({
  createdWindows: [] as Array<{
    options: Record<string, unknown>;
    loadURL: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    isDestroyed: () => boolean;
  }>,
}));

vi.mock("electron", () => {
  class MockWebContents {
    private ua = "Mozilla/5.0 Electron/35.0.0 Chrome/134.0.0.0 Safari/537.36";
    private openHandler: ((details: { url: string }) => { action: string }) | null = null;
    getUserAgent() {
      return this.ua;
    }
    setUserAgent(next: string) {
      this.ua = next;
    }
    setWindowOpenHandler(fn: (details: { url: string }) => { action: string }) {
      this.openHandler = fn;
    }
    triggerOpen(url: string) {
      return this.openHandler?.({ url });
    }
    loadURL = vi.fn(async () => {});
  }

  class MockBrowserWindow {
    webContents = new MockWebContents();
    private destroyed = false;
    private listeners = new Map<string, Array<() => void>>();
    loadURL = vi.fn(async () => {});
    focus = vi.fn();
    restore = vi.fn();
    isMinimized = () => false;
    setMenuBarVisibility = vi.fn();
    isDestroyed = () => this.destroyed;
    close = vi.fn(() => {
      this.destroyed = true;
      for (const fn of this.listeners.get("closed") ?? []) fn();
    });
    on(ev: string, fn: () => void) {
      const arr = this.listeners.get(ev) ?? [];
      arr.push(fn);
      this.listeners.set(ev, arr);
      return this;
    }
    constructor(options: Record<string, unknown>) {
      createdWindows.push({
        options,
        loadURL: this.loadURL,
        focus: this.focus,
        close: this.close,
        isDestroyed: this.isDestroyed,
      });
    }
  }

  return {
    app: { getPath: () => os.tmpdir() },
    BrowserWindow: MockBrowserWindow,
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (s: string) => Buffer.from(s),
      decryptString: (b: Buffer) => b.toString("utf8"),
    },
  };
});

import { parseWebAppManifest, PwaWindowManager } from "../electron/main/browser/pwaManager";
import { AppStore } from "../electron/main/storage/appStore";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-pwa-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  createdWindows.length = 0;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Feature B: Standalone Web Apps (PWA)", () => {
  it("parses web app manifests, resolves icons & start_url, and enforces same-origin scope", () => {
    const cand = parseWebAppManifest(
      {
        name: "Linear Project Tracker",
        short_name: "Linear",
        start_url: "/team/ENG",
        theme_color: "#5e6ad2",
        icons: [
          { src: "/icon-64.png", sizes: "64x64" },
          { src: "/icon-192.png", sizes: "192x192" },
        ],
      },
      "https://linear.app/manifest.webmanifest",
      "https://linear.app/inbox",
      "Inbox",
    );

    expect(cand.name).toBe("Linear");
    expect(cand.startUrl).toBe("https://linear.app/team/ENG");
    expect(cand.scopeOrigin).toBe("https://linear.app");
    expect(cand.iconUrl).toBe("https://linear.app/icon-192.png");
    expect(cand.themeColor).toBe("#5e6ad2");
    expect(cand.hasManifest).toBe(true);

    // Cross-origin start_url should fall back cleanly to pageUrl
    const crossOrigin = parseWebAppManifest(
      { name: "Evil", start_url: "https://other.example/steal" },
      "https://app.example/manifest.json",
      "https://app.example/home",
      "Home",
    );
    expect(crossOrigin.startUrl).toBe("https://app.example/home");
  });

  it("persists installed apps per workspace and deduplicates same origin+workspace", () => {
    const dir = makeTempDir();
    const store = new AppStore(dir);

    const a1 = store.installWebApp({
      name: "Notion",
      startUrl: "https://www.notion.so/login",
      scopeOrigin: "https://www.notion.so",
      workspaceId: "ws-general",
    });
    const a2 = store.installWebApp({
      name: "Notion Work",
      startUrl: "https://www.notion.so/workspace",
      scopeOrigin: "https://www.notion.so",
      workspaceId: "ws-general",
    });
    expect(a2.id).toBe(a1.id);
    expect(store.getInstalledApps()).toHaveLength(1);

    // Separate workspace keeps separate isolated app entry
    store.createWorkspace("Work", "#3b82f6");
    const workWs = store.getWorkspaces().workspaces.find((w) => w.name === "Work")!;
    store.installWebApp({
      name: "Notion Work",
      startUrl: "https://www.notion.so/",
      scopeOrigin: "https://www.notion.so",
      workspaceId: workWs.id,
    });
    expect(store.getInstalledApps()).toHaveLength(2);

    store.removeInstalledApp(a1.id);
    expect(store.getInstalledApps()).toHaveLength(1);
  });

  it("launches standalone app windows in the workspace session and focuses existing instances", () => {
    const resolveSession = vi.fn((wsId: string) => ({ partition: `ws-${wsId}` }) as never);
    const onOpenExternalUrl = vi.fn();
    const mgr = new PwaWindowManager({
      resolveSession,
      tabPreloadPath: "/tmp/tabPreload.js",
      onOpenExternalUrl,
    });

    const appRec = {
      id: "app-notion",
      name: "Notion",
      startUrl: "https://www.notion.so/",
      scopeOrigin: "https://www.notion.so",
      workspaceId: "ws-research",
      installedAt: Date.now(),
    };

    const win1 = mgr.launch(appRec);
    expect(win1).not.toBeNull();
    expect(createdWindows).toHaveLength(1);
    expect(resolveSession).toHaveBeenCalledWith("ws-research");
    expect(mgr.openCount).toBe(1);

    // Second launch focuses instead of duplicating window
    const win2 = mgr.launch(appRec);
    expect(win2).toBe(win1);
    expect(createdWindows[0].focus).toHaveBeenCalledTimes(1);

    mgr.closeAll();
    expect(mgr.openCount).toBe(0);
  });
});
