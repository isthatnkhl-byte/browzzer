export const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;

export interface PrivateObject {
  bytes: Uint8Array;
  version: string;
}

export interface StoredArtifact {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  version: number;
  sha256: string;
  createdAt: string;
}

export class ObjectStoreConflict extends Error {
  constructor() {
    super("The private file changed. Reload its current state before continuing.");
    this.name = "ObjectStoreConflict";
  }
}

export interface PrivateObjectStore {
  read(key: string, maxBytes: number): Promise<PrivateObject | undefined>;
  write(
    key: string,
    bytes: Uint8Array,
    options: { expectedVersion: string | null },
  ): Promise<string>;
  remove(key: string, options?: { expectedVersion?: string }): Promise<void>;
}

export interface ArtifactStorePort {
  store(name: string, mimeType: string, bytes: Uint8Array): Promise<StoredArtifact>;
  read(id: string, version?: number): Promise<{ meta: StoredArtifact; bytes: Buffer } | null>;
  list(options?: { limit?: number; before?: string }): Promise<StoredArtifact[]>;
  delete(id: string): Promise<boolean>;
  close?(): Promise<void> | void;
}

const VALID_OBJECT_KEY =
  /^(?:artifacts\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|sessions\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})?\.jsonl|memory\/MEMORY\.md)$/;

export function objectKey(key: string): string {
  if (!VALID_OBJECT_KEY.test(key)) {
    throw new Error("The private file identifier is invalid.");
  }
  return key;
}

export function objectLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ARTIFACT_BYTES) {
    throw new Error("The private file size limit is invalid.");
  }
  return limit;
}

export function objectVersion(version: string): string {
  if (!/^[A-Za-z0-9"._=-]{1,200}$/.test(version)) {
    throw new Error("The private file version is invalid.");
  }
  return version;
}

export function objectFailure(): Error {
  return new Error("Private file storage is temporarily unavailable.");
}
