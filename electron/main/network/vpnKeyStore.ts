import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { safeStorage } from "electron";
import type { VpnProfile } from "../../../shared/types";
import {
  parseWireGuardConfig,
  serializeSanitizedWireGuardConfig,
  type ParsedWireGuardConfig,
} from "./wireguardParser";

interface StoredVpnProfile {
  id: string;
  name: string;
  backend: "warp" | "wireguard";
  endpointHost: string;
  exitLabel: string;
  hasPresharedKey: boolean;
  createdAt: number;
  configSha256?: string;
  encryptedRawConfig: string; // base64 of safeStorage buffer or "plain:" + base64
}

/**
 * Encrypted-at-rest profile store for WireGuard and Cloudflare WARP configurations.
 * - Sanitizes imported configs via `serializeSanitizedWireGuardConfig` BEFORE persisting
 * - Verifies SHA-256 integrity upon decryption (timing-safe) to detect disk tampering
 * - Never leaks `PrivateKey` or `PresharedKey` over IPC (`listProfiles()`)
 */
export class VpnKeyStore {
  private readonly filePath: string;
  private profiles: StoredVpnProfile[] = [];

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, "browzzer-vpn-profiles.json");
    this.load();
  }

  isEncryptionAvailable(): boolean {
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  private encrypt(plain: string): string {
    if (this.isEncryptionAvailable()) {
      return safeStorage.encryptString(plain).toString("base64");
    }
    return `plain:${Buffer.from(plain, "utf8").toString("base64")}`;
  }

  private decrypt(blob: string): string {
    if (blob.startsWith("plain:")) {
      return Buffer.from(blob.slice("plain:".length), "base64").toString("utf8");
    }
    if (!this.isEncryptionAvailable()) {
      return "";
    }
    try {
      return safeStorage.decryptString(Buffer.from(blob, "base64"));
    } catch {
      return "";
    }
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.profiles = [];
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as StoredVpnProfile[];
      if (Array.isArray(parsed)) {
        this.profiles = parsed.filter(
          (p) =>
            p &&
            typeof p.id === "string" &&
            typeof p.name === "string" &&
            (p.backend === "warp" || p.backend === "wireguard") &&
            typeof p.encryptedRawConfig === "string",
        );
      }
    } catch {
      this.profiles = [];
    }
  }

  private flush(): void {
    try {
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.profiles, null, 2), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Ignore write failures cleanly
    }
  }

  private toPublicView(p: StoredVpnProfile): VpnProfile {
    return {
      id: p.id,
      name: p.name,
      backend: p.backend,
      endpointHost: p.endpointHost,
      exitLabel: p.exitLabel,
      hasPresharedKey: p.hasPresharedKey,
      createdAt: p.createdAt,
    };
  }

  listProfiles(): VpnProfile[] {
    return this.profiles.map((p) => this.toPublicView(p));
  }

  getWarpProfile(): VpnProfile | null {
    const found = this.profiles.find((p) => p.backend === "warp");
    return found ? this.toPublicView(found) : null;
  }

  saveProfile(opts: {
    id?: string;
    name: string;
    backend: "warp" | "wireguard";
    rawConfig: string;
    exitLabel?: string;
  }): { profile: VpnProfile; strippedDirectives: string[] } {
    const parsed = parseWireGuardConfig(opts.rawConfig);
    const sanitizedRaw = serializeSanitizedWireGuardConfig(parsed);
    const configSha256 = crypto.createHash("sha256").update(sanitizedRaw, "utf8").digest("hex");
    const id = opts.id || `${opts.backend}-${crypto.randomUUID().slice(0, 8)}`;

    const record: StoredVpnProfile = {
      id,
      name: (opts.name || parsed.endpointHost || "WireGuard Tunnel").trim().slice(0, 64),
      backend: opts.backend,
      endpointHost: parsed.endpointHost,
      exitLabel: (opts.exitLabel || parsed.endpointHost).trim().slice(0, 64),
      hasPresharedKey: Boolean(parsed.presharedKey),
      createdAt: Date.now(),
      configSha256,
      encryptedRawConfig: this.encrypt(sanitizedRaw),
    };

    if (opts.backend === "warp") {
      // Maintain at most one auto-registered WARP identity
      this.profiles = this.profiles.filter((p) => p.backend !== "warp");
    } else {
      this.profiles = this.profiles.filter((p) => p.id !== id);
    }

    this.profiles.unshift(record);
    this.flush();

    return {
      profile: this.toPublicView(record),
      strippedDirectives: parsed.strippedDangerousDirectives,
    };
  }

  getDecryptedParsedConfig(profileId: string): ParsedWireGuardConfig | null {
    const found = this.profiles.find((p) => p.id === profileId);
    if (!found) return null;
    const raw = this.decrypt(found.encryptedRawConfig);
    if (!raw) return null;

    if (found.configSha256) {
      const actualSha = crypto.createHash("sha256").update(raw, "utf8").digest("hex");
      if (actualSha.length !== found.configSha256.length) return null;
      if (
        !crypto.timingSafeEqual(
          Buffer.from(actualSha, "utf8"),
          Buffer.from(found.configSha256, "utf8"),
        )
      ) {
        return null;
      }
    }

    try {
      return parseWireGuardConfig(raw);
    } catch {
      return null;
    }
  }

  deleteProfile(profileId: string): boolean {
    const idx = this.profiles.findIndex((p) => p.id === profileId);
    if (idx < 0) return false;
    this.profiles[idx].encryptedRawConfig = "";
    this.profiles.splice(idx, 1);
    this.flush();
    return true;
  }
}
