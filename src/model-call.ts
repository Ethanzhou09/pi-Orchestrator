import { isContextOverflow, type Api, type AssistantMessage, type Context, type Model, type ModelThinkingLevel, type ProviderResponse } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { modelName, type Role } from "./profile.ts";
import { callModelWithRetry, isTransientStreamError, retryDelayFromHeaders, retryDelayMs } from "./retry.ts";
import { DEFAULT_MAX_RETRY_DELAY_MS, type HostStreamOptions } from "./transport.ts";
import {
  summarizeDiagnostics, sumUsage, type LiveActivity, type CallMetric, type ModelPhase,
  type RetryInfo, type Stage, type Totals,
} from "./workflow-state.ts";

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
  return callModelWithRetry({
    signal,
    maxRetries: hostOptions?.maxRetries,
    isTransient: message => httpResponse?.headers["x-should-retry"] !== "false" && isTransientStreamError(message, httpResponse?.status),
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
      const startedAt = Date.now();
      const start = performance.now();
      const elapsed = () => Math.round(performance.now() - start);
      let phase: ModelPhase = "waiting";
      params.publish({ modelState: { phase, startedAt } });
      let firstEventMs: number | undefined;
      let result: AssistantMessage | undefined;
      try {
        const stream = params.registry.streamSimple(model, params.context, {
          ...hostOptions, maxRetries: 0, signal, sessionId: params.sessionId, maxTokens: params.maxTokens,
          reasoning: params.thinking === "off" ? undefined : params.thinking,
          onResponse: response => { httpResponse = response; },
        });
        if (Symbol.asyncIterator in stream) {
          for await (const event of stream) {
            if (event.type === "start" || event.type === "error" || event.type === "done") continue;
            firstEventMs ??= elapsed();
            const nextPhase = event.type.startsWith("thinking_") ? "thinking" : "generating";
            if (phase === nextPhase) continue;
            phase = nextPhase;
            params.publish({ modelState: { phase, startedAt } });
          }
        }
        result = await stream.result();
        return result;
      } finally {
        const durationMs = elapsed();
        const diagnostics = summarizeDiagnostics(result?.diagnostics);
        params.record({
          stage, role, model: modelName(model), durationMs,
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
    onUsage: usage => sumUsage(totals.usage, usage),
    onRetry: params.onRetry,
    onRetryDone: () => params.publish({}),
  });
}
