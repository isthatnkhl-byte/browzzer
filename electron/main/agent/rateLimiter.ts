import crypto from "node:crypto";
import type { AppStore } from "../storage/appStore";

export type LinkedInFamily =
  | "member_profile"
  | "people_search"
  | "sales_lead"
  | "sales_search"
  | "sales_other"
  | "recruiter_profile"
  | "recruiter_search"
  | "recruiter_other"
  | "other";

interface DomainPolicy {
  pacing: "steady" | "adaptive";
  baseDelayMs: number;
  maxDelayMs: number;
  heatDecayMs: number;
  maxPerDay: number;
  maxConcurrentPages: number;
}

const DEFAULT_POLICY: DomainPolicy = {
  pacing: "steady",
  baseDelayMs: 1200,
  maxDelayMs: 2400,
  heatDecayMs: 10_000,
  maxPerDay: 250,
  maxConcurrentPages: 12,
};

const PROTECTED_DOMAINS: Record<string, DomainPolicy> = {
  "linkedin.com": {
    pacing: "adaptive",
    baseDelayMs: 5000,
    maxDelayMs: 20_000,
    heatDecayMs: 30_000,
    maxPerDay: 140,
    maxConcurrentPages: 4,
  },
  "google.com": {
    pacing: "adaptive",
    baseDelayMs: 2500,
    maxDelayMs: 10_000,
    heatDecayMs: 20_000,
    maxPerDay: 300,
    maxConcurrentPages: 6,
  },
  "crunchbase.com": {
    pacing: "adaptive",
    baseDelayMs: 6000,
    maxDelayMs: 24_000,
    heatDecayMs: 45_000,
    maxPerDay: 50,
    maxConcurrentPages: 3,
  },
};

export function classifyLinkedInFamily(rawUrl: string): {
  family: LinkedInFamily;
  canonicalUrl: string;
} | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host !== "linkedin.com" && !host.endsWith(".linkedin.com")) {
      return null;
    }
    const p = parsed.pathname.toLowerCase();
    const canonicalUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
    if (p.startsWith("/in/")) return { family: "member_profile", canonicalUrl };
    if (p.startsWith("/search/results/people")) return { family: "people_search", canonicalUrl };
    if (p.startsWith("/sales/lead/") || p.startsWith("/sales/people/"))
      return { family: "sales_lead", canonicalUrl };
    if (p.startsWith("/sales/search/")) return { family: "sales_search", canonicalUrl };
    if (p.startsWith("/sales/")) return { family: "sales_other", canonicalUrl };
    if (p.startsWith("/talent/profile/")) return { family: "recruiter_profile", canonicalUrl };
    if (p.startsWith("/talent/search")) return { family: "recruiter_search", canonicalUrl };
    if (p.startsWith("/talent/")) return { family: "recruiter_other", canonicalUrl };
    return { family: "other", canonicalUrl };
  } catch {
    return null;
  }
}

export function extractRegistrableDomain(rawUrl: string): string {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    const parts = host.split(".");
    if (parts.length <= 2) return host;
    return parts.slice(-2).join(".");
  } catch {
    return rawUrl;
  }
}

interface DomainBucket {
  policy: DomainPolicy;
  lastRequestTime: number;
  heat: number;
  lastHeatUpdate: number;
  queue: Array<{
    resolve: (notice?: string) => void;
    reject: (err: Error) => void;
    url: string;
    signal?: AbortSignal;
  }>;
  processing: boolean;
}

/**
 * Browzzer `AgentRateLimiter`:
 * - Per-domain pacing queues (`steady` vs `adaptive` heat decay)
 * - Global CAPTCHA hard freeze (`captchaQueueCount > 0`)
 * - 24h / 10m burst / LinkedIn family counters & `<website_usage_notices>` XML emission
 */
export class AgentRateLimiter {
  private readonly store: AppStore;
  private readonly buckets = new Map<string, DomainBucket>();
  private captchaQueueCount = 0;

  constructor(store: AppStore) {
    this.store = store;
  }

  incrementCaptchaQueue(): void {
    this.captchaQueueCount += 1;
  }

  decrementCaptchaQueue(): void {
    this.captchaQueueCount = Math.max(0, this.captchaQueueCount - 1);
    if (this.captchaQueueCount === 0) {
      for (const bucket of this.buckets.values()) {
        void this.processBucket(bucket);
      }
    }
  }

  isPausedForCaptcha(): boolean {
    return this.captchaQueueCount > 0;
  }

