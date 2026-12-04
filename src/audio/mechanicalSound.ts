// Authentic per-key damped mechanical keyboard acoustics engine using Web Audio API.

const IGNORED_MODIFIER_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Escape",
]);

export type KeyRowCategory =
  | "space"
  | "enter"
  | "backspace"
  | "tab"
  | "arrow"
  | "number"
  | "top-alpha"
  | "home-alpha"
  | "bottom-alpha";

export interface KeyAcousticProfile {
  category: KeyRowCategory;
  bodyStartHz: number;
  bodyEndHz: number;
  bodyDecaySec: number;
  bodyGain: number;
  clickFreqHz: number;
  clickQ: number;
  clickGain: number;
  upClickFreqHz: number;
  upGain: number;
  upBodyHz: number;
}

const KEY_COLUMN_INDEX: Record<string, number> = {
  "1": 0, "2": 1, "3": 2, "4": 3, "5": 4, "6": 5, "7": 6, "8": 7, "9": 8, "0": 9, "-": 10, "=": 11,
  q: 0, w: 1, e: 2, r: 3, t: 4, y: 5, u: 6, i: 7, o: 8, p: 9, "[": 10, "]": 11, "\\": 12,
  a: 0, s: 1, d: 2, f: 3, g: 4, h: 5, j: 6, k: 7, l: 8, ";": 9, "'": 10,
  z: 0, x: 1, c: 2, v: 3, b: 4, n: 5, m: 6, ",": 7, ".": 8, "/": 9,
};

