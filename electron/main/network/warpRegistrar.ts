import crypto from "node:crypto";
import { isValidWireGuardKey } from "./wireguardParser";

export interface WarpRegistrationResult {
  deviceId: string;
  rawWireGuardConfig: string;
  endpointHost: string;
  exitLabel: string;
  v4Address: string;
  v6Address: string;
}

const DEFAULT_WARP_REG_URL = "https://api.cloudflareclient.com/v0a2158/reg";

/**
 * Generates an X25519 WireGuard keypair natively via Node `crypto` JWK export
 * (exact 32-byte scalar + public key encoded as 44-char standard Base64).
 */
export function generateWireGuardKeyPair(): { privateKey: string; publicKey: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  const jwkPriv = privateKey.export({ format: "jwk" }) as { d?: string };
  const jwkPub = publicKey.export({ format: "jwk" }) as { x?: string };
  if (!jwkPriv.d || !jwkPub.x) {
    throw new Error("Failed to export X25519 keypair.");
  }
  const privB64 = Buffer.from(jwkPriv.d, "base64url").toString("base64");
  const pubB64 = Buffer.from(jwkPub.x, "base64url").toString("base64");
  if (!isValidWireGuardKey(privB64) || !isValidWireGuardKey(pubB64)) {
    throw new Error("Generated X25519 keypair failed WireGuard format validation.");
  }
  return { privateKey: privB64, publicKey: pubB64 };
}

/**
 * Anonymously registers a zero-account Cloudflare WARP WireGuard profile and
 * returns a sanitized `.conf` string ready for encrypted local storage.
 */
export async function registerAnonymousWarpProfile(opts?: {
  fetchFn?: typeof fetch;
  regUrl?: string;
}): Promise<WarpRegistrationResult> {
  const fetchImpl = opts?.fetchFn ?? fetch;
  const regUrl = opts?.regUrl ?? DEFAULT_WARP_REG_URL;
  const keys = generateWireGuardKeyPair();
  const installId = crypto.randomBytes(11).toString("hex");
  const fcmToken = `${installId}:APA91b${crypto.randomBytes(24).toString("base64url")}`;
  const tos = new Date().toISOString().replace(/\.\d{3}Z$/, ".000Z");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetchImpl(regUrl, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "CF-Client-Version": "a-6.11-2223",
        "User-Agent": "okhttp/3.12.1",
      },
      body: JSON.stringify({
        key: keys.publicKey,
        install_id: installId,
        fcm_token: fcmToken,
        tos,
        type: "Android",
        locale: "en_US",
      }),
    });

    if (!res.ok) {
      if (res.status === 429) {
        throw new Error(
          "Cloudflare WARP rate-limited anonymous registration. Try importing a WireGuard .conf or retrying shortly.",
        );
      }
      throw new Error(`WARP registration failed (${res.status} ${res.statusText}).`);
    }

    const data = (await res.json()) as {
      id?: string;
      config?: {
        interface?: { addresses?: { v4?: string; v6?: string } };
        peers?: Array<{
          public_key?: string;
          endpoint?: { v4?: string; v6?: string; host?: string };
        }>;
      };
    };

    const peer = data?.config?.peers?.[0];
    const peerPubKey = peer?.public_key || "";
    const endpointRaw = peer?.endpoint?.v4 || peer?.endpoint?.host || "engage.cloudflareclient.com:2408";
    const endpointNormalized = endpointRaw.includes(":") ? endpointRaw : `${endpointRaw}:2408`;
    const v4 = data?.config?.interface?.addresses?.v4 || "172.16.0.2";
    const v6 = data?.config?.interface?.addresses?.v6 || "";

    if (!isValidWireGuardKey(peerPubKey)) {
      throw new Error("WARP response omitted a valid peer public key.");
    }

    const addresses = [
      v4.includes("/") ? v4 : `${v4}/32`,
      ...(v6 ? [v6.includes("/") ? v6 : `${v6}/128`] : []),
    ];

    const rawWireGuardConfig = [
      "[Interface]",
      `PrivateKey = ${keys.privateKey}`,
      `Address = ${addresses.join(", ")}`,
      "DNS = 1.1.1.1",
      "MTU = 1280",
      "",
      "[Peer]",
      `PublicKey = ${peerPubKey}`,
      `Endpoint = ${endpointNormalized}`,
      "AllowedIPs = 0.0.0.0/0, ::/0",
      "PersistentKeepalive = 25",
      "",
    ].join("\n");

    const endpointHost = endpointNormalized.split(":")[0] || "engage.cloudflareclient.com";

    return {
      deviceId: data?.id || installId,
      rawWireGuardConfig,
      endpointHost,
      exitLabel: "Cloudflare WARP (Nearest PoP)",
      v4Address: v4,
      v6Address: v6,
    };
  } finally {
    clearTimeout(timeout);
  }
}
