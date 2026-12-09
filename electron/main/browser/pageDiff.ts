export const DIFF_BUDGET_RATIO = 0.65;
export const MAX_LCS_PRODUCT = 200_000;

export interface PageSnapshotState {
  url: string;
  lines: string[];
  loaderId?: string;
}

export interface PageDifferFormatOptions {
  full?: boolean;
  loaderId?: string;
}

export interface PageDifferStats {
  totalCalls: number;
  unchangedHits: number;
  diffsEmitted: number;
  fullFallbacks: number;
  totalBytesSaved: number;
}

export interface PageDifferFormatResult {
  text: string;
  kind: "unchanged" | "diff" | "full";
  reason?:
    | "first_view"
    | "forced_full"
    | "url_changed"
    | "loader_changed"
    | "budget_or_size_guard";
  bytesSaved: number;
}

export interface PageDiffer {
  reset(): void;
  getState(): PageSnapshotState | undefined;
  getStats(): PageDifferStats;
  format(url: string, text: string, options?: PageDifferFormatOptions): string;
  formatDetailed(
    url: string,
    text: string,
    options?: PageDifferFormatOptions,
  ): PageDifferFormatResult;
}

/**
 * Checks whether two URLs refer to the same underlying document
 * (identical origin + pathname + search, ignoring #hash fragment churn).
 */
export function sameDocument(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.origin === ub.origin && ua.pathname === ub.pathname && ua.search === ub.search;
  } catch {
    return false;
  }
}

/**
 * Computes exact removed and added lines on trimmed middle slices via a flat
 * bottom-up `Uint32Array` suffix LCS DP table, returning `null` if `m * n > 200_000`.
 */
