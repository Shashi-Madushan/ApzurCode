import { ProviderHttpError, type RateLimitConfig } from "./types.ts";

export class EmptyCompletionError extends Error {
  constructor(message = "Provider returned an empty completion") {
    super(message);
    this.name = "EmptyCompletionError";
  }
}

/** The stream stopped without a finish reason or [DONE]. */
export class IncompleteStreamError extends Error {
  constructor(message = "The reply ended before the provider finished it") {
    super(message);
    this.name = "IncompleteStreamError";
  }
}

export class RouteExhaustedError extends Error {
  readonly retryInMs?: number;
  readonly attempts: AttemptRecord[];
  constructor(message: string, attempts: AttemptRecord[], retryInMs?: number) {
    super(message);
    this.name = "RouteExhaustedError";
    this.attempts = attempts;
    this.retryInMs = retryInMs;
  }
}

export interface AttemptRecord {
  target: string;
  outcome: "ok" | "skipped" | "failed";
  reason?: string;
  startMs: number;
  durationMs: number;
}

export type ErrorKind =
  | "overflow"
  | "minute"
  | "daily"
  | "rate"
  | "auth"
  | "credit"
  | "tier"
  | "too_large"
  | "schema"
  | "client"
  | "transient"
  | "empty"
  | "abort";

export interface ClassifiedError {
  kind: ErrorKind;
  retryAfterMs?: number;
  limit?: { kind: keyof RateLimitConfig; value: number; requested?: number };
  message: string;
}

export function parseProviderLimit(text: string): ClassifiedError["limit"] | undefined {
  const kind = text.match(/\b(TPM|TPD|RPM|RPD)\b/i)?.[1];
  const limit = text.match(/limit[:\s]+(\d[\d,]*)/i)?.[1];
  if (!kind || !limit) return undefined;
  const value = Number(limit.replace(/,/g, ""));
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const requested = text.match(/requested[:\s]+(\d[\d,]*)/i)?.[1];
  return {
    kind: kind.toLowerCase() as keyof RateLimitConfig,
    value,
    requested: requested ? Number(requested.replace(/,/g, "")) : undefined,
  };
}

const DAILY = /per[ _-]?day|\bdaily\b|\bRPD\b|\bTPD\b|requests per day|tokens per day|PerDay/i;
const MINUTE = /per[ _-]?minute|\bRPM\b|\bTPM\b|PerMinute|requests per minute|tokens per minute/i;
const SCHEMA = /tool|function|schema|parameters|unsupported (keyword|property)|invalid.*(type|enum)|additionalProperties/i;
const MODEL_GONE = /model.*(not found|does not exist|not available|no access|not supported)|not found.*model|no endpoints found/i;

export function classifyError(err: unknown): ClassifiedError {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof DOMException && err.name === "AbortError") return { kind: "abort", message };
  if (err instanceof EmptyCompletionError) return { kind: "empty", message };
  if (!(err instanceof ProviderHttpError)) {
    if (err instanceof Error && err.name === "AbortError") return { kind: "abort", message };
    return { kind: "transient", message };
  }

  const body = err.body ?? "";
  const retryAfterMs = err.retryAfterMs;
  const limit = parseProviderLimit(body);
  if (err.isContextOverflow) return { kind: "overflow", message, limit };

  switch (err.status) {
    case 401:
      return { kind: "auth", message };
    case 402:
      return { kind: "credit", message };
    case 403:
      if (MODEL_GONE.test(body) || /tier|plan|access to (this )?model/i.test(body)) return { kind: "tier", message };
      if (/credit|billing|quota/i.test(body)) return { kind: "credit", message };
      return { kind: "auth", message };
    case 404:
      return { kind: "tier", message };
    case 413:
      return { kind: "too_large", message, limit };
    case 429: {
      if (limit?.kind === "tpm" && limit.requested !== undefined && limit.requested > limit.value) {
        return { kind: "too_large", message, limit };
      }
      if (DAILY.test(body) || (retryAfterMs !== undefined && retryAfterMs > 10 * 60_000)) {
        return { kind: "daily", retryAfterMs, limit, message };
      }
      if (MINUTE.test(body) || retryAfterMs !== undefined) return { kind: "minute", retryAfterMs, limit, message };
      return { kind: "rate", retryAfterMs, limit, message };
    }
    case 400:
      if (MODEL_GONE.test(body)) return { kind: "tier", message };
      return { kind: SCHEMA.test(body) ? "schema" : "client", message };
    case 408:
    case 425:
      return { kind: "transient", message };
    default:
      return err.status >= 500 ? { kind: "transient", retryAfterMs, message } : { kind: "client", message };
  }
}
