// Calming, creamy lubed mechanical keyboard acoustic engine using shaped brown/pink transients.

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
  /** Low housing/deskmat resonance frequency (Hz) */
  caseHz: number;
  /** Broad PBT keycap body tone (Hz) */
  capHz: number;
  /** Natural damping time (seconds) */
  decaySec: number;
  /** Gentle downstroke gain */
  downGain: number;
  /** Soft release return frequency (Hz) */
  upHz: number;
  /** Whisper-soft upstroke gain */
  upGain: number;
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
 * Compute natural per-key acoustic damping parameters modeled after lubed tactile
 * switches on a foam-damped gasket board with thick PBT keycaps.
 */
export function getKeyAcousticProfile(key?: string, code?: string): KeyAcousticProfile {
  const k = (key || "").trim();
  const lower = k.toLowerCase();
  const c = code || "";

  if (key === " " || c === "Space") {
    return {
      category: "space",
      caseHz: 148,
      capHz: 460,
      decaySec: 0.032,
      downGain: 0.62,
      upHz: 520,
      upGain: 0.11,
    };
  }

  if (lower === "enter" || c === "Enter" || c === "NumpadEnter") {
    return {
      category: "enter",
      caseHz: 178,
      capHz: 590,
      decaySec: 0.028,
      downGain: 0.56,
      upHz: 680,
      upGain: 0.1,
    };
  }

  if (lower === "backspace" || lower === "delete" || c === "Backspace" || c === "Delete") {
    return {
      category: "backspace",
      caseHz: 192,
      capHz: 640,
      decaySec: 0.026,
      downGain: 0.52,
      upHz: 710,
      upGain: 0.095,
    };
  }

  if (lower === "tab" || c === "Tab") {
    return {
      category: "tab",
      caseHz: 205,
      capHz: 610,
      decaySec: 0.024,
      downGain: 0.44,
      upHz: 660,
      upGain: 0.08,
    };
  }

  if (lower.startsWith("arrow") || c.startsWith("Arrow")) {
    return {
      category: "arrow",
      caseHz: 235,
      capHz: 760,
      decaySec: 0.02,
      downGain: 0.42,
      upHz: 790,
      upGain: 0.075,
    };
  }

  const col = KEY_COLUMN_INDEX[lower] ?? (k ? k.charCodeAt(0) % 10 : 4);
  const centerDelta = Math.abs(col - 4.5);
  const edgeLift = centerDelta * 7;

  if (NUMBER_KEYS.has(lower) || c.startsWith("Digit") || c.startsWith("Numpad")) {
    return {
      category: "number",
      caseHz: 242 + edgeLift,
      capHz: 840 + col * 14,
      decaySec: 0.021,
      downGain: 0.45,
      upHz: 850 + col * 10,
      upGain: 0.08,
    };
  }

  if (TOP_ALPHA_KEYS.has(lower)) {
    return {
      category: "top-alpha",
      caseHz: 224 + edgeLift,
      capHz: 740 + col * 14,
      decaySec: 0.023,
      downGain: 0.47,
      upHz: 780 + col * 10,
      upGain: 0.085,
    };
  }

  if (HOME_ALPHA_KEYS.has(lower)) {
    return {
      category: "home-alpha",
      caseHz: 204 + edgeLift,
      capHz: 660 + col * 14,
      decaySec: 0.025,
      downGain: 0.49,
      upHz: 710 + col * 10,
      upGain: 0.09,
    };
  }

  return {
    category: "bottom-alpha",
    caseHz: 196 + edgeLift,
    capHz: 620 + col * 14,
    decaySec: 0.025,
    downGain: 0.48,
    upHz: 680 + col * 10,
    upGain: 0.085,
  };
}

let sharedAudioCtx: AudioContext | null = null;
let sharedThumpBuf: AudioBuffer | null = null;
let sharedWoodBuf: AudioBuffer | null = null;
let sharedMasterGain: GainNode | null = null;

/** Build an organic, zero-chirp smoothed brown-noise wood tap buffer. */
function buildAcousticTapBuffer(
  ctx: AudioContext,
  durationSec: number,
  brownSmoothing: number,
  decayPower: number,
): AudioBuffer {
  const len = Math.max(8, Math.floor(ctx.sampleRate * durationSec));
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buf.getChannelData(0);
  let brown = 0;
  let peak = 0;
  const attackSamples = Math.max(4, Math.floor(ctx.sampleRate * 0.0014));

  for (let i = 0; i < len; i += 1) {
    const white = Math.random() * 2 - 1;
    brown = (brown + brownSmoothing * white) / (1 + brownSmoothing);
    const attackEnv = i < attackSamples ? i / attackSamples : 1;
    const decayEnv = Math.pow(1 - i / len, decayPower);
    const sample = brown * attackEnv * decayEnv;
    data[i] = sample;
    const abs = Math.abs(sample);
    if (abs > peak) peak = abs;
  }

  if (peak > 0.0001) {
    const norm = 0.9 / peak;
    for (let i = 0; i < len; i += 1) {
      data[i] *= norm;
    }
  }
  return buf;
}

