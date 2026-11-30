import { contextBridge, ipcRenderer } from "electron";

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

// 2. Password Vault capture & autofill
function findLoginInputs(root: ParentNode = document): {
  userInput: HTMLInputElement | null;
  passInput: HTMLInputElement | null;
} {
  const passInputs = Array.from(
    root.querySelectorAll<HTMLInputElement>('input[type="password"]'),
  ).filter((el) => !el.disabled && el.offsetParent !== null);
  const passInput = passInputs[0] ?? null;
  if (!passInput) return { userInput: null, passInput: null };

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

window.addEventListener(
  "submit",
  (e) => {
    const form = e.target as HTMLFormElement | null;
    if (!form) return;
    const { userInput, passInput } = findLoginInputs(form);
    if (!passInput || !passInput.value) return;
    const origin = window.location.origin;
    if (!origin.startsWith("http://") && !origin.startsWith("https://")) return;
    ipcRenderer.send("browzzer:vault-capture", {
      origin,
      username: userInput?.value?.trim() || "Account",
      password: passInput.value,
    });
  },
  true,
);

ipcRenderer.on("browzzer:vault-fill", (_event, payload: { username: string; password: string }) => {
  const { userInput, passInput } = findLoginInputs(document);
  if (userInput && payload.username) {
    setNativeInputValue(userInput, payload.username);
  }
  if (passInput && payload.password) {
    setNativeInputValue(passInput, payload.password);
  }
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
