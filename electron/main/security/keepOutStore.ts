import crypto from "node:crypto";
import type { BrowzzerDatabasePort } from "../ports/storage";

export const MAX_KEEP_OUT_RULES = 100;

export type KeepOutRuleKind = "host" | "origin" | "prefix";
export type KeepOutScope = "domain" | "local" | "computer";

export interface KeepOutRule {
  id: string;
  pattern: string;
  kind: KeepOutRuleKind;
  note: string;
  strict: boolean;
  createdAt: string;
}

export interface KeepOutScopeHint {
  id: string;
  scope: Exclude<KeepOutScope, "domain">;
  entry: string;
  note: string;
  createdAt: string;
}

export class KeepOutBlockedError extends Error {
  readonly pattern: string;
  constructor(pattern: string, url?: string) {
    let targetLabel = "";
    try {
      if (url) targetLabel = new URL(url).hostname;
    } catch {
      targetLabel = "";
    }
    super(
      `Access blocked by owner Keep-Out rule "${pattern}"${targetLabel ? ` (${targetLabel})` : ""}.`,
    );
    this.name = "KeepOutBlockedError";
    this.pattern = pattern;
  }
}

export function normalizeKeepOutPattern(rawInput: string): {
  pattern: string;
  kind: KeepOutRuleKind;
} {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 200 || /[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    throw new Error("Enter a valid domain, origin, or URL prefix (1–200 characters, no spaces).");
  }

  // Origin / full URL form: https://mail.corp.internal[:8443][/prefix]
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error("Invalid URL in Keep-Out rule.");
    }
    if (!parsed.hostname) {
      throw new Error("Keep-Out URL must include a hostname.");
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    if (cleanPath && cleanPath !== "/") {
      const normalized = `${parsed.origin.toLowerCase()}${cleanPath}`;
      return { pattern: normalized, kind: "prefix" };
    }
    return { pattern: parsed.origin.toLowerCase(), kind: "origin" };
  }

  // Bare wildcard host (*.internal.corp) or host/prefix (github.com/private-org)
  const withoutWildcard = trimmed.replace(/^\*\./, "");
  const slashIdx = withoutWildcard.indexOf("/");
  if (slashIdx > 0) {
    const hostPart = withoutWildcard.slice(0, slashIdx).toLowerCase();
    const pathPart = withoutWildcard.slice(slashIdx).replace(/\/+$/, "");
    if (!/^[a-z0-9.-]+(?::\d+)?$/.test(hostPart) || !hostPart.includes(".") && hostPart !== "localhost") {
      throw new Error("Invalid host/path Keep-Out pattern.");
    }
    return { pattern: `${hostPart}${pathPart}`, kind: "prefix" };
  }

  const host = withoutWildcard.toLowerCase().replace(/\.$/, "");
  if (!host || !/^(?:localhost|\[?[a-z0-9:.-]+\]?)(?::\d+)?$/.test(host)) {
    throw new Error("Invalid Keep-Out domain or host.");
  }
  return { pattern: host, kind: "host" };
}

function hostMatches(candidateHost: string, ruleHost: string): boolean {
  const host = candidateHost.toLowerCase().replace(/^\[|\]$/g, "");
  const target = ruleHost.toLowerCase().replace(/^\[|\]$/g, "");
  return host === target || host.endsWith(`.${target}`);
}

export function matchesKeepOutRule(rawUrl: string, rule: Pick<KeepOutRule, "pattern" | "kind">): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  if (rule.kind === "origin") {
    return parsed.origin.toLowerCase() === rule.pattern.toLowerCase();
  }

  if (rule.kind === "prefix") {
    if (/^https?:\/\//i.test(rule.pattern)) {
      const ruleUrl = new URL(rule.pattern);
      if (parsed.origin.toLowerCase() !== ruleUrl.origin.toLowerCase()) {
        return false;
      }
      const p = parsed.pathname.toLowerCase();
      const rp = ruleUrl.pathname.toLowerCase();
      return p === rp || p.startsWith(`${rp}/`);
    }
    const slashIdx = rule.pattern.indexOf("/");
    const ruleHostPort = rule.pattern.slice(0, slashIdx);
    const rulePath = rule.pattern.slice(slashIdx).toLowerCase();
    const [ruleHost, rulePort] = ruleHostPort.split(":");
    if (!hostMatches(parsed.hostname, ruleHost!)) return false;
    if (rulePort && parsed.port !== rulePort) return false;
    const p = parsed.pathname.toLowerCase();
    return p === rulePath || p.startsWith(`${rulePath}/`);
  }

  // kind === "host"
  const [ruleHost, rulePort] = rule.pattern.split(":");
  if (rulePort && parsed.port !== rulePort) {
    return false;
  }
  return hostMatches(parsed.hostname, ruleHost!);
}

