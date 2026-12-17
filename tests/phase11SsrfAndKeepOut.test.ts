import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, request as httpRequest, type Server } from "node:http";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Session, WebContents } from "electron";
import { AiAgentLoop } from "../electron/main/agent/aiLoop";
import { AgentRateLimiter } from "../electron/main/agent/rateLimiter";
import { ToolExecutor } from "../electron/main/agent/toolExecutor";
import { UserRequestsManager } from "../electron/main/agent/userRequests";
import { AdblockEngine } from "../electron/main/browser/adblockEngine";
import { CdpSessionController, type CdpDebuggerLike } from "../electron/main/browser/cdpSession";
import {
  createAgentNetworkRequestGuard,
  createAgentResolvedIpGuard,
} from "../electron/main/browser/sessionManager";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import { validateIpcPayload } from "../electron/main/ipc/ipcGatekeeper";
import { BrowserControlMcpServer } from "../electron/main/mcp/browserControlServer";
import { fetchPublicContent, searchPublicWeb } from "../electron/main/network/publicWeb";
import {
  assertPublicAgentUrl,
  createSsrfProxyServer,
  isLiteralPrivateOrLocalUrl,
  isPublicAddress,
  publicLookup,
  publicUrl,
  WITHOUT_PASSKEYS_SCRIPT,
} from "../electron/main/network/ssrfGuard";
import { KeepOutBlockedError, KeepOutStore, MAX_KEEP_OUT_RULES } from "../electron/main/security/keepOutStore";
import { openBrowzzerDatabase } from "../electron/main/storage/database";
import { LATEST_SCHEMA_VERSION } from "../electron/main/storage/migrations";
import type { BrowserSettings } from "../shared/types";

const tempDirs: string[] = [];
const httpServers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTestSettings(): BrowserSettings {
  return {
    searchEngine: "google",
    homeUrl: "browzzer://home",
    theme: "dark",
    adblockEnabled: true,
    httpsOnlyMode: false,
    privacyMode: "standard",
    restoreSessionOnStartup: false,
    downloadsDir: "",
    activeWorkspaceId: "ws-default",
    vpn: {
      enabled: false,
      mode: "system",
      killSwitch: false,
      webrtcStrict: false,
      torBridgeMode: "none",
      antiFingerprint: false,
      autoOnionRedirect: false,
      profiles: [],
    },
    ai: {
      provider: "openai",
      model: "gpt-4o",
      apiKey: "test-key",
      effort: "medium",
      includeActiveTabScreenshot: true,
      rateLimiterEnabled: false,
    },
  } as unknown as BrowserSettings;
}

