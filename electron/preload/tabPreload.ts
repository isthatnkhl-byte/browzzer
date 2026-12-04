import { contextBridge, ipcRenderer, webFrame } from "electron";

// 0. Per-session Anti-Fingerprinting Shield injected synchronously into Main World before page scripts parse.
try {
  const fpScript = ipcRenderer.sendSync("browzzer:get-fingerprint-script") as string;
  if (typeof fpScript === "string" && fpScript.length > 0) {
    void webFrame.executeJavaScript(fpScript, false).catch(() => {});
  }
} catch {
  // Ignore if main handler is unavailable
}

// Web-tab preload: intentionally exposes zero main-process privileges or raw IPC.
contextBridge.exposeInMainWorld("__browzzerWebTab", {
  isManagedWebTab: true,
});

// 1. Shift+Click Link Peek
window.addEventListener(
  "click",
  (e) => {
    if (!e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!anchor) return;
    const href = anchor.href;
    if (!href || (!href.startsWith("http://") && !href.startsWith("https://"))) return;
    e.preventDefault();
    e.stopPropagation();
    ipcRenderer.send("browzzer:peek-open", { url: href });
  },
  true,
);

// 2. Password Vault capture, multi-step tracking & inline autofill
let lastFocusedInput: HTMLInputElement | null = null;
let lastCapturedSignature = "";

function isUsernameCandidate(el: HTMLInputElement): boolean {
  if (el.disabled || el.readOnly || el.offsetParent === null) return false;
  const type = (el.type || "text").toLowerCase();
  if (type === "email") return true;
  if (type !== "text" && type !== "tel") return false;
  const hint = `${el.name} ${el.id} ${el.autocomplete} ${el.placeholder}`.toLowerCase();
  return /email|user|login|account|identifier|handle|phone/.test(hint);
}

function classifyAutofillInput(el: HTMLInputElement): "username" | "password" | "new-password" | "otp" | null {
  if (el.disabled || el.readOnly || el.offsetParent === null) return null;
  const type = (el.type || "text").toLowerCase();
  const ac = (el.autocomplete || "").toLowerCase();
  const hint = `${el.name} ${el.id} ${el.placeholder}`.toLowerCase();
  if (type === "password") {
    if (ac === "new-password" || /new[-_]?pass|confirm|repeat|create|signup|register/.test(hint)) {
      return "new-password";
    }
    return "password";
  }
  if (ac === "one-time-code" || /\b(otp|totp|2fa|mfa|auth[_-]?code|token|passcode)\b/.test(hint)) {
    return "otp";
  }
  if (isUsernameCandidate(el)) return "username";
  return null;
}

