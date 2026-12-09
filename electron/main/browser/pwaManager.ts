import http from "node:http";
import https from "node:https";
import dns from "node:dns/promises";
import { isIP } from "node:net";
import path from "node:path";
import { BrowserWindow, type Session, type WebContents } from "electron";
import type { InstalledWebApp, PwaCandidate } from "../../../shared/types";
import {
  attachPopupWindowHandlers,
  buildPopupBrowserWindowOptions,
  classifyWindowOpenRequest,
} from "./popupHelper";

interface RawManifest {
  name?: unknown;
  short_name?: unknown;
  start_url?: unknown;
  theme_color?: unknown;
  display?: unknown;
  icons?: Array<{ src?: unknown; sizes?: unknown; type?: unknown }>;
}

/**
 * Resolves parsed Web App Manifest JSON into a clean PwaCandidate.
 */
export function parseWebAppManifest(
  manifestJson: unknown,
  manifestUrl: string,
  pageUrl: string,
  fallbackTitle: string,
): PwaCandidate {
  const m = (manifestJson && typeof manifestJson === "object" ? manifestJson : {}) as RawManifest;
  const pageParsed = new URL(pageUrl);

  const rawName =
    typeof m.short_name === "string" && m.short_name.trim()
      ? m.short_name.trim()
      : typeof m.name === "string" && m.name.trim()
        ? m.name.trim()
        : fallbackTitle || pageParsed.hostname.replace(/^www\./, "");

  let startUrl = pageUrl;
  if (typeof m.start_url === "string" && m.start_url.trim()) {
    try {
      const resolved = new URL(m.start_url.trim(), manifestUrl);
      if (resolved.origin === pageParsed.origin) {
        startUrl = resolved.toString();
      }
    } catch {
      // Keep pageUrl fallback
    }
  }

  let iconUrl: string | undefined;
  if (Array.isArray(m.icons) && m.icons.length > 0) {
    const valid = m.icons.filter((ic) => typeof ic?.src === "string" && ic.src.trim().length > 0);
    if (valid.length > 0) {
      valid.sort((a, b) => {
        const sizeA = parseInt(String(a.sizes || "0"), 10) || 0;
        const sizeB = parseInt(String(b.sizes || "0"), 10) || 0;
        return Math.abs(sizeA - 192) - Math.abs(sizeB - 192);
      });
      try {
        iconUrl = new URL(String(valid[0].src), manifestUrl).toString();
      } catch {
        iconUrl = undefined;
      }
    }
  }

  const themeColor =
    typeof m.theme_color === "string" && /^#[0-9a-f]{3,8}$/i.test(m.theme_color.trim())
      ? m.theme_color.trim()
      : undefined;

  return {
    name: rawName,
    startUrl,
    scopeOrigin: pageParsed.origin,
    iconUrl,
    themeColor,
    hasManifest: true,
  };
}

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const parts = address.split(".").map(Number);
    const [a, b] = parts;
    return !(
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0)
    );
  }
  if (family !== 6) return false;
  const clean = address.toLowerCase().split("%")[0];
  if (clean.startsWith("::ffff:")) {
    const mapped = clean.slice("::ffff:".length);
    if (isIP(mapped) === 4) return isPublicAddress(mapped);
  }
  const halves = clean.split("::");
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length > 1 && halves[1] ? halves[1].split(":") : [];
  const groups = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  if (groups.length !== 8) return false;
  const first = parseInt(groups[0], 16);
  // Only global-unicast 2000::/3 targets are fetched; ULA, link-local and special-use ranges fail closed.
  return first >= 0x2000 && first < 0x4000 && !(first === 0x2001 && parseInt(groups[1], 16) === 0x0db8);
}

async function assertPublicManifestTarget(targetUrl: string): Promise<{ address: string; family: number }> {
  const target = new URL(targetUrl);
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    throw new Error("Manifest URL must use HTTP or HTTPS.");
  }
  if (target.username || target.password) throw new Error("Manifest URL cannot include credentials.");
  const hostname = target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    hostname === "localhost" || hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") || hostname.endsWith(".internal") || hostname.endsWith(".onion")
  ) {
    throw new Error("Private-network manifest targets are not fetched by Browzzer.");
  }
  if (isIP(hostname)) {
    if (!isPublicAddress(hostname)) throw new Error("Private-network manifest targets are not fetched by Browzzer.");
    return { address: hostname, family: isIP(hostname) };
  }
  const addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some((item) => !isPublicAddress(item.address))) {
    throw new Error("Private-network manifest targets are not fetched by Browzzer.");
  }
  return { address: addresses[0].address, family: addresses[0].family };
}

