import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AdblockEngine,
  extractSiteExceptionKey,
  parseFilterLines,
  shouldBlockRequestUrl,
  updateExceptedSitesList,
} from "../electron/main/browser/adblockEngine";
import {
  buildHighlightFragmentUrl,
  describeNavigationError,
  nextZoomFactor,
} from "../electron/main/browser/pageFeatures";
import {
  buildCombinedSuggestions,
  extractSearchQueryFromUrl,
} from "../shared/searchSuggestions";
import {
  assertSafeUrlForLLM,
  classifyProtocolNavigation,
  normalizeNavigationInput,
  redactSensitiveUrlParams,
  resolveUnreachableDomainSearchUrl,
} from "../electron/main/browser/urlUtils";
import {
  DriveController,
  nextDrive,
  pageAgentMarker,
  pageIsProtected,
  resolveEffectiveControlMode,
} from "../electron/main/core/driveStateMachine";
import { TabListenerService } from "../electron/main/core/tabListenerService";
import { TabOperationsGuard } from "../electron/main/core/tabOperations";
import { AgentRateLimiter, classifyLinkedInFamily } from "../electron/main/agent/rateLimiter";
import { AppStore } from "../electron/main/storage/appStore";

describe("Tab Drive State Machine (nextDrive)", () => {
  it("grants ownership exclusively and refuses competing drivers or protected tabs", () => {
    const dc = new DriveController();
    expect(dc.getPageControl()).toEqual({ kind: "available" });
    expect(pageAgentMarker(dc.getPageControl())).toBeNull();

    const g1 = dc.move({ kind: "grant", driver: "chat-1", agentId: "agent-1" });
    expect(g1.ok).toBe(true);
    expect(dc.getPageControl()).toEqual({ kind: "agent", agentId: "agent-1" });
    expect(resolveEffectiveControlMode(dc.getPageControl())).toBe("agent");

    // Competing chat must be refused with "held"
    const competing = dc.move({ kind: "grant", driver: "chat-2", agentId: "agent-2" });
    expect(competing).toEqual({ ok: false, refusal: { kind: "held", by: "chat-1" } });

    // Takeover protects the page
    const takeOver = dc.move({ kind: "take-over", requestId: "req-1" });
    expect(takeOver.ok).toBe(true);
    expect(pageIsProtected(dc.getPageControl())).toBe(true);
    expect(resolveEffectiveControlMode(dc.getPageControl())).toBe("takeover");
    expect(pageAgentMarker(dc.getPageControl())).toEqual({
      agentId: "agent-1",
      paused: true,
    });

    // Even the same driver cannot steal a protected tab without hand-back
    const regrant = dc.move({ kind: "grant", driver: "chat-1", agentId: "agent-1" });
    expect(regrant).toEqual({ ok: false, refusal: { kind: "protected" } });

    // Mismatched requestId cannot hand back
    const wrongHandBack = dc.move({ kind: "hand-back", requestId: "wrong-req" });
    expect(wrongHandBack.ok).toBe(false);

    // Matching requestId hands back cleanly
    const validHandBack = dc.move({ kind: "hand-back", requestId: "req-1" });
    expect(validHandBack.ok).toBe(true);
    expect(dc.getPageControl()).toEqual({ kind: "agent", agentId: "agent-1" });
  });

  it("supports private sign-in -> manual escalation -> finish-sign-in transitions", () => {
    const start = nextDrive(undefined, { kind: "grant", driver: "c1", agentId: "a1" });
    expect(start.ok).toBe(true);
    if (!start.ok) return;

    const signIn = nextDrive(start.drive, { kind: "begin-sign-in", requestId: "auth-9" });
    expect(signIn.ok).toBe(true);
    if (!signIn.ok) return;
    expect(signIn.drive.control.kind).toBe("sign-in");
    expect(pageIsProtected(signIn.drive.control)).toBe(true);

    const finished = nextDrive(signIn.drive, { kind: "finish-sign-in", requestId: "auth-9" });
    expect(finished.ok).toBe(true);
    if (finished.ok) {
      expect(finished.drive.control).toEqual({ kind: "agent", agentId: "a1" });
    }

    const escalated = nextDrive(signIn.drive, { kind: "take-over-sign-in", requestId: "auth-9" });
    expect(escalated.ok).toBe(true);
    if (escalated.ok) {
      expect(escalated.drive.control).toEqual({
        kind: "user",
        agentId: "a1",
        requestId: "auth-9",
      });
    }
  });
});

