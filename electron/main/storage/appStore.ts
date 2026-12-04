import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  INCOGNITO_WORKSPACE_ID,
  isIncognitoWorkspace,
  type BookmarkRecord,
  type BrowseTimeRecord,
  type BrowserSettings,
  type ClearHistoryOptions,
  type DownloadRecord,
  type HistoryRecord,
  type InstalledWebApp,
  type PermissionDecision,
  type PersistedTabGroupRecord,
  type PersistedTabRecord,
  type SavedSessionCollection,
  type SitePermissionKind,
  type Workspace,
  type WorkspaceFavorite,
} from "../../../shared/types";

export interface AgentVisitEntry {
  url: string;
  domain: string;
  recordedAt: number;
  encounteredCaptcha: boolean;
  canonicalKey: string;
  family: string | null;
  countsTowardFamily: boolean;
}

export interface SpotifyStoredTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  clientId: string;
}

export interface PersistedAppData {
  settings: BrowserSettings;
  workspaceSettings: Record<string, BrowserSettings>;
  workspaces: Workspace[];
  activeWorkspaceId: string;
  bookmarks: BookmarkRecord[];
  workspaceBookmarks: Record<string, BookmarkRecord[]>;
  history: HistoryRecord[];
  workspaceHistory: Record<string, HistoryRecord[]>;
  downloads: DownloadRecord[];
  blockedTotal: number;
  agentVisits: AgentVisitEntry[];
  pendingRateAlerts: Array<{ text: string; timestamp: string }>;
  browseTime: Record<string, BrowseTimeRecord>;
  workspaceBrowseTime: Record<string, Record<string, BrowseTimeRecord>>;
  persistedTabs: PersistedTabRecord[];
  persistedTabGroups: PersistedTabGroupRecord[];
  activeTabIndexByWorkspace: Record<string, number>;
  workspaceFavorites: Record<string, WorkspaceFavorite[]>;
  workspaceSavedSessions: Record<string, SavedSessionCollection[]>;
  workspaceSitePermissions: Record<
    string,
    Record<string, Partial<Record<SitePermissionKind, PermissionDecision>>>
  >;
  extensionPaths?: string[];
  pinnedExtensionIds?: string[];
  installedApps?: InstalledWebApp[];
  spotifyTokens?: SpotifyStoredTokens | null;
}

const DEFAULT_SETTINGS: BrowserSettings = {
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
  autoTorInIncognito: false,
  antiFingerprint: true,
  httpsOnlyMode: true,
  autoOnionRedirect: false,
  autoPipOnTabSwitch: true,
  mechanicalKeySounds: true,
  tabLayout: "left",
  adblockAllowedHosts: [],
  networkConfig: {
    proxyMode: "direct",
    proxyRules: "",
    proxyBypassRules: "localhost,127.0.0.1,<local>",
    dohPreset: "system",
    dohCustomUrl: "",
  },
  ai: {
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    fastModel: "claude-haiku-4-5",
    apiKey: "",
    baseUrl: "",
    claudeExecutablePath: "",
    includeActiveTabScreenshot: true,
    rateLimiterEnabled: true,
  },
};

function cloneSettings(
  raw?: Partial<BrowserSettings>,
  customStorage?: SafeStorageLike | null,
): BrowserSettings {
  const aiRaw = raw?.ai;
  return {
    ...DEFAULT_SETTINGS,
    ...(raw ?? {}),
    adBlockExceptedSites: Array.isArray(raw?.adBlockExceptedSites)
      ? [...raw.adBlockExceptedSites]
      : [],
    adblockAllowedHosts: Array.isArray(raw?.adblockAllowedHosts)
      ? [...raw.adblockAllowedHosts]
      : [],
    networkConfig: raw?.networkConfig
      ? {
          ...DEFAULT_SETTINGS.networkConfig!,
          ...raw.networkConfig,
        }
      : { ...DEFAULT_SETTINGS.networkConfig! },
    websiteZoom:
      raw?.websiteZoom && typeof raw.websiteZoom === "object"
        ? { ...raw.websiteZoom }
        : {},
    ai: {
      ...DEFAULT_SETTINGS.ai,
      ...(aiRaw ?? {}),
      apiKey:
        typeof aiRaw?.apiKey === "string"
          ? decryptSecretField(aiRaw.apiKey, customStorage)
          : DEFAULT_SETTINGS.ai.apiKey,
    },
  };
}

const DPAPI_PREFIX = "enc:dpapi:";

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(buf: Buffer): string;
}

function getSafeStorageApi(): SafeStorageLike | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electronMod = require("electron") as {
      safeStorage?: {
        isEncryptionAvailable?: () => boolean;
        encryptString?: (v: string) => Buffer;
        decryptString?: (b: Buffer) => string;
      };
    };
    const ss = electronMod?.safeStorage;
    if (
      ss &&
      typeof ss.isEncryptionAvailable === "function" &&
      typeof ss.encryptString === "function" &&
      typeof ss.decryptString === "function"
    ) {
      return ss as SafeStorageLike;
    }
  } catch {
    // Non-Electron Node test environment
  }
  return null;
}

export function encryptSecretField(plain: string, customStorage?: SafeStorageLike | null): string {
  if (!plain || plain.startsWith(DPAPI_PREFIX)) return plain;
  const ss = customStorage ?? getSafeStorageApi();
  try {
    if (ss && ss.isEncryptionAvailable()) {
      return `${DPAPI_PREFIX}${ss.encryptString(plain).toString("base64")}`;
    }
  } catch {
    // Fall through if OS keystore unavailable
  }
  return plain;
}

export function decryptSecretField(stored: string, customStorage?: SafeStorageLike | null): string {
  if (!stored || !stored.startsWith(DPAPI_PREFIX)) return stored;
  const ss = customStorage ?? getSafeStorageApi();
  try {
    if (ss && ss.isEncryptionAvailable()) {
      const buf = Buffer.from(stored.slice(DPAPI_PREFIX.length), "base64");
      return ss.decryptString(buf);
    }
  } catch {
    return "";
  }
  return "";
}

