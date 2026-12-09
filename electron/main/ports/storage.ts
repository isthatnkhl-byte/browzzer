import type {
  BookmarkRecord,
  BrowserSettings,
  DatabaseHealthSummary,
  DownloadRecord,
  HistoryRecord,
  PersistedTabGroupRecord,
  PersistedTabRecord,
  StorageMigrationStatus,
  Workspace,
} from "../../../shared/types";

export type SqlBindValue = null | number | bigint | string | Uint8Array;

export type SqlRow = object;

export type TransactionMode = "deferred" | "immediate" | "exclusive";

export interface TransactionOptions {
  mode?: TransactionMode;
  signal?: AbortSignal;
}

export interface SqlRunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface DatabaseClientPort {
  exec(sql: string): void;
  run(sql: string, ...params: SqlBindValue[]): SqlRunResult;
  get<T extends SqlRow = SqlRow>(sql: string, ...params: SqlBindValue[]): T | undefined;
  all<T extends SqlRow = SqlRow>(sql: string, ...params: SqlBindValue[]): T[];
  isClosed(): boolean;
}

export interface MigrationRecord {
  version: number;
  name: string;
  checksum: string;
  appliedAt: string;
}

export interface MigrationReport {
  previousVersion: number;
  currentVersion: number;
  applied: MigrationRecord[];
  cleanedOrphanedActivityChecks: number;
}

export interface DatabaseStats extends DatabaseHealthSummary {
  busyTimeoutMs: number;
  foreignKeysEnabled: boolean;
  primaryTransactions: number;
  controlTransactions: number;
  rolledBackTransactions: number;
}

export interface BrowzzerDatabasePort {
  readonly dbPath: string;
  readonly primary: DatabaseClientPort;
  readonly control: DatabaseClientPort;
  readonly schemaVersion: number;
  migrate(): MigrationReport;
  transaction<T>(
    fn: (tx: DatabaseClientPort) => T | Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>;
  transactionSync<T>(fn: (tx: DatabaseClientPort) => T, mode?: TransactionMode): T;
  cancellationTransaction<T>(
    fn: (tx: DatabaseClientPort) => T | Promise<T>,
    options?: Omit<TransactionOptions, "mode">,
  ): Promise<T>;
  savepoint<T>(
    client: DatabaseClientPort,
    name: string,
    fn: () => T | Promise<T>,
  ): Promise<T>;
  savepointSync<T>(client: DatabaseClientPort, name: string, fn: () => T): T;
  checkpointWal(mode?: "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE"): void;
  integrityCheck(): { ok: boolean; messages: string[] };
  listTables(): string[];
  stats(): DatabaseStats;
  isClosed(): boolean;
  close(): void;
}

export interface AppStorePort {
  getSettings(workspaceId?: string): BrowserSettings;
  updateSettings(patch: Partial<BrowserSettings>, workspaceId?: string): BrowserSettings;
  getWorkspaces(): { activeWorkspaceId: string; workspaces: Workspace[] };
  getBookmarks(workspaceId?: string): BookmarkRecord[];
  getHistory(workspaceId?: string): HistoryRecord[];
  getDownloads(): DownloadRecord[];
  setPersistedTabs(
    tabs: PersistedTabRecord[],
    activeTabIndexByWorkspace: Record<string, number>,
    tabGroups?: PersistedTabGroupRecord[],
  ): void;
  getBlockedTotal(): number;
  incrementBlockedTotal(delta: number): void;
  flushSync(): void;
  close?(): void;
  isSqlBacked?(): boolean;
  getMigrationStatus?(): StorageMigrationStatus;
}