describe("TabOperationsGuard (uI generation barrier)", () => {
  it("rejects stale revisions and drains in-flight work before completing holdUntilIdle", async () => {
    const guard = new TabOperationsGuard();
    const rev0 = guard.getGeneration();

    let releaseOp!: () => void;
    const opPromise = guard.run(
      rev0,
      () =>
        new Promise<string>((resolve) => {
          releaseOp = () => resolve("done");
        }),
    );

    expect(guard.getActiveCount()).toBe(1);

    let drained = false;
    const holdPromise = guard.holdUntilIdle(() => false, 5000).then((ok) => {
      drained = ok;
      return ok;
    });

    // While held, any new op using rev0 must fail immediately
    await expect(guard.run(rev0, async () => "bad")).rejects.toThrow(/Tab control changed/);
    expect(drained).toBe(false);

    releaseOp();
    await expect(opPromise).resolves.toBe("done");
    await expect(holdPromise).resolves.toBe(true);
    expect(guard.getActiveCount()).toBe(0);

    guard.resume();
    const revAfterResume = guard.getGeneration();
    await expect(guard.run(revAfterResume, async () => 42)).resolves.toBe(42);
  });
});

describe("TabListenerService atomic mode swaps", () => {
  it("transitions listeners cleanly between human, agent, and takeover modes", async () => {
    const service = new TabListenerService();
    const transitions: string[] = [];

    service.addListener({
      name: "TestModeListener",
      hasRelevantStateChanged: (prev, next) => prev !== next,
      up: () => {
        transitions.push("up");
      },
      down: () => {
        transitions.push("down");
      },
      handleStateChange: (prev, next) => {
        transitions.push(`${prev}->${next}`);
      },
    });

    await service.prepareControlModeTransition("agent", "agent");
    await service.prepareControlModeTransition("takeover", "takeover");
    await service.prepareControlModeTransition("agent", "agent");

    expect(transitions).toEqual(["up", "human->agent", "agent->takeover", "takeover->agent"]);
  });
});

