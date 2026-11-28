import { randomUUID } from "node:crypto";
import {
  createAssistantMessageEventStream, createProvider, getCurrentSystemPrompt, getCurrentTools,
  type Api, type AssistantMessage, type Message, type Model, type ProviderStreams, type Usage,
} from "@earendil-works/pi-ai";
import { isShellTool } from "./criteria.ts";
import { t } from "./i18n.ts";
import { DISPATCH, ENTRY, LEGACY_MODEL, LEGACY_PROVIDER } from "./profile.ts";
import type { InterruptedCommand } from "./steering.ts";
import { emptyUsage, type FinishedDetails } from "./workflow-state.ts";

export const RUN_TOOL = "orchestrate_run";
export type Snapshot = { system: string; history: Message[]; interruptedCommand?: InterruptedCommand };

// Preserve the public conversation without replaying provider-specific reasoning or unmatched tool IDs.
function snapshot(messages: Message[]): Snapshot {
  const history: Message[] = [];
  let interruptedCommand: InterruptedCommand | undefined;
  for (const m of messages) {
    if (m.role === "user") history.push(m);
    if (m.role === "assistant") {
      const text = m.content.filter(b => b.type === "text").map(b => b.text).join("\n");
      if (text) history.push({role: "assistant", api: m.api, model: m.model, provider: m.provider,
        content: [{type: "text", text}], stopReason: "stop", usage: m.usage, timestamp: m.timestamp});
    }
    if (m.role === "toolResult") {
      if (m.toolName === RUN_TOOL) {
        const details = (m as { details?: Partial<Pick<FinishedDetails, "status" | "operations">> }).details;
        if (details?.status === "steered") {
          const text = m.content.filter(b => b.type === "text").map(b => b.text).join("\n");
          history.push({
            role: "user",
            content: "[Previous orchestrated run interrupted by user steering. Check current workspace state before continuing.]\n" + text.slice(0, 2000),
            timestamp: m.timestamp,
          });
          const operations = Array.isArray(details.operations) ? details.operations : [];
          const command = operations.findLast(op => op.state === "interrupted" && isShellTool(op.tool) &&
            typeof op.interruptedCommand === "string");
          if (command && isShellTool(command.tool) && typeof command.interruptedCommand === "string") {
            // Keep the most recent uncertain dispatch across consecutive steers, outside optional history.
            interruptedCommand = { evidenceId: command.id, tool: command.tool, command: command.interruptedCommand };
          }
          const targets = operations.flatMap(op => op.state === "interrupted" && typeof op.interruptedTarget === "string"
            ? [JSON.stringify({ evidenceId: op.id, tool: op.tool, target: op.interruptedTarget })] : [],
          );
          if (targets.length) {
            // Keep exact targets outside the clipped display summary and prioritize them as recent context.
            history.push({
              role: "user",
              content: "[Interrupted operations; outcome unknown. Verify these exact targets before retrying.]\n" + targets.join("\n"),
              timestamp: m.timestamp,
            });
          }
        } else {
          interruptedCommand = undefined;
        }
      } else {
        const text = m.content.filter(b => b.type === "text").map(b => b.text).join("\n");
        history.push({role: "user", content: "[Earlier tool output: " + m.toolName + "]\n" + text.slice(0, 4000), timestamp: m.timestamp});
      }
    }
  }
  return {system: getCurrentSystemPrompt(messages), history, interruptedCommand};
}

export type ModelLimits = {contextWindow: number; maxTokens: number};

export function localProvider(pending: Map<string, Snapshot>, limits: ModelLimits) {
  const stream: ProviderStreams["streamSimple"] = (model, context, options) => {
    const out = createAssistantMessageEventStream();
    const msg: AssistantMessage = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content: [], stopReason: "pending", timestamp: Date.now(), usage: emptyUsage(),
    };
    queueMicrotask(() => {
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
          msg.content.push({type: "text", text: ""});
          out.push({type: "text_start", contentIndex: 0, partial: structuredClone(msg)});
          msg.content[0] = {type: "text", text};
          out.push({type: "text_delta", contentIndex: 0, delta: text, partial: msg});
          out.push({type: "text_end", contentIndex: 0, content: text, partial: msg});
          msg.stopReason = "stop";
        } else {
          if (last?.role !== "user" || !getCurrentTools(context.messages).some(t => t.name === RUN_TOOL)) {
            throw new Error(t().provider.notEnabled);
          }
          const id = randomUUID();
          pending.set(id, snapshot(context.messages));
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
