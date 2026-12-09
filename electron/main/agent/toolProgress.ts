import { InvalidToolCallsError, ToolFailureError } from "../ports";

export const INVALID_TOOL_CALL_RE =
  /^(?:Validation failed for tool |Invalid (?:arguments for tool |[\w ]+ (?:input[.:]|arguments(?: at|[.:])))|Tool \S+ not found|Unknown tool: )/;

export const REPEATED_TOOL_FAILURE_RE =
  /^(?:This source (?:failed during this check|check has reached its read limit)|Browzzer could not confirm it was still on the page and control it checked|(?:This connected|The selected) account changed\.|The trust check couldn|The action review model is unavailable|Browzzer could not write an accurate confirmation|The workspace command did not run)/;

export interface ToolBatchOutcome {
  name: string;
  error?: string;
}

export interface ToolProgressTracker {
  rejected(name: string): boolean;
  failureCount(name: string): number;
  stopped(results?: ToolBatchOutcome[]): boolean;
  failure(redact?: (text: string) => string): Error | undefined;
  reset(): void;
}

/**
 * Tracks repeated invalid or failing calls strictly per `toolName`.
 * Any successful execution clears that tool's counter; reaching `threshold` (5)
 * consecutive matching failures trips the circuit breaker.
 */
export function createToolProgress(threshold = 5): ToolProgressTracker {
  const failures = new Map<string, { count: number; error: string }>();

  const findTripped = (): [string, { count: number; error: string }] | undefined =>
    [...failures.entries()].find(([, entry]) => entry.count >= threshold);

  return {
    rejected(name: string): boolean {
      const entry = failures.get(name);
      return Boolean(entry && INVALID_TOOL_CALL_RE.test(entry.error));
    },

    failureCount(name: string): number {
      return failures.get(name)?.count ?? 0;
    },

    stopped(results: ToolBatchOutcome[] = []): boolean {
      for (const result of results) {
        if (result.error === undefined) {
          failures.delete(result.name);
        } else if (
          INVALID_TOOL_CALL_RE.test(result.error) ||
          REPEATED_TOOL_FAILURE_RE.test(result.error)
        ) {
          failures.set(result.name, {
            count: (failures.get(result.name)?.count ?? 0) + 1,
            error: result.error,
          });
        }
      }
      return findTripped() !== undefined;
    },

    failure(redact: (text: string) => string = (t) => t): Error | undefined {
      const stop = findTripped();
      if (!stop) return undefined;
      const [name, { error }] = stop;
      const message = redact(
        `The ${name} tool failed five times without a successful call. Last failure: ${error}`,
      );
      return INVALID_TOOL_CALL_RE.test(error)
        ? new InvalidToolCallsError(message)
        : new ToolFailureError(message);
    },

    reset(): void {
      failures.clear();
    },
  };
}

const CARD_CHROME_KEYS = new Set(["version", "type", "sources", "tone", "id"]);

function isScalar(v: unknown): v is string | number | boolean {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

/**
 * Recursively formats a generative UI card payload into clean readable plain-text
 * lines/bullets, skipping card metadata chrome and internal IDs.
 */
export function flattenCardText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value
      .map((entry) => {
        const line = flattenCardText(entry);
        if (!line) return "";
        return entry && typeof entry === "object" && !Array.isArray(entry)
          ? `- ${line.replace(/\n+/g, " | ")}`
          : line;
      })
      .filter(Boolean)
      .join("\n");
  }
  if (!value || typeof value !== "object") return "";
  const obj = value as Record<string, unknown>;
  const entries = Object.entries(obj).filter(
    ([key]) => !CARD_CHROME_KEYS.has(key) && !key.endsWith("Id"),
  );
  // Render key/value pairs neatly when keys represent labelled metrics (`label`, `value`)
  if (isScalar(obj.label) && isScalar(obj.value)) {
    const base = `${String(obj.label).trim()}: ${String(obj.value).trim()}`;
    return isScalar(obj.sub) ? `${base} (${String(obj.sub).trim()})` : base;
  }
  return entries
    .map(([, entry]) => flattenCardText(entry))
    .filter(Boolean)
    .join("\n");
}

/**
 * Strips an invalid `presentation` card object after a repeated schema failure
 * and appends its formatted readable fields to `params.text` as plain text.
 */
export function withoutCard(
  error: { path: string; kind?: string },
  params: unknown,
): Record<string, unknown> | undefined {
  if (
    error.path !== "/presentation" &&
    error.kind !== "BrowzzerPresentation"
  ) {
    return undefined;
  }
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return undefined;
  }
  const { presentation, ...rest } = params as Record<string, unknown>;
  if (typeof rest.text !== "string" || !rest.text.trim()) {
    return undefined;
  }
  if (!presentation || typeof presentation !== "object" || Array.isArray(presentation)) {
    return undefined;
  }
  const normalized =
    (presentation as { type?: unknown }).type === "draft"
      ? { ...presentation, status: undefined }
      : presentation;
  const content = flattenCardText(normalized);
  return content ? { ...rest, text: `${rest.text.trim()}\n\n${content}` } : rest;
}