function ensureAudioNodes(): {
  ctx: AudioContext;
  thump: AudioBuffer;
  wood: AudioBuffer;
  master: GainNode;
} | null {
  if (typeof window === "undefined") return null;
  const AudioCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtor) return null;

  if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
    sharedAudioCtx = new AudioCtor({ latencyHint: "interactive" });

    // Roll off all harsh hiss above 1750Hz and add subtle cozy desk warmth around 190Hz
    const deskWarmth = sharedAudioCtx.createBiquadFilter();
    deskWarmth.type = "lowshelf";
    deskWarmth.frequency.value = 190;
    deskWarmth.gain.value = 4.2;

    const silkyLowpass = sharedAudioCtx.createBiquadFilter();
    silkyLowpass.type = "lowpass";
    silkyLowpass.frequency.value = 1750;
    silkyLowpass.Q.value = 0.52;

    const compressor = sharedAudioCtx.createDynamicsCompressor();
    compressor.threshold.value = -12;
    compressor.knee.value = 12;
    compressor.ratio.value = 3.5;
    compressor.attack.value = 0.002;
    compressor.release.value = 0.05;

    sharedMasterGain = sharedAudioCtx.createGain();
    sharedMasterGain.gain.value = 0.56;

    sharedMasterGain.connect(deskWarmth);
    deskWarmth.connect(silkyLowpass);
    silkyLowpass.connect(compressor);
    compressor.connect(sharedAudioCtx.destination);

    sharedThumpBuf = buildAcousticTapBuffer(sharedAudioCtx, 0.036, 0.14, 2.2);
    sharedWoodBuf = buildAcousticTapBuffer(sharedAudioCtx, 0.022, 0.28, 2.6);
  }

  if (!sharedThumpBuf || !sharedWoodBuf || !sharedMasterGain) return null;
  return {
    ctx: sharedAudioCtx,
    thump: sharedThumpBuf,
    wood: sharedWoodBuf,
    master: sharedMasterGain,
  };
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
  thump: AudioBuffer,
  wood: AudioBuffer,
  master: GainNode,
  phase: "down" | "up",
  profile: KeyAcousticProfile,
): void {
  const now = ctx.currentTime;
  const microPitch = 0.96 + Math.random() * 0.08;
  const microVel = 0.92 + Math.random() * 0.14;

  if (phase === "down") {
    // 1. Deep, warm gasket housing thock (lowpassed brown impulse — zero synthetic beep/chirp)
    const caseSrc = ctx.createBufferSource();
    caseSrc.buffer = thump;
    caseSrc.playbackRate.value = 0.88 + Math.random() * 0.18;

    const caseFilter = ctx.createBiquadFilter();
    caseFilter.type = "lowpass";
    caseFilter.frequency.setValueAtTime(profile.caseHz * microPitch * 1.45, now);
    caseFilter.Q.value = 0.85;

    const caseGain = ctx.createGain();
    caseGain.gain.setValueAtTime(profile.downGain * 0.92 * microVel, now);
    caseGain.gain.exponentialRampToValueAtTime(0.001, now + profile.decaySec);

    caseSrc.connect(caseFilter);
    caseFilter.connect(caseGain);
    caseGain.connect(master);
    caseSrc.start(now);
    caseSrc.stop(now + profile.decaySec + 0.008);

    // 2. Creamy wooden/PBT keycap body tap (wide low-Q formant — zero sharp ringing)
    const capSrc = ctx.createBufferSource();
    capSrc.buffer = wood;
    capSrc.playbackRate.value = 0.94 + Math.random() * 0.12;

    const capFilter = ctx.createBiquadFilter();
    capFilter.type = "bandpass";
    capFilter.frequency.setValueAtTime(profile.capHz * microPitch, now);
    capFilter.Q.value = 0.62;

    const capGain = ctx.createGain();
    capGain.gain.setValueAtTime(profile.downGain * 0.52 * microVel, now);
    capGain.gain.exponentialRampToValueAtTime(0.001, now + profile.decaySec * 0.72);

    capSrc.connect(capFilter);
    capFilter.connect(capGain);
    capGain.connect(master);
    capSrc.start(now);
    capSrc.stop(now + profile.decaySec);
  } else {
    // Feather-soft top-out wood rebound (subtle, zero harsh high hiss)
    const upSrc = ctx.createBufferSource();
    upSrc.buffer = wood;
    upSrc.playbackRate.value = 0.96 + Math.random() * 0.1;

    const upFilter = ctx.createBiquadFilter();
    upFilter.type = "bandpass";
    upFilter.frequency.setValueAtTime(profile.upHz * microPitch, now);
    upFilter.Q.value = 0.58;

    const upGain = ctx.createGain();
    upGain.gain.setValueAtTime(profile.upGain * microVel, now);
    upGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.015);

    upSrc.connect(upFilter);
    upFilter.connect(upGain);
    upGain.connect(master);
    upSrc.start(now);
    upSrc.stop(now + 0.018);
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
    scheduleKeyNodes(nodes.ctx, nodes.thump, nodes.wood, nodes.master, phase, profile);
    return;
  }

  void nodes.ctx
    .resume()
    .then(() => {
      if (nodes.ctx.state === "running") {
        scheduleKeyNodes(nodes.ctx, nodes.thump, nodes.wood, nodes.master, phase, profile);
      }
    })
    .catch(() => {});
}
