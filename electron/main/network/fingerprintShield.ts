import crypto from "node:crypto";
import type { Session } from "electron";
import type { VpnBackendKind } from "../../../shared/types";

export interface FingerprintProfile {
  enabled: boolean;
  seed: number;
  circuitEpoch: number;
  hardwareConcurrency: number;
  deviceMemory: number;
  screenWidth: number;
  screenHeight: number;
  availHeight: number;
  gpuVendor: string;
  gpuRenderer: string;
}

const CPU_BUCKETS = [2, 4, 8] as const;
const MEMORY_BUCKETS = [4, 8] as const;
const SCREEN_BUCKETS = [
  { width: 1920, height: 1080, availHeight: 1040 },
  { width: 1440, height: 900, availHeight: 860 },
  { width: 1366, height: 768, availHeight: 728 },
  { width: 1280, height: 720, availHeight: 680 },
] as const;

const GPU_BUCKETS = [
  {
    vendor: "Google Inc. (Intel)",
    renderer: "ANGLE (Intel, Intel(R) UHD Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)",
  },
  {
    vendor: "Google Inc. (NVIDIA)",
    renderer: "ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)",
  },
  {
    vendor: "Google Inc. (AMD)",
    renderer: "ANGLE (AMD, AMD Radeon Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)",
  },
] as const;

/**
 * Mixes a 32-bit unsigned seed deterministically for bucket selection.
 */