/**
 * Persistent Domain/Origin/Path Keep-Out Firewall (`keep_out_rules`),
 * enforcing owner-configured hard boundaries across agent tabs, screenshots,
 * `tab_list`, `web_search`, `fetch_content`, and network redirects.
 */
export class KeepOutStore {
  private readonly database?: BrowzzerDatabasePort;
  private readonly ownerId: string;
  private cache: KeepOutRule[] = [];

  constructor(opts: { database?: BrowzzerDatabasePort; ownerId?: string } = {}) {
    this.database = opts.database;
    this.ownerId = opts.ownerId ?? "owner-local";
    this.reload();
  }

  private reload(): void {
    if (!this.database || this.database.isClosed()) return;
    try {
      const rows = this.database.primary.all<{
        id: string;
        pattern: string;
        note: string;
        strict?: number;
        created_at: string;
      }>(
        `SELECT id, pattern, note, strict, created_at
         FROM keep_out_rules
         WHERE owner_id = ? AND kind = 'domain'
         ORDER BY created_at DESC`,
        this.ownerId,
      );
      this.cache = rows.map((r) => {
        let matchKind: KeepOutRuleKind = "host";
        try {
          matchKind = normalizeKeepOutPattern(r.pattern).kind;
        } catch {
          // Keep safe default host match
        }
        return {
          id: r.id,
          pattern: r.pattern,
          kind: matchKind,
          note: r.note ?? "",
          strict: Boolean(r.strict),
          createdAt: r.created_at,
        };
      });
    } catch {
      // Table may not exist yet before boot migration completes
    }
  }

  listRules(): KeepOutRule[] {
    return this.cache.map((r) => ({ ...r }));
  }

  addRule(rawPattern: string, note = "", options: { strict?: boolean } = {}): KeepOutRule[] {
    const { pattern, kind } = normalizeKeepOutPattern(rawPattern);
    const cleanNote = note.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200);
    const strictFlag = options.strict === true;
    const existing = this.cache.find((r) => r.pattern === pattern);
    if (!existing && this.cache.length >= MAX_KEEP_OUT_RULES) {
      throw new Error(
        `The Keep-Out list already has ${MAX_KEEP_OUT_RULES} rules. Remove old rules in Settings first.`,
      );
    }

    const id = existing?.id ?? crypto.randomUUID();
    const createdAt = existing?.createdAt ?? new Date().toISOString();

    if (this.database && !this.database.isClosed()) {
      this.database.transactionSync((tx) => {
        tx.run(
          `INSERT INTO keep_out_rules(id, owner_id, kind, pattern, note, strict, created_at)
           VALUES(?, ?, 'domain', ?, ?, ?, ?)
           ON CONFLICT(owner_id, kind, pattern) DO UPDATE SET
             note = excluded.note,
             strict = excluded.strict`,
          id,
          this.ownerId,
          pattern,
          cleanNote,
          strictFlag ? 1 : 0,
          createdAt,
        );
      });
    }