  async waitForTurn(
    url: string,
    enabled: boolean,
    signal?: AbortSignal,
  ): Promise<{ domain: string; notice?: string }> {
    const domain = extractRegistrableDomain(url);
    if (!enabled) {
      this.recordVisit(url, domain);
      return { domain };
    }
    const bucket = this.getOrCreateBucket(domain);
    const notice = await new Promise<string | undefined>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException("Operation aborted", "AbortError"));
        return;
      }
      const entry = { resolve, reject, url, signal };
      const onAbort = () => {
        const idx = bucket.queue.indexOf(entry);
        if (idx >= 0) bucket.queue.splice(idx, 1);
        reject(new DOMException("Operation aborted", "AbortError"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      bucket.queue.push(entry);
      void this.processBucket(bucket);
    });
    return { domain, notice };
  }

  getPendingNoticesXml(): string | null {
    const alerts = this.store.consumeRateAlerts();
    if (alerts.length === 0) return null;
    const lines = [
      "<website_usage_notices>",
      "Use these notices as context for how you continue the task:",
      ...alerts.map((a) => `${a.text} (${a.timestamp})`),
      "These notices are advisory and do not block navigation by themselves.",
      "</website_usage_notices>",
    ];
    return lines.join("\n");
  }

  private getOrCreateBucket(domain: string): DomainBucket {
    let existing = this.buckets.get(domain);
    if (!existing) {
      existing = {
        policy: PROTECTED_DOMAINS[domain] ?? DEFAULT_POLICY,
        lastRequestTime: 0,
        heat: 0,
        lastHeatUpdate: 0,
        queue: [],
        processing: false,
      };
      this.buckets.set(domain, existing);
    }
    return existing;
  }

  private nextDelayMs(bucket: DomainBucket): number {
    const now = Date.now();
    if (bucket.policy.pacing === "steady") {
      if (Math.random() >= 0.25) return bucket.policy.baseDelayMs;
      return (
        bucket.policy.baseDelayMs +
        Math.floor(Math.random() * (bucket.policy.maxDelayMs - bucket.policy.baseDelayMs + 1))
      );
    }
    if (bucket.lastHeatUpdate > 0) {
      const decay = (now - bucket.lastHeatUpdate) / bucket.policy.heatDecayMs;
      bucket.heat = Math.max(0, bucket.heat - decay);
    }
    bucket.heat += 1;
    bucket.lastHeatUpdate = now;
    const scale = Math.min(bucket.heat / 3, 4);
    return Math.min(bucket.policy.baseDelayMs * (1 + scale), bucket.policy.maxDelayMs);
  }

  private async processBucket(bucket: DomainBucket): Promise<void> {
    if (bucket.processing || bucket.queue.length === 0 || this.captchaQueueCount > 0) return;
    bucket.processing = true;
    try {
      while (bucket.queue.length > 0 && this.captchaQueueCount === 0) {
        const entry = bucket.queue[0];
        if (entry.signal?.aborted) {
          bucket.queue.shift();
          continue;
        }
        const waitMs = Math.max(
          0,
          this.nextDelayMs(bucket) - (Date.now() - bucket.lastRequestTime),
        );
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
        if (this.captchaQueueCount > 0) break;
        const next = bucket.queue.shift();
        if (!next || next.signal?.aborted) continue;
        bucket.lastRequestTime = Date.now();
        const notice = this.recordVisit(next.url, extractRegistrableDomain(next.url));
        next.resolve(notice);
      }
    } finally {
      bucket.processing = false;
    }
  }

  private recordVisit(url: string, domain: string): string | undefined {
    const li = classifyLinkedInFamily(url);
    const canonicalKey = li
      ? crypto.createHash("sha256").update(li.canonicalUrl).digest("hex")
      : "";
    const now = Date.now();

    const priorVisits = this.store.getAgentVisits();
    const recentTenMin = priorVisits.filter(
      (v) => v.domain === domain && v.recordedAt >= now - 10 * 60_000,
    ).length;
    const recentDay = priorVisits.filter(
      (v) => v.domain === domain && v.recordedAt >= now - 24 * 60 * 60_000,
    ).length;

    const alreadySeenToday =
      li &&
      canonicalKey &&
      priorVisits.some(
        (v) =>
          v.canonicalKey === canonicalKey &&
          v.countsTowardFamily &&
          v.recordedAt >= now - 24 * 60 * 60_000,
      );

    this.store.pushAgentVisit({
      url,
      domain,
      recordedAt: now,
      encounteredCaptcha: false,
      canonicalKey,
      family: li?.family ?? null,
      countsTowardFamily: Boolean(li && !alreadySeenToday),
    });

    const policy = PROTECTED_DOMAINS[domain] ?? DEFAULT_POLICY;
    if (recentDay + 1 >= policy.maxPerDay) {
      const msg = `Browzzer recorded ${recentDay + 1} agent navigations on ${domain} in 24h (guideline ${policy.maxPerDay}). Reuse collected data when possible.`;
      this.store.pushRateAlert(msg);
      return msg;
    }
    if (li && recentTenMin + 1 >= 30) {
      const msg = `Burst notice: ${recentTenMin + 1} LinkedIn navigations in the last 10 minutes.`;
      this.store.pushRateAlert(msg);
      return msg;
    }
    return undefined;
  }
}
