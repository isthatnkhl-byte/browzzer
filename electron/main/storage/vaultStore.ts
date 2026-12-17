import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { safeStorage } from "electron";
import type { VaultEntryView } from "../../../shared/types";
import type { BrowzzerDatabasePort } from "../ports/storage";
import type { StoredMcpConnection } from "../ports/vault";
import { openBrowzzerDatabase } from "./database";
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
  encryptedPassword: string;
  encryptedTotp?: string;
  updatedAt: number;
}

interface VaultEntryRow {
  id: string;
  workspace_id: string;
  origin: string;
  username_hint: string;
  ciphertext: string;
  totp_ciphertext: string | null;
  updated_at: string;
}

const DEFAULT_OWNER_ID = "owner-local";

export interface VaultCipherAdapter {
  isAvailable(): boolean;
  encrypt(plain: string): string;
  decrypt(blob: string): string;
}

export class VaultStore {
  private readonly dataDir: string;
  private readonly legacyJsonPath: string;
  private readonly legacyBackupPath: string;
  private readonly injectedDatabase?: BrowzzerDatabasePort;
  private readonly ownerId: string;
  private readonly cipher?: VaultCipherAdapter;
  private entries: StoredVaultEntry[] = [];
  private migratedLegacyJson = false;

  constructor(
    dataDir: string,
    opts?: {
      database?: BrowzzerDatabasePort;
      ownerId?: string;
      cipher?: VaultCipherAdapter;
    },
  ) {
    this.dataDir = dataDir;
    this.injectedDatabase = opts?.database;
    this.ownerId = opts?.ownerId ?? DEFAULT_OWNER_ID;
    this.cipher = opts?.cipher;
    fs.mkdirSync(dataDir, { recursive: true });
    this.legacyJsonPath = path.join(dataDir, "browzzer-vault.json");
    this.legacyBackupPath = path.join(dataDir, "browzzer-vault.json.migrated.bak");
    this.loadOrMigrate();
    this.reencryptLegacyEntriesWhenAvailable();
  }

  private withDatabase<T>(fn: (db: BrowzzerDatabasePort) => T): T {
    if (this.injectedDatabase) {
      return fn(this.injectedDatabase);
    }
    const db = openBrowzzerDatabase({ dataDir: this.dataDir });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  isSqlBacked(): boolean {
    return true;
  }

  hasMigratedLegacyJson(): boolean {
    return this.migratedLegacyJson;
  }

  isEncryptionAvailable(): boolean {
    if (this.cipher) {
      try {
        return this.cipher.isAvailable();
      } catch {
        return false;
      }
    }
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  private archiveLegacyJson(): void {
    try {
      if (!fs.existsSync(this.legacyJsonPath)) return;
      if (fs.existsSync(this.legacyBackupPath)) {
        fs.unlinkSync(this.legacyJsonPath);
        return;
      }
      fs.renameSync(this.legacyJsonPath, this.legacyBackupPath);
    } catch {
      try {
        if (fs.existsSync(this.legacyJsonPath) && !fs.existsSync(this.legacyBackupPath)) {
          fs.copyFileSync(this.legacyJsonPath, this.legacyBackupPath);
          fs.unlinkSync(this.legacyJsonPath);
        }
      } catch {
        // Non-fatal backup move failure; DB meta marker still prevents double import
      }
    }
  }

  private parseLegacyJsonFile(): StoredVaultEntry[] {
    try {
      if (!fs.existsSync(this.legacyJsonPath)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.legacyJsonPath, "utf8")) as StoredVaultEntry[];
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (e) =>
          e &&
          typeof e.id === "string" &&
          typeof e.workspaceId === "string" &&
          typeof e.origin === "string" &&
          typeof e.username === "string" &&
          typeof e.encryptedPassword === "string",
      );
    } catch {
      return [];
    }
  }