function fetchJsonText(targetUrl: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    void assertPublicManifestTarget(targetUrl).then((pinnedAddress) => {
    const parsedTarget = new URL(targetUrl);
    const isHttps = parsedTarget.protocol === "https:";
    const requestOptions = {
      hostname: pinnedAddress.address,
      family: pinnedAddress.family,
      port: parsedTarget.port ? Number(parsedTarget.port) : undefined,
      path: `${parsedTarget.pathname}${parsedTarget.search}`,
      headers: { Host: parsedTarget.host },
      timeout: 3500,
      ...(isHttps && !isIP(parsedTarget.hostname.replace(/^\[|\]$/g, ""))
        ? { servername: parsedTarget.hostname }
        : {}),
    };
    const handleResponse = (res: import("node:http").IncomingMessage) => {
      const code = res.statusCode ?? 0;
      if (code < 200 || code >= 300) {
        res.resume();
        reject(new Error(`HTTP ${code}`));
        return;
      }
      const chunks: Buffer[] = [];
      let receivedBytes = 0;
      const maxManifestBytes = 1024 * 1024;
      res.on("data", (c: Buffer) => {
        receivedBytes += c.length;
        if (receivedBytes > maxManifestBytes) {
          const error = new Error("Web app manifest exceeds the 1 MiB size limit.");
          res.destroy(error);
          reject(error);
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (err) {
          reject(err);
        }
      });
      res.on("error", reject);
    };
    const req = isHttps
      ? https.get(requestOptions, handleResponse)
      : http.get(requestOptions, handleResponse);
    req.on("timeout", () => req.destroy(new Error("Manifest timeout")));
    req.on("error", reject);
    }).catch(reject);
  });
}

/**
 * Inspects a live WebContents for a Web App Manifest and basic metadata.
 */
export async function inspectInstallablePage(wc: WebContents): Promise<PwaCandidate | undefined> {
  if (!wc || wc.isDestroyed()) return undefined;
  const pageUrl = wc.getURL();
  if (!pageUrl.startsWith("http://") && !pageUrl.startsWith("https://")) {
    return undefined;
  }

  try {
    const domMeta = (await wc.executeJavaScript(
      `(() => {
        const man = document.querySelector('link[rel="manifest"]');
        const ico = document.querySelector('link[rel~="icon"]');
        const theme = document.querySelector('meta[name="theme-color"]');
        const appName = document.querySelector('meta[name="application-name"]');
        return {
          manifestHref: man ? man.href : '',
          faviconHref: ico ? ico.href : '',
          themeColor: theme ? (theme.getAttribute('content') || '') : '',
          title: (appName && appName.getAttribute('content')) || document.title || ''
        };
      })()`,
      true,
    )) as {
      manifestHref?: string;
      faviconHref?: string;
      themeColor?: string;
      title?: string;
    };

    const parsed = new URL(pageUrl);
    const fallbackTitle =
      (domMeta?.title || "").trim() || parsed.hostname.replace(/^www\./, "");

    if (domMeta?.manifestHref) {
      try {
        const manifestUrl = new URL(domMeta.manifestHref, pageUrl);
        if (manifestUrl.origin !== parsed.origin) {
          throw new Error("Cross-origin manifest fetches are disabled for privacy.");
        }
        const manifestJson = await fetchJsonText(manifestUrl.toString());
        const cand = parseWebAppManifest(manifestJson, manifestUrl.toString(), pageUrl, fallbackTitle);
        if (!cand.iconUrl && domMeta.faviconHref) cand.iconUrl = domMeta.faviconHref;
        return cand;
      } catch {
        // Fall through to metadata candidate if manifest fetch fails (e.g. auth-gated)
      }
    }

    return {
      name: fallbackTitle,
      startUrl: pageUrl,
      scopeOrigin: parsed.origin,
      iconUrl: domMeta?.faviconHref || undefined,
      themeColor:
        domMeta?.themeColor && /^#[0-9a-f]{3,8}$/i.test(domMeta.themeColor.trim())
          ? domMeta.themeColor.trim()
          : undefined,
      hasManifest: Boolean(domMeta?.manifestHref),
    };
  } catch {
    return undefined;
  }
}

