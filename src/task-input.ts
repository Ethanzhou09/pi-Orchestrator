import { getCurrentSystemPrompt, type Message } from "@earendil-works/pi-ai";
import { sliceText } from "./format.ts";
import { isShellTool } from "./host-tools.ts";
import type { InterruptedCommand, InterruptedTarget } from "./steering.ts";
import type { FinishedDetails } from "./workflow-state.ts";

export const RUN_TOOL = "orchestrate_run";
export type TaskSnapshot = {
  /** Monotonic time at the first local provider call, never part of the model input. */
  receivedAt?: number;
  system: string;
  history: Message[];
  /** Positions of orchestrated results still visible in Pi's active projection after compaction. */
  priorRuns?: { id: string; at: number }[];
  interruptedCommand?: InterruptedCommand;
  interruptedTargets?: InterruptedTarget[];
  interruptionSource?: "steered" | "partial";
  recoveryNote?: string;
};

function messageText(content: Extract<Message, { role: "assistant" | "toolResult" }>["content"]): string {
  return content.filter(block => block.type === "text").map(block => block.text).join("\n");
}

type RecoveryDetails = Partial<Pick<FinishedDetails, "status" | "operations">>;

export function appendInterruptedActions(snapshot: TaskSnapshot, details?: RecoveryDetails) {
  const operations = Array.isArray(details?.operations) ? details.operations : [];
  if (details?.status !== "steered" && !(details?.status === "partial" && operations.some(op => op?.state === "interrupted"))) {
    delete snapshot.interruptedCommand;
    delete snapshot.interruptedTargets;
    delete snapshot.interruptionSource;
    return;
  }
  snapshot.interruptionSource = details.status;
  // Preserve the most recent uncertain command and individual targets across consecutive interrupts.
  for (const op of operations) {
    if (op?.state !== "interrupted" || typeof op.id !== "string" || !/^E[1-9]\d*$/.test(op.id) || typeof op.tool !== "string") continue;
    if (isShellTool(op.tool) && typeof op.interruptedCommand === "string") {
      snapshot.interruptedCommand = { evidenceId: op.id, tool: op.tool, command: op.interruptedCommand };
    } else if (typeof op.interruptedTarget === "string") {
      (snapshot.interruptedTargets ??= []).push({ evidenceId: op.id, tool: op.tool, target: op.interruptedTarget });
    }
  }
}

// Preserve the public conversation without replaying provider-specific reasoning or unmatched tool IDs.
export function captureTaskSnapshot(messages: Message[]): TaskSnapshot {
  const history: Message[] = [];
  const snapshot: TaskSnapshot = { system: getCurrentSystemPrompt(messages), history };
  for (const message of messages) {
    if (message.role === "user") {
      history.push(message);
      continue;
    }
    if (message.role === "assistant") {
      const text = messageText(message.content);
      if (text) {
        history.push({
          role: "assistant", api: message.api, model: message.model, provider: message.provider,
          content: [{ type: "text", text }], stopReason: "stop", usage: message.usage, timestamp: message.timestamp,
        });
      }
      continue;
    }
    if (message.role !== "toolResult") continue;
    if (message.toolName !== RUN_TOOL) {
      history.push({
        role: "user", content: "[Earlier tool output: " + message.toolName + "]\n" + messageText(message.content),
        timestamp: message.timestamp,
      });
      continue;
    }

    const details = message.isError ? undefined : (message as { details?: RecoveryDetails }).details;
    if (!message.isError && message.toolCallId && (!details || details.status === "accepted")) {
      (snapshot.priorRuns ??= []).push({ id: message.toolCallId, at: history.length });
    }
    appendInterruptedActions(snapshot, details);
    // A timeout already has a public reply. A steered turn often has no assistant text.
    if (details?.status === "steered") history.push({
      role: "user",
      content: "[Previous orchestrated run interrupted by user steering. Check current workspace state before continuing.]\n" +
        sliceText(messageText(message.content), 0, 2000),
      timestamp: message.timestamp,
    });
  }
  return snapshot;
}