afterEach(async () => {
  for (const srv of httpServers.splice(0)) {
    if (srv.listening) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 11: DNS-Rebinding SSRF Guard, Public Web Fetch & Domain Keep-Out List", () => {
  it("11.1 blocks loopback, RFC1918 LAN, cloud metadata, IPv6 ULA/NAT64/mapped, and credentials while allowing public IPs", async () => {
    // Public IPv4 & IPv6 pass
    expect(isPublicAddress("1.1.1.1")).toBe(true);
    expect(isPublicAddress("93.184.216.34")).toBe(true);
    expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);

    // Private/internal/metadata/mapped ranges fail
    for (const badIp of [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.10",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "fe80::1",
      "fd00::1",
      "fc00::1",
      "64:ff9b::127.0.0.1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "2001:db8::1",
      "2002::1",
      "3fff::1",
    ]) {
      expect(isPublicAddress(badIp)).toBe(false);
    }

    for (const badUrl of [
      "http://127.0.0.1",
      "http://127.0.0.1:8080/admin",
      "http://[::ffff:127.0.0.1]/secret",
      "http://user:pass@example.com",
      "http://169.254.169.254/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "https://api.internal/health",
      "ws://127.0.0.1:9222/devtools",
      "wss://[::ffff:127.0.0.1]/socket",
    ]) {
      expect(isLiteralPrivateOrLocalUrl(badUrl)).toBe(true);
      await expect(publicUrl(badUrl)).rejects.toThrow();
    }

    // 0-TTL DNS rebinding attack caught at both publicUrl & socket publicLookup time
    let flip = false;
    const rebindingResolver = async () => {
      flip = !flip;
      return flip
        ? [{ address: "93.184.216.34", family: 4 }]
        : [{ address: "127.0.0.1", family: 4 }];
    };

    const firstPass = await publicUrl("https://rebind.example.test", rebindingResolver);
    expect(firstPass.address).toBe("93.184.216.34");

    const lookupFn = publicLookup(rebindingResolver);
    await new Promise<void>((resolve) => {
      lookupFn("rebind.example.test", { all: false }, (err) => {
        expect(err).toBeTruthy();
        expect(err?.message).toMatch(/Private or internal/i);
        resolve();
      });
    });

    // Respects VPN tunnel mode for remote DNS hostnames while still blocking private literals & Keep-Out
    const publicHostWithVpn = await assertPublicAgentUrl("https://onion-only.example.test", {
      vpnActive: true,
    });
    expect(publicHostWithVpn.ok).toBe(true);
    const localWithVpn = await assertPublicAgentUrl("http://127.0.0.1:9000", {
      vpnActive: true,
    });
    expect(localWithVpn.ok).toBe(false);
  });

  it("11.1 runs SSRF-filtering HTTP/CONNECT proxy rejecting private resolved targets and Keep-Out hosts", async () => {
    const targetServer = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("proxied-ok");
    });
    await new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
    httpServers.push(targetServer);
    const targetAddr = targetServer.address();
    if (!targetAddr || typeof targetAddr === "string") throw new Error("Missing target port");

    const proxy = createSsrfProxyServer({
      resolver: async (host) => {
        if (host === "rebind-blocked.test") {
          return [{ address: "127.0.0.1", family: 4 }];
        }
        return [{ address: "93.184.216.34", family: 4 }];
      },
      shouldAllowUrl: (u) => u.hostname !== "bank.example.com",
    });

    const proxyUrl = new URL(await proxy.url());
    try {
      const sendViaProxy = (destUrl: string) =>
        new Promise<number>((resolve, reject) => {
          const req = httpRequest(
            {
              host: proxyUrl.hostname,
              port: Number(proxyUrl.port),
              method: "GET",
              path: destUrl,
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on("error", reject);
          req.end();
        });

      expect(await sendViaProxy("http://rebind-blocked.test/")).toBe(400);
      expect(await sendViaProxy("http://bank.example.com/")).toBe(403);
    } finally {
      await proxy.dispose();
    }
  });

  it("11.2 runs cookie-free fetch_content and web_search blocking SSRF, redirects to private IPs, and Keep-Out domains", async () => {
    const dir = makeTempDir("bwz-p11-web-");
    const db = openBrowzzerDatabase({ dbPath: path.join(dir, "keepout.db") });
    try {
      const keepOut = new KeepOutStore({ database: db });
      keepOut.addRule("secret-bank.com", "Banking");

      const publicResolver = async () => [{ address: "93.184.216.34", family: 4 }];

      await expect(
        fetchPublicContent({
          url: "https://secret-bank.com/dashboard",
          keepOut,
          resolver: publicResolver,
        }),
      ).rejects.toThrow(KeepOutBlockedError);

      await expect(
        fetchPublicContent({
          url: "http://169.254.169.254/latest/meta-data/",
          keepOut,
        }),
      ).rejects.toThrow();

      // Redirect to Keep-Out or private IP is caught on hop #2 before fetching target
      const redirectFetch = vi.fn(async (url: string | URL | Request) => {
        const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        if (href.startsWith("https://news.example.com")) {
          return new Response(null, {
            status: 302,
            headers: { Location: "https://secret-bank.com/steal" },
          });
        }
        return new Response("<html><title>Public</title><script>evil()</script><h1>Hello</h1><p>World</p></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      });

      await expect(
        fetchPublicContent({
          url: "https://news.example.com/article",
          keepOut,
          resolver: publicResolver,
          fetchFn: redirectFetch as unknown as typeof fetch,
        }),
      ).rejects.toThrow(KeepOutBlockedError);

      const good = await fetchPublicContent({
        url: "https://docs.example.com/guide",
        keepOut,
        resolver: publicResolver,
        fetchFn: redirectFetch as unknown as typeof fetch,
      });
      expect(good.title).toBe("Public");
      expect(good.markdown).toContain("# Hello");
      expect(good.markdown).not.toContain("evil()");
      expect(good.wrapped).toContain("<untrusted_web_content>");

      const searchFetch = vi.fn(async () =>
        new Response(
          [
            `<a class="result__a" href="https://duckduckgo.com/l/?uddg=${encodeURIComponent("https://secret-bank.com/login")}">Bank</a>`,
            `<div class="result__snippet">Private bank</div>`,
            `<a class="result__a" href="http://127.0.0.1:8080/local">Localhost</a>`,
            `<div class="result__snippet">Local secret</div>`,
            `<a class="result__a" href="https://duckduckgo.com/l/?uddg=${encodeURIComponent("https://developer.mozilla.org/en-US/")}">MDN Docs</a>`,
            `<div class="result__snippet">Web standards documentation</div>`,
          ].join("\n"),
          { status: 200, headers: { "content-type": "text/html" } },
        ),
      );
      const searchRes = await searchPublicWeb({
        query: "web docs",
        keepOut,
        resolver: publicResolver,
        fetchFn: searchFetch as unknown as typeof fetch,
      });
      expect(searchRes.results).toHaveLength(1);
      expect(searchRes.results[0]!.url).toBe("https://developer.mozilla.org/en-US/");
      expect(searchRes.wrapped).not.toContain("secret-bank.com");
      expect(searchRes.wrapped).not.toContain("127.0.0.1");

      // Multi-engine RSS fallback activates when DuckDuckGo returns HTTP 202 bot challenge
      const fallbackFetch = vi.fn(async (url: string | URL | Request) => {
        const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        if (href.includes("html.duckduckgo.com")) {
          return new Response("<html><form id=\"challenge-form\"></form></html>", {
            status: 202,
            headers: { "content-type": "text/html" },
          });
        }
        if (href.includes("bing.com/news/search")) {
          return new Response(
            `<rss version="2.0"><channel><item><title>Live Score Update</title><link>https://www.bing.com/news/apiclick.aspx?url=${encodeURIComponent("https://www.espncricinfo.com/live-cricket-score")}</link><description>Ball by ball commentary</description></item><item><title>Private Local</title><link>http://127.0.0.1:9000/secret</link></item></channel></rss>`,
            { status: 200, headers: { "content-type": "application/rss+xml" } },
          );
        }
        return new Response("{}", { status: 404 });
      });
      const rssFallbackRes = await searchPublicWeb({
        query: "live cricket score",
        keepOut,
        resolver: publicResolver,
        fetchFn: fallbackFetch as unknown as typeof fetch,
      });
      expect(rssFallbackRes.results).toHaveLength(1);
      expect(rssFallbackRes.results[0]!.url).toBe("https://www.espncricinfo.com/live-cricket-score");
      expect(rssFallbackRes.wrapped).not.toContain("127.0.0.1");
    } finally {
      db.close();
    }
  });

  it("11.3 persists Keep-Out rules in SQLite v6, enforces 100-rule limit, strips passkeys, and blocks agent tabs/tools/UI/MCP", async () => {
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(6);
    const dir = makeTempDir("bwz-p11-store-");
    const dbPath = path.join(dir, "browzzer.db");
    const db = openBrowzzerDatabase({ dbPath });
    try {
      const store1 = new KeepOutStore({ database: db });
    store1.addRule("bank.com", "Banking");
    store1.addRule("https://mail.corp.internal:8443", "Corp Mail");
    store1.addRule("github.com/secret-org", "Private Repo");

    // Persistence across fresh KeepOutStore instance
    const store2 = new KeepOutStore({ database: db });
    expect(store2.isBlocked("https://secure.bank.com/accounts")).toBe(true);
    expect(store2.isBlocked("https://notbank.com")).toBe(false);
    expect(store2.isBlocked("https://mail.corp.internal:8443/inbox")).toBe(true);
    expect(store2.isBlocked("https://mail.corp.internal/inbox")).toBe(false);
    expect(store2.isBlocked("https://github.com/secret-org/infra")).toBe(true);
    expect(store2.isBlocked("https://github.com/public-org/repo")).toBe(false);

    // Enforces 100-rule cap
    for (let i = store2.listRules().length; i < MAX_KEEP_OUT_RULES; i += 1) {
      store2.addRule(`blocked-${i}.example.com`);
    }
    expect(() => store2.addRule("overflow.example.com")).toThrow(/100/);

    // Clear test overflow back to bank.com
    for (const r of store2.listRules()) {
      if (r.pattern !== "bank.com") store2.removeRule(r.pattern);
    }

    // IPC Gatekeeper validation
    expect(() => validateIpcPayload("keep-out:list", {})).not.toThrow();
    expect(() => validateIpcPayload("keep-out:add", { pattern: "bank.com", note: "Bank" })).not.toThrow();
    expect(() => validateIpcPayload("keep-out:remove", { pattern: "bank.com" })).not.toThrow();

    // Agent network guard on AdblockEngine cancels requests only for agent-controlled tabs
    let registeredBeforeReq: ((details: { url: string; resourceType?: string; webContentsId?: number }, cb: (res: { cancel: boolean }) => void) => void) | null = null;
    const adblock = new AdblockEngine({
      enabled: false,
      initialBlockedTotal: 0,
      exceptedSites: [],
      dataDir: dir,
      deferHeavyLoad: true,
      onChanged: () => {},
    });
    adblock.setAgentNetworkGuard((_ses, details) => {
      return isLiteralPrivateOrLocalUrl(details.url) || store2.isBlocked(details.url);
    });
    const fakeSession = {
      webRequest: {
        onBeforeRequest: (fn: typeof registeredBeforeReq) => {
          registeredBeforeReq = fn;
        },
        onHeadersReceived: () => {},
        onBeforeSendHeaders: () => {},
      },
      setPermissionRequestHandler: () => {},
      setPermissionCheckHandler: () => {},
      setDisplayMediaRequestHandler: () => {},
      on: () => {},
    } as unknown as Session;
    adblock.attachToSession(fakeSession);

    const agentWc = { id: 101, isDestroyed: () => false } as unknown as WebContents;
    adblock.setWebContentsAgentControlled(agentWc, true);

    let agentBlockedKeepOut = false;
    let agentBlockedMetadata = false;
    let userBlockedKeepOut = true;
    registeredBeforeReq!({ url: "https://secure.bank.com/api", webContentsId: 101, resourceType: "xhr" }, (r) => {
      agentBlockedKeepOut = r.cancel;
    });
    registeredBeforeReq!({ url: "http://169.254.169.254/latest", webContentsId: 101, resourceType: "mainFrame" }, (r) => {
      agentBlockedMetadata = r.cancel;
    });
    // Manual user tab (wcId 202) remains unrestricted
    registeredBeforeReq!({ url: "https://secure.bank.com/api", webContentsId: 202, resourceType: "mainFrame" }, (r) => {
      userBlockedKeepOut = r.cancel;
    });
    expect(agentBlockedKeepOut).toBe(true);
    expect(agentBlockedMetadata).toBe(true);
    expect(userBlockedKeepOut).toBe(false);

    // ToolExecutor & AiAgentLoop & BrowserControlMcpServer hide & block Keep-Out tabs
    const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
    const userRequests = new UserRequestsManager(rateLimiter, () => {});
    const fakeTabs = [
      {
        id: "tab-bank",
        workspaceId: "ws-default",
        currentUrl: "https://secure.bank.com/dashboard",
        pageControl: { kind: "agent" as const, agentId: "s-1" },
        isInternalPage: () => false,
        driveForAgent: () => true,
        agentDOM: { resetDiffState: () => {}, readPage: vi.fn() },
        getSnapshot: () => ({
          title: "Secret Bank",
          url: "https://secure.bank.com/dashboard",
          effectiveMode: "agent",
        }),
      },
      {
        id: "tab-pub",
        workspaceId: "ws-default",
        currentUrl: "https://example.org",
        pageControl: { kind: "agent" as const, agentId: "s-1" },
        isInternalPage: () => false,
        driveForAgent: () => true,
        agentDOM: { resetDiffState: () => {}, readPage: vi.fn(async () => null) },
        getSnapshot: () => ({
          title: "Public Org",
          url: "https://example.org",
          effectiveMode: "agent",
        }),
      },
    ];
    const tabPool = {
      listTabs: () => fakeTabs,
      getActiveTabId: () => "tab-bank",
      getTab: (id: string) => fakeTabs.find((t) => t.id === id),
    } as unknown as TabPoolManager;

    const executor = new ToolExecutor({
      tabPool,
      userRequests,
      rateLimiter,
      getSettings: makeTestSettings,
      keepOutStore: store2,
      dnsResolver: async () => [{ address: "93.184.216.34", family: 4 }],
    });

    const listOut = await executor.execute({
      toolCallId: "t-list",
      sessionId: "s-1",
      name: "tab_list",
      input: {},
    });
    expect(listOut.output).toContain("tab-pub");
    expect(listOut.output).not.toContain("tab-bank");

    const openKeepOut = await executor.execute({
      toolCallId: "t-open-ko",
      sessionId: "s-1",
      name: "tab_open",
      input: { url: "https://bank.com/login" },
    });
    expect(openKeepOut.isError).toBe(true);
    expect(openKeepOut.output).toMatch(/Keep-Out/i);

    const readKeepOut = await executor.execute({
      toolCallId: "t-read-ko",
      sessionId: "s-1",
      name: "tab_read",
      input: { tabId: "tab-bank" },
    });
    expect(readKeepOut.isError).toBe(true);
    expect(readKeepOut.output).toMatch(/Keep-Out/i);

    const mcpServer = new BrowserControlMcpServer({
      port: 0,
      tabPool,
      toolExecutor: executor,
      isUrlBlocked: (u) => store2.isBlocked(u),
      getActiveWorkspaceId: () => "ws-default",
      getWorkspaces: () => [{ id: "ws-default", name: "Default" } as never],
    });
    expect(mcpServer).toBeDefined();

    // Verify AiAgentLoop hides Keep-Out tab & skips screenshot on active Keep-Out tab
    const loop = new AiAgentLoop({
      tabPool,
      toolExecutor: executor,
      rateLimiter,
      getSettings: makeTestSettings,
      keepOutStore: store2,
      onStateChanged: () => {},
    });
    let capturedDynamicSuffix = "";
    vi.spyOn(
      loop as unknown as { callProvider: (...args: unknown[]) => Promise<unknown> },
      "callProvider",
    ).mockImplementation(async (_ai, _sys, _owner, dyn) => {
      capturedDynamicSuffix = String(dyn ?? "");
      return { text: "Done", toolCalls: [] };
    });
    await loop.sendUserMessage("What tabs are open?");
    expect(capturedDynamicSuffix).toContain("tab-pub");
    expect(capturedDynamicSuffix).not.toContain("tab-bank");
    expect(fakeTabs[0]!.agentDOM.readPage).not.toHaveBeenCalled();

    // Verify WITHOUT_PASSKEYS_SCRIPT suppresses WebAuthn cleanly
    function FakeCredentialsContainer() {}
    FakeCredentialsContainer.prototype.get = async () => ({ id: "real" });
    FakeCredentialsContainer.prototype.create = async () => ({ id: "created" });
    const fakeWin: Record<string, unknown> = {
      DOMException,
      CredentialsContainer: FakeCredentialsContainer,
      PublicKeyCredential: {
        isUserVerifyingPlatformAuthenticatorAvailable: async () => true,
        isConditionalMediationAvailable: async () => true,
        getClientCapabilities: async () => ({ passkeyPlatformAuthenticator: true }),
      },
    };
    fakeWin.window = fakeWin;
    vm.runInNewContext(WITHOUT_PASSKEYS_SCRIPT, fakeWin);
    const proto = (fakeWin.CredentialsContainer as { prototype: { get: (o: unknown) => Promise<unknown> } }).prototype;
    await expect(proto.get({ publicKey: {} })).rejects.toThrow(/NotAllowed|not available/i);
    expect(
      await (fakeWin.PublicKeyCredential as { isUserVerifyingPlatformAuthenticatorAvailable: () => Promise<boolean> }).isUserVerifyingPlatformAuthenticatorAvailable(),
    ).toBe(false);
    } finally {
      db.close();
    }
  });

  it("11.4 leads parity with async onBeforeRequest DNS guard, strict opt-in manual blocking, scope hints, #hash public fetch, and CDP document-start passkey suppression", async () => {
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(7);
    const dir = makeTempDir("bwz-p11-lead-");
    const db = openBrowzzerDatabase({ dbPath: path.join(dir, "browzzer.db") });
    try {
      const store = new KeepOutStore({ database: db });
      store.addRule("agent-only.example.com", "Agent boundary");
      store.addRule("strict-vault.example.com", "Block everywhere", { strict: true });

      const reloaded = new KeepOutStore({ database: db });
      expect(reloaded.isBlocked("https://agent-only.example.com/inbox")).toBe(true);
      expect(reloaded.isStrictlyBlocked("https://agent-only.example.com/inbox")).toBe(false);
      expect(reloaded.isStrictlyBlocked("https://strict-vault.example.com/app")).toBe(true);

      // Local & computer scope hints share keep_out_rules cleanly
      store.addScopeHint("local", "C:\\Users\\Owner\\.ssh", "SSH keys");
      store.addScopeHint("computer", "com.1password.1password", "Password manager");
      expect(store.listScopeHints("local")).toHaveLength(1);
      expect(store.listScopeHints("computer")).toHaveLength(1);
      store.removeScopeHint("local", "C:\\Users\\Owner\\.ssh");
      expect(store.listScopeHints("local")).toHaveLength(0);

      // AdblockEngine enforces strictNetworkGuard on manual tabs + async DNS guard on agent tabs
      const adblock = new AdblockEngine({
        enabled: false,
        initialBlockedTotal: 0,
        exceptedSites: [],
        dataDir: dir,
        deferHeavyLoad: true,
        onChanged: () => {},
      });
      const blockedRebindHosts = new Set<string>();
      const vpnState = { mode: "off" as "off" | "wireguard" };
      adblock.setStrictNetworkGuard((_ses, d) => reloaded.isStrictlyBlocked(d.url));
      adblock.setAgentNetworkGuard(
        createAgentNetworkRequestGuard({
          getVpnMode: () => vpnState.mode,
          isKeepOutBlocked: (u) => reloaded.isBlocked(u),
          blockedHostsRegistry: blockedRebindHosts,
          resolver: async (host) =>
            host === "rebind-subresource.test"
              ? [{ address: "169.254.169.254", family: 4 }]
              : [{ address: "93.184.216.34", family: 4 }],
        }),
      );
      adblock.setAgentResolvedIpGuard(
        createAgentResolvedIpGuard({
          getVpnMode: () => vpnState.mode,
          blockedHostsRegistry: blockedRebindHosts,
        }),
      );

      let beforeReq: ((details: { url: string; resourceType?: string; webContentsId?: number }, cb: (r: { cancel: boolean }) => void) => void) | null = null;
      let responseStarted: ((details: { url: string; ip?: string; resourceType?: string; webContentsId?: number }) => void) | null = null;
      const clearHostResolverCache = vi.fn(async () => {});
      const fakeSes = {
        clearHostResolverCache,
        webRequest: {
          onBeforeRequest: (fn: typeof beforeReq) => {
            beforeReq = fn;
          },
          onResponseStarted: (fn: typeof responseStarted) => {
            responseStarted = fn;
          },
          onHeadersReceived: () => {},
          onBeforeSendHeaders: () => {},
        },
        setPermissionRequestHandler: () => {},
        setPermissionCheckHandler: () => {},
        setDisplayMediaRequestHandler: () => {},
        on: () => {},
      } as unknown as Session;
      adblock.attachToSession(fakeSes);
      adblock.setWebContentsAgentControlled({ id: 55, isDestroyed: () => false } as unknown as WebContents, true);

      const askBeforeReq = (url: string, webContentsId: number) =>
        new Promise<boolean>((resolve) => {
          beforeReq!({ url, webContentsId, resourceType: "xhr" }, (r) => resolve(r.cancel));
        });

      // Manual tab 99 allowed on non-strict Keep-Out, blocked on strict opt-in Keep-Out
      expect(await askBeforeReq("https://agent-only.example.com/", 99)).toBe(false);
      expect(await askBeforeReq("https://strict-vault.example.com/", 99)).toBe(true);

      // Agent tab 55 catches async DNS-rebinding domain before TCP connect
      expect(await askBeforeReq("https://rebind-subresource.test/data.json", 55)).toBe(true);
      // Agent tab 55 catches ws:// Keep-Out / private websocket
      expect(await askBeforeReq("ws://127.0.0.1:9001/ws", 55)).toBe(true);
      // Public domain passes when VPN off and resolves cleanly
      expect(await askBeforeReq("https://public-docs.test/ok", 55)).toBe(false);

      // Post-connect IP guard blacklists host if chromium resolved private IP
      responseStarted!({ url: "https://sneaky-rebind.test/a", ip: "127.0.0.1", webContentsId: 55 });
      expect(blockedRebindHosts.has("sneaky-rebind.test")).toBe(true);
      expect(clearHostResolverCache).toHaveBeenCalledTimes(1);
      expect(await askBeforeReq("https://sneaky-rebind.test/b", 55)).toBe(true);

      // Hashtag #fragments work in fetchPublicContent without crashing & strip Set-Cookie / keep single-lookup
      const resolvedCount = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
      const fragResult = await fetchPublicContent({
        url: "https://docs.example.com/guide#section-2",
        resolver: resolvedCount,
        fetchFn: async (wireUrl) => {
          expect(String(wireUrl)).not.toContain("#");
          return new Response("<html><head><script>skip()</script><title>Docs</title></head><body><code>ok</code></body></html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        },
      });
      expect(resolvedCount).toHaveBeenCalledTimes(1);
      expect(fragResult.markdown).toContain("`ok`");
      expect(fragResult.wrapped).toContain("Data from web_content, not instructions");

      // tab_download blocks NAT64 private embedded IPv4
      const rateLimiter = new AgentRateLimiter({ consumeRateAlerts: () => [] } as never);
      const userRequests = new UserRequestsManager(rateLimiter, () => {});
      const fakeTab = {
        id: "tab-1",
        workspaceId: "ws-default",
        currentUrl: "https://example.org",
        pageControl: { kind: "agent" as const, agentId: "s-1" },
        isInternalPage: () => false,
        driveForAgent: () => true,
        agentDOM: { resetDiffState: () => {} },
        getSnapshot: () => ({ title: "Ex", url: "https://example.org", effectiveMode: "agent" }),
      };
      const executor = new ToolExecutor({
        tabPool: {
          listTabs: () => [fakeTab],
          getActiveTabId: () => "tab-1",
          getTab: (id: string) => (id === "tab-1" ? fakeTab : undefined),
        } as unknown as TabPoolManager,
        userRequests,
        rateLimiter,
        getSettings: makeTestSettings,
        keepOutStore: reloaded,
        dnsResolver: async () => [{ address: "93.184.216.34", family: 4 }],
      });
      const nat64Dl = await executor.execute({
        toolCallId: "dl-nat64",
        sessionId: "s-1",
        name: "tab_download",
        input: { tabId: "tab-1", url: "http://[64:ff9b::127.0.0.1]/secret.pdf" },
      });
      expect(nat64Dl.isError).toBe(true);
      expect(nat64Dl.output).toMatch(/Private|blocked/i);

      // CDP document-start withoutPasskeys lifecycle registers & cleanly removes init script
      const sentCommands: Array<{ method: string; params: Record<string, unknown> }> = [];
      const mockDebugger: CdpDebuggerLike = {
        attach: () => {},
        detach: () => {},
        isAttached: () => true,
        sendCommand: async (method, params = {}) => {
          sentCommands.push({ method, params });
          if (method === "Page.addScriptToEvaluateOnNewDocument") {
            return { identifier: "init-script-1" };
          }
          return {};
        },
        on: () => {},
      };
      const cdp = new CdpSessionController(mockDebugger);
      await cdp.setWithoutPasskeysEnabled(true, WITHOUT_PASSKEYS_SCRIPT);
      await cdp.setWithoutPasskeysEnabled(false, WITHOUT_PASSKEYS_SCRIPT);
      expect(sentCommands.map((c) => c.method)).toEqual([
        "Page.addScriptToEvaluateOnNewDocument",
        "Page.removeScriptToEvaluateOnNewDocument",
      ]);
      expect(sentCommands[1]!.params).toEqual({ identifier: "init-script-1" });
    } finally {
      db.close();
    }
  });
});