function cloneBookmarks(items?: BookmarkRecord[]): BookmarkRecord[] {
  return Array.isArray(items) ? items.map((b) => ({ ...b })) : [];
}

function cloneHistory(items?: HistoryRecord[]): HistoryRecord[] {
  return Array.isArray(items) ? items.map((h) => ({ ...h })) : [];
}

function cloneBrowseTime(
  raw?: Record<string, BrowseTimeRecord>,
): Record<string, BrowseTimeRecord> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, BrowseTimeRecord> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v && typeof v === "object") {
      out[k] = { ...v };
    }
  }
  return out;
}

const DEFAULT_WORKSPACES: Workspace[] = [
  {
    id: "ws-general",
    name: "General",
    accentHex: "#8b5cf6",
    isolatedSession: true,
    setupCompleted: true,
    sessionMode: "isolated",
  },
  {
    id: "ws-research",
    name: "Research",
    accentHex: "#3b82f6",
    isolatedSession: true,
    setupCompleted: false,
  },
  {
    id: "ws-work",
    name: "Engineering",
    accentHex: "#10b981",
    isolatedSession: true,
    setupCompleted: false,
  },
];

export class AppStore {
  private readonly filePath: string;
  private readonly secretStorage?: SafeStorageLike | null;
  private readonly ephemeral: boolean;
  private readonly initialSettings?: Partial<BrowserSettings>;
  private data: PersistedAppData;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    dataDir: string,
    opts?: {
      safeStorage?: SafeStorageLike | null;
      ephemeral?: boolean;
      initialSettings?: Partial<BrowserSettings>;
    },
  ) {
    this.ephemeral = Boolean(opts?.ephemeral);
    this.initialSettings = opts?.initialSettings;
    if (!this.ephemeral) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    this.filePath = path.join(dataDir, "browzzer-store.json");
    this.secretStorage = opts?.safeStorage;
    this.data = this.loadOrInit();
  }

  private buildDefaultData(initialOverride?: Partial<BrowserSettings>): PersistedAppData {
    const initialWsId = DEFAULT_WORKSPACES[0].id;
    const initialSettings = cloneSettings(initialOverride, this.secretStorage);
    return {
      settings: initialSettings,
      workspaceSettings: { [initialWsId]: cloneSettings(initialSettings, this.secretStorage) },
      workspaces: DEFAULT_WORKSPACES.map((w) => ({ ...w })),
      activeWorkspaceId: initialWsId,
      bookmarks: [],
      workspaceBookmarks: {},
      history: [],
      workspaceHistory: {},
      downloads: [],
      blockedTotal: 0,
      agentVisits: [],
      pendingRateAlerts: [],
      browseTime: {},
      workspaceBrowseTime: {},
      persistedTabs: [],
      persistedTabGroups: [],
      activeTabIndexByWorkspace: {},
      workspaceFavorites: {},
      workspaceSavedSessions: {},
      workspaceSitePermissions: {},
      spotifyTokens: null,
    };
  }

  private loadOrInit(): PersistedAppData {
    if (this.ephemeral) {
      return this.buildDefaultData(this.initialSettings);
    }
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<PersistedAppData>;
        const legacySettings = cloneSettings(parsed.settings, this.secretStorage);
        const persistedTabs: PersistedTabRecord[] = Array.isArray(parsed.persistedTabs)
          ? parsed.persistedTabs.filter(
              (t): t is PersistedTabRecord =>
                Boolean(
                  t &&
                    typeof t.url === "string" &&
                    typeof t.workspaceId === "string" &&
                    !isIncognitoWorkspace(t.workspaceId),
                ),
            )
          : [];
        const rawWorkspaces =
          Array.isArray(parsed.workspaces) && parsed.workspaces.length > 0
            ? parsed.workspaces.filter((w) => !isIncognitoWorkspace(w.id))
            : DEFAULT_WORKSPACES.map((w) => ({ ...w }));
        if (!rawWorkspaces.some((w) => w.id === "ws-general")) {
          rawWorkspaces.unshift({ ...DEFAULT_WORKSPACES[0] });
        }
        const activeWorkspaceId =
          parsed.activeWorkspaceId &&
          !isIncognitoWorkspace(parsed.activeWorkspaceId) &&
          rawWorkspaces.some((w) => w.id === parsed.activeWorkspaceId)
            ? parsed.activeWorkspaceId
            : rawWorkspaces[0].id;

        const workspaces: Workspace[] = rawWorkspaces.map((w) => {
          const isGeneral = w.id === "ws-general";
          const hasTabs = persistedTabs.some((t) => t.workspaceId === w.id);
          const setupCompleted = isGeneral
            ? true
            : typeof w.setupCompleted === "boolean"
              ? w.setupCompleted
              : w.id === activeWorkspaceId || hasTabs;
          return {
            ...w,
            isolatedSession: w.isolatedSession !== false,
            setupCompleted,
            sessionMode: w.sessionMode ?? (setupCompleted ? "isolated" : undefined),
          };
        });

        const workspaceSettings: Record<string, BrowserSettings> = {};
        if (parsed.workspaceSettings && typeof parsed.workspaceSettings === "object") {
          for (const [wsId, wsSet] of Object.entries(parsed.workspaceSettings)) {
            workspaceSettings[wsId] = cloneSettings(wsSet, this.secretStorage);
          }
        }
        if (!workspaceSettings[activeWorkspaceId]) {
          workspaceSettings[activeWorkspaceId] = cloneSettings(legacySettings, this.secretStorage);
        }

        const legacyBookmarks = cloneBookmarks(parsed.bookmarks);
        const workspaceBookmarks: Record<string, BookmarkRecord[]> = {};
        if (parsed.workspaceBookmarks && typeof parsed.workspaceBookmarks === "object") {
          for (const [wsId, list] of Object.entries(parsed.workspaceBookmarks)) {
            workspaceBookmarks[wsId] = cloneBookmarks(list);
          }
        } else if (legacyBookmarks.length > 0) {
          workspaceBookmarks[activeWorkspaceId] = legacyBookmarks;
        }

        const legacyHistory = cloneHistory(parsed.history);
        const workspaceHistory: Record<string, HistoryRecord[]> = {};
        if (parsed.workspaceHistory && typeof parsed.workspaceHistory === "object") {
          for (const [wsId, list] of Object.entries(parsed.workspaceHistory)) {
            workspaceHistory[wsId] = cloneHistory(list);
          }
        } else if (legacyHistory.length > 0) {
          workspaceHistory[activeWorkspaceId] = legacyHistory;
        }

        const legacyBrowseTime = cloneBrowseTime(parsed.browseTime);
        const workspaceBrowseTime: Record<string, Record<string, BrowseTimeRecord>> = {};
        if (parsed.workspaceBrowseTime && typeof parsed.workspaceBrowseTime === "object") {
          for (const [wsId, rec] of Object.entries(parsed.workspaceBrowseTime)) {
            workspaceBrowseTime[wsId] = cloneBrowseTime(rec);
          }
        } else if (Object.keys(legacyBrowseTime).length > 0) {
          workspaceBrowseTime[activeWorkspaceId] = legacyBrowseTime;
        }

        const activeTabIndexByWorkspace: Record<string, number> =
          parsed.activeTabIndexByWorkspace && typeof parsed.activeTabIndexByWorkspace === "object"
            ? { ...parsed.activeTabIndexByWorkspace }
            : {};

        return {
          settings: workspaceSettings[activeWorkspaceId],
          workspaceSettings,
          workspaces,
          activeWorkspaceId,
          bookmarks: workspaceBookmarks[activeWorkspaceId] ?? [],
          workspaceBookmarks,
          history: workspaceHistory[activeWorkspaceId] ?? [],
          workspaceHistory,
          downloads: Array.isArray(parsed.downloads) ? parsed.downloads : [],
          blockedTotal: typeof parsed.blockedTotal === "number" ? parsed.blockedTotal : 0,
          agentVisits: Array.isArray(parsed.agentVisits) ? parsed.agentVisits : [],
          pendingRateAlerts: Array.isArray(parsed.pendingRateAlerts)
            ? parsed.pendingRateAlerts
            : [],
          browseTime: workspaceBrowseTime[activeWorkspaceId] ?? {},
          workspaceBrowseTime,
          persistedTabs,
          persistedTabGroups: Array.isArray(parsed.persistedTabGroups)
            ? parsed.persistedTabGroups
            : [],
          activeTabIndexByWorkspace,
          workspaceFavorites:
            parsed.workspaceFavorites && typeof parsed.workspaceFavorites === "object"
              ? parsed.workspaceFavorites
              : {},
          workspaceSavedSessions:
            parsed.workspaceSavedSessions && typeof parsed.workspaceSavedSessions === "object"
              ? parsed.workspaceSavedSessions
              : {},
          workspaceSitePermissions:
            parsed.workspaceSitePermissions && typeof parsed.workspaceSitePermissions === "object"
              ? parsed.workspaceSitePermissions
              : {},
          spotifyTokens:
            parsed.spotifyTokens && typeof parsed.spotifyTokens === "object"
              ? {
                  ...parsed.spotifyTokens,
                  accessToken: decryptSecretField(
                    parsed.spotifyTokens.accessToken || "",
                    this.secretStorage,
                  ),
                  refreshToken: decryptSecretField(
                    parsed.spotifyTokens.refreshToken || "",
                    this.secretStorage,
                  ),
                }
              : null,
        };
      }
    } catch {
      // Recover cleanly with defaults if store file is corrupted
    }
    return this.buildDefaultData();
  }

  private resolveWorkspaceId(workspaceId?: string): string {
    return workspaceId || this.data.activeWorkspaceId;
  }

  private syncActiveMirrors(): void {
    const activeId = this.data.activeWorkspaceId;
    this.data.settings = this.getSettings(activeId);
    this.data.bookmarks = this.getBookmarks(activeId);
    this.data.history = this.getHistory(activeId);
    this.data.browseTime = this.getBrowseTime(activeId);
  }

  getSettings(workspaceId?: string): BrowserSettings {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) {
      const base = this.data.workspaceSettings[this.data.activeWorkspaceId] ?? this.data.settings;
      return {
        ...cloneSettings(base),
        theme: "dark",
      };
    }
    if (!this.data.workspaceSettings[wsId]) {
      this.data.workspaceSettings[wsId] = cloneSettings();
    }
    return this.data.workspaceSettings[wsId];
  }

  updateSettings(patch: Partial<BrowserSettings>, workspaceId?: string): BrowserSettings {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const current = this.getSettings(wsId);
    const updated: BrowserSettings = {
      ...current,
      ...patch,
      adBlockExceptedSites: Array.isArray(patch.adBlockExceptedSites)
        ? [...patch.adBlockExceptedSites]
        : current.adBlockExceptedSites,
      websiteZoom: patch.websiteZoom ? { ...patch.websiteZoom } : current.websiteZoom,
      ai: patch.ai ? { ...current.ai, ...patch.ai } : current.ai,
    };
    if (isIncognitoWorkspace(wsId)) {
      return updated;
    }
    this.data.workspaceSettings[wsId] = updated;
    if (wsId === this.data.activeWorkspaceId) {
      this.data.settings = updated;
    }
    this.scheduleFlush();
    return updated;
  }

  getWorkspaces(): { workspaces: Workspace[]; activeWorkspaceId: string } {
    return {
      workspaces: this.data.workspaces,
      activeWorkspaceId: this.data.activeWorkspaceId,
    };
  }

  getWorkspace(workspaceId: string): Workspace | undefined {
    return this.data.workspaces.find((w) => w.id === workspaceId);
  }

  createWorkspace(name: string, accentHex: string): Workspace {
    const ws: Workspace = {
      id: `ws-${crypto.randomUUID().slice(0, 8)}`,
      name: name.trim() || "Workspace",
      accentHex: accentHex || "#8b5cf6",
      isolatedSession: true,
      setupCompleted: false,
    };
    this.data.workspaces.push(ws);
    this.data.activeWorkspaceId = ws.id;
    this.syncActiveMirrors();
    this.scheduleFlush();
    return ws;
  }

  selectWorkspace(workspaceId: string): boolean {
    if (!this.data.workspaces.some((w) => w.id === workspaceId)) return false;
    this.data.activeWorkspaceId = workspaceId;
    this.syncActiveMirrors();
    this.scheduleFlush();
    return true;
  }

  deleteWorkspace(workspaceId: string): { ok: boolean; newActiveId: string | null } {
    const idx = this.data.workspaces.findIndex((w) => w.id === workspaceId);
    if (idx < 0) return { ok: false, newActiveId: null };
    // The General workspace is the permanent default and cannot be deleted
    if (workspaceId === "ws-general") return { ok: false, newActiveId: null };
    // Must have at least one workspace remaining
    if (this.data.workspaces.length <= 1) return { ok: false, newActiveId: null };
    this.data.workspaces.splice(idx, 1);
    // If we deleted the active workspace, switch to the nearest remaining one
    let newActiveId: string | null = null;
    if (this.data.activeWorkspaceId === workspaceId) {
      const next = this.data.workspaces[Math.min(idx, this.data.workspaces.length - 1)];
      if (next) {
        this.data.activeWorkspaceId = next.id;
        newActiveId = next.id;
      }
    }
    this.syncActiveMirrors();
    this.scheduleFlush();
    return { ok: true, newActiveId };
  }

  markWorkspaceIsolated(workspaceId: string, resetData = true): Workspace | null {
    const idx = this.data.workspaces.findIndex((w) => w.id === workspaceId);
    if (idx < 0) return null;
    const updated: Workspace = {
      ...this.data.workspaces[idx],
      isolatedSession: true,
      setupCompleted: true,
      sessionMode: "isolated",
      syncedFromWorkspaceId: undefined,
    };
    this.data.workspaces[idx] = updated;
    if (resetData) {
      this.data.workspaceSettings[workspaceId] = cloneSettings();
      this.data.workspaceBookmarks[workspaceId] = [];
      this.data.workspaceHistory[workspaceId] = [];
      this.data.workspaceBrowseTime[workspaceId] = {};
      this.data.workspaceFavorites[workspaceId] = [];
      this.data.workspaceSitePermissions[workspaceId] = {};
    } else if (!this.data.workspaceSettings[workspaceId]) {
      this.data.workspaceSettings[workspaceId] = cloneSettings();
    }
    if (workspaceId === this.data.activeWorkspaceId) {
      this.syncActiveMirrors();
    }
    this.scheduleFlush();
    return updated;
  }

  syncWorkspaceSettingsAndData(sourceWorkspaceId: string, targetWorkspaceId: string): Workspace | null {
    const targetIdx = this.data.workspaces.findIndex((w) => w.id === targetWorkspaceId);
    if (targetIdx < 0) return null;
    if (!this.data.workspaces.some((w) => w.id === sourceWorkspaceId)) return null;

    this.data.workspaceSettings[targetWorkspaceId] = cloneSettings(
      this.getSettings(sourceWorkspaceId),
    );
    this.data.workspaceBookmarks[targetWorkspaceId] = cloneBookmarks(
      this.getBookmarks(sourceWorkspaceId),
    );
    this.data.workspaceHistory[targetWorkspaceId] = cloneHistory(
      this.getHistory(sourceWorkspaceId),
    );
    this.data.workspaceBrowseTime[targetWorkspaceId] = cloneBrowseTime(
      this.getBrowseTime(sourceWorkspaceId),
    );
    this.data.workspaceFavorites[targetWorkspaceId] = this.getFavorites(sourceWorkspaceId).map(
      (f) => ({ ...f, pinnedTabId: undefined }),
    );
    const srcPerms = this.getSitePermissions(sourceWorkspaceId);
    const clonedPerms: Record<string, Partial<Record<SitePermissionKind, PermissionDecision>>> = {};
    for (const [origin, map] of Object.entries(srcPerms)) {
      clonedPerms[origin] = { ...map };
    }
    this.data.workspaceSitePermissions[targetWorkspaceId] = clonedPerms;

    const updated: Workspace = {
      ...this.data.workspaces[targetIdx],
      isolatedSession: true,
      setupCompleted: true,
      sessionMode: "synced",
      syncedFromWorkspaceId: sourceWorkspaceId,
    };
    this.data.workspaces[targetIdx] = updated;
    if (targetWorkspaceId === this.data.activeWorkspaceId) {
      this.syncActiveMirrors();
    }
    this.scheduleFlush();
    return updated;
  }

  getPersistedTabs(): {
    tabs: PersistedTabRecord[];
    tabGroups: PersistedTabGroupRecord[];
    activeTabIndexByWorkspace: Record<string, number>;
  } {
    return {
      tabs: this.data.persistedTabs ?? [],
      tabGroups: this.data.persistedTabGroups ?? [],
      activeTabIndexByWorkspace: this.data.activeTabIndexByWorkspace ?? {},
    };
  }

  setPersistedTabs(
    tabs: PersistedTabRecord[],
    activeTabIndexByWorkspace: Record<string, number>,
    tabGroups: PersistedTabGroupRecord[] = [],
  ): void {
    this.data.persistedTabs = tabs
      .filter((t) => !isIncognitoWorkspace(t.workspaceId))
      .map((t) => ({ ...t }));
    this.data.persistedTabGroups = tabGroups
      .filter((g) => !isIncognitoWorkspace(g.workspaceId))
      .map((g) => ({
        ...g,
        tabIndices: [...g.tabIndices],
        ratios: { ...g.ratios },
      }));
    const filteredActiveIndex = { ...activeTabIndexByWorkspace };
    delete filteredActiveIndex[INCOGNITO_WORKSPACE_ID];
    this.data.activeTabIndexByWorkspace = filteredActiveIndex;
    this.scheduleFlush();
  }

  getSavedSessions(workspaceId?: string): SavedSessionCollection[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return [];
    if (!this.data.workspaceSavedSessions[wsId]) {
      this.data.workspaceSavedSessions[wsId] = [];
    }
    return this.data.workspaceSavedSessions[wsId];
  }

  saveSessionCollection(
    workspaceId: string,
    input: {
      name: string;
      tabs: Array<{ url: string; title: string; faviconUrl?: string }>;
      groups?: SavedSessionCollection["groups"];
    },
  ): SavedSessionCollection {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const list = this.getSavedSessions(wsId);
    const created: SavedSessionCollection = {
      id: `sess-${crypto.randomUUID().slice(0, 8)}`,
      workspaceId: wsId,
      name: input.name.trim() || `Session ${list.length + 1}`,
      createdAt: Date.now(),
      tabs: input.tabs.map((t) => ({ ...t })),
      groups: input.groups?.map((g) => ({
        ...g,
        tabIndices: [...g.tabIndices],
        ratios: { ...g.ratios },
      })),
    };
    if (isIncognitoWorkspace(wsId)) return created;
    list.unshift(created);
    if (list.length > 40) list.length = 40;
    this.scheduleFlush();
    return created;
  }

  deleteSavedSession(workspaceId: string, collectionId: string): SavedSessionCollection[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const next = this.getSavedSessions(wsId).filter((s) => s.id !== collectionId);
    this.data.workspaceSavedSessions[wsId] = next;
    this.scheduleFlush();
    return next;
  }

  getBookmarks(workspaceId?: string): BookmarkRecord[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) {
      return this.data.workspaceBookmarks[this.data.activeWorkspaceId] ?? [];
    }
    if (!this.data.workspaceBookmarks[wsId]) {
      this.data.workspaceBookmarks[wsId] = [];
    }
    return this.data.workspaceBookmarks[wsId];
  }

  toggleBookmark(
    url: string,
    title: string,
    workspaceId?: string,
    folder?: string,
  ): { added: boolean; bookmarks: BookmarkRecord[] } {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) {
      return { added: false, bookmarks: this.getBookmarks(wsId) };
    }
    const list = this.getBookmarks(wsId);
    const existingIdx = list.findIndex((b) => b.url === url);
    if (existingIdx >= 0) {
      list.splice(existingIdx, 1);
      if (wsId === this.data.activeWorkspaceId) this.data.bookmarks = list;
      this.scheduleFlush();
      return { added: false, bookmarks: list };
    }
    list.unshift({
      id: crypto.randomUUID(),
      url,
      title: title || url,
      folder: folder?.trim() || undefined,
      createdAt: Date.now(),
    });
    if (wsId === this.data.activeWorkspaceId) this.data.bookmarks = list;
    this.scheduleFlush();
    return { added: true, bookmarks: list };
  }

  updateBookmark(
    url: string,
    patch: { title?: string; folder?: string; pinnedToSpeedDial?: boolean },
    workspaceId?: string,
  ): BookmarkRecord[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const list = this.getBookmarks(wsId);
    const item = list.find((b) => b.url === url);
    if (item) {
      if (typeof patch.title === "string" && patch.title.trim()) {
        item.title = patch.title.trim();
      }
      if (patch.folder !== undefined) {
        item.folder = patch.folder.trim() || undefined;
      }
      if (typeof patch.pinnedToSpeedDial === "boolean") {
        item.pinnedToSpeedDial = patch.pinnedToSpeedDial;
      }
      if (wsId === this.data.activeWorkspaceId) this.data.bookmarks = list;
      this.scheduleFlush();
    }
    return list;
  }

  renameBookmarkFolder(from: string, to: string, workspaceId?: string): BookmarkRecord[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const list = this.getBookmarks(wsId);
    const cleanFrom = from.trim();
    const cleanTo = to.trim() || undefined;
    let changed = false;
    for (const b of list) {
      if ((b.folder || "") === cleanFrom) {
        b.folder = cleanTo;
        changed = true;
      }
    }
    if (changed) {
      if (wsId === this.data.activeWorkspaceId) this.data.bookmarks = list;
      this.scheduleFlush();
    }
    return list;
  }

  importBookmarks(
    items: Array<{ url: string; title: string; folder?: string }>,
    workspaceId?: string,
  ): { added: number; bookmarks: BookmarkRecord[] } {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const list = this.getBookmarks(wsId);
    const seen = new Set(list.map((b) => b.url));
    let added = 0;
    for (const item of items) {
      const cleanUrl = (item.url || "").trim();
      if (!cleanUrl || (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://"))) {
        continue;
      }
      if (seen.has(cleanUrl)) continue;
      seen.add(cleanUrl);
      list.push({
        id: crypto.randomUUID(),
        url: cleanUrl,
        title: (item.title || cleanUrl).trim(),
        folder: item.folder?.trim() || undefined,
        createdAt: Date.now(),
      });
      added += 1;
    }
    if (added > 0) {
      if (wsId === this.data.activeWorkspaceId) this.data.bookmarks = list;
      this.scheduleFlush();
    }
    return { added, bookmarks: list };
  }

  getSitePermissions(
    workspaceId?: string,
  ): Record<string, Partial<Record<SitePermissionKind, PermissionDecision>>> {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return {};
    if (!this.data.workspaceSitePermissions[wsId]) {
      this.data.workspaceSitePermissions[wsId] = {};
    }
    return this.data.workspaceSitePermissions[wsId];
  }

  getSitePermission(
    origin: string,
    permission: SitePermissionKind,
    workspaceId?: string,
  ): PermissionDecision {
    const map = this.getSitePermissions(workspaceId);
    return map[origin]?.[permission] ?? "ask";
  }

  setSitePermission(
    origin: string,
    permission: SitePermissionKind,
    decision: PermissionDecision,
    workspaceId?: string,
  ): Record<string, Partial<Record<SitePermissionKind, PermissionDecision>>> {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return {};
    const map = this.getSitePermissions(wsId);
    if (!map[origin]) {
      map[origin] = {};
    }
    if (decision === "ask") {
      delete map[origin][permission];
      if (Object.keys(map[origin]).length === 0) {
        delete map[origin];
      }
    } else {
      map[origin][permission] = decision;
    }
    this.scheduleFlush();
    return map;
  }

  clearSitePermissionsForOrigin(origin: string, workspaceId?: string): void {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return;
    const map = this.getSitePermissions(wsId);
    if (map[origin]) {
      delete map[origin];
      this.scheduleFlush();
    }
  }

  removeBookmark(url: string, workspaceId?: string): BookmarkRecord[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return this.getBookmarks(wsId);
    const next = this.getBookmarks(wsId).filter((b) => b.url !== url);
    this.data.workspaceBookmarks[wsId] = next;
    if (wsId === this.data.activeWorkspaceId) this.data.bookmarks = next;
    this.scheduleFlush();
    return next;
  }

  getHistory(workspaceId?: string): HistoryRecord[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return [];
    if (!this.data.workspaceHistory[wsId]) {
      this.data.workspaceHistory[wsId] = [];
    }
    return this.data.workspaceHistory[wsId];
  }

  recordHistory(url: string, title: string, workspaceId?: string): HistoryRecord[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return [];
    const list = this.getHistory(wsId);
    if (!url || url.startsWith("browzzer://") || url === "about:blank") {
      return list;
    }
    const now = Date.now();
    const latest = list[0];
    if (latest) {
      const sameUrlQuick = latest.url === url && now - latest.visitedAt < 5000;
      const sameRouteQuick = (() => {
        if (now - latest.visitedAt >= 12000) return false;
        try {
          const prev = new URL(latest.url);
          const next = new URL(url);
          return (
            prev.origin === next.origin &&
            prev.pathname === next.pathname &&
            (!title ||
              !latest.title ||
              title === latest.title ||
              prev.searchParams.get("q") === next.searchParams.get("q"))
          );
        } catch {
          return false;
        }
      })();
      if (sameUrlQuick || sameRouteQuick) {
        latest.url = url;
        if (title && title !== url) {
          latest.title = title;
        }
        latest.visitedAt = now;
        if (wsId === this.data.activeWorkspaceId) this.data.history = list;
        this.scheduleFlush();
        return list;
      }
    }
    list.unshift({
      id: crypto.randomUUID(),
      url,
      title: title || url,
      visitedAt: now,
    });
    if (list.length > 1000) {
      list.length = 1000;
    }
    if (wsId === this.data.activeWorkspaceId) this.data.history = list;
    this.scheduleFlush();
    return list;
  }

  clearHistory(workspaceId?: string, opts?: ClearHistoryOptions): HistoryRecord[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const list = this.data.workspaceHistory[wsId] ?? [];
    const hasFilter = Boolean(
      opts &&
        (typeof opts.beforeTimestamp === "number" ||
          typeof opts.sinceTimestamp === "number" ||
          Boolean(opts.host?.trim())),
    );

    let next: HistoryRecord[] = [];
    if (hasFilter && opts) {
      const targetHost = opts.host?.trim().toLowerCase().replace(/^www\./, "") || "";
      next = list.filter((entry) => {
        let hostMatch = true;
        if (targetHost) {
          try {
            const parsed = new URL(entry.url);
            const h = (parsed.hostname.replace(/^www\./, "") || parsed.protocol.replace(":", "")).toLowerCase();
            hostMatch = h === targetHost;
          } catch {
            hostMatch = entry.url.toLowerCase().includes(targetHost);
          }
        }
        const matchesBefore =
          typeof opts.beforeTimestamp === "number" ? entry.visitedAt <= opts.beforeTimestamp : true;
        const matchesSince =
          typeof opts.sinceTimestamp === "number" ? entry.visitedAt >= opts.sinceTimestamp : true;
        const shouldRemove = hostMatch && matchesBefore && matchesSince;
        return !shouldRemove;
      });
    }

    this.data.workspaceHistory[wsId] = next;
    if (wsId === this.data.activeWorkspaceId) this.data.history = next;
    this.scheduleFlush();
    return next;
  }

  getDownloads(): DownloadRecord[] {
    return this.data.downloads;
  }

  upsertDownload(record: DownloadRecord): DownloadRecord[] {
    const idx = this.data.downloads.findIndex((d) => d.id === record.id);
    if (idx >= 0) {
      this.data.downloads[idx] = record;
    } else {
      this.data.downloads.unshift(record);
    }
    if (this.data.downloads.length > 200) {
      this.data.downloads.length = 200;
    }
    this.scheduleFlush();
    return this.data.downloads;
  }

  updateDownload(id: string, patch: Partial<DownloadRecord>): DownloadRecord[] {
    const idx = this.data.downloads.findIndex((d) => d.id === id);
    if (idx >= 0) {
      this.data.downloads[idx] = { ...this.data.downloads[idx], ...patch };
      this.scheduleFlush();
    }
    return this.data.downloads;
  }

  clearDownloads(): DownloadRecord[] {
    this.data.downloads = this.data.downloads.filter((d) => d.state === "progressing");
    this.scheduleFlush();
    return this.data.downloads;
  }

  getSavedExtensionPaths(): string[] {
    return Array.isArray(this.data.extensionPaths) ? [...this.data.extensionPaths] : [];
  }

  addExtensionPath(dirPath: string): string[] {
    const clean = path.resolve(dirPath);
    const list = new Set(this.getSavedExtensionPaths().map((p) => path.resolve(p)));
    list.add(clean);
    this.data.extensionPaths = [...list];
    this.scheduleFlush();
    return this.data.extensionPaths;
  }

  removeExtensionPath(dirPath: string): string[] {
    const clean = path.resolve(dirPath).toLowerCase();
    this.data.extensionPaths = this.getSavedExtensionPaths().filter(
      (p) => path.resolve(p).toLowerCase() !== clean,
    );
    this.scheduleFlush();
    return this.data.extensionPaths;
  }

  getPinnedExtensionIds(): string[] {
    return Array.isArray(this.data.pinnedExtensionIds) ? [...this.data.pinnedExtensionIds] : [];
  }

  togglePinnedExtension(extensionId: string): boolean {
    const set = new Set(this.getPinnedExtensionIds());
    let pinned: boolean;
    if (set.has(extensionId)) {
      set.delete(extensionId);
      pinned = false;
    } else {
      set.add(extensionId);
      pinned = true;
    }
    this.data.pinnedExtensionIds = [...set];
    this.scheduleFlush();
    return pinned;
  }

  getInstalledApps(): InstalledWebApp[] {
    return Array.isArray(this.data.installedApps) ? [...this.data.installedApps] : [];
  }

  installWebApp(input: {
    name: string;
    startUrl: string;
    scopeOrigin: string;
    iconUrl?: string;
    themeColor?: string;
    workspaceId: string;
  }): InstalledWebApp {
    if (!Array.isArray(this.data.installedApps)) {
      this.data.installedApps = [];
    }
    const wsId = this.resolveWorkspaceId(input.workspaceId);
    const existing = this.data.installedApps.find(
      (a) => a.scopeOrigin === input.scopeOrigin && a.workspaceId === wsId,
    );
    if (existing) {
      existing.name = input.name.trim() || existing.name;
      existing.startUrl = input.startUrl;
      if (input.iconUrl) existing.iconUrl = input.iconUrl;
      if (input.themeColor) existing.themeColor = input.themeColor;
      this.scheduleFlush();
      return { ...existing };
    }
    const created: InstalledWebApp = {
      id: `app-${crypto.randomUUID().slice(0, 8)}`,
      name: input.name.trim() || input.scopeOrigin,
      startUrl: input.startUrl,
      scopeOrigin: input.scopeOrigin,
      iconUrl: input.iconUrl,
      themeColor: input.themeColor,
      workspaceId: wsId,
      installedAt: Date.now(),
    };
    this.data.installedApps.unshift(created);
    this.scheduleFlush();
    return { ...created };
  }

  removeInstalledApp(appId: string): InstalledWebApp[] {
    if (!Array.isArray(this.data.installedApps)) return [];
    this.data.installedApps = this.data.installedApps.filter((a) => a.id !== appId);
    this.scheduleFlush();
    return this.getInstalledApps();
  }

  getBlockedTotal(): number {
    return this.data.blockedTotal;
  }

  incrementBlockedTotal(delta = 1): number {
    this.data.blockedTotal += delta;
    this.scheduleFlush();
    return this.data.blockedTotal;
  }

  getAgentVisits(): AgentVisitEntry[] {
    return this.data.agentVisits;
  }

  pushAgentVisit(entry: AgentVisitEntry): void {
    const cutoff = Date.now() - 35 * 24 * 60 * 60 * 1000;
    this.data.agentVisits.push(entry);
    if (this.data.agentVisits.length > 5000) {
      this.data.agentVisits = this.data.agentVisits.filter((v) => v.recordedAt >= cutoff);
    }
    this.scheduleFlush();
  }

  getPendingRateAlerts(): Array<{ text: string; timestamp: string }> {
    return this.data.pendingRateAlerts;
  }

  pushRateAlert(text: string): void {
    this.data.pendingRateAlerts.push({
      text,
      timestamp: new Date().toLocaleTimeString(),
    });
    this.scheduleFlush();
  }

  consumeRateAlerts(): Array<{ text: string; timestamp: string }> {
    const copy = [...this.data.pendingRateAlerts];
    if (copy.length > 0) {
      this.data.pendingRateAlerts = [];
      this.scheduleFlush();
    }
    return copy;
  }

  // ── Browse Time ───────────────────────────────────────────────────────

  private todayKey(): string {
    return new Date().toISOString().slice(0, 10);
  }

  getBrowseTime(workspaceId?: string): Record<string, BrowseTimeRecord> {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return {};
    if (!this.data.workspaceBrowseTime[wsId]) {
      this.data.workspaceBrowseTime[wsId] = {};
    }
    return this.data.workspaceBrowseTime[wsId];
  }

  getBrowseTimeList(workspaceId?: string): BrowseTimeRecord[] {
    return Object.values(this.getBrowseTime(workspaceId)).sort((a, b) => b.todayMs - a.todayMs);
  }

  recordBrowseTime(
    domain: string,
    durationMs: number,
    faviconUrl?: string,
    workspaceId?: string,
  ): void {
    if (!domain || durationMs <= 0) return;
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return;
    const map = this.getBrowseTime(wsId);
    const cleanFavicon = faviconUrl && faviconUrl.length < 2048 ? faviconUrl : undefined;
    const today = this.todayKey();
    const existing = map[domain];
    const now = Date.now();

    if (existing) {
      const storedDate = existing.lastVisit
        ? new Date(existing.lastVisit).toISOString().slice(0, 10)
        : "";
      const isNewDay = storedDate !== today;
      map[domain] = {
        ...existing,
        todayMs: isNewDay ? durationMs : existing.todayMs + durationMs,
        totalMs: existing.totalMs + durationMs,
        lastVisit: now,
        todayVisits: isNewDay ? 1 : existing.todayVisits,
        totalVisits: existing.totalVisits,
        faviconUrl: cleanFavicon || existing.faviconUrl,
      };
    } else {
      map[domain] = {
        domain,
        faviconUrl: cleanFavicon,
        todayMs: durationMs,
        totalMs: durationMs,
        lastVisit: now,
        todayVisits: 1,
        totalVisits: 1,
      };
    }
    if (wsId === this.data.activeWorkspaceId) this.data.browseTime = map;
    this.scheduleFlush();
  }

  recordBrowseVisit(domain: string, faviconUrl?: string, workspaceId?: string): void {
    if (!domain) return;
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return;
    const map = this.getBrowseTime(wsId);
    const cleanFavicon = faviconUrl && faviconUrl.length < 2048 ? faviconUrl : undefined;
    const today = this.todayKey();
    const existing = map[domain];
    const now = Date.now();
    if (existing) {
      const storedDate = existing.lastVisit
        ? new Date(existing.lastVisit).toISOString().slice(0, 10)
        : "";
      const isNewDay = storedDate !== today;
      map[domain] = {
        ...existing,
        lastVisit: now,
        todayVisits: isNewDay ? 1 : existing.todayVisits + 1,
        totalVisits: existing.totalVisits + 1,
        todayMs: isNewDay ? 0 : existing.todayMs,
        faviconUrl: cleanFavicon || existing.faviconUrl,
      };
    } else {
      map[domain] = {
        domain,
        faviconUrl: cleanFavicon,
        todayMs: 0,
        totalMs: 0,
        lastVisit: now,
        todayVisits: 1,
        totalVisits: 1,
      };
    }
    if (wsId === this.data.activeWorkspaceId) this.data.browseTime = map;
    this.scheduleFlush();
  }

  resetBrowseTime(workspaceId?: string): void {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return;
    this.data.workspaceBrowseTime[wsId] = {};
    if (wsId === this.data.activeWorkspaceId) this.data.browseTime = {};
    this.scheduleFlush();
  }

  getSpotifyTokens(): SpotifyStoredTokens | null {
    return this.data.spotifyTokens ?? null;
  }

  getFavorites(workspaceId?: string): WorkspaceFavorite[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return [];
    return this.data.workspaceFavorites[wsId] ?? [];
  }

  addFavorite(
    workspaceId: string,
    fav: { url: string; title: string; faviconUrl?: string; pinnedTabId?: string },
  ): WorkspaceFavorite[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    if (isIncognitoWorkspace(wsId)) return [];
    const list = [...(this.data.workspaceFavorites[wsId] ?? [])];
    const existing = list.find((f) => f.url === fav.url);
    if (existing) {
      existing.title = fav.title || existing.title;
      existing.faviconUrl = fav.faviconUrl || existing.faviconUrl;
      if (fav.pinnedTabId) existing.pinnedTabId = fav.pinnedTabId;
    } else {
      list.push({
        id: `fav-${crypto.randomUUID().slice(0, 8)}`,
        url: fav.url,
        title: fav.title || fav.url,
        faviconUrl: fav.faviconUrl,
        pinnedTabId: fav.pinnedTabId,
      });
    }
    this.data.workspaceFavorites[wsId] = list.slice(0, 12);
    this.scheduleFlush();
    return this.data.workspaceFavorites[wsId];
  }

  removeFavorite(workspaceId: string, favoriteId: string): WorkspaceFavorite[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const list = (this.data.workspaceFavorites[wsId] ?? []).filter((f) => f.id !== favoriteId);
    this.data.workspaceFavorites[wsId] = list;
    this.scheduleFlush();
    return list;
  }

  linkFavoriteTab(workspaceId: string, favoriteId: string, tabId: string | undefined): void {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const list = this.data.workspaceFavorites[wsId];
    if (!list) return;
    const item = list.find((f) => f.id === favoriteId);
    if (item) {
      item.pinnedTabId = tabId;
      this.scheduleFlush();
    }
  }

  setSpotifyTokens(tokens: SpotifyStoredTokens | null): void {
    this.data.spotifyTokens = tokens;
    this.scheduleFlush();
  }

  private serializeForDisk(): PersistedAppData {
    const encryptedWorkspaceSettings: Record<string, BrowserSettings> = {};
    for (const [wsId, wsSet] of Object.entries(this.data.workspaceSettings)) {
      encryptedWorkspaceSettings[wsId] = {
        ...wsSet,
        ai: {
          ...wsSet.ai,
          apiKey: encryptSecretField(wsSet.ai.apiKey, this.secretStorage),
        },
      };
    }
    return {
      ...this.data,
      settings: {
        ...this.data.settings,
        ai: {
          ...this.data.settings.ai,
          apiKey: encryptSecretField(this.data.settings.ai.apiKey, this.secretStorage),
        },
      },
      workspaceSettings: encryptedWorkspaceSettings,
      spotifyTokens: this.data.spotifyTokens
        ? {
            ...this.data.spotifyTokens,
            accessToken: encryptSecretField(
              this.data.spotifyTokens.accessToken,
              this.secretStorage,
            ),
            refreshToken: encryptSecretField(
              this.data.spotifyTokens.refreshToken,
              this.secretStorage,
            ),
          }
        : null,
    };
  }

  flushSync(): void {
    if (this.ephemeral) return;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.serializeForDisk(), null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmp, this.filePath);
  }

  private scheduleFlush(): void {
    if (this.ephemeral) return;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      try {
        this.flushSync();
      } catch {
        // Non-fatal background flush error
      }
    }, 150);
  }
}
