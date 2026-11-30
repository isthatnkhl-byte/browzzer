import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as electron from "electron";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  session,
  shell,
  WebContentsView,
  type DownloadItem,
  type Input,
} from "electron";
import type {
  DownloadRecord,
  ExtensionInfo,
  FindInPageState,
  PendingVaultSavePrompt,
} from "../../shared/types";
import { AiAgentLoop } from "./agent/aiLoop";
import { AgentRateLimiter } from "./agent/rateLimiter";
import { ToolExecutor } from "./agent/toolExecutor";
import { UserRequestsManager } from "./agent/userRequests";
import { AdblockEngine, KNOWN_ADBLOCK_EXTENSIONS } from "./browser/adblockEngine";
import {
  applyPendingOriginLocalStorage,
  clearWorkspaceSessionData,
  copyWorkspacePartitionData,
  ensureSessionHooks,
  flushTouchedWorkspaceSessions,
  getWorkspaceSession,
} from "./browser/sessionManager";
import { resolveTabPreloadPath, TabPoolManager } from "./browser/tabManager";
import { fetchSearchSuggestions } from "./browser/urlUtils";
import { IpcGatekeeper } from "./ipc/ipcGatekeeper";
import { SmtcService } from "./smtc/smtcService";
import { AppStore } from "./storage/appStore";
import { VaultStore } from "./storage/vaultStore";