function mixSeed(seed: number, salt: number): number {
  let x = (seed ^ (salt * 0x9e3779b1)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

export function buildProfileFromSeed(
  seed: number,
  enabled: boolean,
  circuitEpoch = 0,
): FingerprintProfile {
  const cleanSeed = (seed >>> 0) || 1;
  const screen = SCREEN_BUCKETS[mixSeed(cleanSeed, 3) % SCREEN_BUCKETS.length];
  const gpu = GPU_BUCKETS[mixSeed(cleanSeed, 4) % GPU_BUCKETS.length];
  return {
    enabled,
    seed: cleanSeed,
    circuitEpoch,
    hardwareConcurrency: CPU_BUCKETS[mixSeed(cleanSeed, 1) % CPU_BUCKETS.length],
    deviceMemory: MEMORY_BUCKETS[mixSeed(cleanSeed, 2) % MEMORY_BUCKETS.length],
    screenWidth: screen.width,
    screenHeight: screen.height,
    availHeight: screen.availHeight,
    gpuVendor: gpu.vendor,
    gpuRenderer: gpu.renderer,
  };
}

export function shouldEnableFingerprintShield(opts: {
  isIncognito: boolean;
  vpnMode?: VpnBackendKind;
  antiFingerprintEnabled?: boolean;
}): boolean {
  if (opts.antiFingerprintEnabled === false) return false;
  return Boolean(opts.isIncognito || opts.vpnMode === "tor");
}

/**
 * Maintains per-Session cryptographic fingerprint seeds that rotate automatically
 * whenever `circuitEpoch` advances (e.g., New Tor Identity) or Incognito restarts.
 */
export class FingerprintShieldRegistry {
  private readonly sessionSeeds = new WeakMap<Session, { seed: number; epoch: number }>();

  getProfileForSession(
    targetSession: Session | null | undefined,
    opts: { enabled: boolean; circuitEpoch?: number },
  ): FingerprintProfile {
    const epoch = opts.circuitEpoch ?? 0;
    if (!opts.enabled) {
      return buildProfileFromSeed(1, false, epoch);
    }
    let entry = targetSession ? this.sessionSeeds.get(targetSession) : undefined;
    if (!entry || entry.epoch !== epoch) {
      entry = {
        seed: (crypto.randomBytes(4).readUInt32BE(0) >>> 0) || 1,
        epoch,
      };
      if (targetSession) {
        this.sessionSeeds.set(targetSession, entry);
      }
    }
    return buildProfileFromSeed(entry.seed, true, epoch);
  }
}

/**
 * Builds an idempotent Main-World JS shim that applies per-session deterministic noise
 * to Canvas/AudioContext and spoofs WebGL GPU strings, CPU cores, deviceMemory, and screen buckets.
 */
export function buildFingerprintShieldScript(profile: FingerprintProfile): string {
  if (!profile.enabled) return "";
  const cfg = JSON.stringify({
    seed: profile.seed >>> 0,
    hc: profile.hardwareConcurrency,
    dm: profile.deviceMemory,
    sw: profile.screenWidth,
    sh: profile.screenHeight,
    ah: profile.availHeight,
    gv: profile.gpuVendor,
    gr: profile.gpuRenderer,
  });

  return `(() => {
  try {
    if (window.__bwzFpShieldApplied) return;
    Object.defineProperty(window, "__bwzFpShieldApplied", { value: true, enumerable: false, configurable: false });
    const C = ${cfg};
    const defineProp = (obj, prop, getter) => {
      if (!obj) return;
      try {
        Object.defineProperty(obj, prop, { get: getter, configurable: true, enumerable: true });
      } catch {}
    };

    // 1. Hardware concurrency, deviceMemory & screen bucket spoofing
    defineProp(Navigator.prototype, "hardwareConcurrency", () => C.hc);
    if ("deviceMemory" in navigator || typeof Navigator !== "undefined") {
      defineProp(Navigator.prototype, "deviceMemory", () => C.dm);
    }
    if (typeof Screen !== "undefined" && Screen.prototype) {
      defineProp(Screen.prototype, "width", () => C.sw);
      defineProp(Screen.prototype, "height", () => C.sh);
      defineProp(Screen.prototype, "availWidth", () => C.sw);
      defineProp(Screen.prototype, "availHeight", () => C.ah);
      defineProp(Screen.prototype, "colorDepth", () => 24);
      defineProp(Screen.prototype, "pixelDepth", () => 24);
    }
    defineProp(window, "devicePixelRatio", () => 1);
    defineProp(window, "outerWidth", () => window.innerWidth || C.sw);
    defineProp(window, "outerHeight", () => window.innerHeight || C.ah);

    // 2. WebGL vendor / renderer bucket spoofing (UNMASKED_* + standard)
    const wrapWebgl = (Proto) => {
      if (!Proto || !Proto.prototype || typeof Proto.prototype.getParameter !== "function") return;
      const orig = Proto.prototype.getParameter;
      Proto.prototype.getParameter = function(pname) {
        if (pname === 0x9245 || pname === 0x1F00) return C.gv;
        if (pname === 0x9246 || pname === 0x1F01) return C.gr;
        return orig.apply(this, arguments);
      };
    };
    if (typeof WebGLRenderingContext !== "undefined") wrapWebgl(WebGLRenderingContext);
    if (typeof WebGL2RenderingContext !== "undefined") wrapWebgl(WebGL2RenderingContext);

    // 3. Deterministic per-session 2D Canvas LSB noise without mutating visible canvas pixels
    const applyCanvasNoise = (data, width, height) => {
      const len = data.length;
      if (!len || width <= 0 || height <= 0) return;
      const offsets = [
        ((C.seed % len) & ~3),
        ((((C.seed >>> 8) * 131 + 17) % len) & ~3),
        ((((C.seed >>> 16) * 257 + 31) % len) & ~3),
      ];
      for (let i = 0; i < offsets.length; i += 1) {
        const idx = offsets[i] + (i % 3);
        if (idx >= 0 && idx < len) {
          const delta = ((C.seed >>> i) & 1) ? 1 : -1;
          const v = data[idx];
          data[idx] = v === 255 ? 254 : (v === 0 ? 1 : v + delta);
        }
      }
    };

    const rawGetImageData =
      typeof CanvasRenderingContext2D !== "undefined" && CanvasRenderingContext2D.prototype
        ? CanvasRenderingContext2D.prototype.getImageData
        : null;

    const cloneNoisyCanvas = (canvas) => {
      const w = canvas.width | 0;
      const h = canvas.height | 0;
      if (w <= 0 || h <= 0 || w > 4096 || h > 4096) return null;
      const copy = document.createElement("canvas");
      copy.width = w;
      copy.height = h;
      const ctx = copy.getContext("2d");
      if (!ctx || !rawGetImageData) return null;
      ctx.drawImage(canvas, 0, 0);
      try {
        const img = rawGetImageData.call(ctx, 0, 0, Math.min(w, 64), Math.min(h, 64));
        applyCanvasNoise(img.data, img.width, img.height);
        ctx.putImageData(img, 0, 0);
      } catch {}
      return copy;
    };

    if (typeof HTMLCanvasElement !== "undefined" && HTMLCanvasElement.prototype) {
      const origToDataUrl = HTMLCanvasElement.prototype.toDataURL;
      HTMLCanvasElement.prototype.toDataURL = function() {
        try {
          if (this.getContext("2d")) {
            const noisy = cloneNoisyCanvas(this);
            if (noisy) return origToDataUrl.apply(noisy, arguments);
          }
        } catch {}
        return origToDataUrl.apply(this, arguments);
      };
      const origToBlob = HTMLCanvasElement.prototype.toBlob;
      if (typeof origToBlob === "function") {
        HTMLCanvasElement.prototype.toBlob = function() {
          try {
            if (this.getContext("2d")) {
              const noisy = cloneNoisyCanvas(this);
              if (noisy) return origToBlob.apply(noisy, arguments);
            }
          } catch {}
          return origToBlob.apply(this, arguments);
        };
      }
    }

    if (typeof CanvasRenderingContext2D !== "undefined" && CanvasRenderingContext2D.prototype) {
      const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
      CanvasRenderingContext2D.prototype.getImageData = function() {
        const imageData = origGetImageData.apply(this, arguments);
        try {
          applyCanvasNoise(imageData.data, imageData.width, imageData.height);
        } catch {}
        return imageData;
      };
    }

    // 4. Deterministic subtle AudioBuffer & AnalyserNode noise
    const noisyBuffers = new WeakSet();
    const audioBias = (((C.seed % 997) - 498) || 7) * 1e-7;
    if (typeof AudioBuffer !== "undefined" && AudioBuffer.prototype) {
      const origGetChannelData = AudioBuffer.prototype.getChannelData;
      AudioBuffer.prototype.getChannelData = function() {
        const buf = origGetChannelData.apply(this, arguments);
        try {
          if (!noisyBuffers.has(this) && buf && buf.length > 0) {
            noisyBuffers.add(this);
            const step = Math.max(1, Math.floor(buf.length / 16));
            for (let i = 0; i < buf.length; i += step) {
              buf[i] = buf[i] + audioBias * (((i + C.seed) & 1) ? 1 : -1);
            }
          }
        } catch {}
        return buf;
      };
    }
    if (typeof AnalyserNode !== "undefined" && AnalyserNode.prototype && AnalyserNode.prototype.getFloatFrequencyData) {
      const origFreq = AnalyserNode.prototype.getFloatFrequencyData;
      AnalyserNode.prototype.getFloatFrequencyData = function(arr) {
        origFreq.apply(this, arguments);
        try {
          if (arr && arr.length > 0) {
            arr[0] = arr[0] + audioBias * 10;
          }
        } catch {}
      };
    }
  } catch {}
})();`;
}
