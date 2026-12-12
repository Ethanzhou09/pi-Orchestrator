import { isContextOverflow, type Api, type AssistantMessage, type Context, type Model, type ModelThinkingLevel, type ProviderResponse } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { waitForReadOnly } from "./deadline.ts";
import { modelFailure } from "./diagnostics.ts";
import { modelName, type Role } from "./profile.ts";
import { callModelWithRetry, isTransientStreamError, retryDelayFromHeaders, retryDelayMs } from "./retry.ts";
import { DEFAULT_MAX_RETRY_DELAY_MS, type HostStreamOptions } from "./transport.ts";
import {
  summarizeDiagnostics, sumUsage, type LiveActivity, type CallMetric, type ModelPhase,
  type RetryInfo, type Stage, type Totals,
} from "./workflow-state.ts";

// Some providers leave either the event iterator or result() pending after abort.
// Use one listener for the entire request, never one promise per streamed token.
async function waitForResponse(
  stream: ReturnType<ExtensionToolContext["modelRegistry"]["streamSimple"]>,
  signal: AbortSignal,
  onPhase: (phase: ModelPhase) => void,
) {
  return waitForReadOnly(signal, async () => {
    if (Symbol.asyncIterator in stream) {
      for await (const event of stream) {
        signal.throwIfAborted();
        if (event.type === "start" || event.type === "error" || event.type === "done") continue;
        onPhase(event.type.startsWith("thinking_") ? "thinking" : "generating");
      }
    }
    signal.throwIfAborted();
    return stream.result();
  });
}

/** One logical stage request, including transport, visible retry waits, and per-attempt telemetry. */
export async function requestStageModel(params: {
  registry: Pick<ExtensionToolContext["modelRegistry"], "streamSimple">;
  model: Model<Api>;
  role: Role;
  stage: Stage;
  thinking: ModelThinkingLevel;
  sessionId: string;
  context: Context;
  maxTokens: number;
  window: number;
  signal: AbortSignal;
  hostOptions?: HostStreamOptions;
  totals: Totals;
  record: (metric: Omit<CallMetric, "callIndex">) => void;
  publish: (activity: LiveActivity) => void;
  onRetry: (retry: RetryInfo) => void;
}) {
  const { model, role, stage, signal, hostOptions } = params;
  const totals = params.totals[role];
  let httpResponse: ProviderResponse | undefined;
  let attempt = 0;
  const response = await callModelWithRetry({
    signal,
    maxRetries: hostOptions?.maxRetries,
    isTransient: message => (!httpResponse || new Headers(httpResponse.headers).get("x-should-retry")?.toLowerCase() !== "false") &&
      isTransientStreamError(message, httpResponse?.status),
    delayMs: attempt => {
      const serverDelay = httpResponse && httpResponse.status >= 400 ? retryDelayFromHeaders(httpResponse.headers) : undefined;
      const cap = hostOptions?.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
      if (serverDelay !== undefined && cap > 0 && serverDelay > cap) {
        throw new Error(`Server requested a retry after ${serverDelay}ms (configured maximum ${cap}ms).`);
      }
      return serverDelay ?? retryDelayMs(attempt);
    },
    invoke: async () => {
      httpResponse = undefined;
      const retryAttempt = attempt++;
      const startedAt = Date.now();
      const start = performance.now();
      const elapsed = () => Math.round(performance.now() - start);
      let phase: ModelPhase = "waiting";
      params.publish({ modelState: { phase, startedAt } });
      let firstEventMs: number | undefined;
      let result: AssistantMessage | undefined;
      try {
        signal.throwIfAborted();
        const stream = params.registry.streamSimple(model, params.context, {
          ...hostOptions, maxRetries: 0, signal, sessionId: params.sessionId, maxTokens: params.maxTokens,
          reasoning: params.thinking === "off" ? undefined : params.thinking,
          onResponse: response => { httpResponse = response; },
        });
        result = await waitForResponse(stream, signal, nextPhase => {
          firstEventMs ??= elapsed();
          if (phase === nextPhase) return;
          phase = nextPhase;
          params.publish({ modelState: { phase, startedAt } });
        });
        return result;
      } finally {
        const durationMs = elapsed();
        const diagnostics = summarizeDiagnostics(result?.diagnostics);
        params.record({
          stage, role, model: modelName(model), durationMs,
          ...(retryAttempt ? { retryAttempt } : {}),
          ...(firstEventMs !== undefined ? { firstEventMs } : {}),
          input: result?.usage.input ?? 0, output: result?.usage.output ?? 0,
          cacheRead: result?.usage.cacheRead ?? 0, cacheWrite: result?.usage.cacheWrite ?? 0,
          stopReason: result?.stopReason ?? (signal.aborted ? "aborted" : "error"),
          ...(diagnostics ? { diagnostics } : {}),
        });
      }
    },
    isOverflow: response => isContextOverflow(response, params.window),
    onCall: () => { totals.calls++; },
    onUsage: usage => {
      if (usage.totalTokens && !usage.cost.total && !usage.cost.totalFromProvider) totals.unknownCost = true;
      sumUsage(totals.usage, usage);
    },
    onRetry: params.onRetry,
    onRetryDone: () => params.publish({}),
  }).catch(error => {
    signal.throwIfAborted();
    throw modelFailure(modelName(model), stage, "error", error, httpResponse?.status);
  });
  if (response.stopReason === "error" && isContextOverflow(response, params.window)) return response;
  if (response.stopReason !== "stop" && response.stopReason !== "toolUse") {
    throw modelFailure(modelName(model), stage, response.stopReason, response.errorMessage, httpResponse?.status);
  }
  return response;
}