  private mapRowToEntry(row: VaultEntryRow): StoredVaultEntry {
    const parsedTime = Number(row.updated_at);
    const updatedAt = Number.isFinite(parsedTime)
      ? parsedTime
      : Date.parse(row.updated_at) || Date.now();
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      origin: row.origin,
      username: row.username_hint,
      encryptedPassword: row.ciphertext,
      ...(row.totp_ciphertext ? { encryptedTotp: row.totp_ciphertext } : {}),
      updatedAt,
    };
  }

  private loadOrMigrate(): void {
    this.withDatabase((db) => {
      const migratedRow = db.primary.get<{ value: string }>(
        "SELECT value FROM browser_store_meta WHERE key = 'legacy_vault_json_migrated_at'",
      );

      const existingRows = db.primary.all<VaultEntryRow>(
        `SELECT id, workspace_id, origin, username_hint, ciphertext, totp_ciphertext, updated_at
         FROM vault_entries
         WHERE owner_id = ?
         ORDER BY CAST(updated_at AS INTEGER) DESC`,
        this.ownerId,
      );

      if (existingRows.length > 0) {
        this.entries = existingRows.map((r) => this.mapRowToEntry(r));
        this.migratedLegacyJson = Boolean(migratedRow);
        return;
      }

      if (!migratedRow && fs.existsSync(this.legacyJsonPath)) {
        const legacyEntries = this.parseLegacyJsonFile();
        const nowIso = new Date().toISOString();
        db.transactionSync((tx) => {
          for (const e of legacyEntries) {
            tx.run(
              `INSERT INTO vault_entries(
                 id, owner_id, workspace_id, label, origin, username_hint,
                 ciphertext, totp_ciphertext, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 workspace_id = excluded.workspace_id,
                 label = excluded.label,
                 origin = excluded.origin,
                 username_hint = excluded.username_hint,
                 ciphertext = excluded.ciphertext,
                 totp_ciphertext = excluded.totp_ciphertext,
                 updated_at = excluded.updated_at`,
              e.id,
              this.ownerId,
              e.workspaceId,
              e.origin,
              e.origin,
              e.username,
              e.encryptedPassword,
              e.encryptedTotp ?? null,
              String(e.updatedAt || Date.now()),
            );
          }
          tx.run(
            `INSERT INTO browser_store_meta(key, value, updated_at)
             VALUES ('legacy_vault_json_migrated_at', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
            nowIso,
            nowIso,
          );
        }, "immediate");

        this.archiveLegacyJson();
        this.migratedLegacyJson = true;
        this.entries = legacyEntries;
        return;
      }

      this.migratedLegacyJson = Boolean(migratedRow);
      this.entries = [];
    });
  }

  private flushAllEntries(): void {
    if (this.injectedDatabase?.isClosed()) return;
    this.withDatabase((db) => {
      db.transactionSync((tx) => {
        tx.run("DELETE FROM vault_entries WHERE owner_id = ?", this.ownerId);
        for (const e of this.entries) {
          tx.run(
            `INSERT INTO vault_entries(
               id, owner_id, workspace_id, label, origin, username_hint,
               ciphertext, totp_ciphertext, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            e.id,
            this.ownerId,
            e.workspaceId,
            e.origin,
            e.origin,
            e.username,
            e.encryptedPassword,
            e.encryptedTotp ?? null,
            String(e.updatedAt),
          );
        }
      }, "immediate");
    });
  }

  private encrypt(plain: string): string {
    if (!this.isEncryptionAvailable()) {
      throw new Error("OS encryption is unavailable. Browzzer did not save the password or 2FA secret.");
    }
    if (this.cipher) {
      return this.cipher.encrypt(plain);
    }
    const buf = safeStorage.encryptString(plain);
    return buf.toString("base64");
  }

  private reencryptLegacyEntriesWhenAvailable(): void {
    if (!this.isEncryptionAvailable()) return;
    let changed = false;
    for (const entry of this.entries) {
      if (entry.encryptedPassword.startsWith("plain:")) {
        const plain = this.decrypt(entry.encryptedPassword);
        if (plain) {
          entry.encryptedPassword = this.encrypt(plain);
          changed = true;
        }
      }
      if (entry.encryptedTotp?.startsWith("plain:")) {
        const plain = this.decrypt(entry.encryptedTotp);
        if (plain) {
          entry.encryptedTotp = this.encrypt(plain);
          changed = true;
        }
      }
    }
    if (changed) this.flushAllEntries();
  }

  private decrypt(blob: string): string {
    if (blob.startsWith("plain:")) {
      return Buffer.from(blob.slice("plain:".length), "base64").toString("utf8");
    }
    if (!this.isEncryptionAvailable()) {
      return "";
    }
    try {
      if (this.cipher) {
        return this.cipher.decrypt(blob);
      }
      const buf = Buffer.from(blob, "base64");
      return safeStorage.decryptString(buf);
    } catch {
      return "";
    }
  }

  listMcpConnections(): StoredMcpConnection[] {
    return this.withDatabase((db) => {
      const rows = db.primary.all<{
        id: string;
        name: string;
        endpoint: string;
        auth_type: string;
        credentials_ciphertext: string;
        updated_at: number;
      }>(
        `SELECT id,name,endpoint,auth_type,credentials_ciphertext,updated_at
         FROM mcp_connections WHERE owner_id=? ORDER BY updated_at DESC`,
        this.ownerId,
      );
      const result: StoredMcpConnection[] = [];
      for (const row of rows) {
        if (row.auth_type !== "none" && row.auth_type !== "bearer" && row.auth_type !== "oauth") continue;
        const plain = this.decrypt(row.credentials_ciphertext);
        try {
          const value = JSON.parse(plain) as { ownerId?: string; connectionId?: string; secret?: string };
          if (
            value.ownerId !== this.ownerId ||
            value.connectionId !== row.id ||
            typeof value.secret !== "string"
          ) continue;
          result.push({
            id: row.id,
            name: row.name,
            endpoint: row.endpoint,
            authType: row.auth_type,
            secret: value.secret,
            updatedAt: Number(row.updated_at) || 0,
          });
        } catch {
          // Corrupt or undecryptable connector secrets are omitted and must be reconnected.
        }
      }
      return result;
    });
  }

  saveMcpConnection(connection: StoredMcpConnection): void {
    if (!this.isEncryptionAvailable()) {
      throw new Error("OS encryption is unavailable. Browzzer cannot store MCP credentials securely.");
    }
    const timestamp = Date.now();
    const ciphertext = this.encrypt(JSON.stringify({
      ownerId: this.ownerId,
      connectionId: connection.id,
      secret: connection.secret,
    }));
    this.withDatabase((db) => {
      db.primary.run(
        `INSERT INTO mcp_connections(id,owner_id,name,endpoint,auth_type,credentials_ciphertext,updated_at)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name,endpoint=excluded.endpoint,
           auth_type=excluded.auth_type,credentials_ciphertext=excluded.credentials_ciphertext,
           updated_at=excluded.updated_at
         WHERE mcp_connections.owner_id=excluded.owner_id`,
        connection.id,
        this.ownerId,
        connection.name,
        connection.endpoint,
        connection.authType,
        ciphertext,
        timestamp,
      );
    });
  }

  deleteMcpConnection(id: string): boolean {
    return this.withDatabase((db) => {
      const result = db.primary.run(
        "DELETE FROM mcp_connections WHERE owner_id=? AND id=?",
        this.ownerId,
        id,
      );
      return result.changes > 0;
    });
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
      this.flushAllEntries();
      return true;
    }
    const parsed = parseTotpInput(trimmed);
    if (!parsed) return false;
    found.encryptedTotp = this.encrypt(parsed);
    found.updatedAt = Date.now();
    this.flushAllEntries();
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
      this.flushAllEntries();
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
      this.flushAllEntries();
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
    this.flushAllEntries();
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
    this.flushAllEntries();
    return true;
  }

  clearWorkspace(workspaceId: string): void {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.workspaceId !== workspaceId);
    if (this.entries.length !== before) {
      this.flushAllEntries();
    }
  }
}
