// Low-frequency damped mechanical keyboard click-clack synthesis using Web Audio API.

const IGNORED_MODIFIER_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Tab",
  "Escape",
]);

let sharedAudioCtx: AudioContext | null = null;
let sharedNoiseBuf: AudioBuffer | null = null;
let sharedWarmFilter: BiquadFilterNode | null = null;

function ensureAudioNodes(): {
  ctx: AudioContext;
  noise: AudioBuffer;
  master: BiquadFilterNode;
} | null {
  if (typeof window === "undefined") return null;
  const AudioCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtor) return null;

  if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
    sharedAudioCtx = new AudioCtor();
    sharedWarmFilter = sharedAudioCtx.createBiquadFilter();
    sharedWarmFilter.type = "lowpass";
    sharedWarmFilter.frequency.value = 2850;
    sharedWarmFilter.Q.value = 0.65;
    sharedWarmFilter.connect(sharedAudioCtx.destination);

    // Pre-generate 24ms warm noise transient buffer once (zero GC per keystroke)
    const len = Math.max(1, Math.floor(sharedAudioCtx.sampleRate * 0.024));
    sharedNoiseBuf = sharedAudioCtx.createBuffer(1, len, sharedAudioCtx.sampleRate);
    const data = sharedNoiseBuf.getChannelData(0);
    let lastOut = 0;
    for (let i = 0; i < len; i += 1) {
      const white = Math.random() * 2 - 1;
      // Slight brownian smoothing keeps click crisp yet warm, never harsh static
      lastOut = (lastOut + 0.35 * white) / 1.35;
      data[i] = lastOut * (1 - i / len);
    }
  }

  if (sharedAudioCtx.state === "suspended") {
    void sharedAudioCtx.resume().catch(() => {});
  }

  if (!sharedNoiseBuf || !sharedWarmFilter) return null;
  return { ctx: sharedAudioCtx, noise: sharedNoiseBuf, master: sharedWarmFilter };
}

export function isTypingKeyForSound(key?: string): boolean {
  if (!key) return false;
  if (IGNORED_MODIFIER_KEYS.has(key)) return false;
  if (/^F\d{1,2}$/.test(key)) return false;
  return true;
}

export function isEditableInputElement(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === "TEXTAREA") return !(el as HTMLTextAreaElement).readOnly;
  if (el.tagName === "INPUT") {
    const inp = el as HTMLInputElement;
    if (inp.readOnly || inp.disabled) return false;
    const t = (inp.type || "text").toLowerCase();
    return t !== "checkbox" && t !== "radio" && t !== "button" && t !== "submit" && t !== "range" && t !== "color" && t !== "file";
  }
  return false;
}

export function playMechanicalKeySound(phase: "down" | "up", key?: string): void {
  if (!isTypingKeyForSound(key)) return;
  const nodes = ensureAudioNodes();
  if (!nodes) return;

  const { ctx, noise, master } = nodes;
  const now = ctx.currentTime;
  const isHeavyKey = key === " " || key === "Enter" || key === "Backspace";
  const jitter = 0.94 + Math.random() * 0.12;

  if (phase === "down") {
    // 1. Low damped housing "thock" body transient
    const bodyOsc = ctx.createOscillator();
    const bodyGain = ctx.createGain();
    bodyOsc.type = "triangle";
    const startHz = (isHeavyKey ? 105 : 138) * jitter;
    bodyOsc.frequency.setValueAtTime(startHz, now);
    bodyOsc.frequency.exponentialRampToValueAtTime(isHeavyKey ? 44 : 56, now + 0.026);

    bodyGain.gain.setValueAtTime(0.001, now);
    bodyGain.gain.linearRampToValueAtTime(isHeavyKey ? 0.11 : 0.085, now + 0.002);
    bodyGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.032);

    bodyOsc.connect(bodyGain);
    bodyGain.connect(master);
    bodyOsc.start(now);
    bodyOsc.stop(now + 0.035);

    // 2. Subtle stem contact "click" (bandpassed warm transient)
    const clickSrc = ctx.createBufferSource();
    clickSrc.buffer = noise;
    const clickFilter = ctx.createBiquadFilter();
    clickFilter.type = "bandpass";
    clickFilter.frequency.setValueAtTime((isHeavyKey ? 1150 : 1480) * jitter, now);
    clickFilter.Q.value = 1.4;
    const clickGain = ctx.createGain();
    clickGain.gain.setValueAtTime(0.065, now);
    clickGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.015);

    clickSrc.connect(clickFilter);
    clickFilter.connect(clickGain);
    clickGain.connect(master);
    clickSrc.start(now);
    clickSrc.stop(now + 0.02);
  } else {
    // Soft return "clack" on key release
    const upSrc = ctx.createBufferSource();
    upSrc.buffer = noise;
    const upFilter = ctx.createBiquadFilter();
    upFilter.type = "bandpass";
    upFilter.frequency.setValueAtTime((isHeavyKey ? 1620 : 1980) * jitter, now);
    upFilter.Q.value = 1.8;
    const upGain = ctx.createGain();
    upGain.gain.setValueAtTime(0.028, now);
    upGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.011);

    upSrc.connect(upFilter);
    upFilter.connect(upGain);
    upGain.connect(master);
    upSrc.start(now);
    upSrc.stop(now + 0.014);

    const upOsc = ctx.createOscillator();
    const upBodyGain = ctx.createGain();
    upOsc.type = "sine";
    upOsc.frequency.setValueAtTime(175 * jitter, now);
    upOsc.frequency.exponentialRampToValueAtTime(76, now + 0.014);
    upBodyGain.gain.setValueAtTime(0.024, now);
    upBodyGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.016);
    upOsc.connect(upBodyGain);
    upBodyGain.connect(master);
    upOsc.start(now);
    upOsc.stop(now + 0.018);
  }
}