/**
 * Manages standalone chromeless app windows backed by workspace isolated sessions.
 */
export class PwaWindowManager {
  private readonly windows = new Map<string, BrowserWindow>();
  private readonly resolveSession: (workspaceId: string) => Session;
  private readonly tabPreloadPath: string;
  private readonly onOpenExternalUrl: (url: string, workspaceId: string) => void;

  constructor(opts: {
    resolveSession: (workspaceId: string) => Session;
    tabPreloadPath: string;
    onOpenExternalUrl: (url: string, workspaceId: string) => void;
  }) {
    this.resolveSession = opts.resolveSession;
    this.tabPreloadPath = opts.tabPreloadPath;
    this.onOpenExternalUrl = opts.onOpenExternalUrl;
  }

  get openCount(): number {
    return this.windows.size;
  }

  launch(appRecord: InstalledWebApp): BrowserWindow | null {
    const existing = this.windows.get(appRecord.id);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.focus();
      return existing;
    }

    const ses = this.resolveSession(appRecord.workspaceId);
    const win = new BrowserWindow({
      width: 1180,
      height: 780,
      minWidth: 480,
      minHeight: 400,
      autoHideMenuBar: true,
      icon: path.join(__dirname, "../../../assets/browzzer.ico"),
      title: appRecord.name,
      backgroundColor: appRecord.themeColor || "#101116",
      webPreferences: {
        session: ses,
        preload: this.tabPreloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true,
      },
    });
    if (typeof win.setMenuBarVisibility === "function") {
      win.setMenuBarVisibility(false);
    }

    const wc = win.webContents;
    let cleanUa = "";
    if (typeof wc.getUserAgent === "function" && typeof wc.setUserAgent === "function") {
      cleanUa = wc
        .getUserAgent()
        .replace(/\s*Electron\/[\d.]+/, "")
        .replace(/\s*Browzzer\/[\d.]+/, "")
        .replace(/\s{2,}/g, " ")
        .trim();
      wc.setUserAgent(cleanUa);
    }

    if (typeof wc.setWindowOpenHandler === "function") {
      wc.setWindowOpenHandler(({ url: nextUrl, features, disposition }) => {
        const decision = classifyWindowOpenRequest({ url: nextUrl, features, disposition });
        if (!decision.allowed) {
          return { action: "deny" };
        }
        if (decision.openAsPopup) {
          return {
            action: "allow",
            overrideBrowserWindowOptions: buildPopupBrowserWindowOptions({
              width: decision.width,
              height: decision.height,
              session: ses,
            }),
          };
        }
        try {
          if (new URL(nextUrl).origin === appRecord.scopeOrigin) {
            void wc.loadURL(nextUrl).catch(() => {});
            return { action: "deny" };
          }
        } catch {
          // Fall through
        }
        this.onOpenExternalUrl(nextUrl, appRecord.workspaceId);
        return { action: "deny" };
      });
    }

    if (typeof wc.on === "function") {
      wc.on("did-create-window", (childWindow) => {
        attachPopupWindowHandlers(childWindow, {
          userAgent: cleanUa,
          session: ses,
          onOpenInTab: (targetUrl) => {
            this.onOpenExternalUrl(targetUrl, appRecord.workspaceId);
          },
        });
      });
    }

    win.on("closed", () => {
      this.windows.delete(appRecord.id);
    });

    this.windows.set(appRecord.id, win);
    void win.loadURL(appRecord.startUrl).catch(() => {});
    return win;
  }

  closeAll(): void {
    for (const win of this.windows.values()) {
      try {
        if (!win.isDestroyed()) win.close();
      } catch {
        // Ignore
      }
    }
    this.windows.clear();
  }
}
