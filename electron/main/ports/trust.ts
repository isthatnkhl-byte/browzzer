export type TrustReason = "background" | "schedule" | "unrequested" | "rule";

export type TrustBasisSummary =
  | { kind: "read" }
  | { kind: "message"; messageId: string; quote: string }
  | { kind: "schedule" | "standing" | "rule"; quote: string; messageId?: string }
  | { kind: "scheduleApproval"; approvalId: string }
  | { kind: "approved" };

export interface TrustWords {
  timeZone: string;
  userMessages?: Array<{
    id?: string;
    at: string;
    text: string;
    canAuthorize?: boolean;
    replyTo?: string;
  }>;
  assistantMessageBeforeLatestUserMessage?: string;
  scheduledInstructions?: ReadonlyArray<unknown>;
  scheduledApproval?: unknown;
  scheduledFor?: string;
  standingInstruction?: string;
  userRules?: string;
}

export interface TrustDecision {
  run: boolean;
  confirm?: boolean;
  reason?: TrustReason;
  rule?: boolean;
  because?: string;
  source?: string;
  basis?: TrustBasisSummary;
  chatRevision?: string;
  decision?: unknown;
}

export interface DecisionQuestion {
  name: string;
  format?: "predicate";
  instructions?: string;
  minProbability?: number;
  uncertainValue?: string | boolean;
  choices: Array<{ value: string | boolean; description: string }>;
}

export type ModelReview = (
  instructions: string,
  input: object,
  signal?: AbortSignal,
  question?: DecisionQuestion,
  responseSchema?: Record<string, unknown>,
) => Promise<unknown>;

export interface DecisionRequest {
  instructions: string;
  input: object;
  question: DecisionQuestion;
  additionalQuestions?: DecisionQuestion[];
  includeModel?: boolean;
}

export interface DecisionSelection {
  provider: string;
  model: string;
}

export interface DecisionModelPort {
  configured?: boolean;
  select?(signal?: AbortSignal): Promise<DecisionModelPort | undefined>;
  check(
    request: DecisionRequest & { forModel?: (selection: DecisionSelection) => DecisionRequest },
    signal?: AbortSignal,
  ): Promise<unknown>;
}

export interface TrustGatePort {
  check(
    turnId: string,
    action: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<TrustDecision>;
  readOnly?(
    action: string,
    args: Record<string, unknown>,
    schema?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<boolean>;
}
