import crypto from "node:crypto";
import net from "node:net";

export interface ParsedWireGuardConfig {
  privateKey: string;
  derivedPublicKey: string;
  addresses: string[];
  dns: string[];
  mtu?: number;
  publicKey: string;
  presharedKey?: string;
  endpoint: string;
  endpointHost: string;
  endpointPort: number;
  allowedIps: string[];
  routesAllIpv4: boolean;
  persistentKeepalive?: number;
  strippedDangerousDirectives: string[];
}

const DANGEROUS_DIRECTIVES = new Set([
  "preup",
  "postup",
  "predown",
  "postdown",
  "table",
  "saveconfig",
  "exec",
  "command",
  "bindaddress",
]);

// RFC 8410 PKCS#8 X25519 ASN.1 DER 16-byte header prefix
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

/**
 * Validates that a string is a non-zero 32-byte Curve25519 key encoded in canonical Base64.
 */
export function isValidWireGuardKey(raw: string): boolean {
  const trimmed = (raw || "").trim();
  if (!/^[A-Za-z0-9+/]{43}=$/.test(trimmed)) return false;
  try {
    const bytes = Buffer.from(trimmed, "base64");
    if (bytes.length !== 32) return false;
    // Reject all-zero degenerate Curve25519 key
    return !bytes.every((b) => b === 0);
  } catch {
    return false;
  }
}

/**
 * Derives the canonical 32-byte X25519 public key from a WireGuard Base64 PrivateKey.
 */
export function deriveWireGuardPublicKey(privateKeyB64: string): string {
  if (!isValidWireGuardKey(privateKeyB64)) {
    throw new Error("Cannot derive public key: invalid Curve25519 PrivateKey.");
  }
  const rawPriv = Buffer.from(privateKeyB64.trim(), "base64");
  const pkcs8 = Buffer.concat([X25519_PKCS8_PREFIX, rawPriv]);
  const privKeyObj = crypto.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const pubKeyObj = crypto.createPublicKey(privKeyObj);
  const jwk = pubKeyObj.export({ format: "jwk" }) as { x?: string };
  if (!jwk.x) {
    throw new Error("Failed to derive X25519 public key.");
  }
  return Buffer.from(jwk.x, "base64url").toString("base64");
}

/**
 * Validates and normalizes an IPv4/IPv6 address or CIDR string cleanly.
 */
export function validateCidr(rawCidr: string): string {
  const trimmed = (rawCidr || "").trim();
  if (!trimmed || /[;\r\n\0"'\s\[\]]/.test(trimmed)) {
    throw new Error(`Unsafe characters in CIDR entry: "${rawCidr}"`);
  }
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx < 0) {
    const family = net.isIP(trimmed);
    if (family === 4) return `${trimmed}/32`;
    if (family === 6) return `${trimmed}/128`;
    throw new Error(`Invalid IP address: "${trimmed}"`);
  }

  const ip = trimmed.slice(0, slashIdx);
  const prefixStr = trimmed.slice(slashIdx + 1);
  const family = net.isIP(ip);
  if (family === 0 || !/^\d{1,3}$/.test(prefixStr)) {
    throw new Error(`Invalid CIDR notation: "${trimmed}"`);
  }
  const prefix = Number(prefixStr);
  const maxPrefix = family === 4 ? 32 : 128;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
    throw new Error(`CIDR prefix out of range (0-${maxPrefix}): "${trimmed}"`);
  }
  return `${ip}/${prefix}`;
}

/**
 * Parses `[host]:port` (IPv6) or `host:port` (IPv4/domain) endpoints safely without control chars.
 */
export function parseWireGuardEndpoint(raw: string): { host: string; port: number } {
  const trimmed = (raw || "").trim();
  if (!trimmed || /[\x00-\x1f\x7f\s"';#]/.test(trimmed)) {
    throw new Error("Invalid WireGuard Endpoint: contains whitespace or unsafe characters.");
  }

  let host = "";
  let portStr = "";
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1 || trimmed[closeIdx + 1] !== ":") {
      throw new Error("Invalid IPv6 WireGuard Endpoint format.");
    }
    host = trimmed.slice(1, closeIdx);
    portStr = trimmed.slice(closeIdx + 2);
    if (net.isIP(host) !== 6) {
      throw new Error("Invalid IPv6 literal inside bracketed Endpoint.");
    }
  } else {
    const colonIdx = trimmed.lastIndexOf(":");
    if (colonIdx <= 0) {
      throw new Error("Invalid WireGuard Endpoint: expected host:port.");
    }
    host = trimmed.slice(0, colonIdx);
    portStr = trimmed.slice(colonIdx + 1);
    if (!/^[A-Za-z0-9.-]+$/.test(host) || host.startsWith("-") || host.endsWith(".")) {
      throw new Error("Invalid WireGuard Endpoint hostname or IPv4.");
    }
  }

  if (!/^\d{1,5}$/.test(portStr)) {
    throw new Error("Invalid WireGuard Endpoint port.");
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("WireGuard Endpoint port out of range (1-65535).");
  }
  return { host, port };
}

