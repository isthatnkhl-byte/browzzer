import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    getPath: () => os.tmpdir(),
  },
  session: {
    fromPartition: vi.fn(() => ({})),
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s, "utf8"),
    decryptString: (b: Buffer) => b.toString("utf8"),
  },
}));

import { INCOGNITO_WORKSPACE_ID } from "../shared/types";
import { AdblockEngine } from "../electron/main/browser/adblockEngine";
import { isDedicatedInternalRoute, mapChromeInternalUrl } from "../electron/main/browser/urlUtils";
import { validateIpcPayload } from "../electron/main/ipc/ipcGatekeeper";
import { applyTabWebRtcPolicy, isRealtimeCallUrl } from "../electron/main/network/leakGuard";
import { AppStore } from "../electron/main/storage/appStore";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error on Windows handles
    }
  }
});

describe("Discord WebRTC DTLS & Adblock Reliability", () => {
  it("recognizes realtime voice/video call origins", () => {
    expect(isRealtimeCallUrl("https://discord.com/channels/@me")).toBe(true);
    expect(isRealtimeCallUrl("https://ptb.discord.com/channels/123/456")).toBe(true);
    expect(isRealtimeCallUrl("https://discord.gg/invite")).toBe(true);
    expect(isRealtimeCallUrl("https://meet.google.com/abc-defg-hij")).toBe(true);
    expect(isRealtimeCallUrl("https://example.com/login")).toBe(false);
  });

  it("uses default_public_interface_only for Discord calls when WARP/WireGuard is active without kill-switch", () => {
    const mockWc = {
      isDestroyed: () => false,
      setWebRTCIPHandlingPolicy: vi.fn(),
    };

    applyTabWebRtcPolicy(mockWc, {
      workspaceId: "ws-general",
      url: "https://discord.com/channels/@me/12345",
      networkConfig: {
        proxyMode: "direct",
        dohPreset: "system",
        vpnMode: "warp",
        vpnKillSwitch: false,
      },
    });
    expect(mockWc.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith(
      "default_public_interface_only",
    );

    mockWc.setWebRTCIPHandlingPolicy.mockClear();
    applyTabWebRtcPolicy(mockWc, {
      workspaceId: "ws-general",
      url: "https://example.com/",
      networkConfig: {
        proxyMode: "direct",
        dohPreset: "system",
        vpnMode: "warp",
        vpnKillSwitch: false,
      },
    });
    expect(mockWc.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith(
      "disable_non_proxied_udp",
    );
  });

  it("keeps strict disable_non_proxied_udp on Discord during Tor, Incognito, or Kill Switch", () => {
    const mockWc = {
      isDestroyed: () => false,
      setWebRTCIPHandlingPolicy: vi.fn(),
    };

    applyTabWebRtcPolicy(mockWc, {
      workspaceId: "ws-general",
      url: "https://discord.com/channels/@me",
      networkConfig: { proxyMode: "direct", dohPreset: "system", vpnMode: "warp", vpnKillSwitch: true },
    });
    expect(mockWc.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith(
      "disable_non_proxied_udp",
    );

    mockWc.setWebRTCIPHandlingPolicy.mockClear();
    applyTabWebRtcPolicy(mockWc, {
      workspaceId: "ws-general",
      url: "https://discord.com/channels/@me",
      networkConfig: { proxyMode: "direct", dohPreset: "system", vpnMode: "tor", vpnKillSwitch: false },
    });
    expect(mockWc.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith(
      "disable_non_proxied_udp",
    );

    mockWc.setWebRTCIPHandlingPolicy.mockClear();
    applyTabWebRtcPolicy(mockWc, {
      workspaceId: INCOGNITO_WORKSPACE_ID,
      url: "https://discord.com/channels/@me",
      networkConfig: { proxyMode: "direct", dohPreset: "system", vpnMode: "off", vpnKillSwitch: false },
    });
    expect(mockWc.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith(
      "disable_non_proxied_udp",
    );
  });

  it("exempts Discord voice gateway, latency probe, and media endpoints in AdblockEngine", () => {
    const dir = makeTempDir("browzzer-adblock-discord-");
    const engine = new AdblockEngine({
      enabled: true,
      initialBlockedTotal: 0,
      exceptedSites: [],
      dataDir: dir,
      onChanged: () => {},
    });

    expect(
      engine.matchNetworkRule(
        "https://latency.discord.media/rtc",
        "https://discord.com/channels/@me",
        "xhr",
      ).blocked,
    ).toBe(false);
    expect(
      engine.matchNetworkRule(
        "wss://gateway.discord.gg/?v=10&encoding=json",
        "https://discord.com/",
        "webSocket",
      ).blocked,
    ).toBe(false);
    expect(
      engine.matchNetworkRule(
        "https://discord.com/api/v9/science",
        "https://discord.com/",
        "xhr",
      ).blocked,
    ).toBe(false);
  });
});

describe("AppStore Multi-Google Profile Persistence", () => {
  it("adds, switches, deduplicates, removes, and persists Google accounts across restarts", () => {
    const dir = makeTempDir("browzzer-profile-store-");
    const store1 = new AppStore(dir);

    const first = store1.addGoogleAccount({
      email: "User.One@gmail.com",
      displayName: "User One",
    });
    expect(first.email).toBe("user.one@gmail.com");
    expect(first.isActive).toBe(true);

    const second = store1.addGoogleAccount({
      email: "work.two@gmail.com",
      displayName: "Work Two",
      makeActive: false,
    });
    expect(second.isActive).toBe(false);

    let snap = store1.getGoogleProfileState();
    expect(snap.accounts).toHaveLength(2);
    expect(snap.activeAccountId).toBe(first.id);

    expect(store1.setActiveGoogleAccount(second.id)).toBe(true);
    expect(store1.getGoogleProfileState().activeAccountId).toBe(second.id);

    // Deduplicate same email case-insensitively and keep existing id
    const updated = store1.addGoogleAccount({
      email: "user.one@gmail.com",
      displayName: "Updated One",
      makeActive: true,
    });
    expect(updated.id).toBe(first.id);
    expect(updated.displayName).toBe("Updated One");

    store1.flushSync();
    store1.close();

    const store2 = new AppStore(dir);
    snap = store2.getGoogleProfileState();
    expect(snap.accounts).toHaveLength(2);
    expect(snap.activeAccountId).toBe(first.id);

    expect(store2.removeGoogleAccount(first.id)).toBe(true);
    const afterRemove = store2.getGoogleProfileState();
    expect(afterRemove.accounts).toHaveLength(1);
    expect(afterRemove.activeAccountId).toBe(second.id);
    store2.close();
  });

  it("validates tabs:navigate payload ({ tabId, input }) and routes browzzer://profile as a dedicated internal page", () => {
    expect(() =>
      validateIpcPayload("tabs:navigate", {
        tabId: "tab-1",
        input: "browzzer://profile",
      }),
    ).not.toThrow();
    expect(() =>
      validateIpcPayload("tabs:allow-http-once", {
        tabId: "tab-1",
        url: "http://example.com",
      }),
    ).not.toThrow();
    expect(isDedicatedInternalRoute("browzzer://profile")).toBe(true);
    expect(mapChromeInternalUrl("chrome://profile")).toBe("browzzer://profile");
  });
});