export function lcsDiff(
  oldMid: string[],
  newMid: string[],
  maxProduct = MAX_LCS_PRODUCT,
): { removed: string[]; added: string[] } | null {
  const m = oldMid.length;
  const n = newMid.length;
  if (m * n > maxProduct) return null;

  const width = n + 1;
  const dp = new Uint32Array((m + 1) * width);

  for (let i = m - 1; i >= 0; i--) {
    const row = i * width;
    const nextRow = (i + 1) * width;
    const oldLine = oldMid[i];
    for (let j = n - 1; j >= 0; j--) {
      if (oldLine === newMid[j]) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const removed: string[] = [];
  const added: string[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldMid[i] === newMid[j]) {
      i++;
      j++;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
      removed.push(oldMid[i]);
      i++;
    } else {
      added.push(newMid[j]);
      j++;
    }
  }
  while (i < m) removed.push(oldMid[i++]);
  while (j < n) added.push(newMid[j++]);

  return { removed, added };
}

/**
 * Trims common prefix/suffix lines, runs bounded LCS on changed slices,
 * and rejects diffs exceeding `0.65` changed-line ratio or full-page char size.
 */
export function computeLineDiff(prev: string[], next: string[]): string | null {
  let prefix = 0;
  const minLen = Math.min(prev.length, next.length);
  while (prefix < minLen && prev[prefix] === next[prefix]) {
    prefix++;
  }

  if (prefix === prev.length && prefix === next.length) {
    return "";
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    prev[prev.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix++;
  }

  const oldMid = prev.slice(prefix, prev.length - suffix);
  const newMid = next.slice(prefix, next.length - suffix);

  const lcs = lcsDiff(oldMid, newMid);
  if (!lcs) return null;

  const { removed, added } = lcs;
  if (removed.length === 0 && added.length === 0) return "";

  const diffSize = removed.length + added.length;
  if (next.length > 0 && diffSize > next.length * DIFF_BUDGET_RATIO) {
    return null;
  }

  const parts: string[] = [];
  if (removed.length > 0) {
    parts.push(`Removed (${removed.length} lines):`);
    for (const line of removed) parts.push(`- ${line}`);
  }
  if (added.length > 0) {
    parts.push(`Added (${added.length} lines):`);
    for (const line of added) parts.push(`+ ${line}`);
  }

  const output = parts.join("\n");
  const nextChars = next.reduce((total, line) => total + line.length + 1, 0);
  if (nextChars > 0 && output.length > nextChars) {
    return null;
  }

  return output;
}

/**
 * Single-document incremental page differ maintaining `PageSnapshotState`.
 */
export function createPageDiffer(): PageDiffer {
  let last: PageSnapshotState | undefined;
  const stats: PageDifferStats = {
    totalCalls: 0,
    unchangedHits: 0,
    diffsEmitted: 0,
    fullFallbacks: 0,
    totalBytesSaved: 0,
  };

  return {
    reset() {
      last = undefined;
    },
    getState() {
      return last;
    },
    getStats() {
      return { ...stats };
    },
    format(url: string, text: string, options?: PageDifferFormatOptions): string {
      return this.formatDetailed(url, text, options).text;
    },
    formatDetailed(
      url: string,
      text: string,
      options?: PageDifferFormatOptions,
    ): PageDifferFormatResult {
      stats.totalCalls += 1;
      const normalized = text.replace(/\r\n/g, "\n");
      const lines = normalized.split("\n");
      const fullPayloadLength = 6 + url.length + normalized.length;
      const fullPayload = () => `URL: ${url}\n${normalized}`;
      const prev = last;
      last = { url, lines, loaderId: options?.loaderId };

      if (!prev) {
        stats.fullFallbacks += 1;
        return { text: fullPayload(), kind: "full", reason: "first_view", bytesSaved: 0 };
      }
      if (options?.full) {
        stats.fullFallbacks += 1;
        return { text: fullPayload(), kind: "full", reason: "forced_full", bytesSaved: 0 };
      }
      if (options?.loaderId && prev.loaderId && options.loaderId !== prev.loaderId) {
        stats.fullFallbacks += 1;
        return { text: fullPayload(), kind: "full", reason: "loader_changed", bytesSaved: 0 };
      }
      if (!sameDocument(prev.url, url)) {
        stats.fullFallbacks += 1;
        return { text: fullPayload(), kind: "full", reason: "url_changed", bytesSaved: 0 };
      }

      const diff = computeLineDiff(prev.lines, lines);
      if (diff === "") {
        stats.unchangedHits += 1;
        const unchangedText = `URL: ${url}\n(page unchanged)`;
        const bytesSaved = Math.max(0, fullPayloadLength - unchangedText.length);
        stats.totalBytesSaved += bytesSaved;
        return {
          text: unchangedText,
          kind: "unchanged",
          bytesSaved,
        };
      }
      if (diff !== null) {
        stats.diffsEmitted += 1;
        const diffText = `URL: ${url}\n(changes since previous view; call tab_read with full=true for full page)\n${diff}`;
        const bytesSaved = Math.max(0, fullPayloadLength - diffText.length);
        stats.totalBytesSaved += bytesSaved;
        return {
          text: diffText,
          kind: "diff",
          bytesSaved,
        };
      }

      stats.fullFallbacks += 1;
      return {
        text: fullPayload(),
        kind: "full",
        reason: "budget_or_size_guard",
        bytesSaved: 0,
      };
    },
  };
}

/**
 * Per-tab baseline registry storing isolated `PageSnapshotState` keyed by `tabId`.
 */
export class TabPageDiffer {
  private readonly differs = new Map<string, PageDiffer>();

  private getOrCreate(tabId: string): PageDiffer {
    let existing = this.differs.get(tabId);
    if (!existing) {
      existing = createPageDiffer();
      this.differs.set(tabId, existing);
    }
    return existing;
  }

  format(
    tabId: string,
    url: string,
    text: string,
    options?: PageDifferFormatOptions,
  ): string {
    return this.getOrCreate(tabId).format(url, text, options);
  }

  formatDetailed(
    tabId: string,
    url: string,
    text: string,
    options?: PageDifferFormatOptions,
  ): PageDifferFormatResult {
    return this.getOrCreate(tabId).formatDetailed(url, text, options);
  }

  reset(tabId?: string): void {
    if (tabId !== undefined) {
      this.differs.get(tabId)?.reset();
      return;
    }
    for (const differ of this.differs.values()) {
      differ.reset();
    }
  }

  delete(tabId: string): boolean {
    return this.differs.delete(tabId);
  }

  getState(tabId: string): PageSnapshotState | undefined {
    return this.differs.get(tabId)?.getState();
  }

  getStats(tabId?: string): PageDifferStats {
    if (tabId !== undefined) {
      return (
        this.differs.get(tabId)?.getStats() ?? {
          totalCalls: 0,
          unchangedHits: 0,
          diffsEmitted: 0,
          fullFallbacks: 0,
          totalBytesSaved: 0,
        }
      );
    }
    const agg: PageDifferStats = {
      totalCalls: 0,
      unchangedHits: 0,
      diffsEmitted: 0,
      fullFallbacks: 0,
      totalBytesSaved: 0,
    };
    for (const d of this.differs.values()) {
      const s = d.getStats();
      agg.totalCalls += s.totalCalls;
      agg.unchangedHits += s.unchangedHits;
      agg.diffsEmitted += s.diffsEmitted;
      agg.fullFallbacks += s.fullFallbacks;
      agg.totalBytesSaved += s.totalBytesSaved;
    }
    return agg;
  }
}

export function createTabPageDiffer(): TabPageDiffer {
  return new TabPageDiffer();
}
