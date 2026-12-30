import { randomUUID } from "node:crypto";
import {
  createAssistantMessageEventStream, createProvider, getCurrentTools,
  type Api, type AssistantMessage, type Model, type ProviderStreams, type Usage,
} from "@earendil-works/pi-ai";
import { t } from "./i18n.ts";
import { DISPATCH, ENTRY, LEGACY_MODEL, LEGACY_PROVIDER } from "./profile.ts";
import { captureTaskSnapshot, RUN_TOOL, type TaskSnapshot } from "./task-input.ts";
import { emptyUsage } from "./usage.ts";
import { usableReceipt } from "./receipt.ts";
import { type FinishedDetails } from "./workflow-state.ts";

export { RUN_TOOL, type TaskSnapshot as Snapshot } from "./task-input.ts";

export type ModelLimits = {contextWindow: number; maxTokens: number};

export type PublicReply = {
  status: "answered" | "accepted";
  fallback: string;
  generate: (emit: (delta: string) => void, signal?: AbortSignal) => Promise<{ text: string; error?: string; usage?: Usage }>;
};

export function localProvider(pending: Map<string, TaskSnapshot>, limits: ModelLimits, replies = new Map<string, PublicReply>()) {
  const stream: ProviderStreams["streamSimple"] = (model, context, options) => {
    const receivedAt = performance.now();
    const out = createAssistantMessageEventStream();
    const msg: AssistantMessage = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content: [], stopReason: "pending", timestamp: Date.now(), usage: emptyUsage(),
    };
    queueMicrotask(async () => {
      try {
        options?.signal?.throwIfAborted();
        const messages = context.messages.filter(m => m.role !== "system");
        const last = messages.at(-1);
        out.push({type: "start", partial: structuredClone(msg)});
        if (last?.role === "toolResult") {
          const previous = messages.at(-2);
          const call = previous?.role === "assistant" && (previous.provider === ENTRY || previous.provider === LEGACY_PROVIDER) && previous.content.find(b => b.type === "toolCall");
          if (!call || last.toolName !== RUN_TOOL || call.name !== RUN_TOOL || last.toolCallId !== call.id || call.arguments.runId !== call.id) {
            throw new Error(t().provider.missingResult);
          }
          const text = last.content.filter(b => b.type === "text").map(b => b.text).join("\n").trim();
          if (last.isError || !text) throw new Error(text || t().provider.emptyResult);
          // Pi can omit tool metadata from a model context. If it is present, reject contradictory receipts.
          const details = last.details as FinishedDetails | undefined;
          if (details != null && !usableReceipt(details)) throw new Error(t().provider.invalidResult);
          const reply = replies.get(call.id);
          replies.delete(call.id);
          let body = "";
          const partial = (): AssistantMessage => ({ ...msg, content: [{ type: "text", text: body }] });
          const emit = (delta: string) => {
            if (!delta) return;
            options?.signal?.throwIfAborted();
            if (!body) out.push({ type: "text_start", contentIndex: 0, partial: partial() });
            body += delta;
            out.push({ type: "text_delta", contentIndex: 0, delta, partial: partial() });
          };
          if (reply) {
            if (text !== reply.fallback || (details && details.status !== reply.status)) {
              throw new Error(t().provider.invalidResult);
            }
            const result = await reply.generate(emit, options?.signal);
            if (result.usage) msg.usage = result.usage;
            options?.signal?.throwIfAborted();
            if (result.error) throw new Error(result.error);
            if (!body) emit(result.text);
            if (!body.trim() || body !== result.text) throw new Error(t().provider.interrupted);
          } else emit(text);
          out.push({ type: "text_end", contentIndex: 0, content: body, partial: partial() });
          msg.content = [{ type: "text", text: body }];
          msg.stopReason = "stop";
        } else {
          if (last?.role !== "user" || !getCurrentTools(context.messages).some(t => t.name === RUN_TOOL)) {
            throw new Error(t().provider.notEnabled);
          }
          const id = randomUUID();
          pending.set(id, { ...captureTaskSnapshot(context.messages), receivedAt });
          const call = {type: "toolCall" as const, id, name: RUN_TOOL, arguments: {runId: id}};
          msg.content.push({...call, arguments: {}});
          out.push({type: "toolcall_start", contentIndex: 0, partial: structuredClone(msg)});
          msg.content[0] = call;
          out.push({type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(call.arguments), partial: msg});
          out.push({type: "toolcall_end", contentIndex: 0, toolCall: call, partial: msg});
          msg.stopReason = "toolUse";
        }
        out.push({type: "done", reason: msg.stopReason, message: msg});
      } catch (error) {
        // Pi persists the final message even on error or cancellation, never its snapshots.
        msg.content = [];
        msg.stopReason = options?.signal?.aborted ? "aborted" : "error";
        msg.errorMessage = error instanceof Error ? error.message : String(error);
        out.push({type: "error", reason: msg.stopReason, error: msg});
      } finally {
        out.end();
      }
    });
    return out;
  };
  const dispatcher: Model<Api> = {
    provider: ENTRY, id: DISPATCH, name: "Internal dispatcher", api: "pi-orchestrator-local", baseUrl: "local://orchestrator",
    reasoning: false, input: ["text", "image"], cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}, ...limits,
  };
  return createProvider({
    id: ENTRY, name: "Pi Orchestrator",
    auth: {apiKey: {name: "Local", resolve: async () => ({auth: {}})}},
    filterModels: () => [], // Keep the physical dispatcher routable but out of Pi's model picker.
    // Pi resolves saved selections and explicit --model arguments against the full catalog.
    models: [dispatcher, {...dispatcher, id: LEGACY_MODEL, name: "Legacy Orchestrator selection"}],
    api: {stream, streamSimple: stream},
  });
}