export function normalizeUserAgentHeader(raw: string): string {
  return raw
    .replace(/\s*Electron\/[\d.]+/gi, "")
    .replace(/\s*Browzzer\/[\d.]+/gi, "")
    .replace(/\bElectron\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function resolveUniqueDownloadPath(downloadsDir: string, rawFilename: string): string {
  const safeName =
    path.basename(rawFilename || "download").replace(/[<>:"/\\|?*]/g, "_") || "download";
  const parsed = path.parse(safeName);
  let candidate = path.join(downloadsDir, safeName);
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(downloadsDir, `${parsed.name} (${counter})${parsed.ext}`);
    counter += 1;
  }
  return candidate;
}

let mainWindow: BrowserWindow | null = null;
let uiView: WebContentsView | null = null;
let ytMusicView: WebContentsView | null = null;
let ytMusicOpen = false;

function createAppWindow(): void {
  const dataDir = path.join(app.getPath("userData"), "browzzer-data");
  const store = new AppStore(dataDir);
  const vault = new VaultStore(dataDir);
  const ipc = new IpcGatekeeper();
  ipc.registerHandlers();

  const smtc = new SmtcService({
    onStateChanged: (state) => ipc.publishState("smtc.state", state),
  });

  mainWindow = new BrowserWindow({
    width: 1460,
    height: 920,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    frame: false,
    icon: path.join(__dirname, "../../../assets/browzzer.ico"),
    backgroundColor: store.getSettings().theme === "dark" ? "#101116" : "#f4f3f6",
    title: "Browzzer",
  });

  // Isolated Chrome UI shell WebContentsView layer
  uiView = new WebContentsView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, "../preload/uiPreload.js"),
    },
  });
  mainWindow.contentView.addChildView(uiView);
  ipc.attachShell(uiView.webContents);

  let lastUiWidth = 0;
  let lastUiHeight = 0;
  let uiBoundsRaf: ReturnType<typeof setImmediate> | null = null;
  const syncUiBounds = () => {
    if (!mainWindow || !uiView) return;
    const { width, height } = mainWindow.getContentBounds();
    if (width === lastUiWidth && height === lastUiHeight) return;
    lastUiWidth = width;
    lastUiHeight = height;
    uiView.setBounds({ x: 0, y: 0, width, height });
  };
  const scheduleUiBounds = () => {
    if (uiBoundsRaf) return;
    uiBoundsRaf = setImmediate(() => {
      uiBoundsRaf = null;
      syncUiBounds();
    });
  };
  syncUiBounds();
  mainWindow.on("resize", scheduleUiBounds);

  const adblock = new AdblockEngine({
    enabled: store.getSettings().adblockEnabled,
    initialBlockedTotal: store.getBlockedTotal(),
    exceptedSites: store.getSettings().adBlockExceptedSites,
    dataDir,
    deferHeavyLoad: true,
    onChanged: (stats) => {
      if (stats.blockedTotal > store.getBlockedTotal()) {
        store.incrementBlockedTotal(stats.blockedTotal - store.getBlockedTotal());
      }
      ipc.publishState("adblock.state", stats);
    },
  });

  let tabPool!: TabPoolManager;
  let tabsRestored = false;
  let pendingWorkspaceSetup: { workspaceId: string; previousWorkspaceId: string } | null = null;
  let pendingVaultSave: PendingVaultSavePrompt | null = null;
  let isHtmlFullscreen = false;
  let uiCommandSeq = 0;
  const activeDownloads = new Map<string, DownloadItem>();
  const findState: FindInPageState = {
    activeTabId: null,
    query: "",
    activeMatch: 0,
    totalMatches: 0,
    visible: false,
  };

  const publishWindowState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    ipc.publishState("window.state", {
      isFullscreen: mainWindow.isFullScreen(),
      isHtmlFullscreen,
      isMaximized: mainWindow.isMaximized(),
    });
  };

  const publishUiCommand = (
    kind: "focus-omnibox" | "open-find" | "toggle-ai" | "toggle-sidebar",
  ) => {
    if (uiView && !uiView.webContents.isDestroyed()) {
      uiView.webContents.focus();
    }
    uiCommandSeq += 1;
    ipc.publishState("ui.command", { seq: uiCommandSeq, kind });
  };

  mainWindow.on("enter-full-screen", publishWindowState);
  mainWindow.on("leave-full-screen", publishWindowState);
  mainWindow.on("maximize", publishWindowState);
  mainWindow.on("unmaximize", publishWindowState);
  mainWindow.on("app-command", (_ev, cmd) => {
    const active = tabPool?.getActiveTab();
    if (!active) return;
    if (cmd === "browser-backward") active.goBack();
    else if (cmd === "browser-forward") active.goForward();
  });

  let historyPublishTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleHistoryPublish = () => {
    if (historyPublishTimer) return;
    historyPublishTimer = setTimeout(() => {
      historyPublishTimer = null;
      if (!mainWindow || mainWindow.isDestroyed()) return;
      ipc.publishState("history.state", { history: store.getHistory() });
    }, 160);
  };

  const publishTabsAndAdblock = () => {
    if (!tabPool || !mainWindow || mainWindow.isDestroyed()) return;
    if (tabsRestored) {
      const exported = tabPool.exportPersistedTabs();
      store.setPersistedTabs(exported.tabs, exported.activeTabIndexByWorkspace);
    }
    const { workspaces, activeWorkspaceId } = store.getWorkspaces();
    const payload = tabPool.getStatePayload();
    ipc.publishState("tabs.state", {
      ...payload,
      workspaces,
      activeWorkspaceId,
      favorites: store.getFavorites(activeWorkspaceId),
      pendingWorkspaceSetup,
    });
    const active = tabPool.getActiveTab();
    const activeWc = active?.view?.webContents;
    ipc.publishState(
      "adblock.state",
      adblock.getStats(
        activeWc && !activeWc.isDestroyed() ? activeWc.id : null,
        active?.currentUrl ?? "",
      ),
    );
  };

  const publishBrowseTime = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const records = store.getBrowseTimeList();
    const todayTotalMs = records.reduce((acc, r) => acc + r.todayMs, 0);
    const allTimeTotalMs = records.reduce((acc, r) => acc + r.totalMs, 0);
    ipc.publishState("browsetime.state", { records, todayTotalMs, allTimeTotalMs });
  };

  const publishVaultState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const activeWsId = store.getWorkspaces().activeWorkspaceId;
    ipc.publishState("vault.state", {
      entries: vault.listEntries(activeWsId),
      pendingSave: pendingVaultSave,
      encryptionAvailable: vault.isEncryptionAvailable(),
    });
  };

  const publishActiveWorkspaceData = () => {
    const activeWsId = store.getWorkspaces().activeWorkspaceId;
    const wsSettings = store.getSettings(activeWsId);
    adblock.applyWorkspaceConfig(wsSettings.adblockEnabled, wsSettings.adBlockExceptedSites);
    ipc.publishState("settings.state", wsSettings);
    ipc.publishState("bookmarks.state", { bookmarks: store.getBookmarks(activeWsId) });
    ipc.publishState("history.state", { history: store.getHistory(activeWsId) });
    publishBrowseTime();
    publishVaultState();
    publishTabsAndAdblock();
  };

  const handleWillDownload = (_ev: any, item: DownloadItem) => {
    const id = crypto.randomUUID();
    const filename = item.getFilename();
    const url = item.getURL();
    const savePath = resolveUniqueDownloadPath(app.getPath("downloads"), filename);
    item.setSavePath(savePath);
    activeDownloads.set(id, item);

    const emitDownload = (state: DownloadRecord["state"]) => {
      const resolvedPath = item.getSavePath() || savePath;
      const list = store.upsertDownload({
        id,
        filename: path.basename(resolvedPath) || filename,
        url,
        savePath: resolvedPath,
        receivedBytes: item.getReceivedBytes(),
        totalBytes: item.getTotalBytes(),
        state,
        startedAt: Date.now(),
      });
      ipc.publishState("downloads.state", { downloads: list });
    };

    emitDownload("progressing");
    item.on("updated", () => emitDownload("progressing"));
    item.once("done", (_e, state) => {
      activeDownloads.delete(id);
      emitDownload(
        state === "completed"
          ? "completed"
          : state === "cancelled"
            ? "cancelled"
            : "interrupted",
      );
    });
  };

  const resolveSession = (workspaceId: string): electron.Session => {
    const ws = store.getWorkspaces().workspaces.find((w) => w.id === workspaceId);
    if (!ws || ws.isolatedSession === false) return session.defaultSession;
    const ses = getWorkspaceSession(workspaceId);
    ensureSessionHooks(
      ses,
      {
        adblock,
        uiShellWcId: uiView?.webContents && !uiView.webContents.isDestroyed() ? uiView.webContents.id : 0,
        normalizeUserAgent: normalizeUserAgentHeader,
        onDownload: handleWillDownload,
      },
      `ws-${workspaceId}`,
    );
    return ses;
  };

  tabPool = new TabPoolManager({
    window: mainWindow,
    tabPreloadPath: resolveTabPreloadPath(),
    adblock,
    getSettings: (workspaceId) => store.getSettings(workspaceId),
    getActiveWorkspaceId: () => store.getWorkspaces().activeWorkspaceId,
    resolveSession,
    onTabsChanged: publishTabsAndAdblock,
    onNavigationCommitted: (tabId, url, title) => {
      const wsId = tabPool.getTab(tabId)?.workspaceId;
      store.recordHistory(url, title, wsId);
      if (!wsId || wsId === store.getWorkspaces().activeWorkspaceId) {
        scheduleHistoryPublish();
      }
    },
    onZoomPersisted: (siteKey, factor, workspaceId) => {
      const current = store.getSettings(workspaceId).websiteZoom;
      const updated = store.updateSettings(
        {
          websiteZoom: { ...current, [siteKey]: factor },
        },
        workspaceId,
      );
      if (workspaceId === store.getWorkspaces().activeWorkspaceId) {
        ipc.publishState("settings.state", updated);
      }
    },
    onFoundInPage: (tabId, activeMatch, totalMatches) => {
      findState.activeTabId = tabId;
      findState.activeMatch = activeMatch;
      findState.totalMatches = totalMatches;
      ipc.publishState("find.state", { ...findState });
    },
    onHtmlFullscreenChanged: (_tabId, entering) => {
      isHtmlFullscreen = entering;
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreen() !== entering) {
        mainWindow.setFullScreen(entering);
      }
      publishWindowState();
    },
    onShortcutInput: (_tabId, input) => handleShortcutInput(input),
    onBrowseTimeTick: (domain, durationMs, faviconUrl, workspaceId) => {
      store.recordBrowseTime(domain, durationMs, faviconUrl, workspaceId);
      if (!workspaceId || workspaceId === store.getWorkspaces().activeWorkspaceId) {
        publishBrowseTime();
      }
    },
    onBrowseVisit: (domain, faviconUrl, workspaceId) => {
      store.recordBrowseVisit(domain, faviconUrl, workspaceId);
    },
    onWorkspaceFocused: (workspaceId) => {
      if (workspaceId !== store.getWorkspaces().activeWorkspaceId) {
        store.selectWorkspace(workspaceId);
        pendingWorkspaceSetup = null;
        publishActiveWorkspaceData();
      }
    },
    onDomReady: (workspaceId, wc, pageUrl) => {
      void applyPendingOriginLocalStorage(workspaceId, wc, pageUrl);
    },
    onPeekStateChanged: (peekState) => {
      ipc.publishState("peek.state", peekState);
    },
  });

  function handleShortcutInput(input: Input): boolean {
    const key = input.key.toLowerCase();
    const mod = (process.platform === "darwin" ? input.meta : input.control) && !input.alt;
    const active = tabPool.getActiveTab();

    if (input.control && input.key === "Tab") {
      tabPool.focusRelativeTab(input.shift ? -1 : 1);
      return true;
    }

    if (mod && !input.shift && /^[1-9]$/.test(input.key)) {
      tabPool.focusTabByIndex(Number(input.key));
      return true;
    }

    if (input.key === "F11") {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setFullScreen(!mainWindow.isFullScreen());
        publishWindowState();
      }
      return true;
    }

    if (input.key === "F12" || (mod && input.shift && key === "i")) {
      const wc = active?.view?.webContents;
      if (wc && !wc.isDestroyed()) {
        if (wc.isDevToolsOpened()) wc.closeDevTools();
        else wc.openDevTools({ mode: "detach" });
      }
      return true;
    }

    if (input.key === "F5" || (mod && key === "r")) {
      if (active && !active.isInternalPage()) {
        const wc = active.view?.webContents;
        if (wc && !wc.isDestroyed()) {
          if (input.shift) wc.reloadIgnoringCache();
          else active.reload();
        }
      }
      return true;
    }

    if ((input.alt && input.key === "ArrowLeft") || input.key === "BrowserBack") {
      active?.goBack();
      return true;
    }
    if ((input.alt && input.key === "ArrowRight") || input.key === "BrowserForward") {
      active?.goForward();
      return true;
    }

    if (input.key === "F6" || (input.alt && !mod && key === "d") || (mod && !input.shift && key === "l")) {
      publishUiCommand("focus-omnibox");
      return true;
    }

    if (input.key === "Escape") {
      if (isHtmlFullscreen) {
        const wc = active?.view?.webContents;
        if (wc && !wc.isDestroyed()) {
          void wc
            .executeJavaScript("document.exitFullscreen().catch(()=>{})", true)
            .catch(() => {});
        }
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreen()) {
          mainWindow.setFullScreen(false);
        }
        isHtmlFullscreen = false;
        publishWindowState();
        return true;
      }
      if (findState.visible) {
        if (findState.activeTabId) {
          tabPool.getTab(findState.activeTabId)?.stopFind();
        }
        findState.visible = false;
        findState.query = "";
        findState.activeMatch = 0;
        findState.totalMatches = 0;
        ipc.publishState("find.state", { ...findState });
        return true;
      }
      return false;
    }

    if (!mod) return false;

    if (key === "t") {
      const activeWsId = store.getWorkspaces().activeWorkspaceId;
      if (pendingWorkspaceSetup && pendingWorkspaceSetup.workspaceId === activeWsId) {
        return true;
      }
      if (input.shift) {
        tabPool.reopenClosedTab();
      } else {
        tabPool.createTab({
          url: "browzzer://newtab",
          workspaceId: activeWsId,
          focus: true,
        });
      }
      return true;
    }

    if (key === "w" && !input.shift && active) {
      void userRequests.pageClosed(active.id).then(() => tabPool.closeTab(active.id));
      return true;
    }

    if (key === "f" && !input.shift && active) {
      findState.activeTabId = active.id;
      findState.visible = true;
      ipc.publishState("find.state", { ...findState });
      publishUiCommand("open-find");
      return true;
    }

    if (key === "i" && !input.shift) {
      publishUiCommand("toggle-ai");
      return true;
    }

    if (key === "h" && !input.shift) {
      if (active) tabPool.navigateTab(active.id, "browzzer://history");
      else tabPool.createTab({ url: "browzzer://history", focus: true });
      return true;
    }

    if (key === "j" && !input.shift) {
      if (active) tabPool.navigateTab(active.id, "browzzer://downloads");
      else tabPool.createTab({ url: "browzzer://downloads", focus: true });
      return true;
    }

    if (key === "d" && !input.shift && active && !active.isInternalPage()) {
      const res = store.toggleBookmark(active.currentUrl, active.currentTitle);
      ipc.publishState("bookmarks.state", { bookmarks: res.bookmarks });
      return true;
    }

    if (key === "p" && !input.shift && active) {
      active.printPage();
      return true;
    }

    if (key === "m" && !input.shift && active) {
      active.toggleMute();
      return true;
    }

    if (!input.shift && (input.key === "=" || input.key === "+") && active) {
      active.setZoomAction("in");
      return true;
    }
    if (!input.shift && input.key === "-" && active) {
      active.setZoomAction("out");
      return true;
    }
    if (!input.shift && input.key === "0" && active) {
      active.setZoomAction("reset");
      return true;
    }

    return false;
  }

  uiView.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    if (handleShortcutInput(input)) {
      event.preventDefault();
    }
  });

  // Attach Adblock, permissions, headers & downloads to shell session and default session
  const ses = uiView.webContents.session;
  ensureSessionHooks(
    ses,
    {
      adblock,
      uiShellWcId: uiView.webContents.id,
      normalizeUserAgent: normalizeUserAgentHeader,
      onDownload: handleWillDownload,
    },
    "shell-session",
  );
  if (session.defaultSession !== ses) {
    ensureSessionHooks(
      session.defaultSession,
      {
        adblock,
        uiShellWcId: uiView.webContents.id,
        normalizeUserAgent: normalizeUserAgentHeader,
        onDownload: handleWillDownload,
      },
      "default-session",
    );
  }

  const publishExtensions = () => {
    const loaded = ses.getAllExtensions().map<ExtensionInfo>((ext) => ({
      id: ext.id,
      name: ext.name,
      version: ext.version,
      path: ext.path,
      isAdblocker: KNOWN_ADBLOCK_EXTENSIONS.has(ext.id),
    }));
    adblock.refreshDetectedExtensions(loaded);
    ipc.publishState("extensions.state", { extensions: loaded });
    publishTabsAndAdblock();
  };

  const rateLimiter = new AgentRateLimiter(store);
  const userRequests = new UserRequestsManager(rateLimiter, (requests) => {
    ipc.publishState("chat.userRequests", { requests });
  });
  const toolExecutor = new ToolExecutor({
    tabPool,
    userRequests,
    rateLimiter,
    getSettings: () => store.getSettings(),
  });
  const aiLoop = new AiAgentLoop({
    tabPool,
    toolExecutor,
    rateLimiter,
    getSettings: () => store.getSettings(),
    onStateChanged: (chatState) => {
      ipc.publishState("chat.state", chatState);
    },
  });

  // Wire dendrite-invoke command handlers
  ipc.handle("tabs:create", (p) => {
    const targetWsId = p.workspaceId || store.getWorkspaces().activeWorkspaceId;
    if (pendingWorkspaceSetup && pendingWorkspaceSetup.workspaceId === targetWsId) {
      return { tabId: null };
    }
    if (p.focus !== false && targetWsId !== store.getWorkspaces().activeWorkspaceId) {
      store.selectWorkspace(targetWsId);
      publishActiveWorkspaceData();
    }
    const t = tabPool.createTab({
      url: p.url,
      workspaceId: targetWsId,
      focus: p.focus,
    });
    return { tabId: t.id };
  });
  ipc.handle("tabs:close", async (p) => {
    await userRequests.pageClosed(p.tabId);
    return { closed: await tabPool.closeTab(p.tabId) };
  });
  ipc.handle("tabs:reopen-closed", () => {
    const reopened = tabPool.reopenClosedTab();
    return { tabId: reopened?.id ?? null };
  });
  ipc.handle("tabs:duplicate", (p) => {
    const dup = tabPool.duplicateTab(p.tabId);
    return { tabId: dup?.id ?? null };
  });
  ipc.handle("tabs:close-others", async (p) => {
    const target = tabPool.getTab(p.tabId);
    if (!target) return { closed: 0 };
    const candidates = tabPool
      .listTabs()
      .filter((t) => t.id !== p.tabId && t.workspaceId === target.workspaceId && !t.getSnapshot().isPinned);
    for (const c of candidates) {
      await userRequests.pageClosed(c.id);
    }
    return { closed: await tabPool.closeOtherTabs(p.tabId) };
  });
  ipc.handle("tabs:focus", (p) => ({ focused: tabPool.focusTab(p.tabId) }));
  ipc.handle("tabs:toggle-split", (p) => {
    tabPool.toggleSplit(p.tabId);
    return { splitTabId: tabPool.getSplitTabId() };
  });
  ipc.handle("tabs:navigate", (p) => ({ ok: tabPool.navigateTab(p.tabId, p.input) }));
  ipc.handle("tabs:back", (p) => tabPool.getTab(p.tabId)?.goBack());
  ipc.handle("tabs:forward", (p) => tabPool.getTab(p.tabId)?.goForward());
  ipc.handle("tabs:reload", (p) => tabPool.getTab(p.tabId)?.reload());
  ipc.handle("tabs:print", (p) => tabPool.getTab(p.tabId)?.printPage());
  ipc.handle("tabs:toggle-pin", (p) => tabPool.getTab(p.tabId)?.togglePin());
  ipc.handle("tabs:toggle-mute", (p) => tabPool.getTab(p.tabId)?.toggleMute());
  ipc.handle("tabs:open-devtools", (p) => {
    const wc = tabPool.getTab(p.tabId)?.view?.webContents;
    if (wc && !wc.isDestroyed()) wc.openDevTools({ mode: "detach" });
  });
  ipc.handle("tabs:find", (p) => {
    findState.activeTabId = p.tabId;
    findState.query = p.query;
    findState.visible = true;
    tabPool.getTab(p.tabId)?.findInPage(p.query, p.forward !== false, p.findNext === true);
    ipc.publishState("find.state", { ...findState });
    return { ...findState };
  });
  ipc.handle("tabs:find-stop", (p) => {
    tabPool.getTab(p.tabId)?.stopFind();
    findState.visible = p.visible === true;
    if (!findState.visible) {
      findState.query = "";
      findState.activeMatch = 0;
      findState.totalMatches = 0;
    }
    ipc.publishState("find.state", { ...findState });
    return { ...findState };
  });
  ipc.handle("tabs:zoom", (p) => {
    const factor = tabPool.getTab(p.tabId)?.setZoomAction(p.action) ?? 1.0;
    return { zoomFactor: factor };
  });
  ipc.handle("tabs:copy-highlight-link", async (p) => {
    const tab = tabPool.getTab(p.tabId);
    if (!tab) return { url: "" };
    const link = await tab.copyLinkToHighlight();
    clipboard.writeText(link);
    return { url: link };
  });
  ipc.handle("tabs:read-markdown", async (p) => {
    const tab = tabPool.getTab(p.tabId);
    if (!tab) return { markdown: "" };
    return { markdown: await tab.extractMarkdown(), title: tab.currentTitle, url: tab.currentUrl };
  });
  ipc.handle("tabs:take-over", async (p) => {
    const answered = await userRequests.answerForTab(p.tabId, "take-over");
    if (answered !== undefined) return { ok: answered };
    const tab = tabPool.getTab(p.tabId);
    if (!tab) return { ok: false };
    const agentId = await tab.pauseDriveForUserTakeover();
    return { ok: agentId !== null };
  });
  ipc.handle("tabs:hand-back", async (p) => {
    const answered = await userRequests.answerForTab(p.tabId, "return");
    if (answered !== undefined) return { ok: answered };
    const tab = tabPool.getTab(p.tabId);
    if (!tab || tab.pageControl.kind !== "user") return { ok: false };
    const ok = await tab.resumeDriveAfterUserTakeover(tab.pageControl.requestId);
    return { ok: ok !== null };
  });
  ipc.handle("tabs:set-viewport", (p) => {
    tabPool.setViewportRects(p.primary, p.secondary, p.panes);
  });
  ipc.handle("tabs:group-add", (p) => {
    tabPool.addToGroup(p.tabId, { targetSlot: p.targetSlot, position: p.position });
    return { ok: true };
  });
  ipc.handle("tabs:group-remove", (p) => {
    tabPool.removeFromGroup(p.tabId);
    return { ok: true };
  });
  ipc.handle("tabs:group-swap", (p) => {
    tabPool.swapGroupSlots(p.slotA, p.slotB);
    return { ok: true };
  });
  ipc.handle("tabs:group-set-layout", (p) => {
    tabPool.setGroupLayout(p.layout);
    return { ok: true };
  });
  ipc.handle("tabs:group-resize", (p) => {
    tabPool.setGroupRatios(p);
    return { ok: true };
  });
  ipc.handle("tabs:group-focus", (p) => ({ focused: tabPool.focusGroup(p.groupId) }));
  ipc.handle("tabs:group-close", async (p) => ({ closed: await tabPool.closeGroup(p.groupId) }));
  ipc.handle("tabs:drag-preview-start", () => tabPool.startDragPreview());
  ipc.handle("tabs:drag-preview-end", () => {
    tabPool.endDragPreview();
    return { ok: true };
  });
  ipc.handle("tabs:hibernate", (p) => {
    tabPool.getTab(p.tabId)?.hibernate();
    return { ok: true };
  });
  ipc.handle("tabs:wake", (p) => {
    tabPool.getTab(p.tabId)?.wake();
    return { ok: true };
  });
  ipc.handle("tabs:set-volume", (p) => {
    tabPool.getTab(p.tabId)?.setVolume(p.volume);
    return { ok: true };
  });

  // Workspace Favorites
  ipc.handle("favorites:pin-tab", (p) => {
    const tab = tabPool.getTab(p.tabId);
    if (!tab || tab.isInternalPage()) return { ok: false };
    store.addFavorite(tab.workspaceId, {
      url: tab.currentUrl,
      title: tab.currentTitle || tab.currentUrl,
      faviconUrl: tab.currentFaviconUrl,
      pinnedTabId: tab.id,
    });
    if (!tab.getSnapshot().isPinned) {
      tab.togglePin();
    }
    publishTabsAndAdblock();
    return { ok: true };
  });
  ipc.handle("favorites:add", (p) => {
    const wsId = p.workspaceId || store.getWorkspaces().activeWorkspaceId;
    store.addFavorite(wsId, {
      url: p.url,
      title: p.title,
      faviconUrl: p.faviconUrl,
    });
    publishTabsAndAdblock();
    return { ok: true };
  });
  ipc.handle("favorites:remove", (p) => {
    const wsId = p.workspaceId || store.getWorkspaces().activeWorkspaceId;
    store.removeFavorite(wsId, p.favoriteId);
    publishTabsAndAdblock();
    return { ok: true };
  });
  ipc.handle("favorites:open", (p) => {
    const wsId = store.getWorkspaces().activeWorkspaceId;
    const fav = store.getFavorites(wsId).find((f) => f.id === p.favoriteId);
    if (!fav) return { ok: false };
    if (fav.pinnedTabId && tabPool.getTab(fav.pinnedTabId)) {
      tabPool.focusTab(fav.pinnedTabId);
      return { ok: true };
    }
    const existing = tabPool
      .listTabs()
      .find((t) => t.workspaceId === wsId && t.currentUrl === fav.url);
    if (existing) {
      store.linkFavoriteTab(wsId, fav.id, existing.id);
      tabPool.focusTab(existing.id);
      return { ok: true };
    }
    const created = tabPool.createTab({
      url: fav.url,
      workspaceId: wsId,
      focus: true,
      isPinned: true,
      initialTitle: fav.title,
      initialFaviconUrl: fav.faviconUrl,
    });
    store.linkFavoriteTab(wsId, fav.id, created.id);
    publishTabsAndAdblock();
    return { ok: true };
  });

  // Link Peek Modal
  ipc.handle("peek:set-bounds", (p) => {
    tabPool.setPeekBounds(p.rect);
    return { ok: true };
  });
  ipc.handle("peek:close", () => {
    tabPool.closePeek();
    return { ok: true };
  });
  ipc.handle("peek:promote", () => {
    tabPool.promotePeekToTab();
    return { ok: true };
  });

  // Local Encrypted Password Vault
  ipc.handle("vault:save-pending", (p) => {
    if (!pendingVaultSave || pendingVaultSave.id !== p.promptId) return { ok: false };
    vault.upsertEntry(
      pendingVaultSave.workspaceId,
      pendingVaultSave.origin,
      pendingVaultSave.username,
      pendingVaultSave.password,
    );
    pendingVaultSave = null;
    publishVaultState();
    return { ok: true };
  });
  ipc.handle("vault:dismiss-pending", (p) => {
    if (pendingVaultSave && pendingVaultSave.id === p.promptId) {
      pendingVaultSave = null;
      publishVaultState();
    }
    return { ok: true };
  });
  ipc.handle("vault:delete", (p) => {
    const ok = vault.deleteEntry(p.entryId);
    publishVaultState();
    return { ok };
  });
  ipc.handle("vault:copy-password", (p) => {
    const creds = vault.getCredentials(p.entryId);
    if (!creds) return { ok: false };
    clipboard.writeText(creds.password);
    setTimeout(() => {
      try {
        if (clipboard.readText() === creds.password) {
          clipboard.clear();
        }
      } catch {
        // Ignore
      }
    }, 30_000);
    return { ok: true };
  });
  ipc.handle("vault:fill-active", (p) => {
    const creds = vault.getCredentials(p.entryId);
    const active = tabPool.getActiveTab();
    const wc = active?.view?.webContents;
    if (!creds || !wc || wc.isDestroyed()) return { ok: false };
    wc.send("browzzer:vault-fill", {
      username: creds.username,
      password: creds.password,
    });
    return { ok: true };
  });

  const onPeekOpenFromTab = (event: Electron.IpcMainEvent, payload: { url?: string }) => {
    const sourceTab = tabPool.findTabByWebContents(event.sender);
    if (!sourceTab || !payload?.url) return;
    if (!payload.url.startsWith("http://") && !payload.url.startsWith("https://")) return;
    tabPool.openPeek(payload.url, sourceTab.id);
  };
  const onVaultCaptureFromTab = (
    event: Electron.IpcMainEvent,
    payload: { origin?: string; username?: string; password?: string },
  ) => {
    const sourceTab = tabPool.findTabByWebContents(event.sender);
    if (!sourceTab || !payload?.origin || !payload?.password) return;
    const existing = vault.findForOrigin(sourceTab.workspaceId, payload.origin);
    const uname = (payload.username || "Account").trim();
    if (existing.some((e) => e.username === uname && e.password === payload.password)) {
      return; // Already saved with identical password
    }
    pendingVaultSave = {
      id: `vprompt-${crypto.randomUUID().slice(0, 8)}`,
      workspaceId: sourceTab.workspaceId,
      origin: payload.origin,
      username: uname,
      password: payload.password,
      tabId: sourceTab.id,
    };
    publishVaultState();
  };
  ipcMain.on("browzzer:peek-open", onPeekOpenFromTab);
  ipcMain.on("browzzer:vault-capture", onVaultCaptureFromTab);
  mainWindow.once("closed", () => {
    ipcMain.removeListener("browzzer:peek-open", onPeekOpenFromTab);
    ipcMain.removeListener("browzzer:vault-capture", onVaultCaptureFromTab);
  });

  ipc.handle("workspaces:create", (p) => {
    const previousWorkspaceId =
      pendingWorkspaceSetup?.previousWorkspaceId ?? store.getWorkspaces().activeWorkspaceId;
    const ws = store.createWorkspace(p.name, p.accentHex);
    tabPool.switchWorkspace(ws.id);
    pendingWorkspaceSetup = { workspaceId: ws.id, previousWorkspaceId };
    publishActiveWorkspaceData();
    return ws;
  });
  ipc.handle("workspaces:select", (p) => {
    const currentActiveId = store.getWorkspaces().activeWorkspaceId;
    const previousWorkspaceId = pendingWorkspaceSetup?.previousWorkspaceId ?? currentActiveId;
    const ok = store.selectWorkspace(p.workspaceId);
    if (!ok) return { ok: false };
    const ws = store.getWorkspace(p.workspaceId);
    const { hasTabs } = tabPool.switchWorkspace(p.workspaceId);
    if (!hasTabs) {
      if (ws && !ws.setupCompleted) {
        pendingWorkspaceSetup = { workspaceId: p.workspaceId, previousWorkspaceId };
      } else {
        pendingWorkspaceSetup = null;
        tabPool.createTab({ url: "browzzer://newtab", workspaceId: p.workspaceId, focus: true });
      }
    } else {
      pendingWorkspaceSetup = null;
    }
    publishActiveWorkspaceData();
    return { ok: true };
  });
  ipc.handle("workspaces:complete-setup", async (p) => {
    const { workspaceId, mode, sourceWorkspaceId } = p;
    const ws = store.getWorkspace(workspaceId);
    if (!ws) return { ok: false };
    if (mode === "sync" && sourceWorkspaceId && sourceWorkspaceId !== workspaceId) {
      store.syncWorkspaceSettingsAndData(sourceWorkspaceId, workspaceId);
      const openSourceWebContents = tabPool.getOpenWebContentsForWorkspace(sourceWorkspaceId);
      await copyWorkspacePartitionData({
        userDataDir: app.getPath("userData"),
        sourceWorkspaceId,
        targetWorkspaceId: workspaceId,
        openSourceWebContents,
      });
    } else {
      store.markWorkspaceIsolated(workspaceId, true);
      await clearWorkspaceSessionData(workspaceId, app.getPath("userData"));
    }
    pendingWorkspaceSetup = null;
    if (tabPool.getWorkspaceTabCount(workspaceId) === 0) {
      tabPool.createTab({ url: "browzzer://newtab", workspaceId, focus: true });
    }
    store.flushSync();
    publishActiveWorkspaceData();
    return { ok: true };
  });
  ipc.handle("workspaces:cancel-setup", (p) => {
    pendingWorkspaceSetup = null;
    const fallbackId = store.getWorkspace(p.previousWorkspaceId)
      ? p.previousWorkspaceId
      : store.getWorkspaces().workspaces[0]?.id;
    if (fallbackId) {
      store.selectWorkspace(fallbackId);
      const { hasTabs } = tabPool.switchWorkspace(fallbackId);
      if (!hasTabs) {
        tabPool.createTab({ url: "browzzer://newtab", workspaceId: fallbackId, focus: true });
      }
    }
    publishActiveWorkspaceData();
    return { ok: true };
  });
  ipc.handle("workspaces:clear-data", async (p) => {
    await clearWorkspaceSessionData(p.workspaceId, app.getPath("userData"));
    return { ok: true };
  });
  ipc.handle("workspaces:delete", async (p) => {
    const { ok, newActiveId } = store.deleteWorkspace(p.workspaceId);
    if (!ok) return { ok: false };
    vault.clearWorkspace(p.workspaceId);
    // Close all tabs belonging to the deleted workspace
    const wsTabIds = tabPool.listTabs()
      .filter((t) => t.workspaceId === p.workspaceId)
      .map((t) => t.id);
    for (const tabId of wsTabIds) {
      await tabPool.closeTab(tabId);
    }
    // Clear the session data for the deleted workspace
    await clearWorkspaceSessionData(p.workspaceId, app.getPath("userData")).catch(() => {});
    // Switch to the new active workspace and ensure it has a tab
    if (newActiveId) {
      const { hasTabs } = tabPool.switchWorkspace(newActiveId);
      if (!hasTabs) {
        tabPool.createTab({ url: "browzzer://newtab", workspaceId: newActiveId, focus: true });
      }
    }
    publishActiveWorkspaceData();
    return { ok: true };
  });

  ipc.handle("search:suggest", (p) => fetchSearchSuggestions(p.query, p.engine));

  ipc.handle("bookmarks:toggle", (p) => {
    const res = store.toggleBookmark(p.url, p.title);
    ipc.publishState("bookmarks.state", { bookmarks: res.bookmarks });
    return res;
  });
  ipc.handle("bookmarks:remove", (p) => {
    const bookmarks = store.removeBookmark(p.url);
    ipc.publishState("bookmarks.state", { bookmarks });
    return { bookmarks };
  });
  ipc.handle("history:clear", () => {
    const history = store.clearHistory();
    ipc.publishState("history.state", { history });
    return { history };
  });
  ipc.handle("downloads:clear", () => {
    const downloads = store.clearDownloads();
    ipc.publishState("downloads.state", { downloads });
    return { downloads };
  });
  ipc.handle("downloads:cancel", (p) => {
    const item = activeDownloads.get(p.id);
    if (item) {
      item.cancel();
      return { cancelled: true };
    }
    return { cancelled: false };
  });
  ipc.handle("downloads:open-file", async (p) => {
    if (!p.savePath) return { error: "Missing save path" };
    const error = await shell.openPath(p.savePath);
    return { error };
  });
  ipc.handle("downloads:open-folder", (p) => {
    if (p.savePath) shell.showItemInFolder(p.savePath);
  });
  ipc.handle("adblock:toggle", (p) => {
    const next = typeof p.enabled === "boolean" ? p.enabled : !adblock.isEnabled();
    adblock.setEnabled(next);
    store.updateSettings({ adblockEnabled: next });
    ipc.publishState("settings.state", store.getSettings());
    publishTabsAndAdblock();
    const active = tabPool.getActiveTab();
    return adblock.getStats(active?.view?.webContents?.id ?? null, active?.currentUrl ?? "");
  });
  ipc.handle("adblock:toggle-site", (p) => {
    const current = adblock.getStats(null, p.url).isActiveTabExcepted;
    const nextExcepted = typeof p.blocked === "boolean" ? !p.blocked : !current;
    const updatedSites = adblock.setSiteExcepted(p.url, nextExcepted);
    if (updatedSites) {
      store.updateSettings({ adBlockExceptedSites: updatedSites });
      ipc.publishState("settings.state", store.getSettings());
      publishTabsAndAdblock();
      tabPool.getActiveTab()?.reload();
    }
    const active = tabPool.getActiveTab();
    return adblock.getStats(active?.view?.webContents?.id ?? null, active?.currentUrl ?? "");
  });
  ipc.handle("adblock:update-lists", async () => {
    const res = await adblock.updateLists();
    publishTabsAndAdblock();
    return res;
  });
  ipc.handle("extensions:load-unpacked", async () => {
    if (!mainWindow) return { loaded: false };
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: "Select Unpacked Chrome Extension Directory",
      properties: ["openDirectory"],
    });
    if (picked.canceled || picked.filePaths.length === 0) return { loaded: false };
    try {
      const ext = await ses.loadExtension(picked.filePaths[0], { allowFileAccess: true });
      publishExtensions();
      return { loaded: true, id: ext.id, name: ext.name };
    } catch (err) {
      return { loaded: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipc.handle("extensions:remove", (p) => {
    ses.removeExtension(p.extensionId);
    publishExtensions();
    return { removed: true };
  });
  ipc.handle("settings:update", (p) => {
    const activeWsId = store.getWorkspaces().activeWorkspaceId;
    const updated = store.updateSettings(p, activeWsId);
    if (typeof p.adblockEnabled === "boolean") {
      adblock.setEnabled(p.adblockEnabled);
    }
    if (p.mobileEmulation !== undefined) {
      tabPool.applyMobileEmulationToWorkspace(activeWsId);
      // Reload the active tab so new viewport/touch settings take effect immediately
      const activeTab = tabPool.getActiveTab();
      if (activeTab && !activeTab.isInternalPage()) {
        activeTab.reload();
      }
    }
    ipc.publishState("settings.state", updated);
    return updated;
  });

  ipc.handle("browsetime:reset", () => {
    store.resetBrowseTime();
    publishBrowseTime();
    return { ok: true };
  });

  ipc.handle("chat:send", (p) => {
    void aiLoop.sendUserMessage(p.prompt, p.tabId);
    return { started: true };
  });
  ipc.handle("chat:steer", (p) => {
    aiLoop.steer(p.instruction);
  });
  ipc.handle("chat:stop", () => {
    aiLoop.stop();
  });
  ipc.handle("chat:clear", () => {
    aiLoop.clearSession();
  });
  ipc.handle("userRequests:answer", (p) =>
    userRequests.answer(p.requestId, p.answer),
  );

  ipc.handle("window:minimize", () => mainWindow?.minimize());
  ipc.handle("window:maximize-toggle", () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    publishWindowState();
  });
  ipc.handle("window:toggle-fullscreen", () => {
    if (!mainWindow) return;
    mainWindow.setFullScreen(!mainWindow.isFullScreen());
    publishWindowState();
  });
  ipc.handle("window:close", () => mainWindow?.close());

  // ── SMTC IPC handlers ───────────────────────────────────────────────────
  ipc.handle("smtc:play-pause", () => { smtc.sendPlayPause(); return { ok: true }; });
  ipc.handle("smtc:next", () => { smtc.sendNext(); return { ok: true }; });
  ipc.handle("smtc:prev", () => { smtc.sendPrev(); return { ok: true }; });
  ipc.handle("smtc:stop", () => { smtc.sendStop(); return { ok: true }; });

  // ── YouTube Music persistent panel ──────────────────────────────────────
  const getYtMusicBounds = () => {
    if (!mainWindow) return { x: 0, y: 36, width: 400, height: 800 };
    const { width, height } = mainWindow.getContentBounds();
    const panelWidth = Math.min(400, Math.max(320, Math.floor(width * 0.32)));
    return { x: width - panelWidth, y: 36, width: panelWidth, height: Math.max(200, height - 36) };
  };

  const ensureYtMusicView = () => {
    if (ytMusicView) return;
    const ytSession = session.fromPartition("persist:ytmusic");
    ensureSessionHooks(
      ytSession,
      {
        adblock,
        uiShellWcId: uiView?.webContents && !uiView.webContents.isDestroyed() ? uiView.webContents.id : 0,
        normalizeUserAgent: normalizeUserAgentHeader,
        onDownload: handleWillDownload,
      },
      "ytmusic",
    );
    ytMusicView = new WebContentsView({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        backgroundThrottling: false, // keep audio alive when hidden
        session: ytSession,
      },
    });
    // Strip Electron from UA so YouTube Music serves its full web app
    const rawUa = ytMusicView.webContents.getUserAgent();
    const cleanUa = normalizeUserAgentHeader(rawUa);
    ytMusicView.webContents.setUserAgent(cleanUa);
    ytMusicView.setVisible(false);
    void ytMusicView.webContents.loadURL("https://music.youtube.com");
    if (mainWindow) mainWindow.contentView.addChildView(ytMusicView);
  };

  const showYtMusic = () => {
    ensureYtMusicView();
    if (!ytMusicView || !mainWindow) return;
    ytMusicOpen = true;
    ytMusicView.setBounds(getYtMusicBounds());
    ytMusicView.setVisible(true);
    // Bring YT Music on top of tab views (uiView stays at the bottom)
    mainWindow.contentView.addChildView(ytMusicView);
    ipc.publishState("ytmusic.state", { isOpen: true });
  };

  const hideYtMusic = () => {
    if (!ytMusicView) return;
    ytMusicOpen = false;
    ytMusicView.setVisible(false);
    ipc.publishState("ytmusic.state", { isOpen: false });
  };

  ipc.handle("ytmusic:open", () => { showYtMusic(); return { ok: true }; });
  ipc.handle("ytmusic:close", () => { hideYtMusic(); return { ok: true }; });
  ipc.handle("ytmusic:toggle", () => {
    if (ytMusicOpen) hideYtMusic(); else showYtMusic();
    return { isOpen: ytMusicOpen };
  });

  // Keep YT Music panel sized on window resize
  mainWindow.on("resize", () => {
    if (ytMusicView && ytMusicOpen) {
      ytMusicView.setBounds(getYtMusicBounds());
    }
  });

  // Restore persisted tabs per workspace (non-active tabs stay hibernated until focused)
  const activeWsAtBoot = store.getWorkspaces().activeWorkspaceId;
  const { tabs: savedTabs, activeTabIndexByWorkspace } = store.getPersistedTabs();
  const validSavedTabs = savedTabs.filter((t) => Boolean(store.getWorkspace(t.workspaceId)));
  if (validSavedTabs.length > 0) {
    const seenIndexByWs = new Map<string, number>();
    for (const saved of validSavedTabs) {
      const idxInWs = seenIndexByWs.get(saved.workspaceId) ?? 0;
      seenIndexByWs.set(saved.workspaceId, idxInWs + 1);
      const targetActiveIdx = activeTabIndexByWorkspace[saved.workspaceId] ?? 0;
      const isFocusedOnBoot =
        saved.workspaceId === activeWsAtBoot && idxInWs === targetActiveIdx;
      tabPool.createTab({
        url: saved.url,
        workspaceId: saved.workspaceId,
        focus: isFocusedOnBoot,
        initialTitle: saved.title,
        initialFaviconUrl: saved.faviconUrl,
        isPinned: saved.isPinned,
        startHibernated: !isFocusedOnBoot,
      });
    }
  }
  if (tabPool.getWorkspaceTabCount(activeWsAtBoot) === 0) {
    tabPool.createTab({ url: "browzzer://newtab", workspaceId: activeWsAtBoot, focus: true });
  }
  tabsRestored = true;
  tabPool.switchWorkspace(activeWsAtBoot);
  tabPool.startHibernationSweep(() => store.getSettings().hibernationTimeoutMinutes * 60_000);
  publishActiveWorkspaceData();
  ipc.publishState("downloads.state", { downloads: store.getDownloads() });
  ipc.publishState("chat.state", aiLoop.getState());
  ipc.publishState("chat.userRequests", { requests: userRequests.listViews() });
  ipc.publishState("find.state", { ...findState });
  publishWindowState();
  publishExtensions();
  ipc.publishState("smtc.state", smtc.getState());
  ipc.publishState("ytmusic.state", { isOpen: false });

  const browseTimeInterval = setInterval(() => {
    if (tabPool) tabPool.tickBrowseTime();
  }, 5000);

  let windowRevealed = false;
  const revealWindowOnce = () => {
    if (windowRevealed || !mainWindow || mainWindow.isDestroyed()) return;
    windowRevealed = true;
    mainWindow.show();
  };
  uiView.webContents.once("did-finish-load", revealWindowOnce);
  setTimeout(revealWindowOnce, 350);

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    void uiView.webContents.loadURL(devServerUrl);
  } else {
    void uiView.webContents.loadFile(path.join(__dirname, "../../../dist/index.html"));
  }

  // Hydrate full ~850k-rule adblock binary asynchronously after window mount so startup never blocks first paint
  setImmediate(() => {
    void adblock.hydrateAsync().then(() => publishTabsAndAdblock());
  });

  mainWindow.on("close", () => {
    if (tabsRestored && tabPool) {
      const exported = tabPool.exportPersistedTabs();
      store.setPersistedTabs(exported.tabs, exported.activeTabIndexByWorkspace);
    }
    store.flushSync();
  });

  mainWindow.on("closed", () => {
    tabPool.stopHibernationSweep();
    smtc.dispose();
    if (ytMusicView && !ytMusicView.webContents.isDestroyed()) {
      ytMusicView.webContents.close();
    }
    ytMusicView = null;
    clearInterval(browseTimeInterval);
    if (historyPublishTimer) {
      clearTimeout(historyPublishTimer);
      historyPublishTimer = null;
    }
    store.flushSync();
    mainWindow = null;
    uiView = null;
  });
}