function findLoginInputs(root: ParentNode = document): {
  userInput: HTMLInputElement | null;
  passInput: HTMLInputElement | null;
} {
  const passInputs = Array.from(
    root.querySelectorAll<HTMLInputElement>('input[type="password"]'),
  ).filter((el) => !el.disabled && el.offsetParent !== null);
  const passInput = passInputs[0] ?? null;
  if (!passInput) {
    const userOnly = Array.from(
      root.querySelectorAll<HTMLInputElement>('input[type="email"], input[type="text"], input:not([type])'),
    ).find((el) => isUsernameCandidate(el)) ?? null;
    return { userInput: userOnly, passInput: null };
  }

  const scope: ParentNode = passInput.form ?? root;
  const candidates = Array.from(
    scope.querySelectorAll<HTMLInputElement>(
      'input[type="email"], input[type="text"], input:not([type])',
    ),
  ).filter((el) => !el.disabled && el !== passInput && el.offsetParent !== null);

  const preferred =
    candidates.find((el) =>
      /email|user|login|account|id/i.test(`${el.name} ${el.id} ${el.autocomplete} ${el.placeholder}`),
    ) ?? candidates[candidates.length - 1] ?? null;

  return { userInput: preferred, passInput };
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const proto = window.HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  if (descriptor?.set) {
    descriptor.set.call(input, value);
  } else {
    input.value = value;
  }
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function emitCaptureFromScope(scope: ParentNode): void {
  const origin = window.location.origin;
  if (!origin.startsWith("http://") && !origin.startsWith("https://")) return;
  const { userInput, passInput } = findLoginInputs(scope);
  if (userInput && userInput.value.trim()) {
    ipcRenderer.send("browzzer:username-observed", {
      origin,
      username: userInput.value.trim(),
    });
  }
  if (!passInput || !passInput.value) return;
  const uname = userInput?.value?.trim() || "";
  const sig = `${origin}|${uname}|${passInput.value}`;
  if (sig === lastCapturedSignature) return;
  lastCapturedSignature = sig;
  ipcRenderer.send("browzzer:vault-capture", {
    origin,
    username: uname,
    password: passInput.value,
  });
}

window.addEventListener(
  "focusin",
  (e) => {
    const target = e.target as HTMLElement | null;
    if (!target || target.tagName !== "INPUT") return;
    const input = target as HTMLInputElement;
    const kind = classifyAutofillInput(input);
    if (!kind) return;
    const origin = window.location.origin;
    if (!origin.startsWith("http://") && !origin.startsWith("https://")) return;
    lastFocusedInput = input;
    const r = input.getBoundingClientRect();
    ipcRenderer.send("browzzer:autofill-focus", {
      origin,
      inputKind: kind,
      rect: {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
      },
    });
  },
  true,
);

window.addEventListener(
  "focusout",
  (e) => {
    const target = e.target as HTMLElement | null;
    if (!target || target.tagName !== "INPUT") return;
    const input = target as HTMLInputElement;
    if (isUsernameCandidate(input) && input.value.trim()) {
      const origin = window.location.origin;
      if (origin.startsWith("http://") || origin.startsWith("https://")) {
        ipcRenderer.send("browzzer:username-observed", {
          origin,
          username: input.value.trim(),
        });
      }
    }
    ipcRenderer.send("browzzer:autofill-blur", {});
  },
  true,
);

window.addEventListener(
  "submit",
  (e) => {
    const form = e.target as HTMLFormElement | null;
    if (!form) return;
    emitCaptureFromScope(form);
  },
  true,
);

window.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Enter") return;
    const target = e.target as HTMLElement | null;
    if (target?.tagName === "INPUT" && (target as HTMLInputElement).type === "password") {
      const form = (target as HTMLInputElement).form ?? document;
      emitCaptureFromScope(form);
    }
  },
  true,
);

window.addEventListener(
  "click",
  (e) => {
    const target = e.target as HTMLElement | null;
    const btn = target?.closest?.('button, input[type="submit"]') as HTMLElement | null;
    if (!btn) return;
    const form = (btn as HTMLButtonElement).form ?? btn.closest("form") ?? document;
    emitCaptureFromScope(form);
  },
  true,
);

ipcRenderer.on("browzzer:vault-fill", (_event, payload: { username: string; password: string }) => {
  const scope = lastFocusedInput?.form ?? document;
  const { userInput, passInput } = findLoginInputs(scope);
  if (userInput && payload.username) {
    setNativeInputValue(userInput, payload.username);
  }
  if (passInput && payload.password) {
    setNativeInputValue(passInput, payload.password);
  }
});

ipcRenderer.on("browzzer:otp-fill", (_event, payload: { code: string }) => {
  if (!payload?.code) return;
  const target =
    lastFocusedInput && document.contains(lastFocusedInput)
      ? lastFocusedInput
      : (document.activeElement as HTMLInputElement | null);
  if (target && target.tagName === "INPUT" && !target.disabled && !target.readOnly) {
    setNativeInputValue(target, payload.code);
  }
});

