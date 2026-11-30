import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  AdblockStats,
  BookmarkRecord,
  BrowseTimeRecord,
  BrowserSettings,
  ChatLoopState,
  DownloadRecord,
  ExtensionInfo,
  FindInPageState,
  GroupLayoutPreset,
  GroupRatios,
  HistoryRecord,
  IPCStateSnapshotMap,
  PeekState,
  PendingVaultSavePrompt,
  TabGroupRecord,
  TabSnapshot,
  UserRequestAnswer,
  UserRequestView,
  VaultEntryView,
  Workspace,
  WorkspaceFavorite,
  SmtcState,
} from "../shared/types";
import {
  buildCombinedSuggestions,
  type SearchSuggestionItem,
} from "../shared/searchSuggestions";
import { AiSidebar } from "./components/AiSidebar";
import {
  GroupedTabsOverlay,
  computeSnapTargets,
} from "./components/GroupedTabsOverlay";
import { SmtcController } from "./components/SmtcController";
import { SuggestionList } from "./components/SuggestionList";
import {
  BrowzzerEmblem,
  IconBack,
  IconBot,
  IconClock,
  IconClose,
  IconDownload,
  IconForward,
  IconHistory,
  IconHome,
  IconLock,
  IconPlus,
  IconReload,
  IconSearch,
  IconSettings,
  IconShield,
  IconSidebar,
  IconSplit,
  IconStar,
  IconTerminal,
  IconVolume,
  IconWinMaximize,
  IconWinMinimize,
  SiteLogo,
  WorkspaceBadge,
} from "./components/Icons";
import { InternalPages } from "./components/InternalPages";
import { WorkspaceSetupModal } from "./components/WorkspaceSetupModal";

const ACCENT_MAP: Record<BrowserSettings["accentPreset"], string> = {
  violet: "#8b5cf6",
  cobalt: "#3b82f6",
  emerald: "#10b981",
  indigo: "#6366f1",
  amber: "#f59e0b",
  rose: "#ec4899",
};

const api = window.browzzerAPI;