describe("Adblock, URL Safety, and Rate Limiter", () => {
  it("blocks known tracker hosts while permitting normal navigation", () => {
    expect(shouldBlockRequestUrl("https://pagead2.googlesyndication.com/pagead/js/r.js")).toBe(true);
    expect(shouldBlockRequestUrl("https://cdn.example.com/assets/pixel.gif")).toBe(true);
    expect(shouldBlockRequestUrl("https://docs.python.org/3/library/sqlite3.html")).toBe(false);
    // Auth exemption rule (`@@||accounts.google.com^`)
    expect(shouldBlockRequestUrl("https://accounts.google.com/o/oauth2/auth")).toBe(false);
  });

  it("parses ABP options, cosmetic selectors, and per-site registrable exceptions", async () => {
    const parsed = parseFilterLines([
      "! Comment",
      "||tracker.example.com^$third-party,script",
      "@@||safe.tracker.example.com^",
      "news.ycombinator.com##.ad-row",
    ]);
    expect(parsed.networkRules.length).toBe(2);
    expect(parsed.cosmeticRules.length).toBe(1);
    expect(parsed.cosmeticRules[0]).toEqual({
      domains: ["news.ycombinator.com"],
      excludeDomains: [],
      selector: ".ad-row",
    });

    expect(extractSiteExceptionKey("https://sub.example.com/path?a=1")).toBe("example.com");
    expect(extractSiteExceptionKey("https://news.bbc.co.uk/article")).toBe("bbc.co.uk");
    expect(extractSiteExceptionKey("browzzer://settings")).toBeUndefined();

    const list1 = updateExceptedSitesList(["b.com"], "a.com", true);
    expect(list1).toEqual(["a.com", "b.com"]);
    expect(updateExceptedSitesList(list1, "a.com", false)).toEqual(["b.com"]);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-shield-"));
    try {
      const engine = new AdblockEngine({
        enabled: true,
        initialBlockedTotal: 0,
        exceptedSites: ["trusted.com"],
        dataDir: tmpDir,
        onChanged: () => {},
      });
      expect(engine.matchNetworkRule("https://connect.facebook.net/en_US/fbevents.js", "https://news.com/a", "script").blocked).toBe(true);
      expect(engine.matchNetworkRule("https://connect.facebook.net/en_US/fbevents.js", "https://sub.trusted.com/page", "script").blocked).toBe(false);
      expect(engine.getStats(null, "https://sub.trusted.com/page").isActiveTabExcepted).toBe(true);
      // Full bundled EasyList + EasyPrivacy + uBO + AdGuard DNS + HaGeZi Light coverage
      expect(engine.getStats(null, "").ruleCount).toBeGreaterThan(100000);
      for (const trackerHost of [
        "mc.yandex.ru",
        "tracking.miui.com",
        "data.mistat.xiaomi.com",
        "adsfs.oppomobile.com",
        "analytics.oneplus.cn",
        "iadsdk.apple.com",
        "unityads.unity3d.com",
        "rt.applovin.com",
        "ads.microsoft.com",
        "metrika.yandex.ru",
        "ironsource.mobi",
        "s.youtube.com",
        "redirector.googlevideo.com",
        "tagmanager.google.com",
        "app.posthog.com",
        "us.i.posthog.com",
        "rudderstack.com",
        "tags.crwdcntrl.net",
        "app.appsflyer.com",
        "app.adjust.com",
        "bnc.lt",
        "mineralt.io",
        "connect.facebook.net",
        "graph.facebook.com",
        "graph.instagram.com",
        "i.instagram.com",
        "snap.licdn.com",
        "analytics.twitter.com",
        "ads.x.com",
        "widgets.pinterest.com",
        "xp.apple.com",
        "ads.huawei.com",
        "ngfts.lge.com",
        "settings-win.data.microsoft.com",
        "vortex-win.data.microsoft.com",
        "watson.telemetry.microsoft.com",
        "cdn.cookielaw.org",
        "consent.trustarc.com",
        "cdn.privacy-mgmt.com",
        "cmp.inmobi.com",
        "cmp.osano.com",
        "www.awin1.com",
        "go.redirectingat.com",
        "cdn.dynamicyield.com",
        "clientstream.launchdarkly.com",
        "click.mailchimp.com",
        "widget.intercom.io",
        "api.onesignal.com",
        "static.klaviyo.com",
        "dai.google.com",
        "ssl.p.jwpcdn.com",
        "bea4.v.fwmrm.net",
        "2975c.v.fwmrm.net",
        "vid.connatix.com",
      ]) {
        expect(
          engine.matchNetworkRule(`https://${trackerHost}/`, "https://d3ward.github.io/", "xhr").blocked,
        ).toBe(true);
      }

      // Async post-paint hydration boots with compact rules (< 1000) and upgrades seamlessly to > 100k
      const deferredEngine = new AdblockEngine({
        enabled: true,
        initialBlockedTotal: 0,
        exceptedSites: [],
        dataDir: tmpDir,
        deferHeavyLoad: true,
        onChanged: () => {},
      });
      expect(deferredEngine.getStats(null, "").ruleCount).toBeLessThan(1000);
      expect(deferredEngine.getStats(null, "").statusKind).toBe("updating");
      await deferredEngine.hydrateAsync();
      expect(deferredEngine.getStats(null, "").ruleCount).toBeGreaterThan(100000);
      expect(deferredEngine.getStats(null, "").statusKind).toBe("active");

      // Spotify Web Player audio streams, EME APIs, and Google Play log beacons remain unblocked
      for (const spotifyMediaUrl of [
        "https://audio-fa.scdn.co/audio/f1f2f3f4",
        "https://audio4-fa.scdn.co/audio/a1b2c3d4",
        "https://audio-gm-off.spotifycdn.com/audio/e5f6a7b8",
        "https://audio-ak-spotify-com.akamaized.net/audio/12345678",
        "https://spclient.wg.spotify.com/widevine-license/v1/audio/license",
      ]) {
        expect(
          engine.matchNetworkRule(spotifyMediaUrl, "https://open.spotify.com/", "media").blocked,
        ).toBe(false);
        expect(
          deferredEngine.matchNetworkRule(spotifyMediaUrl, "https://open.spotify.com/", "media")
            .blocked,
        ).toBe(false);
      }
      expect(
        engine.matchNetworkRule("https://play.google.com/log?format=json", "https://open.spotify.com/", "xhr")
          .blocked,
      ).toBe(false);

      // Auth/SSO flows skip heavy cosmetic CSS & scriptlet injection so redirects stay snappy
      let cssInjections = 0;
      let jsInjections = 0;
      const fakeWc = {
        id: 99,
        isDestroyed: () => false,
        insertCSS: async () => {
          cssInjections += 1;
        },
        executeJavaScript: async () => {
          jsInjections += 1;
          return null;
        },
      } as unknown as import("electron").WebContents;
      await engine.applyPageProtections(
        fakeWc,
        "https://accounts.google.com/v3/signin/identifier",
      );
      expect(cssInjections).toBe(0);
      expect(jsInjections).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("classifies standard, blob/data, external app, and unknown URI schemes safely", () => {
    expect(classifyProtocolNavigation("https://open.spotify.com/")).toBe("allow");
    expect(classifyProtocolNavigation("blob:https://open.spotify.com/1234-5678")).toBe("allow");
    expect(classifyProtocolNavigation("data:text/html,<h1>Hi</h1>")).toBe("allow");
    expect(classifyProtocolNavigation("view-source:https://example.com")).toBe("allow");
    expect(classifyProtocolNavigation("mailto:user@example.com")).toBe("external");
    expect(classifyProtocolNavigation("tel:+15551234567")).toBe("external");
    expect(classifyProtocolNavigation("spotify:track:1234")).toBe("external");
    expect(classifyProtocolNavigation("suspicious-custom-proto://payload")).toBe("block");
  });

  it("provides navigation error recovery, isolated zoom steps, and highlight fragment links", () => {
    const certErr = describeNavigationError("ERR_CERT_DATE_INVALID", "https://expired.badssl.com/");
    expect(certErr.title).toContain("not private");

    const dnsErr = describeNavigationError("ERR_NAME_NOT_RESOLVED", "https://nope.invalid/");
    expect(dnsErr.title).toContain("nope.invalid");

    expect(nextZoomFactor(1.0, "in")).toBe(1.1);
    expect(nextZoomFactor(1.0, "out")).toBe(0.9);
    expect(nextZoomFactor(1.5, "reset")).toBe(1.0);

    expect(buildHighlightFragmentUrl("https://example.com/doc#top", "Browzzer isolation architecture"))
      .toBe("https://example.com/doc#:~:text=Browzzer%20isolation%20architecture");
  });

  it("normalizes inputs, enforces safe LLM URLs, and redacts sensitive parameters", () => {
    expect(normalizeNavigationInput("localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeNavigationInput("rust webview", "duckduckgo")).toBe(
      "https://duckduckgo.com/?q=rust%20webview",
    );
    expect(assertSafeUrlForLLM("file:///C:/Windows/System32/config").ok).toBe(false);
    expect(assertSafeUrlForLLM("javascript:alert(1)").ok).toBe(false);
    expect(assertSafeUrlForLLM("https://example.com/search?q=hi").ok).toBe(true);
    expect(
      resolveUnreachableDomainSearchUrl("ERR_NAME_NOT_RESOLVED", "http://dsa.vizco/", "dsa.vizco", "google"),
    ).toBe("https://www.google.com/search?q=dsa.vizco");
    expect(
      resolveUnreachableDomainSearchUrl("ERR_CONNECTION_TIMED_OUT", "https://open.spotify.com/playlist/37i9dQZEVXcXHWVVT0IfDq", "open.spotify.com/playlist/37i9dQZEVXcXHWVVT0IfDq", "google"),
    ).toBeNull();
    expect(
      resolveUnreachableDomainSearchUrl("ERR_NAME_NOT_RESOLVED", "https://open.spotify.com/playlist/37i9dQZEVXcXHWVVT0IfDq", "https://open.spotify.com/playlist/37i9dQZEVXcXHWVVT0IfDq", "google"),
    ).toBeNull();
    expect(
      resolveUnreachableDomainSearchUrl("ERR_NAME_NOT_RESOLVED", "http://dsa.vizco/path", "dsa.vizco/path", "google"),
    ).toBeNull();
    expect(
      resolveUnreachableDomainSearchUrl("ERR_CONNECTION_REFUSED", "http://localhost:3000/", "localhost:3000", "google"),
    ).toBeNull();
    expect(
      resolveUnreachableDomainSearchUrl("ERR_INTERNET_DISCONNECTED", "http://dsa.vizco/", "dsa.vizco", "google"),
    ).toBeNull();
    expect(
      resolveUnreachableDomainSearchUrl("ERR_CERT_DATE_INVALID", "https://expired.badssl.com/", undefined, "google"),
    ).toBeNull();

    // Local-first tabs, previous search queries, and history ranking ahead of remote autocomplete
    expect(
      extractSearchQueryFromUrl("https://www.google.com/search?q=dots+clone+automation&mstk=abc#aof=1"),
    ).toBe("dots clone automation");
    const ranked = buildCombinedSuggestions({
      query: "dots",
      tabs: [
        {
          id: "tab-open",
          workspaceId: "ws-general",
          url: "https://dots.example.org/docs",
          title: "Dots Documentation",
          isLoading: false,
          canGoBack: false,
          canGoForward: false,
          isAudioMuted: false,
          isPinned: false,
          pageControl: { kind: "available" },
          effectiveMode: "human",
          agentMarker: null,
          targetFps: 90,
          isWaitingForCaptcha: false,
          zoomFactor: 1,
          errorInfo: null,
          agentCursor: null,
        },
      ],
      activeTabId: "tab-new",
      history: [
        {
          id: "h1",
          url: "https://www.google.com/search?q=dots+clone+automation&mstk=123",
          title: "dots clone automation - Google Search",
          visitedAt: Date.now(),
        },
        {
          id: "h2",
          url: "https://github.com/browzzer-org/dots-index",
          title: "automation dots index repo",
          visitedAt: Date.now() - 1000,
        },
      ],
      bookmarks: [],
      remoteSuggestions: ["dots game", "dots clone automation"],
    });
    expect(ranked[0].kind).toBe("tab");
    expect(ranked.some((s) => s.kind === "query" && s.label === "dots clone automation")).toBe(true);
    expect(ranked.some((s) => s.kind === "history" && s.targetUrl === "https://github.com/browzzer-org/dots-index")).toBe(true);
    // Remote duplicate ("dots clone automation") is deduped and remote suggestions follow local matches
    const lastKind = ranked[ranked.length - 1].kind;
    expect(lastKind).toBe("search");
    expect(ranked.filter((s) => s.label === "dots clone automation").length).toBe(1);

    expect(
      redactSensitiveUrlParams("https://app.example.com/cb?code=secret123&tab=home#access_token=xyz"),
    ).toBe("https://app.example.com/cb?tab=home");
  });

  it("classifies LinkedIn page families and gates navigation on CAPTCHA queue", async () => {
    expect(classifyLinkedInFamily("https://www.linkedin.com/in/ada-lovelace/")?.family).toBe(
      "member_profile",
    );
    expect(
      classifyLinkedInFamily("https://www.linkedin.com/search/results/people/?keywords=eng")?.family,
    ).toBe("people_search");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-test-"));
    try {
      const store = new AppStore(tmpDir);
      const limiter = new AgentRateLimiter(store);

      limiter.incrementCaptchaQueue();
      expect(limiter.isPausedForCaptcha()).toBe(true);
      limiter.decrementCaptchaQueue();
      expect(limiter.isPausedForCaptcha()).toBe(false);

      store.pushRateAlert("LinkedIn burst guideline reached.");
      const xml = limiter.getPendingNoticesXml();
      expect(xml).toContain("<website_usage_notices>");
      expect(xml).toContain("LinkedIn burst guideline reached.");
      expect(limiter.getPendingNoticesXml()).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("isolates, syncs, and persists workspace-specific settings, data, and tabs across restarts", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-ws-"));
    try {
      // Simulate migrating an existing legacy store file
      const storePath = path.join(tmpDir, "browzzer-store.json");
      fs.writeFileSync(
        storePath,
        JSON.stringify({
          settings: { theme: "light", searchEngine: "duckduckgo", showBookmarksBar: true },
          workspaces: [
            { id: "ws-general", name: "General", accentHex: "#8b5cf6" },
            { id: "ws-research", name: "Research", accentHex: "#3b82f6" },
          ],
          activeWorkspaceId: "ws-general",
          bookmarks: [{ id: "b1", url: "https://discord.com/app", title: "Discord", createdAt: 1 }],
          history: [{ id: "h1", url: "https://discord.com/app", title: "Discord", visitedAt: 2 }],
        }),
        "utf8",
      );

      const store1 = new AppStore(tmpDir);
      expect(store1.getWorkspace("ws-general")?.setupCompleted).toBe(true);
      expect(store1.getWorkspace("ws-research")?.setupCompleted).toBe(false);
      expect(store1.getSettings("ws-general").theme).toBe("light");
      expect(store1.getSettings("ws-general").searchEngine).toBe("duckduckgo");
      expect(store1.getBookmarks("ws-general").length).toBe(1);
      expect(store1.getBookmarks("ws-research").length).toBe(0);

      // Sync ws-research from ws-general
      store1.syncWorkspaceSettingsAndData("ws-general", "ws-research");
      expect(store1.getWorkspace("ws-research")?.setupCompleted).toBe(true);
      expect(store1.getWorkspace("ws-research")?.sessionMode).toBe("synced");
      expect(store1.getWorkspace("ws-research")?.syncedFromWorkspaceId).toBe("ws-general");
      expect(store1.getSettings("ws-research").theme).toBe("light");
      expect(store1.getBookmarks("ws-research").length).toBe(1);

      // Subsequent edits in ws-research stay workspace-specific and do not mutate ws-general
      store1.updateSettings({ searchEngine: "bing", websiteZoom: { "discord.com": 1.25 } }, "ws-research");
      expect(store1.getSettings("ws-general").searchEngine).toBe("duckduckgo");
      expect(store1.getSettings("ws-research").searchEngine).toBe("bing");

      // Create an isolated workspace
      const iso = store1.createWorkspace("Gaming", "#10b981");
      expect(iso.setupCompleted).toBe(false);
      store1.markWorkspaceIsolated(iso.id, true);
      expect(store1.getWorkspace(iso.id)?.setupCompleted).toBe(true);
      expect(store1.getWorkspace(iso.id)?.sessionMode).toBe("isolated");
      expect(store1.getSettings(iso.id).theme).toBe("dark");
      expect(store1.getBookmarks(iso.id).length).toBe(0);

      // Persist tabs across workspaces
      store1.setPersistedTabs(
        [
          { url: "https://discord.com/channels/@me", title: "Discord A", workspaceId: "ws-general" },
          { url: "https://discord.com/login", title: "Discord B", workspaceId: iso.id },
        ],
        { "ws-general": 0, [iso.id]: 0 },
      );
      store1.flushSync();

      // Reopen Browzzer (new AppStore instance) and verify all workspace data retains
      const store2 = new AppStore(tmpDir);
      expect(store2.getSettings("ws-general").searchEngine).toBe("duckduckgo");
      expect(store2.getSettings("ws-research").searchEngine).toBe("bing");
      expect(store2.getSettings("ws-research").websiteZoom["discord.com"]).toBe(1.25);
      expect(store2.getSettings(iso.id).theme).toBe("dark");
      expect(store2.getWorkspace("ws-research")?.sessionMode).toBe("synced");
      expect(store2.getWorkspace(iso.id)?.sessionMode).toBe("isolated");
      expect(store2.getPersistedTabs().tabs.length).toBe(2);
      expect(store2.getPersistedTabs().tabs[1].workspaceId).toBe(iso.id);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
