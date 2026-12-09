import type { ObservationBatch, ObservationQuery } from "./proactivity";

export class ScheduledAppReadError extends Error {}

export class IntegrationInboxCursorExpired extends Error {}

export class IntegrationInboxTransientError extends Error {
  readonly retryAfterMs: number;
  readonly status?: number;
  readonly code?: string;

  constructor(status?: number, code?: string) {
    super(
      `The inbox check temporarily failed${status ? ` (HTTP ${status})` : ""}${code ? `: ${code}` : ""}.`,
    );
    this.name = "IntegrationInboxTransientError";
    this.status = status;
    this.code = code;
    this.retryAfterMs = code === "public_budget_exceeded" ? 300_000 : 60_000;
  }
}

export class IntegrationPermissionError extends Error {}

export interface SentEmail {
  from: string;
  to: string[];
  automated: boolean;
  text: string;
}

export interface InboxSnippet {
  subject: string;
  snippet: string;
}

export interface InboxThread {
  subject: string;
  from: string;
  received: string;
  messages: number;
  waitingOnYou: boolean;
  flagged: boolean;
  automated: boolean;
  text: string;
}

export interface ActivityReader {
  read(
    accountId: string,
    input: Omit<ObservationQuery, "revision">,
    signal: AbortSignal,
  ): Promise<ObservationBatch>;
  changeToken?(accountId: string, signal: AbortSignal): Promise<string>;
  identity?(accountId: string, email: string | null): string;
}

export interface McpIntegrationPort {
  listConnectedServers(): Promise<Array<{ slug: string; name: string; status: string }>>;
  callTool(
    serverSlug: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown>;
  activity?: Readonly<Record<string, ActivityReader>>;
  close(): Promise<void>;
}
