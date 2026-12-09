import { AsyncLocalStorage } from "node:async_hooks";

export type FailureLogSink = (
  event: string,
  error: unknown,
  context?: Record<string, unknown>,
) => void;

export interface FailureLogPort {
  record(tag: string, error: unknown, context?: Record<string, unknown>): void;
  close?(): Promise<void> | void;
}

export interface RedactorPort {
  registerSecret(secret: string): void;
  redactText(text: string): string;
  redactUrl(url: string): string;
}

const failureStore = new AsyncLocalStorage<FailureLogSink>();

/**
 * Binds a structured failure sink across asynchronous call chains.
 */
export function withFailureLog<T>(sink: FailureLogSink, run: () => T): T {
  return failureStore.run(sink, run);
}

function boundedField(value: unknown): string | undefined {
  return typeof value === "string" || typeof value === "number"
    ? String(value).slice(0, 64)
    : undefined;
}

function validHttpStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}

export function logFailure(
  event: string,
  error: unknown,
  context?: Record<string, unknown>,
): void {
  try {
    void Promise.resolve(failureStore.getStore()?.(event, error, context)).catch(() => {});
  } catch {
    // Sink failures must never crash callers
  }
  const { name, code, statusCode, status } = (error ?? {}) as Record<string, unknown>;
  console.error(
    JSON.stringify({
      event,
      name: boundedField(name),
      code: boundedField(code),
      statusCode: boundedField(statusCode),
      status: validHttpStatus(status),
    }),
  );
}

const repeats = new Map<string, { at: number; count: number }>();
const REPEAT_WINDOW_MS = 600_000;
const REPEAT_CACHE_LIMIT = 200;

/**
 * Rate-limits noisy repeating background failures to once per 10 minutes per `(event, key)` pair.
 */
export function logRepeatedFailure(
  event: string,
  key: string,
  error: unknown,
  context?: Record<string, unknown>,
): void {
  const id = `${event}:${key}`.slice(0, 300);
  const seen = repeats.get(id);
  if (seen && Date.now() - seen.at < REPEAT_WINDOW_MS) {
    seen.count += 1;
    return;
  }
  repeats.delete(id);
  repeats.set(id, { at: Date.now(), count: 0 });
  if (repeats.size > REPEAT_CACHE_LIMIT) {
    const oldest = repeats.keys().next().value;
    if (oldest !== undefined) repeats.delete(oldest);
  }
  logFailure(event, error, { ...context, count: (seen?.count ?? 0) + 1 });
}

export function clearRepeatedFailureCache(): void {
  repeats.clear();
}
