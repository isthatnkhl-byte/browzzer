import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { safeStorage } from "electron";
import type { VaultEntryView } from "../../../shared/types";
import {
  auditVaultPasswords,
  decryptVaultBackup,
  encryptVaultBackup,
  generateTotpCode,
  parseTotpInput,
} from "./vaultSecurity";

interface StoredVaultEntry {
  id: string;
  workspaceId: string;
  origin: string;
  username: string;
  encryptedPassword: string; // base64 of safeStorage buffer, or "plain:" + base64
  encryptedTotp?: string;
  updatedAt: number;
}

export class VaultStore {
  private readonly filePath: string;
  private entries: StoredVaultEntry[] = [];

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, "browzzer-vault.json");
    this.load();
  }

  isEncryptionAvailable(): boolean {
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.entries = [];
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as StoredVaultEntry[];
      if (Array.isArray(parsed)) {
        this.entries = parsed.filter(
          (e) =>
            e &&
            typeof e.id === "string" &&
            typeof e.workspaceId === "string" &&
            typeof e.origin === "string" &&
            typeof e.username === "string" &&
            typeof e.encryptedPassword === "string",
        );
      }
    } catch {
      this.entries = [];
    }
  }

  private flush(): void {
    try {
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.entries, null, 2), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Ignore write failures
    }
  }

  private encrypt(plain: string): string {
    if (this.isEncryptionAvailable()) {
      const buf = safeStorage.encryptString(plain);
      return buf.toString("base64");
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
      const buf = Buffer.from(blob, "base64");
      return safeStorage.decryptString(buf);
    } catch {
      return "";
    }
  }

  listEntries(workspaceId?: string): VaultEntryView[] {
    const filtered = this.entries
      .filter((e) => !workspaceId || e.workspaceId === workspaceId)
      .sort((a, b) => b.updatedAt - a.updatedAt);

    const healthMap = auditVaultPasswords(
      filtered.map((e) => ({
        id: e.id,
        password: this.decrypt(e.encryptedPassword),
        updatedAt: e.updatedAt,
      })),
    );

    return filtered.map((e) => {
      const secret = e.encryptedTotp ? this.decrypt(e.encryptedTotp) : "";
      const totp = secret ? generateTotpCode(secret) : null;
      const health = healthMap.get(e.id);
      return {
        id: e.id,
        workspaceId: e.workspaceId,
        origin: e.origin,
        username: e.username,
        updatedAt: e.updatedAt,
        hasTotp: Boolean(secret),
        ...(totp ? { totpCode: totp.code, totpRemainingSec: totp.remainingSec } : {}),
        ...(health ? { health: health.status, healthReasons: health.reasons } : {}),
      };
    });
  }

  setTotpSecret(entryId: string, rawSecretOrUri: string): boolean {
    const found = this.entries.find((e) => e.id === entryId);
    if (!found) return false;
    const trimmed = (rawSecretOrUri || "").trim();
    if (!trimmed) {
      delete found.encryptedTotp;
      found.updatedAt = Date.now();
      this.flush();
      return true;
    }
    const parsed = parseTotpInput(trimmed);
    if (!parsed) return false;
    found.encryptedTotp = this.encrypt(parsed);
    found.updatedAt = Date.now();
    this.flush();
    return true;
  }

  getTotpCode(entryId: string): { code: string; remainingSec: number } | null {
    const found = this.entries.find((e) => e.id === entryId);
    if (!found?.encryptedTotp) return null;
    const secret = this.decrypt(found.encryptedTotp);
    if (!secret) return null;
    return generateTotpCode(secret);
  }

  exportEncryptedBackup(passphrase: string, workspaceId?: string): string {
    const targetEntries = this.entries
      .filter((e) => !workspaceId || e.workspaceId === workspaceId)
      .map((e) => ({
        workspaceId: e.workspaceId,
        origin: e.origin,
        username: e.username,
        password: this.decrypt(e.encryptedPassword),
        totpSecret: e.encryptedTotp ? this.decrypt(e.encryptedTotp) : undefined,
        updatedAt: e.updatedAt,
      }));
    return encryptVaultBackup(
      JSON.stringify({
        exportedAt: Date.now(),
        entries: targetEntries,
      }),
      passphrase,
    );
  }

  importEncryptedBackup(
    serialized: string,
    passphrase: string,
    fallbackWorkspaceId = "ws-default",
  ): { added: number; updated: number } {
    const plainJson = decryptVaultBackup(serialized, passphrase);
    const parsed = JSON.parse(plainJson) as {
      entries?: Array<{
        workspaceId?: string;
        origin?: string;
        username?: string;
        password?: string;
        totpSecret?: string;
        updatedAt?: number;
      }>;
    };
    const items = Array.isArray(parsed.entries) ? parsed.entries : [];
    let added = 0;
    let updated = 0;
    for (const item of items) {
      if (!item.origin || !item.password) continue;
      const wsId = item.workspaceId || fallbackWorkspaceId;
      const cleanOrigin = item.origin.trim();
      const cleanUser = (item.username || "Account").trim();
      const existing = this.entries.find(
        (e) => e.workspaceId === wsId && e.origin === cleanOrigin && e.username === cleanUser,
      );
      if (existing) {
        existing.encryptedPassword = this.encrypt(item.password);
        if (item.totpSecret) {
          const valid = parseTotpInput(item.totpSecret);
          if (valid) existing.encryptedTotp = this.encrypt(valid);
        }
        existing.updatedAt = item.updatedAt || Date.now();
        updated += 1;
      } else {
        const encryptedTotp =
          item.totpSecret && parseTotpInput(item.totpSecret)
            ? this.encrypt(parseTotpInput(item.totpSecret)!)
            : undefined;
        this.entries.unshift({
          id: `vault-${crypto.randomUUID().slice(0, 8)}`,
          workspaceId: wsId,
          origin: cleanOrigin,
          username: cleanUser,
          encryptedPassword: this.encrypt(item.password),
          ...(encryptedTotp ? { encryptedTotp } : {}),
          updatedAt: item.updatedAt || Date.now(),
        });
        added += 1;
      }
    }
    if (added > 0 || updated > 0) {
      this.flush();
    }
    return { added, updated };
  }

  upsertEntry(workspaceId: string, origin: string, username: string, password: string): VaultEntryView {
    const cleanOrigin = origin.trim();
    const cleanUser = username.trim();
    const now = Date.now();
    const encryptedPassword = this.encrypt(password);
    const existing = this.entries.find(
      (e) => e.workspaceId === workspaceId && e.origin === cleanOrigin && e.username === cleanUser,
    );
    if (existing) {
      existing.encryptedPassword = encryptedPassword;
      existing.updatedAt = now;
      this.flush();
      return {
        id: existing.id,
        workspaceId: existing.workspaceId,
        origin: existing.origin,
        username: existing.username,
        updatedAt: existing.updatedAt,
      };
    }
    const created: StoredVaultEntry = {
      id: `vault-${crypto.randomUUID().slice(0, 8)}`,
      workspaceId,
      origin: cleanOrigin,
      username: cleanUser,
      encryptedPassword,
      updatedAt: now,
    };
    this.entries.unshift(created);
    this.flush();
    return {
      id: created.id,
      workspaceId: created.workspaceId,
      origin: created.origin,
      username: created.username,
      updatedAt: created.updatedAt,
    };
  }

  getCredentials(entryId: string): { workspaceId: string; origin: string; username: string; password: string } | null {
    const found = this.entries.find((e) => e.id === entryId);
    if (!found) return null;
    return {
      workspaceId: found.workspaceId,
      origin: found.origin,
      username: found.username,
      password: this.decrypt(found.encryptedPassword),
    };
  }

  findForOrigin(
    workspaceId: string,
    origin: string,
  ): Array<{
    id: string;
    username: string;
    password: string;
    totpCode?: string;
    totpRemainingSec?: number;
  }> {
    return this.entries
      .filter((e) => e.workspaceId === workspaceId && e.origin === origin)
      .map((e) => {
        const secret = e.encryptedTotp ? this.decrypt(e.encryptedTotp) : "";
        const totp = secret ? generateTotpCode(secret) : null;
        return {
          id: e.id,
          username: e.username,
          password: this.decrypt(e.encryptedPassword),
          ...(totp ? { totpCode: totp.code, totpRemainingSec: totp.remainingSec } : {}),
        };
      });
  }

  deleteEntry(entryId: string): boolean {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.id !== entryId);
    if (this.entries.length === before) return false;
    this.flush();
    return true;
  }

  clearWorkspace(workspaceId: string): void {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.workspaceId !== workspaceId);
    if (this.entries.length !== before) {
      this.flush();
    }
  }
}
