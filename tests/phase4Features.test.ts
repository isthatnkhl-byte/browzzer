import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  auditVaultPasswords,
  decryptVaultBackup,
  encryptVaultBackup,
  generateTotpCode,
  parseTotpInput,
} from "../electron/main/storage/vaultSecurity";
import { VaultStore, type VaultCipherAdapter } from "../electron/main/storage/vaultStore";

function createTestVaultCipher(): VaultCipherAdapter {
  const key = crypto.randomBytes(32);
  return {
    isAvailable: () => true,
    encrypt(plain: string): string {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, enc]).toString("base64");
    },
    decrypt(blob: string): string {
      const raw = Buffer.from(blob, "base64");
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const body = raw.subarray(28);
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    },
  };
}
import {
  extractDeepLinkTargetFromArgv,
  normalizeNeverSleepHost,
} from "../electron/main/browser/osIntegration";

describe("Phase 4: 2FA TOTP, Vault Health, Encrypted Backup & OS Deep-Linking", () => {
  it("parses otpauth URIs / Base32 secrets and computes RFC 6238 6-digit TOTP codes", () => {
    // RFC 6238 test vector for ASCII "12345678901234567890" -> Base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
    const secret = parseTotpInput(
      "otpauth://totp/GitHub:alice@example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=GitHub",
    );
    expect(secret).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(parseTotpInput("invalid!@#")).toBeNull();

    const rfcVectorAt59s = generateTotpCode(secret!, 59_000, 30, 8);
    expect(rfcVectorAt59s?.code).toBe("94287082");

    const standard6 = generateTotpCode("JBSWY3DPEHPK3PXP", 1_700_000_000_000);
    expect(standard6?.code).toMatch(/^\d{6}$/);
    expect(standard6?.remainingSec).toBeGreaterThanOrEqual(1);
    expect(standard6?.remainingSec).toBeLessThanOrEqual(30);
  });

  it("audits weak, reused, old, and strong vault passwords cleanly", () => {
    const now = Date.now();
    const audit = auditVaultPasswords(
      [
        { id: "weak1", password: "password", updatedAt: now },
        { id: "reusedA", password: "Unique#Pass991", updatedAt: now },
        { id: "reusedB", password: "Unique#Pass991", updatedAt: now },
        { id: "old1", password: "VeryStrong!Pass42", updatedAt: now - 200 * 24 * 60 * 60 * 1000 },
        { id: "good1", password: "Crisp!Galaxy#9204", updatedAt: now },
      ],
      now,
    );

    expect(audit.get("weak1")?.status).toBe("weak");
    expect(audit.get("reusedA")?.status).toBe("reused");
    expect(audit.get("reusedB")?.status).toBe("reused");
    expect(audit.get("old1")?.status).toBe("old");
    expect(audit.get("good1")?.status).toBe("strong");
  });

  it("encrypts and decrypts vault backups with passphrase and preserves TOTP secrets in VaultStore", () => {
    const encrypted = encryptVaultBackup(JSON.stringify({ hello: "world" }), "hunter-vault-pass");
    expect(decryptVaultBackup(encrypted, "hunter-vault-pass")).toBe(JSON.stringify({ hello: "world" }));
    expect(() => decryptVaultBackup(encrypted, "wrong-pass")).toThrow();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-v4-"));
    try {
      const failClosedStore = new VaultStore(tmpDir);
      if (!failClosedStore.isEncryptionAvailable()) {
        expect(() =>
          failClosedStore.upsertEntry("ws-default", "https://github.com", "alice", "secret"),
        ).toThrow(/OS encryption is unavailable/i);
      }

      const cipher = createTestVaultCipher();
      const storeA = new VaultStore(tmpDir, { cipher });
      const entry = storeA.upsertEntry("ws-default", "https://github.com", "alice", "S3cur3!Github#2026");
      expect(storeA.setTotpSecret(entry.id, "JBSWY3DPEHPK3PXP")).toBe(true);
      const list = storeA.listEntries("ws-default");
      expect(list[0].hasTotp).toBe(true);
      expect(list[0].totpCode).toMatch(/^\d{6}$/);
      expect(list[0].health).toBe("strong");

      const backup = storeA.exportEncryptedBackup("top-secret-phrase", "ws-default");

      const tmpDirB = fs.mkdtempSync(path.join(os.tmpdir(), "browzzer-v4b-"));
      try {
        const storeB = new VaultStore(tmpDirB, { cipher });
        const restored = storeB.importEncryptedBackup(backup, "top-secret-phrase", "ws-default");
        expect(restored.added).toBe(1);
        const entriesB = storeB.findForOrigin("ws-default", "https://github.com");
        expect(entriesB[0].password).toBe("S3cur3!Github#2026");
        expect(entriesB[0].totpCode).toMatch(/^\d{6}$/);
      } finally {
        fs.rmSync(tmpDirB, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("extracts deep-link HTTP/HTTPS URLs and local .pdf / .html paths from argv & normalizes Never-Sleep hosts", () => {
    expect(extractDeepLinkTargetFromArgv(["Browzzer.exe", "--flag", "https://discord.com/channels/@me"])).toBe(
      "https://discord.com/channels/@me",
    );
    const localPdf = extractDeepLinkTargetFromArgv(["Browzzer.exe", "C:\\Docs\\manual.pdf"]);
    expect(localPdf).toMatch(/^browzzer:\/\/tools\?file=.*manual\.pdf$/i);
    const localHtml = extractDeepLinkTargetFromArgv(["Browzzer.exe", "C:\\Docs\\index.html"]);
    expect(localHtml).toMatch(/^file:\/\/\/.*index\.html$/i);
    expect(extractDeepLinkTargetFromArgv(["Browzzer.exe", "--allow-file-access-from-files"])).toBeNull();

    expect(normalizeNeverSleepHost("https://Discord.com/app")).toBe("discord.com");
    expect(normalizeNeverSleepHost("localhost:5173")).toBe("localhost");
    expect(normalizeNeverSleepHost("")).toBeNull();
  });
});
