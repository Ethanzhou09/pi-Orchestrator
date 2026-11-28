import type { Usage } from "@earendil-works/pi-ai";
import { clipOneLine } from "./format.ts";

export const MAX_TRANSIENT_RETRIES = 2;
export const RETRY_DELAYS_MS = [1500, 4000];

export function isTransientStreamError(message: string): boolean {
  if (!message) return false;
  if (/\b(400|401|403|404)\b|invalid.?api.?key|unauthorized|authentication|forbidden|context.?length|too many tokens/i.test(message)) {
    return false;
  }
  return /\b(429|500|502|503|504|529)\b|rate.?limit|too many requests|overloaded|temporarily unavailable|service unavailable|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|network error/i.test(message);
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function retryDelayMs(attempt: number): number {
  const override = Number(process.env.PI_ORCHESTRATOR_RETRY_MS);
  if (Number.isFinite(override) && override >= 0) return override;
  return RETRY_DELAYS_MS[attempt - 1] ?? 4000;
}

export type RetryAttemptInfo = { attempt: number; maxAttempts: number; reason: string };

/** Invoke a model request and retry transient stream errors or thrown exceptions with backoff. */
export async function callModelWithRetry<TResponse extends { stopReason: string; errorMessage?: string; usage: Usage }>(params: {
  signal: AbortSignal;
  maxRetries?: number;
  delayMs?: (attempt: number) => number;
  invoke: () => Promise<TResponse>;
  isOverflow: (response: TResponse) => boolean;
  onCall: () => void;
  onUsage: (usage: Usage) => void;
  onRetry: (info: RetryAttemptInfo) => void;
  onRetryDone: () => void;
}): Promise<TResponse> {
  const maxRetries = params.maxRetries ?? MAX_TRANSIENT_RETRIES;
  const delayMs = params.delayMs ?? retryDelayMs;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    params.signal.throwIfAborted();
    params.onCall();
    let retryReason: string | undefined;
    try {
      const response = await params.invoke();
      params.onUsage(response.usage);
      params.signal.throwIfAborted();
      if (
        response.stopReason === "error" &&
        !params.isOverflow(response) &&
        isTransientStreamError(response.errorMessage || "") &&
        attempt < maxRetries
      ) {
        retryReason = response.errorMessage || "transient error";
      } else {
        return response;
      }
    } catch (err) {
      params.signal.throwIfAborted();
      const msg = err instanceof Error ? err.message : String(err);
      if (!isTransientStreamError(msg) || attempt >= maxRetries) throw err;
      retryReason = msg;
    }

    const nextAttempt = attempt + 1;
    params.onRetry({ attempt: nextAttempt, maxAttempts: maxRetries, reason: clipOneLine(retryReason, 80) });
    await sleep(delayMs(nextAttempt), params.signal);
    params.onRetryDone();
  }

  throw new Error("Unreachable retry loop exit");
}
