import type { AiProviderKind } from "../../../shared/types";

export type ModelMethod = "api_key" | "oauth" | "local" | "acp";
export type ModelEffort =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export type WorkKind =
  | "chat"
  | "task"
  | "schedule"
  | "memory"
  | "recall"
  | "trust"
  | "speech"
  | "proactive";

export type RequestPhase = "prepare" | "payload" | "request" | "response" | "stream";

export interface ModelRequestFacts {
  requestPhase: RequestPhase;
  status?: number;
  code?: string;
  retryable?: boolean;
  providerMessage?: string;
}

export interface ModelPricing {
  inputPerMillionUsd: number;
  cachedReadPerMillionUsd?: number;
  cacheWritePerMillionUsd?: number;
  cacheWrite1hPerMillionUsd?: number;
  outputPerMillionUsd: number;
}

export interface ProviderUsageEvent {
  id: string;
  provider: string;
  model: string;
  workKind?: WorkKind;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens?: number;
  costUsd: number | null;
  pricingSignature?: string;
  turnId?: string;
}

export interface UsageTelemetry {
  record(usage: ProviderUsageEvent): void;
  shutdown(): Promise<void>;
}

export function repriceUsd(
  pricing: ModelPricing,
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    cacheWrite1hTokens?: number;
  },
): number {
  const input = (usage.inputTokens / 1_000_000) * pricing.inputPerMillionUsd;
  const cached =
    ((usage.cacheReadTokens ?? 0) / 1_000_000) * (pricing.cachedReadPerMillionUsd ?? 0);
  const write5m =
    ((usage.cacheWriteTokens ?? 0) / 1_000_000) * (pricing.cacheWritePerMillionUsd ?? 0);
  const write1h =
    ((usage.cacheWrite1hTokens ?? 0) / 1_000_000) * (pricing.cacheWrite1hPerMillionUsd ?? 0);
  const output = (usage.outputTokens / 1_000_000) * pricing.outputPerMillionUsd;
  return input + cached + write5m + write1h + output;
}

export function canReuseWorkCost(
  previousSignature?: string,
  nextSignature?: string,
): boolean {
  return Boolean(previousSignature && nextSignature && previousSignature === nextSignature);
}

export type ModelCredential =
  | { type: "api_key"; key: string; workspaceId?: string; region?: string }
  | { type: "endpoint"; url: string; key?: string }
  | { type: "bedrock"; key: string; region: string }
  | { type: "cloudflare"; key: string; accountId: string; gatewayId?: string }
  | { type: "azure"; url: string; key: string; model: string; deployment: string }
  | {
      type: "oauth";
      access: string;
      refresh: string;
      expires: number;
      accountId: string;
      clientId: string;
      idToken: string;
      email?: string;
    };

export class ModelAuthError extends Error {
  readonly requiresReconnect: boolean;
  constructor(message: string, requiresReconnect = false, options?: ErrorOptions) {
    super(message, options);
    this.name = "ModelAuthError";
    this.requiresReconnect = requiresReconnect;
  }
}

export class ModelWorkspaceSelectionError extends ModelAuthError {
  readonly workspaces: Array<{ id: string; name: string }>;
  constructor(workspaces: Array<{ id: string; name: string }>) {
    super("Choose a model workspace to connect.");
    this.name = "ModelWorkspaceSelectionError";
    this.workspaces = workspaces;
  }
}

export interface ModelCatalogFailure {
  path: "/models" | "/v1/models";
  status?: number;
  detail: string;
}

export class ModelCatalogError extends Error {
  readonly failures: readonly ModelCatalogFailure[];
  constructor(failures: readonly ModelCatalogFailure[]) {
    super(
      failures
        .map(({ path, status, detail }) => {
          const http = status === undefined ? "" : ` (HTTP ${status})`;
          return `${path}: Model discovery failed${http}${detail ? `: ${detail}` : "."}`.slice(
            0,
            failures.length > 1 ? 950 : 2000,
          );
        })
        .join("\n"),
    );
    this.name = "ModelCatalogError";
    this.failures = failures;
  }
}

export interface ModelCompatQuirks {
  supportsDeveloperRole?: boolean;
  supportsStrictMode?: boolean;
  supportsExplicitPromptCacheMode?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
}

export interface ModelChoice {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  images: boolean;
  efforts: ModelEffort[];
  supportsCacheControl?: boolean;
  compat?: ModelCompatQuirks;
  pricing?: ModelPricing;
}

export interface ModelCooldownEntry {
  modelKey: string;
  failures: number;
  retryAt: number;
  reason?: string;
}

export interface ModelDefinition {
  choice: ModelChoice;
  spec: Record<string, unknown>;
}

export interface ModelAccess {
  connectionId?: string;
  provider: AiProviderKind | string;
  method: ModelMethod;
  definition: ModelDefinition;
  effort: ModelEffort;
  textModel?: { definition: ModelDefinition; effort: ModelEffort };
  read(): Promise<ModelCredential | undefined>;
  reserve?(
    maximumUsd: number | null | (() => number | null),
  ): Promise<(spentUsd: number | null) => Promise<void>>;
  prepareRequest?(
    modelId: string,
    automatic: boolean,
  ): Promise<(error?: string, status?: number) => Promise<void>>;
  requestFacts?(message: unknown): ModelRequestFacts | undefined;
  needsReconnect?(credential?: ModelCredential): Promise<void>;
}

export interface ModelToolCallDelta {
  index?: number;
  id?: string;
  name?: string;
  argumentsDelta?: string;
  input?: Record<string, unknown>;
  thoughtSignature?: string;
}

export interface ModelStreamUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite1hTokens?: number;
  totalTokens?: number;
}

export interface ModelStreamEvent {
  type: "start" | "text_delta" | "thinking_delta" | "tool_call" | "usage" | "done" | "error";
  textDelta?: string;
  thinkingDelta?: string;
  toolCall?: ModelToolCallDelta;
  usage?: ModelStreamUsage;
  stopReason?: string;
  rawGeminiParts?: unknown[];
  model?: string;
  provider?: string;
  error?: Error;
}

export interface ModelBackendPort {
  connectKey?(
    provider: string,
    credential: ModelCredential,
  ): Promise<{ credential: ModelCredential; models: ModelDefinition[] }>;
  catalog?(
    provider: string,
    method: ModelMethod,
    credential?: ModelCredential,
  ): Promise<ModelDefinition[]>;
  authorize?(input: { provider: string; redirectUri: string }): {
    url: string;
    state: string;
    secret: Record<string, unknown>;
  };
  exchange?(
    provider: string,
    secret: Record<string, unknown>,
    callback: URL,
  ): Promise<ModelCredential>;
  refresh?(credential: ModelCredential): Promise<ModelCredential>;
  prepareRequest?(modelId: string, automatic: boolean): Promise<void>;
  requestFacts?(message: unknown): ModelRequestFacts | undefined;
  estimateCost?(
    model: ModelDefinition,
    usage: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      cacheWrite1hTokens?: number;
    },
  ): number | null;
  streamTurn(
    access: ModelAccess,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): AsyncIterable<ModelStreamEvent>;
}