// Lightweight form-dirty signal so Smart Memory Saver avoids hibernating active unsaved forms.
let formDirtySent = false;
window.addEventListener(
  "input",
  (e) => {
    const el = e.target as HTMLElement | null;
    if (!el || (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA")) return;
    if (el.tagName === "INPUT" && (el as HTMLInputElement).type === "search") return;
    const val = ((el as HTMLInputElement | HTMLTextAreaElement).value || "").trim();
    if (val.length > 0 && !formDirtySent) {
      formDirtySent = true;
      ipcRenderer.send("browzzer:form-dirty", { dirty: true });
    }
  },
  true,
);

window.addEventListener(
  "submit",
  () => {
    if (formDirtySent) {
      formDirtySent = false;
      ipcRenderer.send("browzzer:form-dirty", { dirty: false });
    }
  },
  true,
);

// Per-key mechanical keyboard acoustics triggers when typing inside webpage inputs (including Shadow DOM).
const IGNORED_SOUND_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Escape",
]);
function isSoundEditableNode(node: unknown): boolean {
  const el = node as HTMLElement | null;
  if (!el || typeof el.tagName !== "string") return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName.toUpperCase();
  if (tag === "TEXTAREA") return !(el as HTMLTextAreaElement).readOnly && !(el as HTMLTextAreaElement).disabled;
  if (tag === "INPUT") {
    const inp = el as HTMLInputElement;
    if (inp.readOnly || inp.disabled) return false;
    const t = (inp.type || "text").toLowerCase();
    return t !== "checkbox" && t !== "radio" && t !== "button" && t !== "submit" && t !== "reset" && t !== "range" && t !== "color" && t !== "file";
  }
  const role = typeof el.getAttribute === "function" ? el.getAttribute("role") : null;
  if (role === "textbox" || role === "combobox" || role === "searchbox") {
    return el.getAttribute("aria-readonly") !== "true";
  }
  return false;
}
function isEditableForKeySound(e: KeyboardEvent): boolean {
  if (isSoundEditableNode(e.target)) return true;
  if (typeof e.composedPath === "function") {
    for (const node of e.composedPath()) {
      if (isSoundEditableNode(node)) return true;
    }
  }
  let active: Element | null = document.activeElement;
  for (let i = 0; i < 8 && active; i += 1) {
    if (isSoundEditableNode(active)) return true;
    const sr = (active as HTMLElement).shadowRoot;
    if (!sr?.activeElement) break;
    active = sr.activeElement;
  }
  return false;
}
window.addEventListener(
  "keydown",
  (e) => {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || IGNORED_SOUND_KEYS.has(e.key)) return;
    if (/^F\d{1,2}$/.test(e.key)) return;
    if (!isEditableForKeySound(e)) return;
    ipcRenderer.send("browzzer:keystroke-sound", { phase: "down", key: e.key, code: e.code });
  },
  true,
);
window.addEventListener(
  "keyup",
  (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || IGNORED_SOUND_KEYS.has(e.key)) return;
    if (/^F\d{1,2}$/.test(e.key)) return;
    if (!isEditableForKeySound(e)) return;
    ipcRenderer.send("browzzer:keystroke-sound", { phase: "up", key: e.key, code: e.code });
  },
  true,
);

ipcRenderer.on("browzzer:vault-fill-generated", (_event, payload: { password: string }) => {
  if (!payload?.password) return;
  const scope = lastFocusedInput?.form ?? document;
  const passInputs = Array.from(
    scope.querySelectorAll<HTMLInputElement>('input[type="password"]'),
  ).filter((el) => !el.disabled && el.offsetParent !== null);
  const targets =
    lastFocusedInput && lastFocusedInput.type === "password"
      ? passInputs.length > 0
        ? passInputs
        : [lastFocusedInput]
      : passInputs;
  for (const el of targets) {
    setNativeInputValue(el, payload.password);
  }
  emitCaptureFromScope(scope);
});

// 3. Per-Tab Volume Mixer
let tabVolume = 1.0;
let volumeObserver: MutationObserver | null = null;

function applyVolumeToMediaElements(): void {
  const media = document.querySelectorAll<HTMLMediaElement>("video, audio");
  media.forEach((el) => {
    try {
      if (Math.abs(el.volume - tabVolume) > 0.005) {
        el.volume = tabVolume;
      }
    } catch {
      // Ignore locked media elements
    }
  });
}

window.addEventListener(
  "play",
  (e) => {
    if (tabVolume >= 0.999) return;
    const target = e.target as HTMLMediaElement | null;
    if (target && typeof target.volume === "number") {
      try {
        target.volume = tabVolume;
      } catch {
        // Ignore
      }
    }
  },
  true,
);

ipcRenderer.on("browzzer:set-volume", (_event, payload: { volume: number }) => {
  const next = Math.max(0, Math.min(1, Number(payload?.volume ?? 1)));
  tabVolume = next;
  applyVolumeToMediaElements();
  if (tabVolume < 0.999 && !volumeObserver && document.documentElement) {
    volumeObserver = new MutationObserver(() => {
      applyVolumeToMediaElements();
    });
    volumeObserver.observe(document.documentElement, { childList: true, subtree: true });
  }
});

window.addEventListener(
  "error",
  () => {
    // Reserved for future tab error reporting without leaking page secrets
  },
  { passive: true },
);