function splitCsvValues(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Strictly parses a WireGuard `.conf` payload into validated structures.
 * - Handles Windows UTF-8 BOM seamlessly
 * - Strips & records dangerous shell directives (`PreUp`, `PostUp`, `PreDown`, `PostDown`, `Table`, `SaveConfig`)
 * - Rejects control chars, weak zero keys, self-peering reflection, bad CIDRs, and malformed DNS IPs
 */
export function parseWireGuardConfig(rawText: string): ParsedWireGuardConfig {
  if (!rawText || typeof rawText !== "string") {
    throw new Error("WireGuard config is empty.");
  }
  if (rawText.length > 64 * 1024) {
    throw new Error("WireGuard config exceeds safe maximum size (64 KB).");
  }
  // Reject non-whitespace ASCII control characters anywhere in the payload (ANSI ESC, NUL, etc.)
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(rawText)) {
    throw new Error("Unsafe binary or control characters detected in WireGuard config.");
  }

  const normalizedText = rawText.replace(/^\uFEFF/, "");

  let section: "none" | "interface" | "peer" = "none";
  let seenPeer = false;

  let privateKey = "";
  let addresses: string[] = [];
  let dns: string[] = [];
  let mtu: number | undefined;
  let publicKey = "";
  let presharedKey: string | undefined;
  let endpoint = "";
  let allowedIps: string[] = [];
  let persistentKeepalive: number | undefined;
  const strippedDangerousDirectives: string[] = [];

  for (const rawLine of normalizedText.split(/\r?\n/)) {
    const cleanLine = rawLine.replace(/#.*/, "").trim();
    if (!cleanLine) continue;

    if (cleanLine.startsWith("[") && cleanLine.endsWith("]")) {
      const header = cleanLine.slice(1, -1).trim().toLowerCase();
      if (header === "interface") {
        section = "interface";
      } else if (header === "peer") {
        if (seenPeer && publicKey) {
          break;
        }
        section = "peer";
        seenPeer = true;
      } else {
        section = "none";
      }
      continue;
    }

    const eqIdx = cleanLine.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = cleanLine.slice(0, eqIdx).trim();
    const lowerKey = key.toLowerCase();
    const val = cleanLine.slice(eqIdx + 1).trim();

    if (DANGEROUS_DIRECTIVES.has(lowerKey)) {
      strippedDangerousDirectives.push(key);
      continue;
    }

    if (section === "interface") {
      if (lowerKey === "privatekey") privateKey = val;
      else if (lowerKey === "address") {
        addresses = splitCsvValues(val).map(validateCidr);
      } else if (lowerKey === "dns") {
        dns = splitCsvValues(val).map((ip) => {
          if (net.isIP(ip) === 0) {
            throw new Error(`Invalid WireGuard DNS IP address: "${ip}"`);
          }
          return ip;
        });
      } else if (lowerKey === "mtu") {
        if (!/^\d{3,4}$/.test(val)) {
          throw new Error(`Invalid WireGuard MTU value: "${val}"`);
        }
        const parsedMtu = Number(val);
        if (parsedMtu < 576 || parsedMtu > 9000) {
          throw new Error(`WireGuard MTU out of safe bounds (576-9000): ${parsedMtu}`);
        }
        mtu = parsedMtu;
      }
    } else if (section === "peer") {
      if (lowerKey === "publickey") publicKey = val;
      else if (lowerKey === "presharedkey") presharedKey = val;
      else if (lowerKey === "endpoint") endpoint = val;
      else if (lowerKey === "allowedips") {
        allowedIps = splitCsvValues(val).map(validateCidr);
      } else if (lowerKey === "persistentkeepalive") {
        if (!/^\d{1,5}$/.test(val)) {
          throw new Error(`Invalid PersistentKeepalive value: "${val}"`);
        }
        const keep = Number(val);
        if (keep < 0 || keep > 65535) {
          throw new Error(`PersistentKeepalive out of range (0-65535): ${keep}`);
        }
        persistentKeepalive = keep;
      }
    }
  }

  if (!isValidWireGuardKey(privateKey)) {
    throw new Error("Invalid or missing [Interface] PrivateKey in WireGuard config.");
  }
  const derivedPublicKey = deriveWireGuardPublicKey(privateKey);

  if (addresses.length === 0) {
    throw new Error("Missing [Interface] Address CIDR in WireGuard config.");
  }
  if (!isValidWireGuardKey(publicKey)) {
    throw new Error("Invalid or missing [Peer] PublicKey in WireGuard config.");
  }
  if (derivedPublicKey === publicKey.trim()) {
    throw new Error("Invalid WireGuard config: Peer PublicKey matches local Interface key.");
  }
  if (presharedKey && !isValidWireGuardKey(presharedKey)) {
    throw new Error("Invalid [Peer] PresharedKey in WireGuard config.");
  }

  const parsedEndpoint = parseWireGuardEndpoint(endpoint);
  if (allowedIps.length === 0) {
    allowedIps = ["0.0.0.0/0", "::/0"];
  }
  if (dns.length === 0) {
    dns = ["1.1.1.1"];
  }

  const hasIpv4HalfSplit =
    allowedIps.includes("0.0.0.0/1") && allowedIps.includes("128.0.0.0/1");
  const routesAllIpv4 = allowedIps.includes("0.0.0.0/0") || hasIpv4HalfSplit;

  return {
    privateKey: privateKey.trim(),
    derivedPublicKey,
    addresses,
    dns,
    mtu,
    publicKey: publicKey.trim(),
    presharedKey: presharedKey?.trim(),
    endpoint: endpoint.trim(),
    endpointHost: parsedEndpoint.host,
    endpointPort: parsedEndpoint.port,
    allowedIps,
    routesAllIpv4,
    persistentKeepalive,
    strippedDangerousDirectives,
  };
}

/**
 * Escapes scalars safely for TOML/wireproxy INI strings.
 */
function sanitizeScalar(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error("Invalid control character in wireproxy field.");
  }
  return value.replace(/"/g, '\\"');
}

/**
 * Renders a canonical, sanitized standard WireGuard `.conf` payload with all dangerous
 * shell directives permanently removed (safe to encrypt and store at rest).
 */
export function serializeSanitizedWireGuardConfig(cfg: ParsedWireGuardConfig): string {
  const lines: string[] = [
    "[Interface]",
    `PrivateKey = ${cfg.privateKey}`,
    `Address = ${cfg.addresses.join(", ")}`,
    `DNS = ${cfg.dns.join(", ")}`,
  ];
  if (typeof cfg.mtu === "number") {
    lines.push(`MTU = ${cfg.mtu}`);
  }
  lines.push(
    "",
    "[Peer]",
    `PublicKey = ${cfg.publicKey}`,
  );
  if (cfg.presharedKey) {
    lines.push(`PresharedKey = ${cfg.presharedKey}`);
  }
  lines.push(
    `Endpoint = ${cfg.endpoint}`,
    `AllowedIPs = ${cfg.allowedIps.join(", ")}`,
    `PersistentKeepalive = ${cfg.persistentKeepalive ?? 25}`,
    "",
  );
  return lines.join("\n");
}

/**
 * Renders a locked-down `wireproxy` configuration file with ONLY an authenticated
 * `[Socks5]` listener bound strictly to `127.0.0.1:<port>`.
 */
export function renderWireproxyConfig(
  cfg: ParsedWireGuardConfig,
  opts: {
    socksPort: number;
    socksUsername?: string;
    socksPassword?: string;
  },
): string {
  if (!Number.isInteger(opts.socksPort) || opts.socksPort < 1024 || opts.socksPort > 65535) {
    throw new Error(`Invalid wireproxy Socks5 port: ${opts.socksPort}`);
  }
  const lines: string[] = [
    "[Interface]",
    `PrivateKey = ${cfg.privateKey}`,
    ...cfg.addresses.map((addr) => `Address = ${sanitizeScalar(addr)}`),
    `DNS = ${cfg.dns.map(sanitizeScalar).join(", ")}`,
  ];

  if (typeof cfg.mtu === "number") {
    lines.push(`MTU = ${cfg.mtu}`);
  }

  lines.push(
    "",
    "[Peer]",
    `PublicKey = ${cfg.publicKey}`,
  );
  if (cfg.presharedKey) {
    lines.push(`PresharedKey = ${cfg.presharedKey}`);
  }
  lines.push(
    `Endpoint = ${sanitizeScalar(cfg.endpoint)}`,
    ...cfg.allowedIps.map((cidr) => `AllowedIPs = ${sanitizeScalar(cidr)}`),
    `PersistentKeepalive = ${cfg.persistentKeepalive ?? 25}`,
    "",
    "[Socks5]",
    `BindAddress = 127.0.0.1:${opts.socksPort}`,
  );
  if (opts.socksUsername && opts.socksPassword) {
    lines.push(
      `Username = ${sanitizeScalar(opts.socksUsername)}`,
      `Password = ${sanitizeScalar(opts.socksPassword)}`,
    );
  }
  lines.push("");

  return lines.join("\n");
}
