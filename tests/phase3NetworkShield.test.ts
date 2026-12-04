import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { configureHostResolverMock } = vi.hoisted(() => ({
  configureHostResolverMock: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    getPath: () => os.tmpdir(),
    configureHostResolver: configureHostResolverMock,
  },
  session: {
    fromPartition: vi.fn(() => ({})),
  },
  desktopCapturer: { getSources: vi.fn(async () => []) },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString("utf8"),
  },
}));

import { AdblockEngine } from "../electron/main/browser/adblockEngine";
import {
  applyGlobalDohConfig,
  applyWorkspaceProxy,
  resolveDohHostResolverConfig,
} from "../electron/main/browser/sessionManager";
import { AppStore } from "../electron/main/storage/appStore";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-net-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  configureHostResolverMock.mockClear();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Feature C: Per-Workspace Proxy, DoH & Live Shield Inspector", () => {
  it("resolves DoH presets & custom HTTPS endpoints and applies global host resolver config", () => {
    const cf = resolveDohHostResolverConfig({ proxyMode: "direct", dohPreset: "cloudflare" });
    expect(cf.secureDnsMode).toBe("secure");
    expect(cf.secureDnsServers).toEqual(["https://cloudflare-dns.com/dns-query"]);

    const custom = resolveDohHostResolverConfig({
      proxyMode: "direct",
      dohPreset: "custom",
      dohCustomUrl: "https://dns.example.org/dns-query",
    });
    expect(custom.secureDnsMode).toBe("secure");
    expect(custom.secureDnsServers).toEqual(["https://dns.example.org/dns-query"]);

    // Reject insecure non-https custom URL and fall back safely
    const insecure = resolveDohHostResolverConfig({
      proxyMode: "direct",
      dohPreset: "custom",
      dohCustomUrl: "http://insecure.local/dns",
    });
    expect(insecure.secureDnsMode).toBe("automatic");

    applyGlobalDohConfig({ proxyMode: "direct", dohPreset: "quad9" });
    expect(configureHostResolverMock).toHaveBeenCalledWith(
      expect.objectContaining({
        enableBuiltInResolver: true,
        secureDnsMode: "secure",
        secureDnsServers: ["https://dns.quad9.net/dns-query"],
      }),
    );
  });

  it("applies direct and manual HTTP/SOCKS5 proxy rules on workspace sessions", async () => {
    const setProxy = vi.fn(async () => {});
    const mockSes = { setProxy } as never;

    await applyWorkspaceProxy(mockSes, {
      proxyMode: "manual",
      proxyRules: "socks5://127.0.0.1:9050",
      proxyBypassRules: "localhost,127.0.0.1",
      dohPreset: "system",
    });
    expect(setProxy).toHaveBeenCalledWith({
      mode: "fixed_servers",
      proxyRules: "socks5://127.0.0.1:9050",
      proxyBypassRules: "localhost,127.0.0.1",
    });

    await applyWorkspaceProxy(mockSes, { proxyMode: "direct", dohPreset: "system" });
    expect(setProxy).toHaveBeenCalledWith({ mode: "direct" });
  });

  it("records live blocked request logs per tab and supports per-host allowlisting", () => {
    const dataDir = makeTempDir();
    const engine = new AdblockEngine({
      enabled: true,
      initialBlockedTotal: 0,
      exceptedSites: [],
      dataDir,
      deferHeavyLoad: true,
      onChanged: vi.fn(),
    });

    let beforeRequestHandler: ((details: Record<string, unknown>, cb: (res: unknown) => void) => void) | null = null;
    const mockSession = {
      webRequest: {
        onBeforeRequest: (fn: typeof beforeRequestHandler) => {
          beforeRequestHandler = fn;
        },
        onHeadersReceived: () => {},
      },
    } as never;

    engine.attachToSession(mockSession, 999);
    expect(beforeRequestHandler).not.toBeNull();

    const cb = vi.fn();
    beforeRequestHandler!(
      {
        webContentsId: 42,
        url: "https://www.googletagmanager.com/gtm.js?id=GTM-123",
        referrer: "https://example.com/",
        resourceType: "script",
      },
      cb,
    );
    expect(cb).toHaveBeenCalledWith({ cancel: true });

    const statsAfterBlock = engine.getStats(42, "https://example.com/");
    expect(statsAfterBlock.blockedOnActiveTab).toBe(1);
    expect(statsAfterBlock.blockedLogsOnActiveTab).toHaveLength(1);
    expect(statsAfterBlock.blockedLogsOnActiveTab?.[0].host).toBe("www.googletagmanager.com");
    expect(statsAfterBlock.blockedLogsOnActiveTab?.[0].resourceType).toBe("script");

    // Allow host -> subsequent request is allowed
    const allowed = engine.toggleAllowedHost("www.googletagmanager.com", true);
    expect(allowed).toContain("www.googletagmanager.com");
    const cb2 = vi.fn();
    beforeRequestHandler!(
      {
        webContentsId: 42,
        url: "https://www.googletagmanager.com/gtm.js?id=GTM-123",
        referrer: "https://example.com/",
        resourceType: "script",
      },
      cb2,
    );
    expect(cb2).toHaveBeenCalledWith({ cancel: false });

    engine.clearTabLogs(42);
    expect(engine.getStats(42, "https://example.com/").blockedLogsOnActiveTab).toHaveLength(0);
  });

  it("persists per-workspace networkConfig and adblockAllowedHosts in AppStore", () => {
    const dir = makeTempDir();
    const store = new AppStore(dir);
    store.updateSettings(
      {
        networkConfig: {
          proxyMode: "manual",
          proxyRules: "http://127.0.0.1:8888",
          dohPreset: "nextdns",
        },
        adblockAllowedHosts: ["metrics.dev.local"],
      },
      "ws-general",
    );
    store.flushSync();

    const reloaded = new AppStore(dir);
    const general = reloaded.getSettings("ws-general");
    expect(general.networkConfig?.proxyRules).toBe("http://127.0.0.1:8888");
    expect(general.networkConfig?.dohPreset).toBe("nextdns");
    expect(general.adblockAllowedHosts).toEqual(["metrics.dev.local"]);
    expect(reloaded.getSettings("ws-research").networkConfig?.proxyMode).toBe("direct");
  });

  it("cancels blocked ad/redirect requests directly without passing data: redirectURL into Chromium onBeforeRequest", () => {
    const dataDir = makeTempDir();
    const engine = new AdblockEngine({
      enabled: true,
      initialBlockedTotal: 0,
      exceptedSites: [],
      dataDir,
      deferHeavyLoad: true,
      onChanged: vi.fn(),
    });

    let beforeRequestHandler: ((details: Record<string, unknown>, cb: (res: Record<string, unknown>) => void) => void) | null = null;
    const mockSession = {
      webRequest: {
        onBeforeRequest: (fn: typeof beforeRequestHandler) => {
          beforeRequestHandler = fn;
        },
        onHeadersReceived: () => {},
      },
    } as never;

    engine.attachToSession(mockSession, 999);
    expect(beforeRequestHandler).not.toBeNull();

    const blockedUrls = [
      { url: "https://static.doubleclick.net/instream/ad_status.js", resourceType: "script" },
      { url: "https://googleads.g.doubleclick.net/pagead/id", resourceType: "xhr" },
      { url: "https://www.google-analytics.com/analytics.js", resourceType: "script" },
    ];

    for (const item of blockedUrls) {
      const match = engine.matchNetworkRule(item.url, "https://www.youtube.com/watch?v=2G5-WWPWzZ8", item.resourceType);
      expect(match.blocked).toBe(true);

      const cb = vi.fn();
      beforeRequestHandler!(
        {
          webContentsId: 77,
          url: item.url,
          referrer: "https://www.youtube.com/watch?v=2G5-WWPWzZ8",
          resourceType: item.resourceType,
        },
        cb,
      );
      expect(cb).toHaveBeenCalledTimes(1);
      const response = cb.mock.calls[0][0] as Record<string, unknown>;
      expect(response).toEqual({ cancel: true });
      expect(response.redirectURL).toBeUndefined();
    }
  });
});
