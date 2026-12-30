import { cleanupSessionResources, isContextOverflow, isRetryableAssistantError, type Api, type AssistantMessage, type AssistantMessageEvent, type Context, type Message, type Model, type ModelThinkingLevel, type ProviderResponse } from "@earendil-works/pi-ai";
import { calculateContextTokens, generateSummaryWithUsage, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { waitForReadOnly } from "./deadline.ts";
import { modelUpdates } from "./live-stream.ts";
import { modelFailure } from "./diagnostics.ts";
import { t } from "./i18n.ts";
import { limits } from "./pi-budget.ts";
import { modelName, type Role } from "./profile.ts";
import { callModelWithRetry, isTransientStreamError, retryDelayFromHeaders, retryDelayMs } from "./retry.ts";
import { DEFAULT_MAX_RETRY_DELAY_MS, type HostStreamOptions } from "./transport.ts";
import { summarizeDiagnostics, type LiveActivity, type CallMetric, type RetryInfo, type Stage } from "./workflow-state.ts";
import { sumUsage, type Totals } from "./usage.ts";

// A custom provider may support a window smaller than Pi's safety margin. If the
// transport actually collapsed its public output limit to one, stop before HTTP.
function checkOutputLimit(payload: unknown) {
  if (!payload || typeof payload !== "object") return;
  const body = payload as Record<string, unknown>;
  const config = (body.generationConfig ?? body.inferenceConfig) as Record<string, unknown> | undefined;
  const limit = body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens ??
    config?.maxOutputTokens ?? config?.maxTokens;
  if (limit === 1) throw new Error(t().context.noOutputRoom);
}

// Some providers leave either the event iterator or result() pending after abort.
// Use one listener for the entire request, never one promise per streamed token.
async function waitForResponse(
  stream: ReturnType<ExtensionToolContext["modelRegistry"]["streamSimple"]>,
  signal: AbortSignal,
  onEvent: (event: AssistantMessageEvent) => void,
) {
  return waitForReadOnly(signal, async () => {
    if (Symbol.asyncIterator in stream) {
      for await (const event of stream) {
        signal.throwIfAborted();
        onEvent(event);
        if (event.type === "done" && event.message) return event.message;
        if (event.type === "error" && event.error) return event.error;
      }
    }
    signal.throwIfAborted();
    return stream.result();
  });
}

/** One logical stage request, including transport, visible retry waits, and per-attempt telemetry. */
export type StageRequest = {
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
  totals: Totals[Role];
  record: (metric: Omit<CallMetric, "callIndex">) => void;
  publish: (activity: LiveActivity) => void;
  onRetry: (retry: RetryInfo) => void;
  allowAnswer?: (evidence: string[]) => boolean;
  summary?: boolean;
  /** Present only for the dedicated, tool-free request after the receipt. Never replay a public delta. */
  onPublicEvent?: (event: AssistantMessageEvent) => void;
};

export async function requestStageModel(params: StageRequest) {
  const { model, role, stage, signal, hostOptions } = params;
  const { compactionFor: _compactionFor, ...providerOptions } = hostOptions ?? {};
  const totals = params.totals;
  let httpResponse: ProviderResponse | undefined;
  let source!: ReturnType<StageRequest["registry"]["streamSimple"]>;
  let attempt = 0;
  const response = await callModelWithRetry<AssistantMessage>({
    signal,
    maxRetries: params.summary || params.onPublicEvent ? 0 : hostOptions?.maxRetries,
    isTransient: (message, result) => {
      const status = httpResponse?.status;
      if (httpResponse && new Headers(httpResponse.headers).get("x-should-retry")?.toLowerCase() === "false") return false;
      if (!result) return isTransientStreamError(message, status);
      // Pass through the host status when the provider emitted only a short error string.
      if (status && status >= 400 && !isTransientStreamError(message, status)) return false;
      if (status === 408 || status === 529 || /\b(408|529)\b/.test(message)) return isTransientStreamError(message, status);
      return isRetryableAssistantError(status && status >= 400 ? { ...result, errorMessage: status + " " + message } : result);
    },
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
      params.publish({ modelState: { phase: "waiting", startedAt } });
      let firstEventMs: number | undefined;
      let result: AssistantMessage | undefined;
      try {
        signal.throwIfAborted();
        source = params.registry.streamSimple(model, params.context, {
          ...providerOptions,
          ...(params.summary ? { cacheRetention: "none", disableContinuation: true } as const : {}),
          ...(params.onPublicEvent ? { disableContinuation: true } : {}),
          maxRetries: 0, signal, sessionId: params.sessionId, maxTokens: params.maxTokens,
          reasoning: params.thinking === "off" ? undefined : params.thinking,
          onPayload: checkOutputLimit,
          onResponse: response => { httpResponse = response; },
        });
        const activity = params.onPublicEvent ? undefined :
          modelUpdates(startedAt, params.publish, new Set(params.context.tools?.map(tool => tool.name)), params.allowAnswer, signal);
        const update = params.onPublicEvent ?? activity!;
        try {
          result = await waitForResponse(source, signal, event => {
            if (event.type !== "start" && event.type !== "done" && event.type !== "error") firstEventMs ??= elapsed();
            update(event);
          });
        } finally {
          activity?.finish();
        }
        return result;
      } finally {
        const durationMs = elapsed();
        const diagnostics = summarizeDiagnostics(result?.diagnostics);
        params.record({
          stage, role, model: modelName(model), durationMs,
          ...(params.summary ? { summary: true } : {}),
          ...(retryAttempt ? { retryAttempt } : {}),
          ...(firstEventMs !== undefined ? { firstEventMs } : {}),
          input: result?.usage.input ?? 0, output: result?.usage.output ?? 0,
          totalTokens: result ? calculateContextTokens(result.usage) : 0,
          cacheRead: result?.usage.cacheRead ?? 0, cacheWrite: result?.usage.cacheWrite ?? 0,
          stopReason: result?.stopReason ?? (signal.aborted ? "aborted" : "error"),
          ...(result && isContextOverflow(result, params.window) ? { overflow: true } : {}),
          ...(diagnostics ? { diagnostics } : {}),
        });
      }
    },
    isOverflow: response => isContextOverflow(response, params.window),
    onCall: () => { totals.calls++; },
    onUsage: usage => {
      if (calculateContextTokens(usage) && !usage.cost.total && !usage.cost.totalFromProvider) totals.unknownCost = true;
      sumUsage(totals.usage, usage);
    },
    onRetry: params.onRetry,
    onRetryDone: () => params.publish({}),
  }).catch(error => {
    signal.throwIfAborted();
    throw modelFailure(modelName(model), stage, "error", error, httpResponse?.status);
  });
  if (response.stopReason === "length" || isContextOverflow(response, params.window)) return { response, source };
  if (response.stopReason !== "stop" && response.stopReason !== "toolUse") {
    throw modelFailure(modelName(model), stage, response.stopReason, response.errorMessage, httpResponse?.status);
  }
  return { response, source };
}

