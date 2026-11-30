import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { safeStorage } from "electron";
import type { VaultEntryView } from "../../../shared/types";

interface StoredVaultEntry {
  id: string;
  workspaceId: string;
  origin: string;
  username: string;
  encryptedPassword: string; // base64 of safeStorage buffer, or "plain:" + base64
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
      fs.writeFileSync(tmp, JSON.stringify(this.entries, null, 2), "utf8");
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
    return this.entries
      .filter((e) => !workspaceId || e.workspaceId === workspaceId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ id, workspaceId: wsId, origin, username, updatedAt }) => ({
        id,
        workspaceId: wsId,
        origin,
        username,
        updatedAt,
      }));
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

  findForOrigin(workspaceId: string, origin: string): Array<{ id: string; username: string; password: string }> {
    return this.entries
      .filter((e) => e.workspaceId === workspaceId && e.origin === origin)
      .map((e) => ({
        id: e.id,
        username: e.username,
        password: this.decrypt(e.encryptedPassword),
      }));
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