const singleLock = app.requestSingleInstanceLock();
if (!singleLock) {
  app.quit();
} else {
  // ── Chromium flags ─────────────────────────────────────────────────────
  // Network / DNS Resiliency: Map Spotify web app and UI asset hosts to verified
  // reachable Anycast IPs. Audio streaming hosts (spclient, audio-sp, Akamai) are
  // resolved naturally via DoH to prevent HTTP 421 Misdirected Request errors.
  app.commandLine.appendSwitch(
    "host-resolver-rules",
    [
      "MAP open.spotify.com 199.232.195.42",
      "MAP www.spotify.com 199.232.195.42",
      "MAP atc.spotify.map.fastly.net 199.232.195.42",
      "MAP pickasso.spotifycdn.com 146.75.118.250",
      "MAP open.spotifycdn.com 146.75.118.250",
      "MAP heads-fa.spotifycdn.com 146.75.118.250",
      "MAP global.tls13.spotifycdn.map.fastly.net 146.75.118.250",
      "MAP tls13.spotifycdn.map.fastly.net 146.75.118.250",
      "MAP tls130rtt.spotifycdn.map.fastly.net 146.75.118.250",
    ].join(", "),
  );
  app.commandLine.appendSwitch("dns-over-https-mode", "automatic");
  app.commandLine.appendSwitch(
    "dns-over-https-templates",
    "https://dns.google/dns-query{?dns} https://cloudflare-dns.com/dns-query{?dns}",
  );

  // Touch events: required for Android/iOS mobile emulation mode.
  // Tells Chromium to expose the touch event API (ontouchstart, TouchEvent,
  // navigator.maxTouchPoints > 0) so mobile sites serve their touch-responsive UI.
  app.commandLine.appendSwitch("touch-events", "enabled");

  // GPU / rendering — keep only well-tested stable flags
  app.commandLine.appendSwitch("enable-smooth-scrolling");
  app.commandLine.appendSwitch("enable-gpu-rasterization");
  app.commandLine.appendSwitch("enable-zero-copy");
  app.commandLine.appendSwitch("ignore-gpu-blocklist");

  // Audio / Media
  // no-user-gesture-required: lets Spotify/YouTube resume playback
  // programmatically without needing a fresh user click every time.
  app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

  app.commandLine.appendSwitch(
    "enable-features",
    [
      "ThreadedScrollPercentBasedScrolling",
      "ScrollableAreaSmoothScroll",
      "CanvasOopRasterization",
    ].join(","),
  );
  app.commandLine.appendSwitch(
    "disable-features",
    [
      // Prevents Windows OS SMTC / hardware keyboard media keys from ghost-firing
      // "nexttrack" commands that skip songs automatically.
      "HardwareMediaKeyHandling",
    ].join(","),
  );

  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.on("certificate-error", (event, _wc, url, _error, _certificate, callback) => {
    if (/^https:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(url)) {
      event.preventDefault();
      callback(true);
      return;
    }
    callback(false);
  });

  void app.whenReady().then(async () => {
    try {
      const wvc = (electron as unknown as { components?: { whenReady(): Promise<void> } })
        .components;
      if (wvc && typeof wvc.whenReady === "function") {
        // Ensure Widevine CDM is fully registered before creating tabs and sessions.
        // If Widevine is not ready, Spotify/Netflix play only the 10-second unencrypted preview
        // and then halt with "Spotify can't play this right now".
        await wvc.whenReady().catch((err) => {
          console.warn("[Browzzer] Widevine CDM initialization warning:", err);
        });
      }
    } catch {
      // Continue even if optional CDM initialization fails offline
    }
    createAppWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createAppWindow();
    });
  });

  let quitFlushDone = false;
  app.on("before-quit", (event) => {
    if (quitFlushDone) return;
    event.preventDefault();
    quitFlushDone = true;
    void Promise.race([
      flushTouchedWorkspaceSessions(),
      new Promise<void>((resolve) => setTimeout(resolve, 450)),
    ]).finally(() => {
      app.quit();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
