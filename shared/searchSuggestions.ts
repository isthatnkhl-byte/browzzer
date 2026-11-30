import type { BookmarkRecord, HistoryRecord, TabSnapshot } from "./types";

export interface SearchSuggestionItem {
  id: string;
  kind: "tab" | "query" | "history" | "bookmark" | "search";
  label: string;
  subtitle?: string;
  targetUrl?: string;
  tabId?: string;
  faviconUrl?: string;
  queryText: string;
}

/**
 * Extracts the human search query from Google / DuckDuckGo / Bing search URLs in history.
 */
export function extractSearchQueryFromUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const isSearchHost =
      host === "www.google.com" ||
      host === "google.com" ||
      host === "duckduckgo.com" ||
      host === "www.bing.com" ||
      host === "bing.com";
    if (!isSearchHost) return null;
    if (host.includes("google") && !parsed.pathname.startsWith("/search")) return null;
    if (host.includes("bing") && !parsed.pathname.startsWith("/search")) return null;
    const q = parsed.searchParams.get("q")?.trim();
    return q ? q : null;
  } catch {
    return null;
  }
}

function cleanDisplayHostPath(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./, "");
    const suffix = `${u.pathname === "/" ? "" : u.pathname}${u.search}`;
    const full = `${host}${suffix}`;
    return full.length > 72 ? `${full.slice(0, 71)}…` : full;
  } catch {
    return rawUrl;
  }
}

function scoreMatch(needle: string, ...haystacks: Array<string | undefined>): number {
  if (!needle) return 1;
  const q = needle.toLowerCase();
  let best = 0;
  for (const h of haystacks) {
    if (!h) continue;
    const text = h.toLowerCase();
    if (text === q) best = Math.max(best, 100);
    else if (text.startsWith(q)) best = Math.max(best, 80);
    else {
      const stripped = text.replace(/^https?:\/\/(www\.)?/, "");
      if (stripped.startsWith(q)) best = Math.max(best, 75);
      else if (text.includes(q)) best = Math.max(best, 45);
    }
  }
  return best;
}

/**
 * Builds ranked Omnibox & New-Tab suggestions prioritizing:
 * 1. Matching open tabs (`kind: "tab"`)
 * 2. Previous search queries extracted from history (`kind: "query"`)
 * 3. Visited history pages & bookmarks (`kind: "history"` / `"bookmark"`)
 * 4. Remote search engine autocomplete (`kind: "search"`)
 */
export function buildCombinedSuggestions(opts: {
  query: string;
  tabs: TabSnapshot[];
  activeTabId?: string | null;
  history: HistoryRecord[];
  bookmarks: BookmarkRecord[];
  remoteSuggestions?: string[];
  limit?: number;
}): SearchSuggestionItem[] {
  const limit = opts.limit ?? 8;
  const q = opts.query.trim();
  const isInternalQuery = q.startsWith("browzzer://");
  if (isInternalQuery) return [];

  const localCandidates: Array<{ score: number; order: number; item: SearchSuggestionItem }> = [];
  const seenUrls = new Set<string>();
  const seenQueries = new Set<string>();
  let order = 0;

  // 1. Open tabs (skip internal newtab and currently focused tab unless explicitly matching)
  for (const tab of opts.tabs) {
    if (!tab.url || tab.url.startsWith("browzzer://")) continue;
    if (!q && tab.id === opts.activeTabId) continue;
    const s = scoreMatch(q, tab.title, tab.url);
    if (s <= 0) continue;
    seenUrls.add(tab.url);
    localCandidates.push({
      score: s + 22,
      order: order++,
      item: {
        id: `tab:${tab.id}`,
        kind: "tab",
        label: tab.title || cleanDisplayHostPath(tab.url),
        subtitle: cleanDisplayHostPath(tab.url),
        targetUrl: tab.url,
        tabId: tab.id,
        faviconUrl: tab.faviconUrl,
        queryText: tab.url,
      },
    });
  }

  // 2. Bookmarks (high relevance)
  for (const bm of opts.bookmarks) {
    if (!bm.url || seenUrls.has(bm.url)) continue;
    const s = scoreMatch(q, bm.title, bm.url);
    if (s <= 0) continue;
    seenUrls.add(bm.url);
    localCandidates.push({
      score: s + 14,
      order: order++,
      item: {
        id: `bm:${bm.id}`,
        kind: "bookmark",
        label: bm.title || cleanDisplayHostPath(bm.url),
        subtitle: cleanDisplayHostPath(bm.url),
        targetUrl: bm.url,
        queryText: bm.url,
      },
    });
  }

  // 3. History: extract previous search queries AND visited non-SERP URLs/indexes
  for (const h of opts.history) {
    if (!h.url || h.url.startsWith("browzzer://")) continue;
    const prevSearch = extractSearchQueryFromUrl(h.url);
    if (prevSearch) {
      const qKey = prevSearch.toLowerCase();
      if (!seenQueries.has(qKey)) {
        const s = scoreMatch(q, prevSearch);
        if (s > 0) {
          seenQueries.add(qKey);
          localCandidates.push({
            score: s + 16,
            order: order++,
            item: {
              id: `query:${qKey}`,
              kind: "query",
              label: prevSearch,
              subtitle: "Previous search",
              queryText: prevSearch,
            },
          });
        }
      }
      continue;
    }

    if (seenUrls.has(h.url)) continue;
    const s = scoreMatch(q, h.title, h.url);
    if (s <= 0) continue;
    seenUrls.add(h.url);
    localCandidates.push({
      score: s + 10,
      order: order++,
      item: {
        id: `hist:${h.id}`,
        kind: "history",
        label: h.title || cleanDisplayHostPath(h.url),
        subtitle: cleanDisplayHostPath(h.url),
        targetUrl: h.url,
        queryText: h.url,
      },
    });
  }

  localCandidates.sort((a, b) => b.score - a.score || a.order - b.order);
  const results: SearchSuggestionItem[] = localCandidates.slice(0, limit).map((c) => c.item);

  // 4. Remote live search suggestions appended AFTER tabs/history/previous searches
  if (q && results.length < limit && opts.remoteSuggestions) {
    for (const raw of opts.remoteSuggestions) {
      const clean = raw.trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seenQueries.has(key)) continue;
      seenQueries.add(key);
      results.push({
        id: `search:${key}`,
        kind: "search",
        label: clean,
        queryText: clean,
      });
      if (results.length >= limit) break;
    }
  }

  return results;
}