export const App: React.FC = () => {
  const [tabs, setTabs] = useState<TabSnapshot[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [splitTabId, setSplitTabId] = useState<string | null>(null);
  const [groupedTabIds, setGroupedTabIds] = useState<string[]>([]);
  const [groupLayout, setGroupLayout] = useState<GroupLayoutPreset>("auto");
  const [groupRatios, setGroupRatios] = useState<GroupRatios>({ col: 0.5, row: 0.5 });
  const [tabGroups, setTabGroups] = useState<TabGroupRecord[]>([]);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>("ws-general");
  const [favorites, setFavorites] = useState<WorkspaceFavorite[]>([]);
  const [peekState, setPeekState] = useState<PeekState>({
    isOpen: false,
    url: "",
    title: "",
    isLoading: false,
    sourceTabId: null,
  });
  const [vaultState, setVaultState] = useState<{
    entries: VaultEntryView[];
    pendingSave: PendingVaultSavePrompt | null;
    encryptionAvailable: boolean;
  }>({ entries: [], pendingSave: null, encryptionAvailable: true });
  const [pendingWorkspaceSetup, setPendingWorkspaceSetup] = useState<{
    workspaceId: string;
    previousWorkspaceId: string;
  } | null>(null);
  const [tabContextMenu, setTabContextMenu] = useState<{ x: number; y: number; tabId: string } | null>(null);

  useEffect(() => {
    const handleCloseMenu = () => setTabContextMenu(null);
    window.addEventListener("click", handleCloseMenu);
    return () => window.removeEventListener("click", handleCloseMenu);
  }, []);

  const [settings, setSettings] = useState<BrowserSettings>({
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
  });

  const [bookmarks, setBookmarks] = useState<BookmarkRecord[]>([]);
  const [history, setHistory] = useState<HistoryRecord[]>([]);
  const [downloads, setDownloads] = useState<DownloadRecord[]>([]);
  const [extensions, setExtensions] = useState<ExtensionInfo[]>([]);
  const [browseTime, setBrowseTime] = useState<{
    records: BrowseTimeRecord[];
    todayTotalMs: number;
    allTimeTotalMs: number;
  }>({
    records: [],
    todayTotalMs: 0,
    allTimeTotalMs: 0,
  });
  const [adblock, setAdblock] = useState<AdblockStats>({
    enabled: true,
    statusKind: "active",
    blockedTotal: 0,
    blockedOnActiveTab: 0,
    blockedHostsOnActiveTab: [],
    exceptedSites: [],
    isActiveTabExcepted: false,
    ruleCount: 0,
    cosmeticRulesCount: 0,
    scriptletsCount: 0,
    detectedAdblockExtensions: [],
    lastUpdated: "",
  });
  const [findState, setFindState] = useState<FindInPageState>({
    activeTabId: null,
    query: "",
    activeMatch: 0,
    totalMatches: 0,
    visible: false,
  });
  const [shieldSyncNote, setShieldSyncNote] = useState<string>("");
  const [readerMarkdown, setReaderMarkdown] = useState<string | null>(null);
  const [copiedHighlightNote, setCopiedHighlightNote] = useState<string>("");

  const [chat, setChat] = useState<ChatLoopState>({
    sessionId: "",
    status: "idle",
    activeTabId: null,
    messages: [],
    rateNotices: [],
  });
  const [userRequests, setUserRequests] = useState<UserRequestView[]>([]);

  const [sidebarCompact, setSidebarCompact] = useState(true);
  const [showAiSidebar, setShowAiSidebar] = useState(true);
  const [showSmtc, setShowSmtc] = useState(false);
  const [smtcState, setSmtcState] = useState<SmtcState>({
    status: "NoSession",
    title: "",
    artist: "",
    album: "",
    appId: "",
    positionMs: 0,
    durationMs: 0,
  });
  const [ytMusicOpen, setYtMusicOpen] = useState(false);
  const [windowState, setWindowState] = useState({
    isFullscreen: false,
    isHtmlFullscreen: false,
    isMaximized: false,
  });
  const [omniboxText, setOmniboxText] = useState("");
  const [omniboxFocused, setOmniboxFocused] = useState(false);
  const omniboxInputRef = useRef<HTMLInputElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const [remoteSuggestions, setRemoteSuggestions] = useState<string[]>([]);
  const [selectedSuggestIdx, setSelectedSuggestIdx] = useState(-1);
  const [activeDrawer, setActiveDrawer] = useState<
    null | "shield" | "downloads" | "new-workspace" | "reader" | "audio-mixer" | "vault"
  >(null);
  const [newWsName, setNewWsName] = useState("");
  const [showBootSplash, setShowBootSplash] = useState(true);

  useEffect(() => {
    const t = setTimeout(() => setShowBootSplash(false), 520);
    return () => clearTimeout(t);
  }, []);

  const primaryViewportRef = useRef<HTMLDivElement | null>(null);
  const secondaryViewportRef = useRef<HTMLDivElement | null>(null);
  const viewportStageRef = useRef<HTMLDivElement | null>(null);
  const groupedStageRef = useRef<HTMLDivElement | null>(null);
  const paneViewportRefs = useRef<(HTMLDivElement | null)[]>([null, null, null, null]);
  const peekViewportRef = useRef<HTMLDivElement | null>(null);

  const [dragState, setDragState] = useState<{
    tabId: string;
    startX: number;
    startY: number;
    curX: number;
    curY: number;
    active: boolean;
    thumbnails: Record<string, string>;
    hoveredTargetId: string | null;
  } | null>(null);
  const dragStateRef = useRef(dragState);
  dragStateRef.current = dragState;

  // Subscribe to all ipc:state topics
  useEffect(() => {
    const applyTabs = (data: IPCStateSnapshotMap["tabs.state"]) => {
      if (!data) return;
      setTabs(data.tabs);
      setActiveTabId(data.activeTabId);
      setSplitTabId(data.splitTabId);
      setGroupedTabIds(data.groupedTabIds ?? []);
      setGroupLayout(data.groupLayout ?? "auto");
      setGroupRatios(data.groupRatios ?? { col: 0.5, row: 0.5 });
      setTabGroups(data.tabGroups ?? []);
      setActiveGroupId(data.activeGroupId ?? null);
      setWorkspaces(data.workspaces);
      setActiveWorkspaceId(data.activeWorkspaceId);
      setFavorites(data.favorites ?? []);
      setPendingWorkspaceSetup(data.pendingWorkspaceSetup ?? null);
    };

    void api.getStateSnapshot("tabs.state").then((d) => d && applyTabs(d));
    void api.getStateSnapshot("peek.state").then((d) => d && setPeekState(d));
    void api.getStateSnapshot("vault.state").then((d) => d && setVaultState(d));
    void api.getStateSnapshot("settings.state").then((d) => d && setSettings(d));
    void api.getStateSnapshot("bookmarks.state").then((d) => d && setBookmarks(d.bookmarks));
    void api.getStateSnapshot("history.state").then((d) => d && setHistory(d.history));
    void api.getStateSnapshot("downloads.state").then((d) => d && setDownloads(d.downloads));
    void api.getStateSnapshot("adblock.state").then((d) => d && setAdblock(d));
    void api.getStateSnapshot("find.state").then((d) => d && setFindState(d));
    void api.getStateSnapshot("extensions.state").then((d) => d && setExtensions(d.extensions));
    void api.getStateSnapshot("chat.state").then((d) => d && setChat(d));
    void api.getStateSnapshot("chat.userRequests").then((d) => d && setUserRequests(d.requests));
    void api.getStateSnapshot("window.state").then((d) => d && setWindowState(d));
    void api.getStateSnapshot("browsetime.state").then((d) => d && setBrowseTime(d));

    const applyUiCommand = (cmd: {
      seq: number;
      kind: "focus-omnibox" | "open-find" | "toggle-ai" | "toggle-sidebar";
    }) => {
      if (!cmd) return;
      if (cmd.kind === "focus-omnibox") {
        setOmniboxFocused(true);
        requestAnimationFrame(() => {
          omniboxInputRef.current?.focus();
          omniboxInputRef.current?.select();
        });
      } else if (cmd.kind === "open-find") {
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
      } else if (cmd.kind === "toggle-ai") {
        setShowAiSidebar((v) => !v);
      } else if (cmd.kind === "toggle-sidebar") {
        setSidebarCompact((v) => !v);
      }
    };

    const unsubs = [
      api.subscribeState("tabs.state", applyTabs),
      api.subscribeState("settings.state", setSettings),
      api.subscribeState("bookmarks.state", (d) => setBookmarks(d.bookmarks)),
      api.subscribeState("history.state", (d) => setHistory(d.history)),
      api.subscribeState("downloads.state", (d) => setDownloads(d.downloads)),
      api.subscribeState("adblock.state", setAdblock),
      api.subscribeState("find.state", setFindState),
      api.subscribeState("extensions.state", (d) => setExtensions(d.extensions)),
      api.subscribeState("chat.state", setChat),
      api.subscribeState("chat.userRequests", (d) => setUserRequests(d.requests)),
      api.subscribeState("window.state", setWindowState),
      api.subscribeState("ui.command", applyUiCommand),
      api.subscribeState("browsetime.state", setBrowseTime),
      api.subscribeState("smtc.state", setSmtcState),
      api.subscribeState("ytmusic.state", (d) => setYtMusicOpen(d.isOpen)),
      api.subscribeState("peek.state", setPeekState),
      api.subscribeState("vault.state", setVaultState),
    ];
    return () => unsubs.forEach((u) => u());
  }, []);

  // Theme & Accent synchronization
  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
    const hex = ACCENT_MAP[settings.accentPreset] || "#8b5cf6";
    document.documentElement.style.setProperty("--accent", hex);
  }, [settings.theme, settings.accentPreset]);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId],
  );

  // Sync omnibox text with active tab when unfocused (keep New Tab clean for placeholder)
  useEffect(() => {
    if (!omniboxFocused) {
      if (activeTab) {
        setOmniboxText(activeTab.url === "browzzer://newtab" ? "" : activeTab.url);
      } else {
        setOmniboxText("");
      }
    }
  }, [activeTab?.id, activeTab?.url, omniboxFocused]);

  // Live remote search suggestions debounced cleanly (paired with instant local tab/history matches)
  useEffect(() => {
    setSelectedSuggestIdx(-1);
    if (!omniboxFocused) {
      setRemoteSuggestions([]);
      return;
    }
    const q = omniboxText.trim();
    if (!q || q.startsWith("browzzer://")) {
      setRemoteSuggestions([]);
      return;
    }
    const timer = setTimeout(() => {
      void api
        .invoke("search:suggest", { query: q, engine: settings.searchEngine })
        .then((res) => {
          if (Array.isArray(res)) setRemoteSuggestions(res as string[]);
        });
    }, 160);
    return () => clearTimeout(timer);
  }, [omniboxText, omniboxFocused, settings.searchEngine]);

  const workspaceTabs = useMemo(
    () => tabs.filter((t) => t.workspaceId === activeWorkspaceId),
    [tabs, activeWorkspaceId],
  );

  const tabCountsByWorkspace = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const t of tabs) {
      counts[t.workspaceId] = (counts[t.workspaceId] ?? 0) + 1;
    }
    return counts;
  }, [tabs]);

  const combinedSuggestions = useMemo(
    () =>
      omniboxFocused
        ? buildCombinedSuggestions({
            query: omniboxText,
            tabs: workspaceTabs,
            activeTabId,
            history,
            bookmarks,
            remoteSuggestions,
            limit: 8,
          })
        : [],
    [omniboxFocused, omniboxText, workspaceTabs, activeTabId, history, bookmarks, remoteSuggestions],
  );

  const groupedTabs = useMemo(
    () =>
      groupedTabIds
        .map((id) => tabs.find((t) => t.id === id))
        .filter((t): t is TabSnapshot => Boolean(t)),
    [groupedTabIds, tabs],
  );
  const isGrouped = groupedTabs.length >= 2;

  const lastSentViewportKeyRef = useRef<string>("");
  const isInternalRoute = Boolean(activeTab?.url.startsWith("browzzer://"));
  const hasSuggestions = combinedSuggestions.length > 0;
  const hasActiveError = Boolean(activeTab?.errorInfo);

  // Sync exact WebContentsView bounds with layout without overlapping Chrome chrome
  useEffect(() => {
    let rafId = 0;
    // Reset cached key so bounds are always re-sent when this effect re-runs
    // (e.g. after setup modal closes, pendingWorkspaceSetup changes).
    lastSentViewportKeyRef.current = "";
    const toRect = (r: DOMRect) => ({
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
    });

    const pushBounds = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (isGrouped) {
          const panes = groupedTabs
            .map((_, idx) => paneViewportRefs.current[idx]?.getBoundingClientRect())
            .filter((r): r is DOMRect => Boolean(r))
            .map(toRect);
          if (panes.length === 0) return;
          const primary = panes[0];
          const secondary = panes[1] ?? null;
          const key = panes.map((r) => `${r.x},${r.y},${r.width},${r.height}`).join("|");
          if (key === lastSentViewportKeyRef.current) return;
          lastSentViewportKeyRef.current = key;
          void api.invoke("tabs:set-viewport", { primary, secondary, panes });
          return;
        }

        const pEl = primaryViewportRef.current;
        if (!pEl) return;
        const primary = toRect(pEl.getBoundingClientRect());
        const s = secondaryViewportRef.current?.getBoundingClientRect() ?? null;
        const secondary = s ? toRect(s) : null;
        const key = `${primary.x},${primary.y},${primary.width},${primary.height}|${secondary ? `${secondary.x},${secondary.y},${secondary.width},${secondary.height}` : "none"}`;
        if (key === lastSentViewportKeyRef.current) return;
        lastSentViewportKeyRef.current = key;
        void api.invoke("tabs:set-viewport", { primary, secondary, panes: [] });
      });
    };

    pushBounds();
    const obs = new ResizeObserver(pushBounds);
    if (viewportStageRef.current) obs.observe(viewportStageRef.current);
    if (primaryViewportRef.current) obs.observe(primaryViewportRef.current);
    if (secondaryViewportRef.current) obs.observe(secondaryViewportRef.current);
    paneViewportRefs.current.forEach((el) => {
      if (el) obs.observe(el);
    });
    window.addEventListener("resize", pushBounds);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      obs.disconnect();
      window.removeEventListener("resize", pushBounds);
    };
  }, [
    sidebarCompact,
    showAiSidebar,
    showSmtc,
    splitTabId,
    isGrouped,
    groupedTabIds,
    groupLayout,
    groupRatios.col,
    groupRatios.row,
    activeDrawer,
    findState.visible,
    hasSuggestions,
    activeTab?.effectiveMode,
    isInternalRoute,
    hasActiveError,
    settings.showBookmarksBar,
    windowState.isHtmlFullscreen,
    // Re-push bounds when setup modal closes — ResizeObserver won't fire
    // because viewport div size doesn't change, leaving new tab at 0x0.
    pendingWorkspaceSetup,
    vaultState.pendingSave?.id,
  ]);

  // Sync Link Peek WebContentsView bounds & Escape-to-close
  useEffect(() => {
    if (!peekState.isOpen) return;
    const syncPeek = () => {
      const el = peekViewportRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      void api.invoke("peek:set-bounds", {
        rect: {
          x: Math.round(r.left),
          y: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
        },
      });
    };
    const raf = requestAnimationFrame(syncPeek);
    const obs = new ResizeObserver(syncPeek);
    if (peekViewportRef.current) obs.observe(peekViewportRef.current);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        void api.invoke("peek:close", {});
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(raf);
      obs.disconnect();
      window.removeEventListener("keydown", onKey);
    };
  }, [peekState.isOpen]);

  const audibleTabs = useMemo(
    () =>
      tabs.filter(
        (t) => t.isAudible || t.isAudioMuted || (t.volume !== undefined && t.volume < 0.99),
      ),
    [tabs],
  );

  const activeOriginVaultEntries = useMemo(() => {
    if (!activeTab || activeTab.url.startsWith("browzzer://")) return [];
    try {
      const origin = new URL(activeTab.url).origin;
      return vaultState.entries.filter((e) => e.origin === origin);
    } catch {
      return [];
    }
  }, [activeTab?.url, vaultState.entries]);

  // Sidebar / Pane-header Drag-and-Drop to Group Tabs (up to 4 simultaneous tabs)
  const beginTabDrag = (tabId: string, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    setDragState({
      tabId,
      startX: e.clientX,
      startY: e.clientY,
      curX: e.clientX,
      curY: e.clientY,
      active: false,
      thumbnails: {},
      hoveredTargetId: null,
    });
  };

  useEffect(() => {
    if (!dragState) return;
    let previewRequested = dragState.active;

    const hitTestTarget = (clientX: number, clientY: number, tabId: string): string | null => {
      const stage = viewportStageRef.current;
      if (!stage) return null;
      const rect = stage.getBoundingClientRect();
      if (
        clientX < rect.left ||
        clientX > rect.right ||
        clientY < rect.top ||
        clientY > rect.bottom
      ) {
        return null;
      }
      const px = ((clientX - rect.left) / rect.width) * 100;
      const py = ((clientY - rect.top) / rect.height) * 100;
      const inGroup = groupedTabIds.includes(tabId);
      const targets = computeSnapTargets(groupedTabs.length, inGroup);
      const hit = targets.find(
        (t) =>
          px >= t.rectPct.left &&
          px <= t.rectPct.left + t.rectPct.width &&
          py >= t.rectPct.top &&
          py <= t.rectPct.top + t.rectPct.height,
      );
      return hit?.id ?? null;
    };

    const onMove = (ev: PointerEvent) => {
      const cur = dragStateRef.current;
      if (!cur) return;
      const dist = Math.hypot(ev.clientX - cur.startX, ev.clientY - cur.startY);
      if (!cur.active && dist < 14) return;

      if (!previewRequested) {
        previewRequested = true;
        void api.invoke("tabs:drag-preview-start", {}).then((res) => {
          const thumbs = (res as { thumbnails?: Record<string, string> })?.thumbnails ?? {};
          setDragState((prev) => (prev ? { ...prev, thumbnails: thumbs } : null));
        });
      }

      const hoveredTargetId = hitTestTarget(ev.clientX, ev.clientY, cur.tabId);
      setDragState((prev) =>
        prev
          ? { ...prev, active: true, curX: ev.clientX, curY: ev.clientY, hoveredTargetId }
          : null,
      );
    };

    const finishDrag = (commit: boolean) => {
      const cur = dragStateRef.current;
      setDragState(null);
      if (!cur?.active) return;
      void api.invoke("tabs:drag-preview-end", {});
      if (commit && cur.hoveredTargetId) {
        const inGroup = groupedTabIds.includes(cur.tabId);
        const targets = computeSnapTargets(groupedTabs.length, inGroup);
        const target = targets.find((t) => t.id === cur.hoveredTargetId);
        if (target) {
          void api.invoke("tabs:group-add", {
            tabId: cur.tabId,
            targetSlot: target.targetSlot,
            position: target.position,
          });
        }
      }
    };

    const onUp = () => finishDrag(true);
    const onCancel = () => finishDrag(false);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") finishDrag(false);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey);
    };
  }, [Boolean(dragState), groupedTabIds, groupedTabs.length]);

  const [resizeState, setResizeState] = useState<{
    axis: "col" | "row";
    col: number;
    row: number;
    thumbnails: Record<string, string>;
  } | null>(null);
  const resizeStateRef = useRef(resizeState);
  resizeStateRef.current = resizeState;

  const startPaneResize = (axis: "col" | "row", e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const stage = groupedStageRef.current ?? viewportStageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();

    const initialCol = groupRatios.col;
    const initialRow = groupRatios.row;
    setResizeState({ axis, col: initialCol, row: initialRow, thumbnails: {} });

    void api.invoke("tabs:drag-preview-start", {}).then((res) => {
      const thumbs = (res as { thumbnails?: Record<string, string> })?.thumbnails ?? {};
      setResizeState((prev) => (prev ? { ...prev, thumbnails: thumbs } : null));
    });

    const onMove = (ev: PointerEvent) => {
      const ratio =
        axis === "col"
          ? (ev.clientX - rect.left) / rect.width
          : (ev.clientY - rect.top) / rect.height;
      const clamped = Math.max(0.2, Math.min(0.8, ratio));
      setResizeState((prev) =>
        prev
          ? {
              ...prev,
              col: axis === "col" ? clamped : prev.col,
              row: axis === "row" ? clamped : prev.row,
            }
          : null,
      );
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      const finalState = resizeStateRef.current;
      setResizeState(null);
      if (finalState) {
        void api
          .invoke("tabs:group-resize", { col: finalState.col, row: finalState.row })
          .then(() => api.invoke("tabs:drag-preview-end", {}));
      } else {
        void api.invoke("tabs:drag-preview-end", {});
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const sidebarItems = useMemo(() => {
    const items: Array<
      | { kind: "group"; group: TabGroupRecord; members: TabSnapshot[] }
      | { kind: "tab"; tab: TabSnapshot }
    > = [];
    const seenGroups = new Set<string>();
    for (const t of workspaceTabs) {
      const grp = tabGroups.find((g) => g.tabIds.includes(t.id));
      if (grp) {
        if (seenGroups.has(grp.id)) continue;
        seenGroups.add(grp.id);
        const members = grp.tabIds
          .map((id) => tabs.find((x) => x.id === id))
          .filter((x): x is TabSnapshot => Boolean(x));
        if (members.length >= 2) {
          items.push({ kind: "group", group: grp, members });
        } else {
          items.push({ kind: "tab", tab: t });
        }
      } else {
        items.push({ kind: "tab", tab: t });
      }
    }
    return items;
  }, [workspaceTabs, tabGroups, tabs]);

  const isBookmarked = useMemo(
    () => Boolean(activeTab && bookmarks.some((b) => b.url === activeTab.url)),
    [activeTab, bookmarks],
  );

  const navigateActive = (raw: string) => {
    setOmniboxFocused(false);
    setRemoteSuggestions([]);
    setSelectedSuggestIdx(-1);
    if (activeTab) {
      void api.invoke("tabs:navigate", { tabId: activeTab.id, input: raw });
    } else {
      void api.invoke("tabs:create", { url: raw, focus: true });
    }
  };

  const handleSelectSuggestion = (item: SearchSuggestionItem) => {
    setOmniboxFocused(false);
    setRemoteSuggestions([]);
    setSelectedSuggestIdx(-1);
    if (item.kind === "tab" && item.tabId) {
      void api.invoke("tabs:focus", { tabId: item.tabId });
      return;
    }
    navigateActive(item.targetUrl || item.queryText);
  };

  return (
    <div className="app-shell">
      {showBootSplash && (
        <div className="boot-splash" aria-hidden="true">
          <div className="boot-splash-card">
            <BrowzzerEmblem size={42} />
            <span className="boot-splash-wordmark">Browzzer</span>
            <div className="boot-splash-bar" />
          </div>
        </div>
      )}

      {/* Custom Frameless Titlebar */}
      {!windowState.isHtmlFullscreen && (
      <header className="titlebar">
        <div className="titlebar-left">
          <div className="brand-pill">
            <BrowzzerEmblem size={18} />
            <span>Browzzer</span>
          </div>
          <span className="version-pill">v1.1</span>
        </div>
        <div className="titlebar-right">
          <button
            className={`pill-btn ${activeDrawer === "audio-mixer" ? "primary" : ""}`}
            title="Per-Tab Audio Mixer"
            onClick={() =>
              setActiveDrawer((d) => (d === "audio-mixer" ? null : "audio-mixer"))
            }
          >
            🔊{audibleTabs.length > 0 ? ` ${audibleTabs.length}` : ""}
          </button>
          <button
            className={`pill-btn ${activeDrawer === "vault" ? "primary" : ""}`}
            title="Workspace Password Vault"
            onClick={() => setActiveDrawer((d) => (d === "vault" ? null : "vault"))}
          >
            🔑{activeOriginVaultEntries.length > 0 ? ` ${activeOriginVaultEntries.length}` : ""}
          </button>
          <button
            className={`media-pill ${showSmtc ? "active" : ""} ${smtcState.status === "Playing" ? "playing" : ""}`}
            title={
              smtcState.title
                ? `Windows Media: ${smtcState.title} — ${smtcState.artist}`
                : "Windows Media Controller"
            }
            onClick={() => setShowSmtc((v) => !v)}
          >
            ⊞
            {smtcState.status === "Playing" && <span className="media-pulse-dot" />}
            <span className="media-pill-text">
              {smtcState.title ? smtcState.title : "Media"}
            </span>
          </button>
          <button
            className={`ytmusic-pill ${ytMusicOpen ? "active" : ""}`}
            title={ytMusicOpen ? "Close YouTube Music Panel" : "Open YouTube Music Panel"}
            onClick={() => void api.invoke("ytmusic:toggle", {})}
          >
            ▶ YT Music
          </button>
          <button
            className={`pill-btn ${showAiSidebar ? "primary" : ""}`}
            onClick={() => setShowAiSidebar((v) => !v)}
          >
            <IconBot size={13} />
            AI Companion
          </button>
          <div className="window-controls">
            <button
              className="win-btn"
              title="Minimize"
              onClick={() => void api.invoke("window:minimize", {})}
            >
              <IconWinMinimize />
            </button>
            <button
              className="win-btn"
              title="Maximize / Restore"
              onClick={() => void api.invoke("window:maximize-toggle", {})}
            >
              <IconWinMaximize />
            </button>
            <button
              className="win-btn close"
              title="Close"
              onClick={() => void api.invoke("window:close", {})}
            >
              <IconClose size={12} />
            </button>
          </div>
        </div>
      </header>
      )}

      <div className="workspace-body">
        {/* Left Vertical Workspaces & Tabs Rail (compact icon rail matches minimal bar; toggle expands full workspaces/tabs) */}
        {!windowState.isHtmlFullscreen && (
        <nav className={`left-rail ${sidebarCompact ? "compact" : ""}`}>
          {sidebarCompact ? (
            <>
              {favorites.length > 0 && (
                <div className="rail-favorites-strip" title="Workspace Favorites">
                  {favorites.slice(0, 6).map((fav) => {
                    const isFavActive =
                      Boolean(fav.pinnedTabId && fav.pinnedTabId === activeTabId) ||
                      activeTab?.url === fav.url;
                    return (
                      <button
                        key={fav.id}
                        className={`rail-fav-btn ${isFavActive ? "active" : ""}`}
                        title={`${fav.title} (Favorite)`}
                        onClick={() => void api.invoke("favorites:open", { favoriteId: fav.id })}
                      >
                        <SiteLogo faviconUrl={fav.faviconUrl} pageUrl={fav.url} size={15} />
                      </button>
                    );
                  })}
                  <div className="rail-divider" />
                </div>
              )}
              <div className="rail-tabs">
                {sidebarItems.map((item) => {
                  if (item.kind === "group") {
                    const { group, members } = item;
                    const isActiveGroup = group.id === activeGroupId;
                    const titleSummary = members.map((m) => m.title || m.url).join(" + ");
                    return (
                      <div
                        key={group.id}
                        className={`rail-tab-wrap group-bundle ${isActiveGroup ? "active" : ""}`}
                        title={`Grouped (${members.length} tabs): ${titleSummary}`}
                        onClick={() => void api.invoke("tabs:group-focus", { groupId: group.id })}
                        onMouseDown={(e) => {
                          if (e.button === 1) {
                            e.preventDefault();
                            void api.invoke("tabs:group-close", { groupId: group.id });
                          }
                        }}
                      >
                        <div className="rail-tab-circle group-cluster">
                          {members.slice(0, 4).map((m) => (
                            <SiteLogo key={m.id} faviconUrl={m.faviconUrl} pageUrl={m.url} size={9} />
                          ))}
                        </div>
                        <span className="rail-group-count">{members.length}</span>
                        <button
                          className="rail-tab-close"
                          title={`Close all ${members.length} grouped tabs`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void api.invoke("tabs:group-close", { groupId: group.id });
                          }}
                        >
                          <IconClose size={9} />
                        </button>
                      </div>
                    );
                  }

                  const t = item.tab;
                  const isActive = t.id === activeTabId && !activeGroupId;
                  const isAgent = t.effectiveMode === "agent";
                  const audioLabel = t.isAudioMuted
                    ? " (Muted)"
                    : t.isAudible
                      ? " (Playing Audio)"
                      : "";
                  return (
                    <div
                      key={t.id}
                      className={`rail-tab-wrap ${isActive ? "active" : ""} ${isAgent ? "agent" : ""} ${t.isHibernated ? "hibernated" : ""}`}
                      title={`${t.title || t.url}${t.isHibernated ? " (Sleeping - click to wake)" : ""}${audioLabel} (Drag to group)`}
                      onPointerDown={(e) => beginTabDrag(t.id, e)}
                      onClick={() => void api.invoke("tabs:focus", { tabId: t.id })}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setTabContextMenu({ x: e.clientX, y: e.clientY, tabId: t.id });
                      }}
                      onMouseDown={(e) => {
                        if (e.button === 1) {
                          e.preventDefault();
                          void api.invoke("tabs:close", { tabId: t.id });
                        }
                      }}
                    >
                      <div className="rail-tab-circle">
                        {t.isLoading ? (
                          <span className="tab-spinner" aria-label="Loading" />
                        ) : (
                          <SiteLogo faviconUrl={t.faviconUrl} pageUrl={t.url} size={17} />
                        )}
                        {t.isHibernated && <span className="hibernate-badge" title="Sleeping (RAM saved)">☾</span>}
                      </div>
                      {(t.isAudible || t.isAudioMuted) && (
                        <button
                          className={`rail-tab-audio ${t.isAudioMuted ? "muted" : ""}`}
                          title={t.isAudioMuted ? "Unmute Tab (Ctrl+M)" : "Mute Tab (Ctrl+M)"}
                          onClick={(e) => {
                            e.stopPropagation();
                            void api.invoke("tabs:toggle-mute", { tabId: t.id });
                          }}
                        >
                          <IconVolume size={9} muted={t.isAudioMuted} />
                        </button>
                      )}
                      <button
                        className="rail-tab-close"
                        title="Close Tab"
                        onClick={(e) => {
                          e.stopPropagation();
                          void api.invoke("tabs:close", { tabId: t.id });
                        }}
                      >
                        <IconClose size={9} />
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="rail-divider" />

              <button
                className="rail-newtab-btn"
                title="New Tab (Ctrl+T)"
                onClick={() =>
                  void api.invoke("tabs:create", {
                    url: "browzzer://newtab",
                    workspaceId: activeWorkspaceId,
                    focus: true,
                  })
                }
              >
                <IconPlus size={15} />
              </button>

              <div className="rail-drag-spacer" />

              <button
                className={`rail-util-btn ${smtcState.status === "Playing" ? "active" : ""}`}
                title="Windows Media Controller"
                style={{ color: smtcState.status === "Playing" ? "#0a84ff" : undefined }}
                onClick={() => setShowSmtc((v) => !v)}
              >
                ⊞
              </button>

              <button
                className={`rail-util-btn ${ytMusicOpen ? "active" : ""}`}
                title="YouTube Music Panel"
                style={{ color: ytMusicOpen ? "#ff4444" : undefined }}
                onClick={() => void api.invoke("ytmusic:toggle", {})}
              >
                ▶
              </button>

              <button
                className="rail-util-btn"
                title="Downloads"
                onClick={() => navigateActive("browzzer://downloads")}
              >
                <IconDownload size={16} />
              </button>
            </>
          ) : (
            <>
              <div className="section-label">
                <span>Workspaces</span>
                <button
                  className="icon-btn"
                  style={{ width: 20, height: 20 }}
                  title="New Workspace"
                  onClick={() =>
                    setActiveDrawer((d) => (d === "new-workspace" ? null : "new-workspace"))
                  }
                >
                  <IconPlus size={12} />
                </button>
              </div>
              <div className="workspace-list">
                {workspaces.map((ws) => (
                  <div
                    key={ws.id}
                    className={`ws-item-wrap ${ws.id === activeWorkspaceId ? "active" : ""}`}
                  >
                    <button
                      className={`ws-item ${ws.id === activeWorkspaceId ? "active" : ""}`}
                      onClick={() => void api.invoke("workspaces:select", { workspaceId: ws.id })}
                      title={`${ws.name}${ws.isolatedSession !== false ? " • Isolated session container" : ""}`}
                    >
                      <WorkspaceBadge name={ws.name} color={ws.accentHex} />
                      <span style={{ fontSize: 12.5, fontWeight: ws.id === activeWorkspaceId ? 600 : 500, flex: 1, textAlign: "left" }}>
                        {ws.name}
                      </span>
                      {ws.isolatedSession !== false && (
                        <span className="ws-isolated-pill" title="Isolated cookie & login session">⬡</span>
                      )}
                      {ws.id === "ws-general" && (
                        <span className="ws-default-pill" title="Default workspace — cannot be deleted">⌂</span>
                      )}
                    </button>
                    {ws.isolatedSession !== false && ws.id === activeWorkspaceId && (
                      <button
                        className="ws-clear-btn"
                        title="Clear cookies & data for this workspace"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (confirm(`Clear all cookies and session data for workspace "${ws.name}"?`)) {
                            void api.invoke("workspaces:clear-data", { workspaceId: ws.id });
                          }
                        }}
                      >
                        Clear
                      </button>
                    )}
                    {workspaces.length > 1 && ws.id !== "ws-general" && (
                      <button
                        className="ws-delete-btn"
                        title={`Delete workspace "${ws.name}"`}
                        onClick={(e) => {
                          e.stopPropagation();
                          const tabCount = tabCountsByWorkspace[ws.id] ?? 0;
                          const msg = tabCount > 0
                            ? `Delete workspace "${ws.name}"? This will close its ${tabCount} open tab${tabCount !== 1 ? "s" : ""} and clear all session data.`
                            : `Delete workspace "${ws.name}"? Its session data will be cleared.`;
                          if (confirm(msg)) {
                            void api.invoke("workspaces:delete", { workspaceId: ws.id });
                          }
                        }}
                      >
                        ✕
                      </button>
                    )}
                  </div>
                ))}
              </div>
              <div className="ws-favorites-section">
                <div className="section-label" style={{ marginTop: 4 }}>
                  <span>Favorites</span>
                  {activeTab && !activeTab.url.startsWith("browzzer://") && (
                    <button
                      className="icon-btn"
                      style={{ width: 20, height: 20 }}
                      title="Pin active tab to Workspace Favorites"
                      onClick={() => void api.invoke("favorites:pin-tab", { tabId: activeTab.id })}
                    >
                      <IconPlus size={12} />
                    </button>
                  )}
                </div>
                {favorites.length > 0 ? (
                  <div className="ws-favorites-grid">
                    {favorites.map((fav) => {
                      const isFavActive =
                        Boolean(fav.pinnedTabId && fav.pinnedTabId === activeTabId) ||
                        activeTab?.url === fav.url;
                      return (
                        <div
                          key={fav.id}
                          className={`ws-fav-tile ${isFavActive ? "active" : ""}`}
                          title={`${fav.title}\n${fav.url}`}
                          onClick={() => void api.invoke("favorites:open", { favoriteId: fav.id })}
                        >
                          <SiteLogo faviconUrl={fav.faviconUrl} pageUrl={fav.url} size={18} />
                          <span className="ws-fav-title">{fav.title}</span>
                          <button
                            className="ws-fav-remove"
                            title="Unpin from Favorites"
                            onClick={(e) => {
                              e.stopPropagation();
                              void api.invoke("favorites:remove", { favoriteId: fav.id });
                            }}
                          >
                            ✕
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="ws-fav-empty">
                    Pin any site with + or right-click a tab
                  </div>
                )}
              </div>
              <div className="section-label" style={{ marginTop: 4 }}>
                <span>Tabs ({workspaceTabs.length})</span>
              </div>

              <div className="tab-list">
                {sidebarItems.map((item) => {
                  if (item.kind === "group") {
                    const { group, members } = item;
                    const isActiveGroup = group.id === activeGroupId;
                    const titleSummary = members.map((m) => m.title || m.url).join(" + ");
                    return (
                      <div
                        key={group.id}
                        className={`tab-item group-bundle ${isActiveGroup ? "active" : ""}`}
                        title={`Grouped (${members.length} tabs): ${titleSummary}`}
                        onClick={() => void api.invoke("tabs:group-focus", { groupId: group.id })}
                        onMouseDown={(e) => {
                          if (e.button === 1) {
                            e.preventDefault();
                            void api.invoke("tabs:group-close", { groupId: group.id });
                          }
                        }}
                      >
                        <div className="tab-group-cluster">
                          {members.slice(0, 4).map((m) => (
                            <SiteLogo key={m.id} faviconUrl={m.faviconUrl} pageUrl={m.url} size={8} />
                          ))}
                        </div>
                        <span className="tab-title">{titleSummary}</span>
                        <span className="tab-badge">{members.length}P</span>
                        <button
                          className="tab-close"
                          title={`Close all ${members.length} grouped tabs`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void api.invoke("tabs:group-close", { groupId: group.id });
                          }}
                        >
                          <IconClose size={11} />
                        </button>
                      </div>
                    );
                  }

                  const t = item.tab;
                  const isAgent = t.effectiveMode === "agent";
                  const isTakeover = t.effectiveMode === "takeover";
                  return (
                    <div
                      key={t.id}
                      className={`tab-item ${t.id === activeTabId && !activeGroupId ? "active" : ""} ${
                        isAgent ? "agent-owned" : ""
                      } ${t.isHibernated ? "hibernated" : ""}`}
                      title={t.isHibernated ? `${t.title || t.url} (Sleeping - click to wake)` : t.title || t.url}
                      onPointerDown={(e) => beginTabDrag(t.id, e)}
                      onClick={() => void api.invoke("tabs:focus", { tabId: t.id })}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setTabContextMenu({ x: e.clientX, y: e.clientY, tabId: t.id });
                      }}
                      onMouseDown={(e) => {
                        if (e.button === 1) {
                          e.preventDefault();
                          void api.invoke("tabs:close", { tabId: t.id });
                        }
                      }}
                    >
                      {t.isLoading ? (
                        <span className="tab-spinner" aria-label="Loading" />
                      ) : (
                        <SiteLogo faviconUrl={t.faviconUrl} pageUrl={t.url} size={15} />
                      )}
                      <span className="tab-title">{t.title || t.url}</span>
                      {t.isHibernated && (
                        <span className="tab-badge hibernate" title="Sleeping (RAM saved)">☾</span>
                      )}
                      {(t.isAudible || t.isAudioMuted) && (
                        <button
                          className={`tab-audio-btn ${t.isAudioMuted ? "muted" : ""}`}
                          title={t.isAudioMuted ? "Unmute Tab (Ctrl+M)" : "Mute Tab (Ctrl+M)"}
                          onClick={(e) => {
                            e.stopPropagation();
                            void api.invoke("tabs:toggle-mute", { tabId: t.id });
                          }}
                        >
                          <IconVolume size={13} muted={t.isAudioMuted} />
                        </button>
                      )}
                      {(isAgent || isTakeover) && (
                        <span className="tab-badge">{isAgent ? "AI" : "YOU"}</span>
                      )}
                      <button
                        className="tab-close"
                        title="Close Tab"
                        onClick={(e) => {
                          e.stopPropagation();
                          void api.invoke("tabs:close", { tabId: t.id });
                        }}
                      >
                        <IconClose size={11} />
                      </button>
                    </div>
                  );
                })}

                <button
                  className="ws-item"
                  onClick={() =>
                    void api.invoke("tabs:create", {
                      url: "browzzer://newtab",
                      workspaceId: activeWorkspaceId,
                      focus: true,
                    })
                  }
                >
                  <IconPlus size={14} />
                  <span>New Tab</span>
                </button>
              </div>

              <div className="rail-footer">
                <button
                  className="icon-btn"
                  title="History"
                  onClick={() => navigateActive("browzzer://history")}
                >
                  <IconHistory size={15} />
                </button>
                <button
                  className="icon-btn"
                  title="Bookmarks"
                  onClick={() => navigateActive("browzzer://bookmarks")}
                >
                  <IconStar size={15} />
                </button>
                <button
                  className="icon-btn"
                  title="Downloads"
                  onClick={() => navigateActive("browzzer://downloads")}
                >
                  <IconDownload size={15} />
                </button>
                <button
                  className="icon-btn"
                  title="Browse Time & Stats"
                  onClick={() => navigateActive("browzzer://browsetime")}
                >
                  <IconClock size={15} />
                </button>
                <button
                  className="icon-btn"
                  title="Windows Media Controller"
                  style={{ color: smtcState.status === "Playing" ? "#0a84ff" : undefined }}
                  onClick={() => setShowSmtc((v) => !v)}
                >
                  <span style={{ fontSize: 14 }}>⊞</span>
                </button>
                <button
                  className="icon-btn"
                  title="YouTube Music Panel"
                  style={{ color: ytMusicOpen ? "#ff4444" : undefined }}
                  onClick={() => void api.invoke("ytmusic:toggle", {})}
                >
                  <span style={{ fontSize: 13 }}>▶</span>
                </button>
                <button
                  className="icon-btn"
                  title="Settings"
                  onClick={() => navigateActive("browzzer://settings")}
                >
                  <IconSettings size={15} />
                </button>
              </div>
            </>
          )}
        </nav>
        )}

        {/* Center Browser Column */}
        <main className="center-column">
          {!windowState.isHtmlFullscreen && (
          <div className="nav-toolbar">
            <button
              className="icon-btn"
              title="Toggle Workspaces & Expanded Sidebar"
              onClick={() => setSidebarCompact((v) => !v)}
            >
              <IconSidebar />
            </button>
            <button
              className="icon-btn"
              disabled={!activeTab?.canGoBack}
              onClick={() => activeTab && void api.invoke("tabs:back", { tabId: activeTab.id })}
            >
              <IconBack />
            </button>
            <button
              className="icon-btn"
              disabled={!activeTab?.canGoForward}
              onClick={() => activeTab && void api.invoke("tabs:forward", { tabId: activeTab.id })}
            >
              <IconForward />
            </button>
            <button
              className="icon-btn"
              onClick={() => activeTab && void api.invoke("tabs:reload", { tabId: activeTab.id })}
            >
              <IconReload />
            </button>
            <button className="icon-btn" onClick={() => navigateActive("browzzer://newtab")}>
              <IconHome />
            </button>

            <form
              className="omnibox-wrap"
              onSubmit={(e) => {
                e.preventDefault();
                if (selectedSuggestIdx >= 0 && combinedSuggestions[selectedSuggestIdx]) {
                  handleSelectSuggestion(combinedSuggestions[selectedSuggestIdx]);
                } else {
                  navigateActive(omniboxText);
                }
              }}
            >
              {activeTab?.url.startsWith("https://") ? (
                <IconLock />
              ) : (
                <IconSearch size={13} />
              )}
              <input
                ref={omniboxInputRef}
                className="omnibox-input"
                value={omniboxText}
                onFocus={(e) => {
                  setOmniboxFocused(true);
                  e.target.select();
                }}
                onBlur={() => {
                  setTimeout(() => setOmniboxFocused(false), 160);
                }}
                onChange={(e) => setOmniboxText(e.target.value)}
                onKeyDown={(e) => {
                  if (combinedSuggestions.length === 0) return;
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setSelectedSuggestIdx((i) => (i + 1) % combinedSuggestions.length);
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setSelectedSuggestIdx((i) =>
                      i <= 0 ? combinedSuggestions.length - 1 : i - 1,
                    );
                  } else if (e.key === "Escape") {
                    setOmniboxFocused(false);
                    setSelectedSuggestIdx(-1);
                  }
                }}
                placeholder="Search or enter URL…"
              />
              {activeTab && !activeTab.url.startsWith("browzzer://") && (
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 24, height: 24 }}
                  title="Bookmark Page"
                  onClick={() =>
                    void api.invoke("bookmarks:toggle", {
                      url: activeTab.url,
                      title: activeTab.title,
                    })
                  }
                >
                  <IconStar size={14} filled={isBookmarked} />
                </button>
              )}
            </form>

            <button
              className={`icon-btn ${activeDrawer === "downloads" ? "active" : ""}`}
              title="Downloads"
              onClick={() =>
                setActiveDrawer((d) => (d === "downloads" ? null : "downloads"))
              }
            >
              <IconDownload />
            </button>
            <button
              className={`icon-btn ${adblock.enabled && !adblock.isActiveTabExcepted ? "active" : ""}`}
              title={`Browzzer Shield (${adblock.blockedOnActiveTab} blocked on tab)`}
              onClick={() =>
                setActiveDrawer((d) => (d === "shield" ? null : "shield"))
              }
            >
              <IconShield />
            </button>
            {activeTab && !activeTab.url.startsWith("browzzer://") && (
              <>
                <button
                  className="pill-btn"
                  title="Per-site isolated zoom (Ctrl +/-/0)"
                  onClick={() =>
                    void api.invoke("tabs:zoom", {
                      tabId: activeTab.id,
                      action: activeTab.zoomFactor >= 1.5 ? "reset" : "in",
                    })
                  }
                >
                  {Math.round((activeTab.zoomFactor || 1) * 100)}%
                </button>
                <button
                  className={`pill-btn ${activeDrawer === "reader" ? "primary" : ""}`}
                  title="Extract Clean Reader Markdown"
                  onClick={async () => {
                    if (activeDrawer === "reader") {
                      setActiveDrawer(null);
                      return;
                    }
                    const res = (await api.invoke("tabs:read-markdown", {
                      tabId: activeTab.id,
                    })) as { markdown?: string };
                    setReaderMarkdown(res?.markdown || "No readable article detected.");
                    setActiveDrawer("reader");
                  }}
                >
                  Reader
                </button>
              </>
            )}
            <button
              className={`icon-btn ${splitTabId ? "active" : ""}`}
              title="Split View"
              onClick={() => void api.invoke("tabs:toggle-split", {})}
            >
              <IconSplit />
            </button>
            <button
              className="icon-btn"
              title="Open Chromium DevTools"
              onClick={() =>
                activeTab && void api.invoke("tabs:open-devtools", { tabId: activeTab.id })
              }
            >
              <IconTerminal />
            </button>
          </div>
          )}

          {!windowState.isHtmlFullscreen && settings.showBookmarksBar && (
            <div className="bookmarks-bar">
              {bookmarks.length === 0 ? (
                <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                  Press Ctrl+D or click ★ in the address bar to pin bookmarks here.
                </span>
              ) : (
                bookmarks.slice(0, 24).map((b) => (
                  <button
                    key={b.id}
                    className="bookmark-chip"
                    title={`${b.title}\n${b.url}`}
                    onClick={() => navigateActive(b.url)}
                    onMouseDown={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        void api.invoke("tabs:create", {
                          url: b.url,
                          workspaceId: activeWorkspaceId,
                          focus: false,
                        });
                      }
                    }}
                  >
                    <SiteLogo pageUrl={b.url} size={13} />
                    <span>{b.title || b.url}</span>
                  </button>
                ))
              )}
            </div>
          )}

          {/* Non-overlapping Chrome Drawers (automatically resize WebContentsView cleanly) */}
          {!windowState.isHtmlFullscreen && combinedSuggestions.length > 0 && omniboxFocused && (
            <div className="drawer-band">
              <SuggestionList
                items={combinedSuggestions}
                selectedIndex={selectedSuggestIdx}
                onSelect={handleSelectSuggestion}
              />
            </div>
          )}

          {showSmtc && (
            <SmtcController
              smtcState={smtcState}
              onClose={() => setShowSmtc(false)}
            />
          )}

          {activeDrawer === "new-workspace" && (
            <div className="drawer-band">
              <form
                className="row-between"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!newWsName.trim()) return;
                  void api.invoke("workspaces:create", {
                    name: newWsName.trim(),
                    accentHex: "#3b82f6",
                  });
                  setNewWsName("");
                  setActiveDrawer(null);
                }}
              >
                <input
                  className="field-input"
                  placeholder="Workspace name…"
                  value={newWsName}
                  onChange={(e) => setNewWsName(e.target.value)}
                />
                <button type="submit" className="pill-btn primary">
                  Create
                </button>
              </form>
            </div>
          )}

          {findState.visible && activeTab && (
            <div className="drawer-band">
              <div className="row-between">
                <input
                  ref={findInputRef}
                  className="field-input"
                  style={{ maxWidth: 320 }}
                  placeholder="Find in page (Enter for next)…"
                  value={findState.query}
                  onChange={(e) =>
                    void api.invoke("tabs:find", {
                      tabId: activeTab.id,
                      query: e.target.value,
                      forward: true,
                      findNext: false,
                    })
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      void api.invoke("tabs:find", {
                        tabId: activeTab.id,
                        query: findState.query,
                        forward: !e.shiftKey,
                        findNext: true,
                      });
                    } else if (e.key === "Escape") {
                      void api.invoke("tabs:find-stop", { tabId: activeTab.id, visible: false });
                    }
                  }}
                  autoFocus
                />
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                    {findState.activeMatch} / {findState.totalMatches}
                  </span>
                  <button
                    className="pill-btn"
                    onClick={() =>
                      void api.invoke("tabs:find", {
                        tabId: activeTab.id,
                        query: findState.query,
                        forward: false,
                        findNext: true,
                      })
                    }
                  >
                    Prev
                  </button>
                  <button
                    className="pill-btn"
                    onClick={() =>
                      void api.invoke("tabs:find", {
                        tabId: activeTab.id,
                        query: findState.query,
                        forward: true,
                        findNext: true,
                      })
                    }
                  >
                    Next
                  </button>
                  <button
                    className="pill-btn"
                    onClick={() =>
                      void api.invoke("tabs:find-stop", { tabId: activeTab.id, visible: false })
                    }
                  >
                    Close
                  </button>
                </div>
              </div>
            </div>
          )}

          {activeDrawer === "shield" && (
            <div className="drawer-band">
              <div className="row-between">
                <div>
                  <strong>
                    Browzzer Shield ({adblock.statusKind})
                  </strong>
                  <div style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                    Tab blocked: {adblock.blockedOnActiveTab} • Total: {adblock.blockedTotal} • Rules: {adblock.ruleCount} ({adblock.cosmeticRulesCount} cosmetic, {adblock.scriptletsCount} scriptlets)
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {activeTab && !activeTab.url.startsWith("browzzer://") && (
                    <button
                      className={`pill-btn ${adblock.isActiveTabExcepted ? "warn" : ""}`}
                      onClick={() =>
                        void api.invoke("adblock:toggle-site", { url: activeTab.url })
                      }
                    >
                      {adblock.isActiveTabExcepted ? "Shield Paused on Site" : "Pause on This Site"}
                    </button>
                  )}
                  <button
                    className="pill-btn"
                    onClick={async () => {
                      const res = (await api.invoke("adblock:update-lists", {})) as {
                        message?: string;
                      };
                      setShieldSyncNote(res?.message || "Filter lists checked.");
                    }}
                  >
                    Update Filters
                  </button>
                  <button
                    className={`pill-btn ${adblock.enabled ? "primary" : ""}`}
                    onClick={() => void api.invoke("adblock:toggle", {})}
                  >
                    {adblock.enabled ? "Global Shield On" : "Global Shield Off"}
                  </button>
                </div>
              </div>
              {adblock.blockedHostsOnActiveTab.length > 0 && (
                <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  Blocked trackers on tab: {adblock.blockedHostsOnActiveTab.slice(0, 8).join(", ")}
                </div>
              )}
              {adblock.detectedAdblockExtensions.length > 0 && (
                <div style={{ fontSize: 11, color: "var(--warn)" }}>
                  Adblocker extension handoff detected:{" "}
                  {adblock.detectedAdblockExtensions.map((e) => e.name).join(", ")}. You can manage or remove conflicts on{" "}
                  <button
                    className="pill-btn"
                    onClick={() => {
                      setActiveDrawer(null);
                      navigateActive("browzzer://extensions");
                    }}
                  >
                    browzzer://extensions
                  </button>
                </div>
              )}
              {shieldSyncNote && (
                <div style={{ fontSize: 11, color: "var(--accent)" }}>{shieldSyncNote}</div>
              )}
              {activeTab && !activeTab.url.startsWith("browzzer://") && (
                <div className="row-between" style={{ fontSize: 11.5, paddingTop: 4 }}>
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <span>Zoom: {Math.round((activeTab.zoomFactor || 1) * 100)}%</span>
                    <button
                      className="pill-btn"
                      onClick={() => void api.invoke("tabs:zoom", { tabId: activeTab.id, action: "out" })}
                    >
                      -
                    </button>
                    <button
                      className="pill-btn"
                      onClick={() => void api.invoke("tabs:zoom", { tabId: activeTab.id, action: "reset" })}
                    >
                      100%
                    </button>
                    <button
                      className="pill-btn"
                      onClick={() => void api.invoke("tabs:zoom", { tabId: activeTab.id, action: "in" })}
                    >
                      +
                    </button>
                  </div>
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <button
                      className="pill-btn"
                      onClick={async () => {
                        const r = (await api.invoke("tabs:copy-highlight-link", {
                          tabId: activeTab.id,
                        })) as { url?: string };
                        setCopiedHighlightNote(r?.url ? "Highlight link copied!" : "");
                      }}
                    >
                      Copy Link to Selection
                    </button>
                    {copiedHighlightNote && (
                      <span style={{ color: "var(--ok)" }}>{copiedHighlightNote}</span>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {activeDrawer === "reader" && readerMarkdown !== null && (
            <div className="drawer-band" style={{ maxHeight: 260, overflowY: "auto" }}>
              <div className="row-between">
                <strong>Clean Markdown Reader ({activeTab?.title})</strong>
                <button className="pill-btn" onClick={() => setActiveDrawer(null)}>
                  Close Reader
                </button>
              </div>
              <pre
                style={{
                  whiteSpace: "pre-wrap",
                  fontSize: 12,
                  lineHeight: 1.5,
                  color: "var(--text-secondary)",
                  userSelect: "text",
                }}
              >
                {readerMarkdown}
              </pre>
            </div>
          )}

          {activeDrawer === "audio-mixer" && (
            <div className="drawer-band audio-mixer-drawer">
              <div className="row-between">
                <strong>Per-Tab Audio Mixer</strong>
                <div style={{ display: "flex", gap: 6 }}>
                  {audibleTabs.length > 0 && (
                    <button
                      className="pill-btn"
                      onClick={() => {
                        for (const t of audibleTabs) {
                          if (!t.isAudioMuted) {
                            void api.invoke("tabs:toggle-mute", { tabId: t.id });
                          }
                        }
                      }}
                    >
                      Mute All
                    </button>
                  )}
                  <button className="pill-btn" onClick={() => setActiveDrawer(null)}>
                    Close
                  </button>
                </div>
              </div>
              {audibleTabs.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  No tabs are currently playing audio.
                </div>
              ) : (
                <div className="audio-mixer-list">
                  {audibleTabs.map((t) => {
                    const volPct = Math.round((t.volume ?? 1) * 100);
                    const wsName = workspaces.find((w) => w.id === t.workspaceId)?.name ?? "Tab";
                    return (
                      <div key={t.id} className="audio-mixer-row">
                        <button
                          className="audio-mixer-tab-btn"
                          title="Jump to tab"
                          onClick={() => void api.invoke("tabs:focus", { tabId: t.id })}
                        >
                          <SiteLogo faviconUrl={t.faviconUrl} pageUrl={t.url} size={14} />
                          <span className="audio-mixer-title">{t.title || t.url}</span>
                          <span className="audio-mixer-ws">{wsName}</span>
                        </button>
                        <input
                          type="range"
                          min={0}
                          max={100}
                          value={t.isAudioMuted ? 0 : volPct}
                          className="audio-mixer-slider"
                          onChange={(e) =>
                            void api.invoke("tabs:set-volume", {
                              tabId: t.id,
                              volume: Number(e.target.value) / 100,
                            })
                          }
                        />
                        <span className="audio-mixer-pct">
                          {t.isAudioMuted ? "Muted" : `${volPct}%`}
                        </span>
                        <button
                          className="pill-btn"
                          onClick={() => void api.invoke("tabs:toggle-mute", { tabId: t.id })}
                        >
                          {t.isAudioMuted ? "Unmute" : "Mute"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {activeDrawer === "vault" && (
            <div className="drawer-band vault-drawer">
              <div className="row-between">
                <strong>
                  Workspace Password Vault ({vaultState.entries.length})
                </strong>
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    className="pill-btn primary"
                    onClick={() => {
                      setActiveDrawer(null);
                      navigateActive("browzzer://passwords");
                    }}
                  >
                    Manage Passwords
                  </button>
                  <button className="pill-btn" onClick={() => setActiveDrawer(null)}>
                    Close
                  </button>
                </div>
              </div>
              {activeOriginVaultEntries.length > 0 ? (
                <div className="vault-quick-list">
                  {activeOriginVaultEntries.map((entry) => (
                    <div key={entry.id} className="vault-quick-row">
                      <span className="vault-quick-user">
                        <strong>{entry.username}</strong>
                        <span className="vault-quick-origin">{entry.origin}</span>
                      </span>
                      <div style={{ display: "flex", gap: 6 }}>
                        <button
                          className="pill-btn primary"
                          onClick={() => {
                            void api.invoke("vault:fill-active", { entryId: entry.id });
                            setActiveDrawer(null);
                          }}
                        >
                          Fill Login
                        </button>
                        <button
                          className="pill-btn"
                          onClick={() =>
                            void api.invoke("vault:copy-password", { entryId: entry.id })
                          }
                        >
                          Copy Password
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  No saved logins for this site in the active workspace. Log in on any site to save credentials locally (OS-encrypted).
                </div>
              )}
            </div>
          )}

          {vaultState.pendingSave && (
            <div className="vault-save-banner">
              <span>
                🔑 Save password for <strong>{vaultState.pendingSave.username}</strong> on{" "}
                <strong>{vaultState.pendingSave.origin}</strong>?
              </span>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  className="pill-btn primary"
                  onClick={() =>
                    void api.invoke("vault:save-pending", {
                      promptId: vaultState.pendingSave!.id,
                    })
                  }
                >
                  Save
                </button>
                <button
                  className="pill-btn"
                  onClick={() =>
                    void api.invoke("vault:dismiss-pending", {
                      promptId: vaultState.pendingSave!.id,
                    })
                  }
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {activeDrawer === "downloads" && (
            <div className="drawer-band">
              <div className="row-between">
                <strong>Recent Downloads ({downloads.length})</strong>
                <button
                  className="pill-btn"
                  onClick={() => {
                    setActiveDrawer(null);
                    navigateActive("browzzer://downloads");
                  }}
                >
                  Open Downloads Page
                </button>
              </div>
              {downloads.slice(0, 3).map((d) => (
                <div key={d.id} className="row-between" style={{ fontSize: 12 }}>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {d.filename}
                  </span>
                  <div style={{ display: "flex", gap: 6, alignItems: "center", flexShrink: 0 }}>
                    <span style={{ color: "var(--text-muted)" }}>{d.state}</span>
                    {d.state === "progressing" && (
                      <button
                        className="pill-btn"
                        onClick={() => void api.invoke("downloads:cancel", { id: d.id })}
                      >
                        Cancel
                      </button>
                    )}
                    {d.state === "completed" && d.savePath && (
                      <button
                        className="pill-btn"
                        onClick={() =>
                          void api.invoke("downloads:open-file", { savePath: d.savePath })
                        }
                      >
                        Open
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Agent Takeover / Telemetry HUD */}
          {activeTab && activeTab.effectiveMode !== "human" && (
            <div className={`control-hud ${activeTab.effectiveMode}`}>
              <div className="hud-left">
                <span className={`pulse-dot ${activeTab.effectiveMode}`} />
                <strong>
                  {activeTab.effectiveMode === "agent"
                    ? "Browzzer AI is controlling this tab"
                    : "Human Takeover Active — AI automation paused"}
                </strong>
                <span style={{ color: "var(--text-muted)", fontSize: 11 }}>
                  Render: {activeTab.targetFps}fps
                  {activeTab.agentCursor?.visible
                    ? ` • Cursor (${activeTab.agentCursor.x}, ${activeTab.agentCursor.y}) [${activeTab.agentCursor.label}]`
                    : ""}
                </span>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                {activeTab.effectiveMode === "agent" ? (
                  <button
                    className="pill-btn warn"
                    onClick={() => void api.invoke("tabs:take-over", { tabId: activeTab.id })}
                  >
                    Take Over
                  </button>
                ) : (
                  <button
                    className="pill-btn primary"
                    onClick={() => void api.invoke("tabs:hand-back", { tabId: activeTab.id })}
                  >
                    Hand Back to AI
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Multi-Pane / Single Viewport Mount Stage */}
          <div ref={viewportStageRef} className="viewport-stage">
            {activeTab?.isLoading && <div className="nav-loading-bar" aria-hidden="true" />}

            {isGrouped ? (() => {
              const resolvedLayout =
                groupedTabs.length === 2
                  ? groupLayout === "rows"
                    ? "rows"
                    : "cols"
                  : groupedTabs.length === 3
                    ? groupLayout === "columns"
                      ? "cols"
                      : groupLayout === "focus-right"
                        ? "focus-right"
                        : groupLayout === "focus-top"
                          ? "focus-top"
                          : "focus-left"
                    : groupLayout === "focus-left"
                      ? "focus-left"
                      : groupLayout === "focus-top"
                        ? "focus-top"
                        : groupLayout === "columns"
                          ? "cols"
                          : "grid-2x2";

              const effCol = resizeState ? resizeState.col : groupRatios.col;
              const effRow = resizeState ? resizeState.row : groupRatios.row;

              const layoutOptions: Array<{ id: GroupLayoutPreset; label: string; title: string }> =
                groupedTabs.length === 2
                  ? [
                      { id: "columns", label: "◫ Side-by-Side", title: "2 Columns" },
                      { id: "rows", label: "⬒ Top / Bottom", title: "2 Rows" },
                    ]
                  : groupedTabs.length === 3
                    ? [
                        { id: "focus-left", label: "◧ 1 Left + 2 Right", title: "1 Primary Left, 2 Secondary Right" },
                        { id: "focus-right", label: "◨ 2 Left + 1 Right", title: "2 Secondary Left, 1 Primary Right" },
                        { id: "focus-top", label: "⬒ 1 Top + 2 Bottom", title: "1 Primary Top, 2 Secondary Bottom" },
                        { id: "columns", label: "||| 3 Columns", title: "3 Equal Columns" },
                      ]
                    : [
                        { id: "grid-2x2", label: "⊞ 2×2 Grid", title: "2×2 Quadrant Grid" },
                        { id: "focus-left", label: "◧ 1 Left + 3 Right", title: "1 Primary Left, 3 Secondary Right" },
                        { id: "focus-top", label: "⬒ 1 Top + 3 Bottom", title: "1 Primary Top, 3 Secondary Bottom" },
                        { id: "columns", label: "|||| 4 Columns", title: "4 Equal Columns" },
                      ];

              const activeOptionId =
                resolvedLayout === "cols" ? "columns" : resolvedLayout;

              const showColResizer =
                resolvedLayout === "focus-left" ||
                resolvedLayout === "focus-right" ||
                resolvedLayout === "grid-2x2" ||
                (groupedTabs.length === 2 && resolvedLayout === "cols");
              const showRowResizer =
                resolvedLayout === "rows" ||
                resolvedLayout === "focus-top" ||
                resolvedLayout === "grid-2x2" ||
                (groupedTabs.length === 3 &&
                  (resolvedLayout === "focus-left" || resolvedLayout === "focus-right"));

              return (
                <div className="grouped-shell">
                  <div className="group-layout-bar">
                    <span className="group-layout-label">
                      Grouped ({groupedTabs.length})
                    </span>
                    <div className="group-layout-pills">
                      {layoutOptions.map((opt) => (
                        <button
                          key={opt.id}
                          className={`group-layout-btn ${activeOptionId === opt.id ? "active" : ""}`}
                          title={opt.title}
                          onClick={() =>
                            void api.invoke("tabs:group-set-layout", { layout: opt.id })
                          }
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                    <div className="group-layout-right">
                      <button
                        className="group-layout-btn"
                        title="Reset pane sizes to 50/50"
                        onClick={() =>
                          void api.invoke("tabs:group-resize", { col: 0.5, row: 0.5 })
                        }
                      >
                        50/50
                      </button>
                      <button
                        className="group-layout-btn danger"
                        title="Ungroup all tabs back to single view"
                        onClick={() => void api.invoke("tabs:toggle-split", {})}
                      >
                        Ungroup
                      </button>
                    </div>
                  </div>

                  <div
                    ref={groupedStageRef}
                    className={`grouped-stage count-${groupedTabs.length} layout-${resolvedLayout}`}
                    style={
                      {
                        "--group-col": `${(effCol * 100).toFixed(2)}%`,
                        "--group-row": `${(effRow * 100).toFixed(2)}%`,
                      } as React.CSSProperties
                    }
                  >
                    {groupedTabs.map((paneTab, slotIdx) => {
                      const isFocused = paneTab.id === activeTabId;
                      const nextSlot = (slotIdx + 1) % groupedTabs.length;
                      return (
                        <div
                          key={paneTab.id}
                          className={`grouped-pane slot-${slotIdx} ${isFocused ? "focused" : ""}`}
                        >
                          <div
                            className="grouped-pane-header"
                            onPointerDown={(e) => beginTabDrag(paneTab.id, e)}
                            onClick={() => void api.invoke("tabs:focus", { tabId: paneTab.id })}
                            title="Click to focus • Drag to swap pane position"
                          >
                            <SiteLogo faviconUrl={paneTab.faviconUrl} pageUrl={paneTab.url} size={13} />
                            <span className="grouped-pane-title">{paneTab.title || paneTab.url}</span>
                            <div className="grouped-pane-actions" onClick={(e) => e.stopPropagation()}>
                              <button
                                className="pane-hdr-btn"
                                title={`Swap with pane ${nextSlot + 1}`}
                                onClick={() =>
                                  void api.invoke("tabs:group-swap", {
                                    slotA: slotIdx,
                                    slotB: nextSlot,
                                  })
                                }
                              >
                                ⇄
                              </button>
                              <button
                                className="pane-hdr-btn"
                                title="Expand tab to full view"
                                onClick={() => {
                                  void api.invoke("tabs:toggle-split", { tabId: paneTab.id });
                                  void api.invoke("tabs:focus", { tabId: paneTab.id });
                                }}
                              >
                                ⤢
                              </button>
                              <button
                                className="pane-hdr-btn close"
                                title="Remove from group"
                                onClick={() =>
                                  void api.invoke("tabs:group-remove", { tabId: paneTab.id })
                                }
                              >
                                ×
                              </button>
                            </div>
                          </div>
                          <div
                            ref={(el) => {
                              paneViewportRefs.current[slotIdx] = el;
                            }}
                            className="viewport-pane-body"
                          >
                            {resizeState && resizeState.thumbnails[paneTab.id] && (
                              <img
                                src={resizeState.thumbnails[paneTab.id]}
                                alt=""
                                className="resize-preview-img"
                                draggable={false}
                              />
                            )}
                            {paneTab.errorInfo && (
                              <div className="internal-page">
                                <div className="card" style={{ borderColor: "rgba(248, 113, 113, 0.45)" }}>
                                  <div style={{ fontSize: 11, color: "var(--danger)" }}>
                                    {paneTab.errorInfo.errorCode}
                                  </div>
                                  <h2>{paneTab.errorInfo.title}</h2>
                                  <p style={{ color: "var(--text-secondary)", lineHeight: 1.5 }}>
                                    {paneTab.errorInfo.description}
                                  </p>
                                  <button
                                    className="pill-btn primary"
                                    onClick={() =>
                                      void api.invoke("tabs:navigate", {
                                        tabId: paneTab.id,
                                        input: paneTab.errorInfo!.failedUrl,
                                      })
                                    }
                                  >
                                    Retry Page
                                  </button>
                                </div>
                              </div>
                            )}
                            {!paneTab.errorInfo && paneTab.url.startsWith("browzzer://") && (
                              <InternalPages
                                url={paneTab.url}
                                settings={settings}
                                tabs={workspaceTabs}
                                activeTabId={paneTab.id}
                                bookmarks={bookmarks}
                                history={history}
                                downloads={downloads}
                                adblock={adblock}
                                extensions={extensions}
                                browseTime={browseTime}
                                onNavigate={(u) =>
                                  void api.invoke("tabs:navigate", { tabId: paneTab.id, input: u })
                                }
                                onFocusTab={(id) => void api.invoke("tabs:focus", { tabId: id })}
                                onSuggestSearch={async (q) => {
                                  const res = await api.invoke("search:suggest", {
                                    query: q,
                                    engine: settings.searchEngine,
                                  });
                                  return Array.isArray(res) ? (res as string[]) : [];
                                }}
                                onUpdateSettings={(patch) => void api.invoke("settings:update", patch)}
                                onRemoveBookmark={(u) => void api.invoke("bookmarks:remove", { url: u })}
                                onClearHistory={() => void api.invoke("history:clear", {})}
                                onClearDownloads={() => void api.invoke("downloads:clear", {})}
                                onResetBrowseTime={() => void api.invoke("browsetime:reset", {})}
                                onCancelDownload={(id) => void api.invoke("downloads:cancel", { id })}
                                onOpenDownloadFile={(p) =>
                                  void api.invoke("downloads:open-file", { savePath: p })
                                }
                                onOpenDownloadFolder={(p) =>
                                  void api.invoke("downloads:open-folder", { savePath: p })
                                }
                                onLoadExtension={() => void api.invoke("extensions:load-unpacked", {})}
                                onRemoveExtension={(extensionId) =>
                                  void api.invoke("extensions:remove", { extensionId })
                                }
                                onToggleAdblockSite={(u, blocked) =>
                                  void api.invoke("adblock:toggle-site", { url: u, blocked })
                                }
                              />
                            )}
                          </div>
                        </div>
                      );
                    })}

                    {/* Draggable resize handles */}
                    {showColResizer && (
                      <div
                        className="group-resizer-col"
                        style={{
                          left: `calc(${
                            ((resolvedLayout === "focus-right" ? 1 - effCol : effCol) * 100).toFixed(2)
                          }% - 5px)`,
                        }}
                        onPointerDown={(e) => startPaneResize("col", e)}
                        title="Drag to resize columns"
                      >
                        <span className="resizer-grip" />
                      </div>
                    )}
                    {showRowResizer && (
                      <div
                        className="group-resizer-row"
                        style={{ top: `calc(${(effRow * 100).toFixed(2)}% - 5px)` }}
                        onPointerDown={(e) => startPaneResize("row", e)}
                        title="Drag to resize rows"
                      >
                        <span className="resizer-grip" />
                      </div>
                    )}
                  </div>
                </div>
              );
            })() : (
              <div ref={primaryViewportRef} className="viewport-pane">
                {activeTab && activeTab.errorInfo && (
                  <div className="internal-page">
                    <div className="card" style={{ borderColor: "rgba(248, 113, 113, 0.45)" }}>
                      <div style={{ fontSize: 11, color: "var(--danger)" }}>
                        {activeTab.errorInfo.errorCode}
                      </div>
                      <h2>{activeTab.errorInfo.title}</h2>
                      <p style={{ color: "var(--text-secondary)", lineHeight: 1.5 }}>
                        {activeTab.errorInfo.description}
                      </p>
                      {activeTab.errorInfo.suggestions.length > 0 && (
                        <ul style={{ paddingLeft: 18, color: "var(--text-muted)", fontSize: 12 }}>
                          {activeTab.errorInfo.suggestions.map((s) => (
                            <li key={s}>{s}</li>
                          ))}
                        </ul>
                      )}
                      <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                        <button
                          className="pill-btn primary"
                          onClick={() =>
                            void api.invoke("tabs:navigate", {
                              tabId: activeTab.id,
                              input: activeTab.errorInfo!.failedUrl,
                            })
                          }
                        >
                          Retry Page
                        </button>
                        <button
                          className="pill-btn"
                          onClick={() => navigateActive("browzzer://newtab")}
                        >
                          Back to New Tab
                        </button>
                      </div>
                    </div>
                  </div>
                )}
                {activeTab && !activeTab.errorInfo && activeTab.url.startsWith("browzzer://") && (
                  <InternalPages
                    url={activeTab.url}
                    settings={settings}
                    tabs={workspaceTabs}
                    activeTabId={activeTabId}
                    bookmarks={bookmarks}
                    history={history}
                    downloads={downloads}
                    adblock={adblock}
                    extensions={extensions}
                    browseTime={browseTime}
                    onNavigate={navigateActive}
                    onFocusTab={(id) => void api.invoke("tabs:focus", { tabId: id })}
                    onSuggestSearch={async (q) => {
                      const res = await api.invoke("search:suggest", {
                        query: q,
                        engine: settings.searchEngine,
                      });
                      return Array.isArray(res) ? (res as string[]) : [];
                    }}
                    onUpdateSettings={(patch) => void api.invoke("settings:update", patch)}
                    onRemoveBookmark={(u) => void api.invoke("bookmarks:remove", { url: u })}
                    onClearHistory={() => void api.invoke("history:clear", {})}
                    onClearDownloads={() => void api.invoke("downloads:clear", {})}
                    onResetBrowseTime={() => void api.invoke("browsetime:reset", {})}
                    onCancelDownload={(id) => void api.invoke("downloads:cancel", { id })}
                    onOpenDownloadFile={(p) =>
                      void api.invoke("downloads:open-file", { savePath: p })
                    }
                    onOpenDownloadFolder={(p) =>
                      void api.invoke("downloads:open-folder", { savePath: p })
                    }
                    onLoadExtension={() => void api.invoke("extensions:load-unpacked", {})}
                    onRemoveExtension={(extensionId) =>
                      void api.invoke("extensions:remove", { extensionId })
                    }
                    vaultEntries={vaultState.entries}
                    vaultEncryptionAvailable={vaultState.encryptionAvailable}
                    onDeleteVaultEntry={(entryId) =>
                      void api.invoke("vault:delete", { entryId })
                    }
                    onCopyVaultPassword={(entryId) =>
                      void api.invoke("vault:copy-password", { entryId })
                    }
                    onToggleAdblockSite={(u, blocked) =>
                      void api.invoke("adblock:toggle-site", { url: u, blocked })
                    }
                  />
                )}
              </div>
            )}

            {/* Windows-Snap-style Drag & Drop Overlay */}
            {dragState?.active && (() => {
              const draggedTab = tabs.find((t) => t.id === dragState.tabId);
              if (!draggedTab) return null;
              const visibleTabs = isGrouped
                ? groupedTabs
                : activeTab
                  ? [activeTab]
                  : [];
              const targets = computeSnapTargets(
                groupedTabs.length,
                groupedTabIds.includes(dragState.tabId),
              );
              return (
                <GroupedTabsOverlay
                  draggedTab={draggedTab}
                  visibleTabs={visibleTabs}
                  thumbnails={dragState.thumbnails}
                  targets={targets}
                  hoveredTargetId={dragState.hoveredTargetId}
                />
              );
            })()}
          </div>
        </main>

        {/* Right AI Sidebar */}
        {!windowState.isHtmlFullscreen && showAiSidebar && (
          <AiSidebar
            chat={chat}
            requests={userRequests}
            activeTab={activeTab}
            settings={settings}
            onSend={(prompt) =>
              void api.invoke("chat:send", { prompt, tabId: activeTabId })
            }
            onSteer={(instruction) => void api.invoke("chat:steer", { instruction })}
            onStop={() => void api.invoke("chat:stop", {})}
            onClear={() => void api.invoke("chat:clear", {})}
            onAnswerRequest={(requestId: string, answer: UserRequestAnswer) =>
              void api.invoke("userRequests:answer", { requestId, answer })
            }
            onUpdateSettings={(patch) => void api.invoke("settings:update", patch)}
            onCloseSidebar={() => setShowAiSidebar(false)}
          />
        )}
      </div>

      {dragState?.active && (() => {
        const dt = tabs.find((t) => t.id === dragState.tabId);
        if (!dt) return null;
        return (
          <div
            className="drag-ghost-pill"
            style={{
              transform: `translate3d(${dragState.curX + 12}px, ${dragState.curY + 12}px, 0)`,
            }}
          >
            <SiteLogo faviconUrl={dt.faviconUrl} pageUrl={dt.url} size={14} />
            <span className="drag-ghost-title">{dt.title || dt.url}</span>
          </div>
        );
      })()}

      {tabContextMenu && (
        <div
          className="tab-context-menu"
          style={{ top: tabContextMenu.y, left: tabContextMenu.x }}
          onClick={(e) => e.stopPropagation()}
        >
          {(() => {
            const target = tabs.find((t) => t.id === tabContextMenu.tabId);
            if (!target) return null;
            return (
              <>
                <button
                  onClick={() => {
                    void api.invoke("tabs:duplicate", { tabId: target.id });
                    setTabContextMenu(null);
                  }}
                >
                  Duplicate Tab
                </button>
                <button
                  onClick={() => {
                    void api.invoke("tabs:toggle-pin", { tabId: target.id });
                    setTabContextMenu(null);
                  }}
                >
                  {target.isPinned ? "Unpin Tab" : "Pin Tab"}
                </button>
                {(() => {
                  const existingFav = favorites.find(
                    (f) => f.pinnedTabId === target.id || f.url === target.url,
                  );
                  if (existingFav) {
                    return (
                      <button
                        onClick={() => {
                          void api.invoke("favorites:remove", { favoriteId: existingFav.id });
                          setTabContextMenu(null);
                        }}
                      >
                        Remove from Workspace Favorites
                      </button>
                    );
                  }
                  return (
                    <button
                      disabled={target.url.startsWith("browzzer://")}
                      onClick={() => {
                        void api.invoke("favorites:pin-tab", { tabId: target.id });
                        setTabContextMenu(null);
                      }}
                    >
                      Pin to Workspace Favorites
                    </button>
                  );
                })()}
                <button
                  onClick={() => {
                    void api.invoke("tabs:toggle-mute", { tabId: target.id });
                    setTabContextMenu(null);
                  }}
                >
                  {target.isAudioMuted ? "Unmute Tab" : "Mute Tab"}
                </button>
                <div className="menu-divider" />
                {target.isHibernated ? (
                  <button
                    onClick={() => {
                      void api.invoke("tabs:wake", { tabId: target.id });
                      setTabContextMenu(null);
                    }}
                  >
                    Wake Tab (Reload)
                  </button>
                ) : (
                  <button
                    disabled={target.isPinned || target.isAudible || target.url.startsWith("browzzer://")}
                    onClick={() => {
                      void api.invoke("tabs:hibernate", { tabId: target.id });
                      setTabContextMenu(null);
                    }}
                  >
                    Sleep Tab (Save RAM)
                  </button>
                )}
                <div className="menu-divider" />
                <button
                  onClick={() => {
                    void api.invoke("tabs:close-others", { tabId: target.id });
                    setTabContextMenu(null);
                  }}
                >
                  Close Other Tabs
                </button>
                <button
                  className="danger"
                  onClick={() => {
                    void api.invoke("tabs:close", { tabId: target.id });
                    setTabContextMenu(null);
                  }}
                >
                  Close Tab
                </button>
              </>
            );
          })()}
        </div>
      )}

      {peekState.isOpen && (
        <div
          className="peek-backdrop"
          onClick={() => void api.invoke("peek:close", {})}
        >
          <div className="peek-modal" onClick={(e) => e.stopPropagation()}>
            <div className="peek-header">
              <div className="peek-url-wrap">
                {peekState.isLoading && <span className="peek-loading-dot" />}
                <span className="peek-title">{peekState.title || "Link Preview"}</span>
                <span className="peek-url">{peekState.url}</span>
              </div>
              <div className="peek-actions">
                <button
                  className="pill-btn primary"
                  onClick={() => void api.invoke("peek:promote", {})}
                >
                  Expand to Tab ↗
                </button>
                <button
                  className="pill-btn"
                  onClick={() => void api.invoke("peek:close", {})}
                >
                  ✕ Esc
                </button>
              </div>
            </div>
            <div ref={peekViewportRef} className="peek-viewport-host" />
          </div>
        </div>
      )}

      {pendingWorkspaceSetup && (() => {
        const targetWs = workspaces.find((w) => w.id === pendingWorkspaceSetup.workspaceId);
        if (!targetWs) return null;
        return (
          <WorkspaceSetupModal
            targetWorkspace={targetWs}
            previousWorkspaceId={pendingWorkspaceSetup.previousWorkspaceId}
            workspaces={workspaces}
            tabCountsByWorkspace={tabCountsByWorkspace}
            onStartIsolated={async () => {
              await api.invoke("workspaces:complete-setup", {
                workspaceId: targetWs.id,
                mode: "isolated",
              });
            }}
            onSyncFromWorkspace={async (sourceWorkspaceId) => {
              await api.invoke("workspaces:complete-setup", {
                workspaceId: targetWs.id,
                mode: "sync",
                sourceWorkspaceId,
              });
            }}
            onCancel={async () => {
              await api.invoke("workspaces:cancel-setup", {
                workspaceId: targetWs.id,
                previousWorkspaceId: pendingWorkspaceSetup.previousWorkspaceId,
              });
            }}
          />
        );
      })()}
    </div>
  );
};
