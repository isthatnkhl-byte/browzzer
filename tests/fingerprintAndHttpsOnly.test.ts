import vm from "node:vm";
import { describe, expect, it } from "vitest";
import type { Session } from "electron";
import {
  buildFingerprintShieldScript,
  buildProfileFromSeed,
  FingerprintShieldRegistry,
  shouldEnableFingerprintShield,
} from "../electron/main/network/fingerprintShield";
import {
  buildUpgradedHttpsUrl,
  describeHttpsOnlyBlockedError,
  extractOnionLocationFromHeaders,
  isOnionHost,
  parseOnionLocationHeader,
  shouldAttemptHttpsUpgrade,
} from "../electron/main/network/httpsOnlyGuard";
import {
  normalizeNavigationInput,
  resolveUnreachableDomainSearchUrl,
} from "../electron/main/browser/urlUtils";

describe("Anti-Fingerprinting Shield (v1.4.1)", () => {
  it("enables automatically for Tor and Incognito sessions unless disabled", () => {
    expect(shouldEnableFingerprintShield({ isIncognito: false, vpnMode: "tor" })).toBe(true);
    expect(shouldEnableFingerprintShield({ isIncognito: true, vpnMode: "off" })).toBe(true);
    expect(shouldEnableFingerprintShield({ isIncognito: false, vpnMode: "warp" })).toBe(false);
    expect(shouldEnableFingerprintShield({ isIncognito: true, vpnMode: "tor", antiFingerprintEnabled: false })).toBe(false);
  });

  it("assigns isolated deterministic session seeds and rotates on New Identity circuitEpoch", () => {
    const reg = new FingerprintShieldRegistry();
    const fakeSessionA = {} as Session;
    const fakeSessionB = {} as Session;

    const pA1 = reg.getProfileForSession(fakeSessionA, { enabled: true, circuitEpoch: 1 });
    const pA1Again = reg.getProfileForSession(fakeSessionA, { enabled: true, circuitEpoch: 1 });
    const pA2 = reg.getProfileForSession(fakeSessionA, { enabled: true, circuitEpoch: 2 });
    const pB1 = reg.getProfileForSession(fakeSessionB, { enabled: true, circuitEpoch: 1 });

    expect(pA1).toEqual(pA1Again);
    expect(pA2.seed).not.toBe(pA1.seed);
    expect(pB1.seed).not.toBe(pA1.seed);
    expect([2, 4, 8]).toContain(pA1.hardwareConcurrency);
    expect([4, 8]).toContain(pA1.deviceMemory);
  });

  it("injects idempotent navigator, screen, WebGL, AudioBuffer, and 2D Canvas protections", () => {
    const profile = buildProfileFromSeed(0xdeadbeef, true, 1);
    const script = buildFingerprintShieldScript(profile);
    expect(script.length).toBeGreaterThan(200);

    class FakeNavigator {}
    class FakeScreen {}
    class FakeWebGL {
      getParameter(p: number) {
        return p === 0x1f00 ? "RealVendor" : "RealRenderer";
      }
    }
    class FakeAudioBuffer {
      private readonly data: Float32Array;
      constructor(arr: Float32Array) {
        this.data = arr;
      }
      getChannelData() {
        return this.data;
      }
    }
    class FakeCtx {
      getImageData() {
        return { width: 4, height: 4, data: new Uint8ClampedArray(64).fill(128) };
      }
    }

    const sandbox: Record<string, unknown> = {
      Navigator: FakeNavigator,
      navigator: Object.create(FakeNavigator.prototype),
      Screen: FakeScreen,
      screen: Object.create(FakeScreen.prototype),
      WebGLRenderingContext: FakeWebGL,
      AudioBuffer: FakeAudioBuffer,
      CanvasRenderingContext2D: FakeCtx,
      innerWidth: 1100,
      innerHeight: 700,
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(script, sandbox);
    // Re-running must remain a clean no-op
    vm.runInContext(script, sandbox);

    const nav = sandbox.navigator as { hardwareConcurrency: number; deviceMemory: number };
    const scr = sandbox.screen as { width: number; height: number; availHeight: number; colorDepth: number };
    expect(nav.hardwareConcurrency).toBe(profile.hardwareConcurrency);
    expect(nav.deviceMemory).toBe(profile.deviceMemory);
    expect(scr.width).toBe(profile.screenWidth);
    expect(scr.height).toBe(profile.screenHeight);
    expect(scr.availHeight).toBe(profile.availHeight);
    expect(scr.colorDepth).toBe(24);
    expect(sandbox.devicePixelRatio).toBe(1);

    const gl = new (sandbox.WebGLRenderingContext as typeof FakeWebGL)();
    expect(gl.getParameter(0x9245)).toBe(profile.gpuVendor);
    expect(gl.getParameter(0x9246)).toBe(profile.gpuRenderer);

    const audioArr = new Float32Array(32).fill(0.25);
    const ab = new (sandbox.AudioBuffer as typeof FakeAudioBuffer)(audioArr);
    const firstSample = ab.getChannelData()[0];
    const secondSample = ab.getChannelData()[0];
    expect(firstSample).not.toBe(0.25);
    // WeakSet ensures repeated reads of the same AudioBuffer do not accumulate drift
    expect(secondSample).toBe(firstSample);

    const ctx = new (sandbox.CanvasRenderingContext2D as typeof FakeCtx)();
    const img = ctx.getImageData();
    const touched = Array.from(img.data).some((v) => v !== 128);
    expect(touched).toBe(true);
  });
});

describe("HTTPS-Only Mode & Onion-Location Discovery (v1.4.1)", () => {
  it("upgrades public http:// URLs while exempting localhost, LAN, .onion, and approved hosts", () => {
    expect(shouldAttemptHttpsUpgrade("http://example.com:80/login?next=1", { enabled: true })).toBe(true);
    expect(buildUpgradedHttpsUrl("http://example.com:80/login?next=1")).toBe("https://example.com/login?next=1");

    expect(shouldAttemptHttpsUpgrade("https://example.com/", { enabled: true })).toBe(false);
    expect(shouldAttemptHttpsUpgrade("http://localhost:3000/", { enabled: true })).toBe(false);
    expect(shouldAttemptHttpsUpgrade("http://127.0.0.1:8080/", { enabled: true })).toBe(false);
    expect(shouldAttemptHttpsUpgrade("http://192.168.1.25/", { enabled: true })).toBe(false);
    expect(shouldAttemptHttpsUpgrade("http://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion/", { enabled: true })).toBe(false);
    expect(
      shouldAttemptHttpsUpgrade("http://legacy.example.org/docs", {
        enabled: true,
        allowedHttpHosts: new Set(["legacy.example.org"]),
      }),
    ).toBe(false);
    expect(shouldAttemptHttpsUpgrade("http://example.com/", { enabled: false })).toBe(false);

    const gate = describeHttpsOnlyBlockedError("http://neverssl.com/", "ERR_SSL_PROTOCOL_ERROR");
    expect(gate.errorCode).toBe("HTTPS_ONLY_UPGRADE_FAILED");
    expect(gate.httpsOnlyFallbackUrl).toBe("http://neverssl.com/");
  });

  it("validates Onion-Location strictly on HTTPS origins and rejects spoofing attempts", () => {
    const validOnion = "https://www.nytimesn7cgmftshazwhfgzm37qxb44r64ytzk2dj3x62d2lljsciiyd.onion/section";
    expect(isOnionHost("nytimesn7cgmftshazwhfgzm37qxb44r64ytzk2dj3x62d2lljsciiyd.onion")).toBe(true);
    expect(parseOnionLocationHeader(validOnion, "https://www.nytimes.com/")).toBe(validOnion);
    expect(
      extractOnionLocationFromHeaders(
        { "X-Test": "1", "Onion-Location": [validOnion] },
        "https://www.nytimes.com/world",
      ),
    ).toBe(validOnion);

    // Reject plaintext HTTP pages trying to inject Onion-Location
    expect(parseOnionLocationHeader(validOnion, "http://www.nytimes.com/")).toBeNull();
    // Reject non-onion redirect targets, embedded creds, javascript:, or recursion
    expect(parseOnionLocationHeader("https://evil.com/phish", "https://www.nytimes.com/")).toBeNull();
    expect(parseOnionLocationHeader("javascript:alert(1)", "https://www.nytimes.com/")).toBeNull();
    expect(parseOnionLocationHeader("http://user:pass@duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion/", "https://duckduckgo.com/")).toBeNull();
    expect(parseOnionLocationHeader(validOnion, validOnion)).toBeNull();
  });

  it("keeps bare .onion domains on http:// and never leaks failed .onion lookups to search", () => {
    const onion = "duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion";
    expect(normalizeNavigationInput(onion, "google")).toBe(`http://${onion}`);
    expect(resolveUnreachableDomainSearchUrl("ERR_NAME_NOT_RESOLVED", `http://${onion}/`, onion, "google")).toBeNull();
  });
});