    if (existing) {
      existing.kind = kind;
      existing.note = cleanNote;
      existing.strict = strictFlag;
    } else {
      this.cache.unshift({ id, pattern, kind, note: cleanNote, strict: strictFlag, createdAt });
    }
    return this.listRules();
  }

  removeRule(patternOrId: string): KeepOutRule[] {
    const target = patternOrId.trim();
    if (!target) return this.listRules();

    let normalizedPattern = target;
    try {
      normalizedPattern = normalizeKeepOutPattern(target).pattern;
    } catch {
      // May be a UUID id
    }

    if (this.database && !this.database.isClosed()) {
      this.database.transactionSync((tx) => {
        tx.run(
          `DELETE FROM keep_out_rules WHERE owner_id = ? AND kind = 'domain' AND (id = ? OR pattern = ? OR pattern = ?)`,
          this.ownerId,
          target,
          target,
          normalizedPattern,
        );
      });
    }

    this.cache = this.cache.filter(
      (r) => r.id !== target && r.pattern !== target && r.pattern !== normalizedPattern,
    );
    return this.listRules();
  }

  matchUrl(rawUrl: string): KeepOutRule | null {
    if (!rawUrl || this.cache.length === 0) return null;
    for (const rule of this.cache) {
      if (matchesKeepOutRule(rawUrl, rule)) {
        return { ...rule };
      }
    }
    return null;
  }

  isBlocked(rawUrl: string): boolean {
    return this.matchUrl(rawUrl) !== null;
  }

  /**
   * Matches only rules where the owner explicitly opted into strict blocking
   * (restricting manual user tabs too, while non-strict rules leave manual tabs open).
   */
  isStrictlyBlocked(rawUrl: string): boolean {
    if (!rawUrl || this.cache.length === 0) return false;
    for (const rule of this.cache) {
      if (rule.strict && matchesKeepOutRule(rawUrl, rule)) {
        return true;
      }
    }
    return false;
  }

  listScopeHints(scope: Exclude<KeepOutScope, "domain">): KeepOutScopeHint[] {
    if (!this.database || this.database.isClosed()) return [];
    const rows = this.database.primary.all<{
      id: string;
      pattern: string;
      note: string;
      created_at: string;
    }>(
      `SELECT id, pattern, note, created_at
       FROM keep_out_rules
       WHERE owner_id = ? AND kind = ?
       ORDER BY created_at DESC`,
      this.ownerId,
      scope,
    );
    return rows.map((r) => ({
      id: r.id,
      scope,
      entry: r.pattern,
      note: r.note ?? "",
      createdAt: r.created_at,
    }));
  }

  addScopeHint(
    scope: Exclude<KeepOutScope, "domain">,
    rawEntry: string,
    note = "",
  ): KeepOutScopeHint[] {
    const entry = rawEntry.replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!entry || entry.length > 512) {
      throw new Error("Keep-Out entry must be between 1 and 512 characters.");
    }
    const cleanNote = note.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200);
    if (this.database && !this.database.isClosed()) {
      const existing = this.listScopeHints(scope);
      const hit = existing.find((item) => item.entry === entry);
      if (!hit && existing.length >= MAX_KEEP_OUT_RULES) {
        const noun = scope === "local" ? "folders" : "apps";
        throw new Error(
          `The Keep-Out list already has ${MAX_KEEP_OUT_RULES} ${noun}. The owner can remove some in Settings.`,
        );
      }
      const id = hit?.id ?? crypto.randomUUID();
      const createdAt = hit?.createdAt ?? new Date().toISOString();
      this.database.transactionSync((tx) => {
        tx.run(
          `INSERT INTO keep_out_rules(id, owner_id, kind, pattern, note, strict, created_at)
           VALUES(?, ?, ?, ?, ?, 0, ?)
           ON CONFLICT(owner_id, kind, pattern) DO UPDATE SET note = excluded.note`,
          id,
          this.ownerId,
          scope,
          entry,
          cleanNote,
          createdAt,
        );
      });
    }
    return this.listScopeHints(scope);
  }

  removeScopeHint(
    scope: Exclude<KeepOutScope, "domain">,
    entryOrId: string,
  ): KeepOutScopeHint[] {
    const target = entryOrId.trim();
    if (target && this.database && !this.database.isClosed()) {
      this.database.transactionSync((tx) => {
        tx.run(
          `DELETE FROM keep_out_rules WHERE owner_id = ? AND kind = ? AND (id = ? OR pattern = ?)`,
          this.ownerId,
          scope,
          target,
          target,
        );
      });
    }
    return this.listScopeHints(scope);
  }

  assertAllowed(rawUrl: string): void {
    const hit = this.matchUrl(rawUrl);
    if (hit) {
      throw new KeepOutBlockedError(hit.pattern, rawUrl);
    }
  }
}

export function createKeepOutStore(opts: {
  database?: BrowzzerDatabasePort;
  ownerId?: string;
} = {}): KeepOutStore {
  return new KeepOutStore(opts);
}
