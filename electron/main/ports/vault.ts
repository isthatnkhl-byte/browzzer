import type { PendingVaultSavePrompt, VaultEntryView } from "../../../shared/types";

export interface VaultLoginDetails {
  workspaceId: string;
  origin: string;
  username: string;
  password: string;
}

export interface VaultUseToken {
  id: string;
  entryId: string;
  origin: string;
  purpose: "login_autofill" | "totp_autofill" | "payment_fill";
  expiresAt: number;
  consumedAt?: number;
}

export interface VaultPort {
  isEncryptionAvailable(): boolean;
  listEntries(workspaceId?: string): VaultEntryView[];
  upsertEntry(
    workspaceId: string,
    origin: string,
    username: string,
    password: string,
  ): VaultEntryView;
  getCredentials(entryId: string): VaultLoginDetails | null;
  deleteEntry(entryId: string): boolean;
  clearWorkspace(workspaceId: string): void;
  setTotpSecret(entryId: string, rawSecretOrUri: string): boolean;
  getTotpCode(entryId: string): { code: string; remainingSec: number } | null;
  createSavePrompt?(input: Omit<PendingVaultSavePrompt, "id">): PendingVaultSavePrompt;
}
