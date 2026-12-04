import type { NavigationErrorInfo } from "../../../shared/types";

const ONION_HOST_REGEX = /^(?:[a-z0-9-]+\.)*[a-z2-7]{16,56}\.onion$/i;

export function isOnionHost(host: string): boolean {
  const clean = (host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return clean.endsWith(".onion") && ONION_HOST_REGEX.test(clean);
}

export function isLocalOrExemptHost(host: string): boolean {
  const clean = (host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!clean) return true;
  if (
    clean === "localhost" ||
    clean === "::1" ||
    clean === "0.0.0.0" ||
    clean.startsWith("127.") ||
    clean.startsWith("192.168.") ||
    clean.startsWith("10.") ||
    clean.endsWith(".local")
  ) {
    return true;
  }
  const m = clean.match(/^172\.(\d+)\./);
  if (m) {
    const oct = Number(m[1]);
    if (oct >= 16 && oct <= 31) return true;
  }
  return false;
}

/**
 * Returns true if `rawUrl` is a public `http://` URL that HTTPS-Only Mode must attempt
 * to upgrade to `https://` before hitting the wire.
 * Loopback, LAN, `.onion` hidden services, and user-permitted HTTP exceptions are skipped.
 */
export function shouldAttemptHttpsUpgrade(
  rawUrl: string,
  opts: {
    enabled: boolean;
    allowedHttpHosts?: ReadonlySet<string>;
  },
): boolean {
  if (!opts.enabled || !rawUrl || typeof rawUrl !== "string") return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase();
  if (!host) return false;
  if (isOnionHost(host) || host.endsWith(".onion")) return false;
  if (isLocalOrExemptHost(host)) return false;
  if (opts.allowedHttpHosts?.has(host)) return false;
  return true;
}

/**
 * Converts a plain `http://` URL to its `https://` equivalent (clearing explicit `:80`).
 */
export function buildUpgradedHttpsUrl(rawHttpUrl: string): string {
  const parsed = new URL(rawHttpUrl);
  parsed.protocol = "https:";
  if (parsed.port === "80") {
    parsed.port = "";
  }
  return parsed.toString();
}

/**
 * Builds the warning-gate `NavigationErrorInfo` presented when HTTPS upgrade fails
 * under HTTPS-Only Mode, preventing silent fallback to unencrypted HTTP.
 */
export function describeHttpsOnlyBlockedError(
  originalHttpUrl: string,
  upgradeErrorCode: string,
): NavigationErrorInfo {
  let host = originalHttpUrl;
  try {
    host = new URL(originalHttpUrl).hostname || originalHttpUrl;
  } catch {
    // Use raw URL label
  }
  return {
    errorCode: "HTTPS_ONLY_UPGRADE_FAILED",
    title: `Secure HTTPS connection unavailable for ${host}`,
    description:
      `HTTPS-Only Mode blocked automatic downgrade to unencrypted http:// (HTTPS upgrade failed: ${upgradeErrorCode || "ERR_FAILED"}). Over Tor or public Wi-Fi, plain HTTP traffic can be read or tampered with.`,
    suggestions: [
      "Return to safety instead of sending unencrypted traffic",
      "Only proceed to HTTP if you trust the network and do not enter passwords",
    ],
    failedUrl: originalHttpUrl,
    httpsOnlyFallbackUrl: originalHttpUrl,
  };
}

/**
 * Validates and normalizes an advertised `Onion-Location` value per Tor Browser spec:
 * - Advertising page MUST already be `https:` (unencrypted HTTP cannot inject `.onion` hints)
 * - Target MUST be `http:` or `https:` pointing to a valid `.onion` host with no embedded creds
 */
export function parseOnionLocationHeader(
  rawValue: string | string[] | undefined,
  sourcePageUrl: string,
): string | null {
  if (!rawValue || !sourcePageUrl) return null;
  let sourceParsed: URL;
  try {
    sourceParsed = new URL(sourcePageUrl);
  } catch {
    return null;
  }
  if (sourceParsed.protocol !== "https:") return null;
  // Already on a .onion domain — don't recursively advertise
  if (sourceParsed.hostname.toLowerCase().endsWith(".onion")) return null;

  const first = Array.isArray(rawValue) ? rawValue[0] : rawValue;
  if (typeof first !== "string") return null;
  const trimmed = first.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed) || trimmed.length > 2048) {
    return null;
  }

  let target: URL;
  try {
    target = new URL(trimmed);
  } catch {
    return null;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return null;
  }
  if (target.username || target.password) {
    return null;
  }
  if (!isOnionHost(target.hostname)) {
    return null;
  }
  return target.toString();
}

export function extractOnionLocationFromHeaders(
  responseHeaders: Record<string, string | string[]> | undefined,
  sourcePageUrl: string,
): string | null {
  if (!responseHeaders) return null;
  for (const key of Object.keys(responseHeaders)) {
    if (key.toLowerCase() === "onion-location") {
      return parseOnionLocationHeader(responseHeaders[key], sourcePageUrl);
    }
  }
  return null;
}
