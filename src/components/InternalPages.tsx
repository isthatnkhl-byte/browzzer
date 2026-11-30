import React, { useEffect, useMemo, useState } from "react";
import {
  buildCombinedSuggestions,
  type SearchSuggestionItem,
} from "../../shared/searchSuggestions";
import type {
  AdblockStats,
  BookmarkRecord,
  BrowseTimeRecord,
  BrowserSettings,
  DownloadRecord,
  ExtensionInfo,
  HistoryRecord,
  TabSnapshot,
  VaultEntryView,
} from "../../shared/types";
import { IconChevronRight, IconClock, IconNewTabMark, IconSearch, SiteLogo } from "./Icons";
import { SuggestionList } from "./SuggestionList";

interface InternalPagesProps {
  url: string;
  settings: BrowserSettings;
  tabs?: TabSnapshot[];
  activeTabId?: string | null;
  bookmarks: BookmarkRecord[];
  history: HistoryRecord[];
  downloads: DownloadRecord[];
  adblock: AdblockStats;
  extensions: ExtensionInfo[];
  browseTime?: { records: BrowseTimeRecord[]; todayTotalMs: number; allTimeTotalMs: number };
  onNavigate: (input: string) => void;
  onFocusTab?: (tabId: string) => void;
  onSuggestSearch?: (query: string) => Promise<string[]>;
  onUpdateSettings: (patch: Partial<BrowserSettings>) => void;
  onRemoveBookmark: (url: string) => void;
  onClearHistory: () => void;
  onClearDownloads: () => void;
  onResetBrowseTime?: () => void;
  onCancelDownload?: (id: string) => void;
  onOpenDownloadFile?: (path: string) => void;
  onOpenDownloadFolder: (path: string) => void;
  onLoadExtension: () => void;
  onRemoveExtension: (extensionId: string) => void;
  onToggleAdblockSite: (siteUrl: string, blocked: boolean) => void;
  vaultEntries?: VaultEntryView[];
  vaultEncryptionAvailable?: boolean;
  onDeleteVaultEntry?: (entryId: string) => void;
  onCopyVaultPassword?: (entryId: string) => void;
}

const ACCENTS: Array<{ id: BrowserSettings["accentPreset"]; label: string; hex: string }> = [
  { id: "violet", label: "Violet", hex: "#8b5cf6" },
  { id: "cobalt", label: "Cobalt", hex: "#3b82f6" },
  { id: "emerald", label: "Emerald", hex: "#10b981" },
  { id: "indigo", label: "Indigo", hex: "#6366f1" },
  { id: "amber", label: "Amber", hex: "#f59e0b" },
  { id: "rose", label: "Rose", hex: "#ec4899" },
];

function formatUrlParts(rawUrl: string): { host: string; path: string; badge: string } {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./, "") || u.protocol.replace(":", "");
    const pathPart = `${u.pathname === "/" ? "" : u.pathname}${u.search}${u.hash}`;
    return {
      host,
      path: pathPart || "/",
      badge: (host[0] || "B").toUpperCase(),
    };
  } catch {
    return { host: rawUrl, path: "", badge: "B" };
  }
}

function getDayGroupLabel(timestamp: number): string {
  const d = new Date(timestamp);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfItemDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfItemDay) / 86400000);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function deduplicateDisplayHistory(items: HistoryRecord[]): HistoryRecord[] {
  const result: HistoryRecord[] = [];
  for (const item of items) {
    const prev = result[result.length - 1];
    if (prev && Math.abs(prev.visitedAt - item.visitedAt) < 15000 && prev.title === item.title) {
      try {
        const a = new URL(prev.url);
        const b = new URL(item.url);
        if (a.origin === b.origin && a.pathname === b.pathname) {
          continue;
        }
      } catch {
        // Keep entry if URL cannot parse
      }
    }
    result.push(item);
  }
  return result;
}

