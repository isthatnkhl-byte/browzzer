export interface ParsedWireGuardConfig {
  privateKey: string;
  addresses: string[];
  dns: string[];
  mtu?: number;
  publicKey: string;
  presharedKey?: string;
  endpoint: string;
  endpointHost: string;
  endpointPort: number;
  allowedIps: string[];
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
]);

/**
 * Validates that a string is a 32-byte Curve25519 key encoded in standard 44-char Base64.
 */
export function isValidWireGuardKey(raw: string): boolean {
  const trimmed = (raw || "").trim();
  if (!/^[A-Za-z0-9+/]{42,43}=$/.test(trimmed)) return false;
  try {
    return Buffer.from(trimmed, "base64").length === 32;
  } catch {
    return false;
  }
}

/**
 * Parses `[host]:port` (IPv6) or `host:port` (IPv4/domain) endpoints safely without control chars.
 */
export function parseWireGuardEndpoint(raw: string): { host: string; port: number } {
  const trimmed = (raw || "").trim();
  if (!trimmed || /[\r\n\0\s"']/.test(trimmed)) {
    throw new Error("Invalid WireGuard Endpoint: contains whitespace or control characters.");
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
  } else {
    const colonIdx = trimmed.lastIndexOf(":");
    if (colonIdx <= 0) {
      throw new Error("Invalid WireGuard Endpoint: expected host:port.");
    }
    host = trimmed.slice(0, colonIdx);
    portStr = trimmed.slice(colonIdx + 1);
  }

  if (!/^\d{1,5}$/.test(portStr)) {
    throw new Error("Invalid WireGuard Endpoint port.");
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("WireGuard Endpoint port out of range (1-65535).");
  }
  if (!/^[A-Za-z0-9.:_-]+$/.test(host)) {
    throw new Error("Invalid WireGuard Endpoint hostname or IP.");
  }
  return { host, port };
}

function splitCsvValues(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && !/[\r\n\0"']/.test(s));
}

/**
 * Strictly parses a WireGuard `.conf` text payload into validated structures.
 * Any shell-execution directives (`PreUp`, `PostUp`, `PreDown`, `PostDown`, `Table`, `SaveConfig`)
 * are stripped cleanly and reported in `strippedDangerousDirectives` so untrusted `.conf` files
 * can never execute host OS commands.
 */
export function parseWireGuardConfig(rawText: string): ParsedWireGuardConfig {
  if (!rawText || typeof rawText !== "string") {
    throw new Error("WireGuard config is empty.");
  }
  if (rawText.length > 64 * 1024) {
    throw new Error("WireGuard config exceeds safe maximum size (64 KB).");
  }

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

  for (const rawLine of rawText.split(/\r?\n/)) {
    const cleanLine = rawLine.replace(/#.*/, "").trim();
    if (!cleanLine) continue;

    if (cleanLine.startsWith("[") && cleanLine.endsWith("]")) {
      const header = cleanLine.slice(1, -1).trim().toLowerCase();
      if (header === "interface") {
        section = "interface";
      } else if (header === "peer") {
        if (seenPeer && publicKey) {
          // Only parse the primary [Peer] block deterministically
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
    if (/[\r\n\0]/.test(val)) {
      throw new Error(`Unsafe control characters in field "${key}".`);
    }

    if (section === "interface") {
      if (lowerKey === "privatekey") privateKey = val;
      else if (lowerKey === "address") addresses = splitCsvValues(val);
      else if (lowerKey === "dns") dns = splitCsvValues(val);
      else if (lowerKey === "mtu") {
        const parsedMtu = Number(val);
        if (Number.isInteger(parsedMtu) && parsedMtu >= 576 && parsedMtu <= 9000) {
          mtu = parsedMtu;
        }
      }
    } else if (section === "peer") {
      if (lowerKey === "publickey") publicKey = val;
      else if (lowerKey === "presharedkey") presharedKey = val;
      else if (lowerKey === "endpoint") endpoint = val;
      else if (lowerKey === "allowedips") allowedIps = splitCsvValues(val);
      else if (lowerKey === "persistentkeepalive") {
        const keep = Number(val);
        if (Number.isInteger(keep) && keep >= 0 && keep <= 65535) {
          persistentKeepalive = keep;
        }
      }
    }
  }

  if (!isValidWireGuardKey(privateKey)) {
    throw new Error("Invalid or missing [Interface] PrivateKey in WireGuard config.");
  }
  if (addresses.length === 0) {
    throw new Error("Missing [Interface] Address CIDR in WireGuard config.");
  }
  if (!isValidWireGuardKey(publicKey)) {
    throw new Error("Invalid or missing [Peer] PublicKey in WireGuard config.");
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

  return {
    privateKey,
    addresses,
    dns,
    mtu,
    publicKey,
    presharedKey,
    endpoint: endpoint.trim(),
    endpointHost: parsedEndpoint.host,
    endpointPort: parsedEndpoint.port,
    allowedIps,
    persistentKeepalive,
    strippedDangerousDirectives,
  };
}

/**
 * Escapes quotes/backslashes cleanly for TOML/wireproxy INI strings.
 */
function sanitizeScalar(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error("Invalid control character in wireproxy field.");
  }
  return value.replace(/"/g, '\\"');
}

/**
 * Renders a locked-down `wireproxy` configuration file with ONLY an authenticated
 * `[Socks5]` listener bound strictly to `127.0.0.1:<port>`.
 */
export function renderWireproxyConfig(
  cfg: ParsedWireGuardConfig,
  opts: {
    socksPort: number;
    socksUsername: string;
    socksPassword: string;
  },
): string {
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
    `Username = ${sanitizeScalar(opts.socksUsername)}`,
    `Password = ${sanitizeScalar(opts.socksPassword)}`,
    "",
  );

  return lines.join("\n");
}