const TOP_ALPHA_KEYS = new Set(["q", "w", "e", "r", "t", "y", "u", "i", "o", "p", "[", "]", "\\"]);
const HOME_ALPHA_KEYS = new Set(["a", "s", "d", "f", "g", "h", "j", "k", "l", ";", "'"]);
const NUMBER_KEYS = new Set(["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "-", "=", "`"]);

/**
 * Compute distinct acoustic parameters per physical key position & stabilizer group
 * (emulating a gasket-mounted tactile mechanical board with PBT keycaps).
 */
export function getKeyAcousticProfile(key?: string, code?: string): KeyAcousticProfile {
  const k = (key || "").trim();
  const lower = k.toLowerCase();
  const c = code || "";

  if (key === " " || c === "Space") {
    return {
      category: "space",
      bodyStartHz: 88,
      bodyEndHz: 34,
      bodyDecaySec: 0.048,
      bodyGain: 0.64,
      clickFreqHz: 840,
      clickQ: 1.15,
      clickGain: 0.44,
      upClickFreqHz: 1080,
      upGain: 0.22,
      upBodyHz: 132,
    };
  }

  if (lower === "enter" || c === "Enter" || c === "NumpadEnter") {
    return {
      category: "enter",
      bodyStartHz: 106,
      bodyEndHz: 40,
      bodyDecaySec: 0.042,
      bodyGain: 0.56,
      clickFreqHz: 1380,
      clickQ: 1.35,
      clickGain: 0.48,
      upClickFreqHz: 1720,
      upGain: 0.24,
      upBodyHz: 158,
    };
  }

  if (lower === "backspace" || lower === "delete" || c === "Backspace" || c === "Delete") {
    return {
      category: "backspace",
      bodyStartHz: 114,
      bodyEndHz: 44,
      bodyDecaySec: 0.038,
      bodyGain: 0.52,
      clickFreqHz: 1510,
      clickQ: 1.4,
      clickGain: 0.45,
      upClickFreqHz: 1840,
      upGain: 0.22,
      upBodyHz: 168,
    };
  }

  if (lower === "tab" || c === "Tab") {
    return {
      category: "tab",
      bodyStartHz: 120,
      bodyEndHz: 48,
      bodyDecaySec: 0.035,
      bodyGain: 0.44,
      clickFreqHz: 1220,
      clickQ: 1.3,
      clickGain: 0.36,
      upClickFreqHz: 1560,
      upGain: 0.18,
      upBodyHz: 160,
    };
  }

  if (lower.startsWith("arrow") || c.startsWith("Arrow")) {
    return {
      category: "arrow",
      bodyStartHz: 152,
      bodyEndHz: 58,
      bodyDecaySec: 0.025,
      bodyGain: 0.42,
      clickFreqHz: 1740,
      clickQ: 1.55,
      clickGain: 0.38,
      upClickFreqHz: 2040,
      upGain: 0.18,
      upBodyHz: 196,
    };
  }

  const col = KEY_COLUMN_INDEX[lower] ?? (k ? k.charCodeAt(0) % 10 : 4);
  // Center columns resonate slightly lower/warmer on gasket mounts; edges sit tighter
  const centerDelta = Math.abs(col - 4.5);
  const plateOffset = centerDelta * 3.2;

  if (NUMBER_KEYS.has(lower) || c.startsWith("Digit") || c.startsWith("Numpad")) {
    return {
      category: "number",
      bodyStartHz: 154 + plateOffset,
      bodyEndHz: 58 + centerDelta,
      bodyDecaySec: 0.03,
      bodyGain: 0.44,
      clickFreqHz: 1780 + col * 24,
      clickQ: 1.5,
      clickGain: 0.4,
      upClickFreqHz: 2140 + col * 18,
      upGain: 0.18,
      upBodyHz: 196 + plateOffset,
    };
  }

  if (TOP_ALPHA_KEYS.has(lower)) {
    return {
      category: "top-alpha",
      bodyStartHz: 142 + plateOffset,
      bodyEndHz: 53 + centerDelta,
      bodyDecaySec: 0.032,
      bodyGain: 0.46,
      clickFreqHz: 1580 + col * 26,
      clickQ: 1.45,
      clickGain: 0.4,
      upClickFreqHz: 1960 + col * 20,
      upGain: 0.19,
      upBodyHz: 184 + plateOffset,
    };
  }

  if (HOME_ALPHA_KEYS.has(lower)) {
    return {
      category: "home-alpha",
      bodyStartHz: 130 + plateOffset,
      bodyEndHz: 48 + centerDelta,
      bodyDecaySec: 0.034,
      bodyGain: 0.48,
      clickFreqHz: 1420 + col * 28,
      clickQ: 1.4,
      clickGain: 0.42,
      upClickFreqHz: 1820 + col * 22,
      upGain: 0.2,
      upBodyHz: 172 + plateOffset,
    };
  }

  return {
    category: "bottom-alpha",
    bodyStartHz: 124 + plateOffset,
    bodyEndHz: 46 + centerDelta,
    bodyDecaySec: 0.034,
    bodyGain: 0.47,
    clickFreqHz: 1320 + col * 26,
    clickQ: 1.38,
    clickGain: 0.4,
    upClickFreqHz: 1740 + col * 20,
    upGain: 0.19,
    upBodyHz: 165 + plateOffset,
  };
}

let sharedAudioCtx: AudioContext | null = null;
let sharedNoiseBuf: AudioBuffer | null = null;
let sharedMasterGain: GainNode | null = null;

function ensureAudioNodes(): {
  ctx: AudioContext;
  noise: AudioBuffer;
  master: GainNode;
} | null {
  if (typeof window === "undefined") return null;
  const AudioCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtor) return null;

  if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
    sharedAudioCtx = new AudioCtor({ latencyHint: "interactive" });

    const lowShelf = sharedAudioCtx.createBiquadFilter();
    lowShelf.type = "lowshelf";
    lowShelf.frequency.value = 165;
    lowShelf.gain.value = 3.5;

    const warmLowpass = sharedAudioCtx.createBiquadFilter();
    warmLowpass.type = "lowpass";
    warmLowpass.frequency.value = 4200;
    warmLowpass.Q.value = 0.65;

    const compressor = sharedAudioCtx.createDynamicsCompressor();
    compressor.threshold.value = -8;
    compressor.knee.value = 10;
    compressor.ratio.value = 4;
    compressor.attack.value = 0.002;
    compressor.release.value = 0.06;

    sharedMasterGain = sharedAudioCtx.createGain();
    sharedMasterGain.gain.value = 0.88;

    sharedMasterGain.connect(lowShelf);
    lowShelf.connect(warmLowpass);
    warmLowpass.connect(compressor);
    compressor.connect(sharedAudioCtx.destination);

    // Pre-generate 28ms smoothed tactile transient buffer once (zero GC per keystroke)
    const len = Math.max(1, Math.floor(sharedAudioCtx.sampleRate * 0.028));
    sharedNoiseBuf = sharedAudioCtx.createBuffer(1, len, sharedAudioCtx.sampleRate);
    const data = sharedNoiseBuf.getChannelData(0);
    let lastOut = 0;
    for (let i = 0; i < len; i += 1) {
      const white = Math.random() * 2 - 1;
      lastOut = (lastOut + 0.42 * white) / 1.42;
      const env = Math.pow(1 - i / len, 1.35);
      data[i] = lastOut * env;
    }
  }

  if (!sharedNoiseBuf || !sharedMasterGain) return null;
  return { ctx: sharedAudioCtx, noise: sharedNoiseBuf, master: sharedMasterGain };
}

/** Pre-warm and unlock AudioContext on startup or pointer interaction so key 1 is audible. */
export function warmUpMechanicalAudio(): void {
  const nodes = ensureAudioNodes();
  if (!nodes) return;
  if (nodes.ctx.state === "suspended") {
    void nodes.ctx.resume().catch(() => {});
  }
}

export function isTypingKeyForSound(key?: string): boolean {
  if (!key) return false;
  if (IGNORED_MODIFIER_KEYS.has(key)) return false;
  if (/^F\d{1,2}$/.test(key)) return false;
  return true;
}

function getDeepActiveElement(doc: Document): Element | null {
  let cur: Element | null = doc.activeElement;
  let guard = 0;
  while (cur && guard < 8) {
    const sr = (cur as HTMLElement).shadowRoot;
    if (sr?.activeElement) {
      cur = sr.activeElement;
      guard += 1;
      continue;
    }
    break;
  }
  return cur;
}

function isEditableElementNode(node: unknown): boolean {
  const el = node as HTMLElement | null;
  if (!el || typeof el.tagName !== "string") return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName.toUpperCase();
  if (tag === "TEXTAREA") return !(el as HTMLTextAreaElement).readOnly && !(el as HTMLTextAreaElement).disabled;
  if (tag === "INPUT") {
    const inp = el as HTMLInputElement;
    if (inp.readOnly || inp.disabled) return false;
    const t = (inp.type || "text").toLowerCase();
    return (
      t !== "checkbox" &&
      t !== "radio" &&
      t !== "button" &&
      t !== "submit" &&
      t !== "reset" &&
      t !== "range" &&
      t !== "color" &&
      t !== "file"
    );
  }
  const role = typeof el.getAttribute === "function" ? el.getAttribute("role") : null;
  if (role === "textbox" || role === "combobox" || role === "searchbox") {
    return el.getAttribute("aria-readonly") !== "true";
  }
  return false;
}

export function isEditableInputElement(
  target: EventTarget | null,
  composedPath?: EventTarget[],
): boolean {
  if (isEditableElementNode(target)) return true;
  if (Array.isArray(composedPath)) {
    for (const node of composedPath) {
      if (isEditableElementNode(node)) return true;
    }
  }
  if (typeof document !== "undefined") {
    const deep = getDeepActiveElement(document);
    if (deep && deep !== target && isEditableElementNode(deep)) return true;
  }
  return false;
}

function scheduleKeyNodes(
  ctx: AudioContext,
  noise: AudioBuffer,
  master: GainNode,
  phase: "down" | "up",
  profile: KeyAcousticProfile,
): void {
  const now = ctx.currentTime;
  const jitter = 0.96 + Math.random() * 0.08;

  if (phase === "down") {
    // 1. Low damped housing/plate bottom-out "thock"
    const bodyOsc = ctx.createOscillator();
    const bodyGain = ctx.createGain();
    bodyOsc.type = "triangle";
    bodyOsc.frequency.setValueAtTime(profile.bodyStartHz * jitter, now);
    bodyOsc.frequency.exponentialRampToValueAtTime(
      Math.max(24, profile.bodyEndHz),
      now + profile.bodyDecaySec * 0.78,
    );

    bodyGain.gain.setValueAtTime(0.001, now);
    bodyGain.gain.linearRampToValueAtTime(profile.bodyGain, now + 0.0025);
    bodyGain.gain.exponentialRampToValueAtTime(0.0008, now + profile.bodyDecaySec);

    bodyOsc.connect(bodyGain);
    bodyGain.connect(master);
    bodyOsc.start(now);
    bodyOsc.stop(now + profile.bodyDecaySec + 0.006);

    // 2. Subtle plate/switch harmonic overtone (makes each key feel physically weighted)
    const harmonicOsc = ctx.createOscillator();
    const harmonicGain = ctx.createGain();
    harmonicOsc.type = "sine";
    harmonicOsc.frequency.setValueAtTime(profile.bodyStartHz * 2.15 * jitter, now);
    harmonicOsc.frequency.exponentialRampToValueAtTime(profile.bodyEndHz * 1.4, now + 0.015);
    harmonicGain.gain.setValueAtTime(profile.bodyGain * 0.24, now);
    harmonicGain.gain.exponentialRampToValueAtTime(0.0005, now + 0.017);
    harmonicOsc.connect(harmonicGain);
    harmonicGain.connect(master);
    harmonicOsc.start(now);
    harmonicOsc.stop(now + 0.02);

    // 3. Crisp tactile stem contact transient
    const clickSrc = ctx.createBufferSource();
    clickSrc.buffer = noise;
    const clickFilter = ctx.createBiquadFilter();
    clickFilter.type = "bandpass";
    clickFilter.frequency.setValueAtTime(profile.clickFreqHz * jitter, now);
    clickFilter.Q.value = profile.clickQ;
    const clickGain = ctx.createGain();
    clickGain.gain.setValueAtTime(profile.clickGain, now);
    clickGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.019);

    clickSrc.connect(clickFilter);
    clickFilter.connect(clickGain);
    clickGain.connect(master);
    clickSrc.start(now);
    clickSrc.stop(now + 0.024);
  } else {
    // Crisp return top-out "clack" when key rebounds
    const upSrc = ctx.createBufferSource();
    upSrc.buffer = noise;
    const upFilter = ctx.createBiquadFilter();
    upFilter.type = "bandpass";
    upFilter.frequency.setValueAtTime(profile.upClickFreqHz * jitter, now);
    upFilter.Q.value = 1.65;
    const upGain = ctx.createGain();
    upGain.gain.setValueAtTime(profile.upGain, now);
    upGain.gain.exponentialRampToValueAtTime(0.0006, now + 0.013);

    upSrc.connect(upFilter);
    upFilter.connect(upGain);
    upGain.connect(master);
    upSrc.start(now);
    upSrc.stop(now + 0.016);

    const upOsc = ctx.createOscillator();
    const upBodyGain = ctx.createGain();
    upOsc.type = "sine";
    upOsc.frequency.setValueAtTime(profile.upBodyHz * jitter, now);
    upOsc.frequency.exponentialRampToValueAtTime(66, now + 0.015);
    upBodyGain.gain.setValueAtTime(profile.upGain * 0.65, now);
    upBodyGain.gain.exponentialRampToValueAtTime(0.0006, now + 0.018);
    upOsc.connect(upBodyGain);
    upBodyGain.connect(master);
    upOsc.start(now);
    upOsc.stop(now + 0.02);
  }
}

export function playMechanicalKeySound(
  phase: "down" | "up",
  key?: string,
  code?: string,
): void {
  if (!isTypingKeyForSound(key)) return;
  const nodes = ensureAudioNodes();
  if (!nodes) return;

  const profile = getKeyAcousticProfile(key, code);
  if (nodes.ctx.state === "running") {
    scheduleKeyNodes(nodes.ctx, nodes.noise, nodes.master, phase, profile);
    return;
  }

  void nodes.ctx
    .resume()
    .then(() => {
      if (nodes.ctx.state === "running") {
        scheduleKeyNodes(nodes.ctx, nodes.noise, nodes.master, phase, profile);
      }
    })
    .catch(() => {});
}