function formatDuration(ms: number): string {
  if (ms <= 0) return "0s";
  const totalSecs = Math.floor(ms / 1000);
  const hours = Math.floor(totalSecs / 3600);
  const minutes = Math.floor((totalSecs % 3600) / 60);
  const seconds = totalSecs % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

export const InternalPages: React.FC<InternalPagesProps> = ({
  url,
  settings,
  tabs = [],
  activeTabId,
  bookmarks,
  history,
  downloads,
  adblock,
  extensions,
  browseTime,
  onNavigate,
  onFocusTab,
  onSuggestSearch,
  onUpdateSettings,
  onRemoveBookmark,
  onClearHistory,
  onClearDownloads,
  onResetBrowseTime,
  onCancelDownload,
  onOpenDownloadFile,
  onOpenDownloadFolder,
  onLoadExtension,
  onRemoveExtension,
  onToggleAdblockSite,
  vaultEntries = [],
  vaultEncryptionAvailable = true,
  onDeleteVaultEntry,
  onCopyVaultPassword,
}) => {
  const [query, setQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [remoteNewtabSuggests, setRemoteNewtabSuggests] = useState<string[]>([]);
  const [selectedNewtabIdx, setSelectedNewtabIdx] = useState(-1);
  const [historyQuery, setHistoryQuery] = useState("");
  const [vaultQuery, setVaultQuery] = useState("");
  const [copiedVaultId, setCopiedVaultId] = useState<string | null>(null);
  const [timeQuery, setTimeQuery] = useState("");
  const [timeSort, setTimeSort] = useState<"today" | "visits" | "total">("today");
  const route = url.replace("browzzer://", "").toLowerCase();

  useEffect(() => {
    setSelectedNewtabIdx(-1);
    const trimmed = query.trim();
    if (!searchFocused || !trimmed || !onSuggestSearch) {
      setRemoteNewtabSuggests([]);
      return;
    }
    const t = setTimeout(() => {
      void onSuggestSearch(trimmed).then((res) => {
        if (Array.isArray(res)) setRemoteNewtabSuggests(res);
      });
    }, 160);
    return () => clearTimeout(t);
  }, [query, searchFocused, onSuggestSearch]);

  const newtabSuggestions = useMemo(
    () =>
      searchFocused
        ? buildCombinedSuggestions({
            query,
            tabs,
            activeTabId,
            history,
            bookmarks,
            remoteSuggestions: remoteNewtabSuggests,
            limit: 7,
          })
        : [],
    [searchFocused, query, tabs, activeTabId, history, bookmarks, remoteNewtabSuggests],
  );

  const selectNewtabSuggestion = (item: SearchSuggestionItem) => {
    setSearchFocused(false);
    setSelectedNewtabIdx(-1);
    if (item.kind === "tab" && item.tabId && onFocusTab) {
      onFocusTab(item.tabId);
      return;
    }
    onNavigate(item.targetUrl || item.queryText);
  };

  if (route === "settings") {
    return (
      <div className="internal-page">
        <h2>Browser &amp; AI Settings</h2>

        <div className="card">
          <strong>Appearance &amp; Search</strong>
          <div className="row-between">
            <span>Theme Mode</span>
            <select
              className="field-select"
              style={{ width: 180 }}
              value={settings.theme}
              onChange={(e) => onUpdateSettings({ theme: e.target.value as "dark" | "light" })}
            >
              <option value="dark">Refined Graphite (Dark)</option>
              <option value="light">Warm Porcelain (Light)</option>
            </select>
          </div>
          <div className="row-between">
            <span>Accent Color</span>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {ACCENTS.map((a) => {
                const active = settings.accentPreset === a.id;
                return (
                  <button
                    key={a.id}
                    className="pill-btn"
                    style={{
                      borderColor: active ? a.hex : undefined,
                      background: active ? `${a.hex}24` : undefined,
                    }}
                    onClick={() => onUpdateSettings({ accentPreset: a.id })}
                  >
                    <span className="accent-swatch" style={{ background: a.hex }} />
                    {a.label}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="row-between">
            <span>Default Search Engine</span>
            <select
              className="field-select"
              style={{ width: 180 }}
              value={settings.searchEngine}
              onChange={(e) =>
                onUpdateSettings({
                  searchEngine: e.target.value as BrowserSettings["searchEngine"],
                })
              }
            >
              <option value="google">Google</option>
              <option value="duckduckgo">DuckDuckGo</option>
              <option value="bing">Bing</option>
            </select>
          </div>
          <div className="row-between">
            <span>Show Bookmarks Bar</span>
            <input
              type="checkbox"
              checked={settings.showBookmarksBar}
              onChange={(e) => onUpdateSettings({ showBookmarksBar: e.target.checked })}
            />
          </div>
          <div className="row-between">
            <div>
              <span>Device Interface Mode</span>
              <div style={{ color: "var(--text-muted)", fontSize: 11 }}>
                Switch between Desktop, Android, and iOS web layouts. Websites serve real mobile layouts and features instead of just stretching.
              </div>
            </div>
            <select
              className="field-select"
              style={{ width: 180 }}
              value={settings.mobileEmulation || "none"}
              onChange={(e) =>
                onUpdateSettings({
                  mobileEmulation: e.target.value as "none" | "android" | "ios",
                })
              }
            >
              <option value="none">Desktop Mode (Default)</option>
              <option value="android">Android Mode (Pixel Chrome)</option>
              <option value="ios">iOS Mode (iPhone Safari)</option>
            </select>
          </div>
          <div className="row-between">
            <div>
              <span>Smart Tab Hibernation</span>
              <div style={{ color: "var(--text-muted)", fontSize: 11 }}>
                Unloads inactive background tabs to reclaim memory while preserving tabs, titles, and state.
              </div>
            </div>
            <select
              className="field-select"
              style={{ width: 180 }}
              value={settings.hibernationTimeoutMinutes ?? 20}
              onChange={(e) =>
                onUpdateSettings({
                  hibernationTimeoutMinutes: Number(e.target.value),
                })
              }
            >
              <option value={0}>Off (Never sleep)</option>
              <option value={5}>After 5 minutes</option>
              <option value={15}>After 15 minutes</option>
              <option value={20}>After 20 minutes (Default)</option>
              <option value={30}>After 30 minutes</option>
              <option value={60}>After 1 hour</option>
            </select>
          </div>
          <div className="row-between">
            <span>Privacy Adblock Shield ({adblock.ruleCount} tracker rules)</span>
            <input
              type="checkbox"
              checked={settings.adblockEnabled}
              onChange={(e) => onUpdateSettings({ adblockEnabled: e.target.checked })}
            />
          </div>
        </div>

        <div className="card">
          <strong>AI Engine &amp; Agent Controls</strong>
          <div className="row-between">
            <span>Provider</span>
            <select
              className="field-select"
              style={{ width: 220 }}
              value={settings.ai.provider}
              onChange={(e) =>
                onUpdateSettings({
                  ai: {
                    ...settings.ai,
                    provider: e.target.value as BrowserSettings["ai"]["provider"],
                  },
                })
              }
            >
              <option value="anthropic">Anthropic Messages API</option>
              <option value="openai">OpenAI Chat Completions</option>
              <option value="gemini">Google Gemini API</option>
              <option value="ollama">Ollama Local (OpenAI-Compatible)</option>
              <option value="claude-acp">Local Claude CLI Subprocess</option>
            </select>
          </div>
          <div className="row-between">
            <span>Model</span>
            <input
              className="field-input"
              style={{ width: 260 }}
              value={settings.ai.model}
              onChange={(e) =>
                onUpdateSettings({ ai: { ...settings.ai, model: e.target.value } })
              }
            />
          </div>
          <div className="row-between">
            <span>API Key (stored locally)</span>
            <input
              type="password"
              className="field-input"
              style={{ width: 260 }}
              placeholder={settings.ai.provider === "ollama" ? "Optional for local Ollama" : "Paste provider API key"}
              value={settings.ai.apiKey}
              onChange={(e) =>
                onUpdateSettings({ ai: { ...settings.ai, apiKey: e.target.value } })
              }
            />
          </div>
          <div className="row-between">
            <span>Attach Active-Tab Screenshot to AI Turns</span>
            <input
              type="checkbox"
              checked={settings.ai.includeActiveTabScreenshot}
              onChange={(e) =>
                onUpdateSettings({
                  ai: { ...settings.ai, includeActiveTabScreenshot: e.target.checked },
                })
              }
            />
          </div>
          <div className="row-between">
            <span>Adaptive Per-Domain Navigation Rate Limiter</span>
            <input
              type="checkbox"
              checked={settings.ai.rateLimiterEnabled}
              onChange={(e) =>
                onUpdateSettings({
                  ai: { ...settings.ai, rateLimiterEnabled: e.target.checked },
                })
              }
            />
          </div>
        </div>
      </div>
    );
  }

  if (route === "browsetime") {
    const records = browseTime?.records ?? [];
    const todayTotalMs = browseTime?.todayTotalMs ?? 0;
    const allTimeTotalMs = browseTime?.allTimeTotalMs ?? 0;
    const todayActive = records.filter((r) => r.todayMs > 0);
    const topDomainToday = records.length > 0 ? [...records].sort((a, b) => b.todayMs - a.todayMs)[0] : null;

    const q = timeQuery.trim().toLowerCase();
    const filteredRecords = records
      .filter((r) => !q || r.domain.toLowerCase().includes(q))
      .sort((a, b) => {
        if (timeSort === "visits") return b.todayVisits - a.todayVisits || b.totalVisits - a.totalVisits;
        if (timeSort === "total") return b.totalMs - a.totalMs;
        return b.todayMs - a.todayMs;
      });

    return (
      <div className="internal-page">
        <div className="row-between" style={{ flexWrap: "wrap", gap: 12 }}>
          <div>
            <h2 style={{ margin: 0, display: "flex", alignItems: "center", gap: 8 }}>
              <IconClock size={20} />
              Browse Time &amp; User Stats
            </h2>
            <span style={{ color: "var(--text-muted)", fontSize: 12 }}>
              Real-time daily screen time and usage analytics per website
            </span>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <div className="history-search">
              <IconSearch size={13} />
              <input
                value={timeQuery}
                onChange={(e) => setTimeQuery(e.target.value)}
                placeholder="Filter website..."
              />
            </div>
            <select
              className="field-select"
              style={{ width: 155, height: 28, fontSize: 12 }}
              value={timeSort}
              onChange={(e) => setTimeSort(e.target.value as "today" | "visits" | "total")}
            >
              <option value="today">Sort: Today's Time</option>
              <option value="visits">Sort: Today's Visits</option>
              <option value="total">Sort: All-Time Time</option>
            </select>
            {onResetBrowseTime && (
              <button
                className="pill-btn"
                style={{ fontSize: 11.5 }}
                onClick={() => {
                  if (window.confirm("Reset all recorded browse time statistics?")) {
                    onResetBrowseTime();
                  }
                }}
              >
                Reset Stats
              </button>
            )}
          </div>
        </div>

        {/* KPI Summary Cards */}
        <div className="browsetime-stats-grid">
          <div className="browsetime-kpi-card">
            <span className="browsetime-kpi-label">Today's Screen Time</span>
            <span className="browsetime-kpi-val" style={{ color: "var(--accent)" }}>
              {formatDuration(todayTotalMs)}
            </span>
            <span className="browsetime-kpi-sub">
              {todayActive.length} active site{todayActive.length === 1 ? "" : "s"} today
            </span>
          </div>

          <div className="browsetime-kpi-card">
            <span className="browsetime-kpi-label">All-Time Screen Time</span>
            <span className="browsetime-kpi-val">
              {formatDuration(allTimeTotalMs)}
            </span>
            <span className="browsetime-kpi-sub">
              Across {records.length} tracked site{records.length === 1 ? "" : "s"}
            </span>
          </div>

          <div className="browsetime-kpi-card">
            <span className="browsetime-kpi-label">Top Site Today</span>
            <span className="browsetime-kpi-val" style={{ fontSize: 18, textOverflow: "ellipsis", overflow: "hidden", whiteSpace: "nowrap" }}>
              {topDomainToday && topDomainToday.todayMs > 0 ? topDomainToday.domain : "None yet"}
            </span>
            <span className="browsetime-kpi-sub">
              {topDomainToday && topDomainToday.todayMs > 0 ? `${formatDuration(topDomainToday.todayMs)} spent today` : "No visits today"}
            </span>
          </div>

          <div className="browsetime-kpi-card">
            <span className="browsetime-kpi-label">Mode &amp; Tracking</span>
            <span className="browsetime-kpi-val" style={{ fontSize: 18, textTransform: "capitalize" }}>
              {settings.mobileEmulation === "none" ? "Desktop Mode" : `${settings.mobileEmulation} Mode`}
            </span>
            <span className="browsetime-kpi-sub">
              Auto-tracked per active tab
            </span>
          </div>
        </div>

        {/* Website Breakdown */}
        <div className="card" style={{ padding: "8px 16px" }}>
          {filteredRecords.length === 0 ? (
            <div style={{ padding: "32px 16px", textAlign: "center", color: "var(--text-muted)" }}>
              <div style={{ marginBottom: 8, display: "inline-block" }}>
                <IconClock size={32} />
              </div>
              <div style={{ fontSize: 14, fontWeight: 500, color: "var(--text-primary)" }}>
                {records.length === 0 ? "No browsing time recorded yet" : "No websites match your filter"}
              </div>
              <div style={{ fontSize: 12, marginTop: 4 }}>
                {records.length === 0
                  ? "As you browse, Browzzer measures active time on each website so you can monitor your digital wellness."
                  : "Try clearing your search query to see all tracked websites."}
              </div>
            </div>
          ) : (
            filteredRecords.map((item) => {
              const percent = todayTotalMs > 0 ? Math.min(100, Math.round((item.todayMs / todayTotalMs) * 100)) : 0;
              return (
                <div key={item.domain} className="history-row" style={{ padding: "12px 8px" }}>
                  <button
                    className="history-btn"
                    style={{ flex: 1 }}
                    onClick={() => onNavigate(`https://${item.domain}`)}
                    title={`Open https://${item.domain}`}
                  >
                    <span className="history-badge">
                      <SiteLogo pageUrl={`https://${item.domain}`} size={16} />
                    </span>
                    <div className="history-text" style={{ flex: 1, minWidth: 0 }}>
                      <div className="row-between" style={{ marginBottom: 2 }}>
                        <span className="history-title" style={{ fontWeight: 600 }}>{item.domain}</span>
                        <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                          <span className="browsetime-badge-today">
                            Today: {formatDuration(item.todayMs)}
                          </span>
                          <span className="browsetime-badge-muted">
                            Total: {formatDuration(item.totalMs)}
                          </span>
                        </div>
                      </div>
                      <div className="browsetime-bar-wrap">
                        <div
                          className="browsetime-bar-fill"
                          style={{ width: `${Math.max(item.todayMs > 0 ? 3 : 0, percent)}%` }}
                        />
                      </div>
                      <div className="row-between" style={{ marginTop: 4, fontSize: 11, color: "var(--text-muted)" }}>
                        <span>{item.todayVisits} visit{item.todayVisits === 1 ? "" : "s"} today ({item.totalVisits} all-time)</span>
                        <span>{percent}% of today's screen time</span>
                      </div>
                    </div>
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    );
  }

  if (route === "history") {
    const cleanHistory = deduplicateDisplayHistory(history);
    const q = historyQuery.trim().toLowerCase();
    const filteredHistory = q
      ? cleanHistory.filter(
          (item) =>
            item.title.toLowerCase().includes(q) || item.url.toLowerCase().includes(q),
        )
      : cleanHistory;

    const grouped = new Map<string, HistoryRecord[]>();
    for (const item of filteredHistory.slice(0, 200)) {
      const label = getDayGroupLabel(item.visitedAt);
      const list = grouped.get(label) ?? [];
      list.push(item);
      grouped.set(label, list);
    }

    return (
      <div className="internal-page">
        <div className="history-toolbar">
          <div style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
            <h2 style={{ margin: 0 }}>Browsing History</h2>
            <span style={{ color: "var(--text-muted)", fontSize: 12 }}>
              {filteredHistory.length} {filteredHistory.length === 1 ? "visit" : "visits"}
            </span>
          </div>
          <div className="history-actions">
            <label className="history-search">
              <IconSearch size={13} />
              <input
                value={historyQuery}
                onChange={(e) => setHistoryQuery(e.target.value)}
                placeholder="Filter by title or URL..."
              />
            </label>
            <button
              className="pill-btn"
              onClick={onClearHistory}
              disabled={history.length === 0}
            >
              Clear History
            </button>
          </div>
        </div>

        {filteredHistory.length === 0 ? (
          <div className="card">
            <span style={{ color: "var(--text-muted)" }}>
              {history.length === 0
                ? "No visited pages recorded yet."
                : "No history entries match your search filter."}
            </span>
          </div>
        ) : (
          [...grouped.entries()].map(([dayLabel, entries]) => (
            <div key={dayLabel} className="history-group">
              <div className="history-group-header">
                <span>{dayLabel}</span>
                <span>{entries.length}</span>
              </div>
              <div className="history-list">
                {entries.map((item) => {
                  const parts = formatUrlParts(item.url);
                  return (
                    <div key={item.id} className="history-row" title={item.url}>
                      <button
                        className="history-btn"
                        onClick={() => onNavigate(item.url)}
                      >
                        <span className="history-badge">
                          <SiteLogo pageUrl={item.url} size={16} />
                        </span>
                        <div className="history-text">
                          <span className="history-title">{item.title || parts.host}</span>
                          <div className="history-url-line">
                            <span className="history-domain">{parts.host}</span>
                            {parts.path && <span className="history-path">{parts.path}</span>}
                          </div>
                        </div>
                      </button>
                      <span className="history-time">
                        {new Date(item.visitedAt).toLocaleTimeString([], {
                          hour: "numeric",
                          minute: "2-digit",
                        })}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ))
        )}
      </div>
    );
  }

  if (route === "bookmarks") {
    return (
      <div className="internal-page">
        <div className="history-toolbar">
          <h2 style={{ margin: 0 }}>Bookmarks</h2>
          <span style={{ color: "var(--text-muted)", fontSize: 12 }}>
            {bookmarks.length} saved
          </span>
        </div>
        {bookmarks.length === 0 ? (
          <div className="card">
            <span style={{ color: "var(--text-muted)" }}>
              No bookmarks yet. Click the star button in the omnibox to save any page.
            </span>
          </div>
        ) : (
          <div className="history-list">
            {bookmarks.map((b) => {
              const parts = formatUrlParts(b.url);
              return (
                <div key={b.id} className="history-row" title={b.url}>
                  <button
                    className="history-btn"
                    onClick={() => onNavigate(b.url)}
                  >
                    <span className="history-badge">
                      <SiteLogo pageUrl={b.url} size={16} />
                    </span>
                    <div className="history-text">
                      <span className="history-title">{b.title || parts.host}</span>
                      <div className="history-url-line">
                        <span className="history-domain">{parts.host}</span>
                        {parts.path && <span className="history-path">{parts.path}</span>}
                      </div>
                    </div>
                  </button>
                  <button
                    className="pill-btn"
                    style={{ flexShrink: 0 }}
                    onClick={() => onRemoveBookmark(b.url)}
                  >
                    Remove
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  if (route === "downloads") {
    return (
      <div className="internal-page">
        <div className="row-between">
          <h2>Downloads</h2>
          <button className="pill-btn" onClick={onClearDownloads}>
            Clear Completed
          </button>
        </div>
        <div className="card">
          {downloads.length === 0 ? (
            <span style={{ color: "var(--text-muted)" }}>No file downloads yet.</span>
          ) : (
            downloads.map((d) => (
              <div key={d.id} className="row-between">
                <div>
                  <strong>{d.filename}</strong>
                  <div style={{ color: "var(--text-muted)", fontSize: 11 }}>
                    {d.state} • {(d.receivedBytes / 1024).toFixed(1)} KB
                    {d.totalBytes > 0 ? ` / ${(d.totalBytes / 1024).toFixed(1)} KB` : ""}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                  {d.state === "progressing" && onCancelDownload && (
                    <button className="pill-btn" onClick={() => onCancelDownload(d.id)}>
                      Cancel
                    </button>
                  )}
                  {d.savePath && d.state === "completed" && onOpenDownloadFile && (
                    <button className="pill-btn primary" onClick={() => onOpenDownloadFile(d.savePath)}>
                      Open
                    </button>
                  )}
                  {d.savePath && (
                    <button className="pill-btn" onClick={() => onOpenDownloadFolder(d.savePath)}>
                      Show in Folder
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    );
  }

  if (route === "extensions") {
    return (
      <div className="internal-page">
        <div className="row-between">
          <div>
            <h2>Extensions &amp; Shield Handoff</h2>
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              Load Chromium MV3 extensions and manage third-party adblocker conflicts cleanly.
            </div>
          </div>
          <button className="pill-btn primary" onClick={onLoadExtension}>
            Load Unpacked Extension
          </button>
        </div>
        {adblock.exceptedSites.length > 0 && (
          <div className="card">
            <strong>Shield Site Exceptions ({adblock.exceptedSites.length})</strong>
            {adblock.exceptedSites.map((site) => (
              <div key={site} className="row-between">
                <span>{site}</span>
                <button
                  className="pill-btn"
                  onClick={() => onToggleAdblockSite(`https://${site}`, true)}
                >
                  Re-enable Shield
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="card">
          {extensions.length === 0 ? (
            <span style={{ color: "var(--text-muted)" }}>
              No unpacked extensions loaded yet.
            </span>
          ) : (
            extensions.map((ext) => (
              <div key={ext.id} className="row-between">
                <div>
                  <strong>{ext.name}</strong>{" "}
                  <span style={{ color: "var(--text-muted)", fontSize: 11 }}>
                    v{ext.version} ({ext.id})
                  </span>
                  {ext.isAdblocker && (
                    <div style={{ color: "var(--warn)", fontSize: 11 }}>
                      External adblocker detected — Browzzer Shield can handle blocking natively.
                    </div>
                  )}
                </div>
                <button className="pill-btn" onClick={() => onRemoveExtension(ext.id)}>
                  Remove
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    );
  }

  if (route === "passwords") {
    const filteredVault = vaultEntries.filter((e) => {
      const q = vaultQuery.trim().toLowerCase();
      if (!q) return true;
      return e.origin.toLowerCase().includes(q) || e.username.toLowerCase().includes(q);
    });
    return (
      <div className="internal-page">
        <div className="row-between">
          <div>
            <h2>Workspace Password Vault</h2>
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              {vaultEncryptionAvailable
                ? "Encrypted locally using your OS keychain (safeStorage). Scoped per workspace."
                : "Stored locally per workspace."}
            </div>
          </div>
          <span className="pill-btn">{vaultEntries.length} saved</span>
        </div>
        {vaultEntries.length > 0 && (
          <input
            className="text-input"
            value={vaultQuery}
            onChange={(e) => setVaultQuery(e.target.value)}
            placeholder="Filter saved logins by site or username..."
          />
        )}
        <div className="card">
          {filteredVault.length === 0 ? (
            <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
              {vaultEntries.length === 0
                ? "No saved passwords in this workspace yet. Sign in on any website and click Save on the vault prompt."
                : "No saved logins match your filter."}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {filteredVault.map((entry) => (
                <div
                  key={entry.id}
                  className="row-between"
                  style={{
                    padding: "10px 12px",
                    borderRadius: 10,
                    background: "rgba(255,255,255,0.03)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                    <strong style={{ fontSize: 13 }}>{entry.origin}</strong>
                    <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                      {entry.username} • Updated {new Date(entry.updatedAt).toLocaleDateString()}
                    </span>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    {onCopyVaultPassword && (
                      <button
                        className="pill-btn"
                        onClick={() => {
                          onCopyVaultPassword(entry.id);
                          setCopiedVaultId(entry.id);
                          setTimeout(() => {
                            setCopiedVaultId((cur) => (cur === entry.id ? null : cur));
                          }, 2000);
                        }}
                      >
                        {copiedVaultId === entry.id ? "Copied! (30s auto-clear)" : "Copy Password"}
                      </button>
                    )}
                    {onDeleteVaultEntry && (
                      <button
                        className="pill-btn"
                        style={{ color: "var(--danger)" }}
                        onClick={() => onDeleteVaultEntry(entry.id)}
                      >
                        Delete
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  // Default: browzzer://newtab
  return (
    <div className="newtab-hero">
      <div className="newtab-center-mark">
        <IconNewTabMark size={44} />
      </div>

      <div className="newtab-search-wrap">
        <form
          className="newtab-search-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (selectedNewtabIdx >= 0 && newtabSuggestions[selectedNewtabIdx]) {
              selectNewtabSuggestion(newtabSuggestions[selectedNewtabIdx]);
            } else if (query.trim()) {
              onNavigate(query.trim());
            }
          }}
        >
          <IconSearch size={15} />
          <input
            value={query}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => setTimeout(() => setSearchFocused(false), 160)}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (newtabSuggestions.length === 0) return;
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelectedNewtabIdx((i) => (i + 1) % newtabSuggestions.length);
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelectedNewtabIdx((i) =>
                  i <= 0 ? newtabSuggestions.length - 1 : i - 1,
                );
              } else if (e.key === "Escape") {
                setSearchFocused(false);
                setSelectedNewtabIdx(-1);
              }
            }}
            placeholder={`Search ${settings.searchEngine === "google" ? "Google" : settings.searchEngine} or enter URL...`}
            autoFocus
          />
          <button type="submit" className="newtab-submit-btn" aria-label="Search or Navigate">
            <IconChevronRight size={16} />
          </button>
        </form>
        {newtabSuggestions.length > 0 && (
          <div className="newtab-suggest-panel">
            <SuggestionList
              items={newtabSuggestions}
              selectedIndex={selectedNewtabIdx}
              onSelect={selectNewtabSuggestion}
            />
          </div>
        )}
      </div>

      <div className="quick-chips">
        <button className="newtab-quick-pill" onClick={() => onNavigate("browzzer://bookmarks")}>
          Bookmarks
        </button>
        <button className="newtab-quick-pill" onClick={() => onNavigate("browzzer://history")}>
          History
        </button>
        <button className="newtab-quick-pill" onClick={() => onNavigate("browzzer://browsetime")}>
          Browse Time
        </button>
        <button className="newtab-quick-pill" onClick={() => onNavigate("browzzer://downloads")}>
          Downloads
        </button>
        <button className="newtab-quick-pill" onClick={() => onNavigate("browzzer://extensions")}>
          Extensions
        </button>
        <button className="newtab-quick-pill" onClick={() => onNavigate("browzzer://settings")}>
          Settings
        </button>
        <button className="newtab-quick-pill" onClick={() => onNavigate("browzzer://passwords")}>
          Passwords
        </button>
      </div>
    </div>
  );
};
