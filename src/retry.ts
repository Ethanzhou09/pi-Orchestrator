import type { Usage } from "@earendil-works/pi-ai";
import type { RetryInfo } from "./workflow-state.ts";
import { diagnosticText } from "./diagnostics.ts";

export const MAX_TRANSIENT_RETRIES = 2;
export const RETRY_DELAYS_MS = [1500, 4000];

export function isTransientStreamError(message: string, status?: number): boolean {
  if (/invalid.?api.?key|unauthorized|authentication|forbidden|insufficient[_ ]quota|billing[_ ]hard[_ ]limit|credit balance|context.?length|too many tokens/i.test(message)) {
    return false;
  }
  if (status !== undefined && status >= 400) return status === 408 || status === 429 || status >= 500;
  if (/\b(400|401|403|404)\b/.test(message)) return false;
  return /\b(408|429|500|502|503|504|529)\b|rate.?limit|too many requests|overloaded|temporarily unavailable|service unavailable|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|network error/i.test(message);
}

export async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  // Node coerces a larger timeout to 1ms. An unlimited Retry-After may span several timers.
  const maxTimer = 2_147_483_647;
  while (ms > maxTimer) {
    await sleep(maxTimer, signal);
    ms -= maxTimer;
  }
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

export function retryDelayFromHeaders(headers: Record<string, string>): number | undefined {
  const h = new Headers(headers);
  const ms = h.get("retry-after-ms")?.trim();
  if (ms && Number.isFinite(Number(ms)) && Number(ms) >= 0) return Number(ms);
  const after = h.get("retry-after")?.trim();
  if (!after) return;
  const seconds = Number(after);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(after) - Date.now();
  if (Number.isFinite(delay)) return Math.max(0, delay);
}

export function retryDelayMs(attempt: number): number {
  const override = Number(process.env.PI_ORCHESTRATOR_RETRY_MS);
  if (Number.isFinite(override) && override >= 0) return override;
  return RETRY_DELAYS_MS[attempt - 1] ?? 4000;
}

export type RetryAttemptInfo = RetryInfo;

/** Invoke a model request and retry transient stream errors or thrown exceptions with backoff. */
export async function callModelWithRetry<TResponse extends { stopReason: string; errorMessage?: string; usage: Usage }>(params: {
  signal: AbortSignal;
  maxRetries?: number;
  delayMs?: (attempt: number) => number;
  invoke: () => Promise<TResponse>;
  isTransient?: (message: string, response?: TResponse) => boolean;
  isOverflow: (response: TResponse) => boolean;
  onCall: () => void;
  onUsage: (usage: Usage) => void;
  onRetry: (info: RetryAttemptInfo) => void;
  onRetryDone: () => void;
}): Promise<TResponse> {
  const maxRetries = params.maxRetries ?? MAX_TRANSIENT_RETRIES;
  const delayMs = params.delayMs ?? retryDelayMs;
  const isTransient = params.isTransient ?? ((text: string) => isTransientStreamError(text));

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
        isTransient(response.errorMessage || "", response) &&
        attempt < maxRetries
      ) {
        retryReason = response.errorMessage || "transient error";
      } else {
        return response;
      }
    } catch (err) {
      params.signal.throwIfAborted();
      const msg = err instanceof Error ? err.message : String(err);
      if (!isTransient(msg) || attempt >= maxRetries) throw err;
      retryReason = msg;
    }

    const nextAttempt = attempt + 1;
    const delay = delayMs(nextAttempt);
    params.onRetry({ retryAt: Date.now() + delay, attempt: nextAttempt, maxAttempts: maxRetries, reason: diagnosticText(retryReason, 80) });
    await sleep(delay, params.signal);
    params.onRetryDone();
  }

  throw new Error("Unreachable retry loop exit");
}
