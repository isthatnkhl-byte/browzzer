import type { Event as ElectronEvent, Session, WebContents } from "electron";
import type { VpnBackendKind } from "../../../shared/types";

const SAFE_INTERNAL_PROTOCOLS = new Set([
  "browzzer:",
  "devtools:",
  "chrome-extension:",
  "about:",
  "data:",
  "blob:",
  "file:",
]);

export interface LoopbackCredentials {
  port: number;
  username: string;
  password: string;
}

/**
 * Tracks sessions whose tunnel has disconnected unexpectedly or is transitioning
 * while Kill Switch is enabled. Any external HTTP(S)/WS(S)/FTP request is
 * cancelled before hitting the OS network stack.
 */
export class KillSwitchRegistry {
  private readonly engagedSessions = new WeakMap<Session, boolean>();
  private readonly blockedCounts = new WeakMap<Session, number>();
  private readonly allowedShellWcIds = new Set<number>();
  private readonly onBlockedListeners = new WeakMap<Session, (count: number, url: string) => void>();

  registerShellWebContents(wcId: number): void {
    if (typeof wcId === "number" && wcId >= 0) {
      this.allowedShellWcIds.add(wcId);
    }
  }

  setEngaged(
    targetSession: Session,
    engaged: boolean,
    onBlocked?: (count: number, url: string) => void,
  ): void {
    this.engagedSessions.set(targetSession, engaged);
    if (onBlocked) {
      this.onBlockedListeners.set(targetSession, onBlocked);
    }
    if (!engaged) {
      this.blockedCounts.set(targetSession, 0);
    }
  }

  isEngaged(targetSession: Session): boolean {
    return this.engagedSessions.get(targetSession) === true;
  }

  getBlockedCount(targetSession: Session): number {
    return this.blockedCounts.get(targetSession) ?? 0;
  }

  /**
   * Returns true if a request on `targetSession` must be cancelled immediately
   * by the fail-closed Kill Switch. Internal browser schemes and UI shell chrome
   * remain permitted so error/reconnect pages continue rendering cleanly.
   */
  shouldBlockRequest(
    targetSession: Session,
    details: { url: string; resourceType?: string; webContentsId?: number },
  ): boolean {
    if (!this.isEngaged(targetSession)) {
      return false;
    }
    if (
      typeof details.webContentsId === "number" &&
      this.allowedShellWcIds.has(details.webContentsId)
    ) {
      return false;
    }

    let protocol = "";
    try {
      protocol = new URL(details.url).protocol.toLowerCase();
    } catch {
      protocol = "";
    }

    if (SAFE_INTERNAL_PROTOCOLS.has(protocol)) {
      return false;
    }

    const nextCount = (this.blockedCounts.get(targetSession) ?? 0) + 1;
    this.blockedCounts.set(targetSession, nextCount);
    this.onBlockedListeners.get(targetSession)?.(nextCount, details.url);
    return true;
  }
}

/**
 * Registers ephemeral 127.0.0.1 SOCKS5 proxy credentials per active tunnel port.
 * Credentials are strictly scoped to localhost/127.0.0.1 proxy challenges so
 * external 401/407 servers can never harvest Browzzer proxy secrets.
 */
export class LoopbackProxyAuthRegistry {
  private readonly credsByPort = new Map<number, LoopbackCredentials>();

  register(creds: LoopbackCredentials): void {
    this.credsByPort.set(creds.port, creds);
  }

  unregister(port: number): void {
    this.credsByPort.delete(port);
  }

  clear(): void {
    this.credsByPort.clear();
  }

  resolveCredentials(authInfo: {
    isProxy?: boolean;
    host?: string;
    port?: number;
  }): LoopbackCredentials | null {
    if (!authInfo.isProxy) return null;
    const host = (authInfo.host || "").toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
      return null;
    }
    if (typeof authInfo.port !== "number") return null;
    return this.credsByPort.get(authInfo.port) ?? null;
  }

  handleAppLogin(
    event: ElectronEvent,
    authInfo: { isProxy?: boolean; host?: string; port?: number },
    callback: (username?: string, password?: string) => void,
  ): boolean {
    const match = this.resolveCredentials(authInfo);
    if (!match) return false;
    event.preventDefault();
    callback(match.username, match.password);
    return true;
  }
}

/**
 * Prevents STUN/TURN UDP IP leaks when a VPN tunnel or strict privacy mode is active.
 */
export function enforceWebRtcPrivacyPolicy(
  wc: Pick<WebContents, "isDestroyed" | "setWebRTCIPHandlingPolicy"> | null | undefined,
  strict: boolean,
): void {
  if (!wc) return;
  try {
    if (typeof wc.isDestroyed === "function" && wc.isDestroyed()) return;
    if (typeof wc.setWebRTCIPHandlingPolicy !== "function") return;
    wc.setWebRTCIPHandlingPolicy(strict ? "disable_non_proxied_udp" : "default");
  } catch {
    // Ignore unsupported WebContents state during teardown
  }
}

/**
 * Applies anonymous header hygiene for Onion/Tor traffic without breaking normal site logins.
 */
export function applyOnionHeaderHygiene(
  reqHeaders: Record<string, string | string[]>,
  mode: VpnBackendKind,
): Record<string, string | string[]> | null {
  if (mode !== "tor") return null;
  const mutated: Record<string, string | string[]> = { ...reqHeaders };
  let changed = false;

  for (const key of Object.keys(mutated)) {
    const lower = key.toLowerCase();
    if (lower === "accept-language" && mutated[key] !== "en-US,en;q=0.9") {
      mutated[key] = "en-US,en;q=0.9";
      changed = true;
    } else if (lower === "x-client-data" || lower === "save-data") {
      delete mutated[key];
      changed = true;
    }
  }

  if (!Object.keys(mutated).some((k) => k.toLowerCase() === "sec-gpc")) {
    mutated["Sec-GPC"] = "1";
    changed = true;
  }

  return changed ? mutated : null;
}

/**
 * Formats an Electron `proxyRules` directive pointing to a local SOCKS5 tunnel.
 * Empty `proxyBypassRules` guarantees localhost/private probes cannot silently escape.
 */
export function buildTunnelProxyConfig(socksPort: number): {
  mode: "fixed_servers";
  proxyRules: string;
  proxyBypassRules: string;
} {
  return {
    mode: "fixed_servers",
    proxyRules: `socks5://127.0.0.1:${socksPort}`,
    proxyBypassRules: "",
  };
}