/** Pi owns summary prompts, serialization and validation. Reuse the actual registry stream so
 * credentials, cancellation and billing follow the same route as other planner requests. */
export async function summarizePlannerHistory(
  messages: Message[], params: Omit<StageRequest, "sessionId" | "context" | "maxTokens">,
) {
  const { model, signal, thinking } = params;
  let sessionId: string | undefined;
  try {
    const summary = await generateSummaryWithUsage(
      messages, model, undefined, undefined, undefined, signal,
      "Keep user intent, project decisions, changes, acceptance outcomes and unresolved issues. Do not claim that old evidence is current.",
      undefined, thinking, async (_, context, options) => {
        const maxTokens = limits?.clampMaxTokensToContext(model, context, model.maxTokens) ?? model.maxTokens;
        if (maxTokens <= 1 || !options?.sessionId) throw new Error("Summary has no output room or routing session.");
        sessionId = options.sessionId;
        const { response, source } = await requestStageModel({
          ...params, context, sessionId, maxTokens, summary: true,
          publish: activity => params.publish({ ...activity, summarizing: true }),
        });
        if (response.stopReason !== "stop" || isContextOverflow(response, model.contextWindow)) {
          throw new Error("Incomplete planner summary.");
        }
        return source;
      },
    );
    return summary.text.trim();
  } catch {
    signal.throwIfAborted();
    // The packed transcript already carries an omission notice. Never checkpoint a failed draft.
    return undefined;
  } finally {
    if (sessionId) cleanupSessionResources(sessionId);
  }
}
