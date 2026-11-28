import { getCurrentSystemPrompt, type Message } from "@earendil-works/pi-ai";
import { isShellTool, type ShellTool } from "./host-tools.ts";
import type { InterruptedCommand } from "./steering.ts";
import type { FinishedDetails, Operation } from "./workflow-state.ts";

export const RUN_TOOL = "orchestrate_run";
export type TaskSnapshot = { system: string; history: Message[]; interruptedCommand?: InterruptedCommand };

function messageText(content: Extract<Message, { role: "assistant" | "toolResult" }>["content"]): string {
  return content.filter(block => block.type === "text").map(block => block.text).join("\n");
}

function isInterruptedShell(operation: Operation): operation is Operation & { tool: ShellTool; interruptedCommand: string } {
  return operation.state === "interrupted" && isShellTool(operation.tool) && typeof operation.interruptedCommand === "string";
}

// Preserve the public conversation without replaying provider-specific reasoning or unmatched tool IDs.
export function captureTaskSnapshot(messages: Message[]): TaskSnapshot {
  const history: Message[] = [];
  let interruptedCommand: InterruptedCommand | undefined;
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
        role: "user", content: "[Earlier tool output: " + message.toolName + "]\n" + messageText(message.content).slice(0, 4000),
        timestamp: message.timestamp,
      });
      continue;
    }

    const details = (message as { details?: Partial<Pick<FinishedDetails, "status" | "operations">> }).details;
    if (details?.status !== "steered") {
      interruptedCommand = undefined;
      continue;
    }
    history.push({
      role: "user",
      content: "[Previous orchestrated run interrupted by user steering. Check current workspace state before continuing.]\n" +
        messageText(message.content).slice(0, 2000),
      timestamp: message.timestamp,
    });
    const operations = Array.isArray(details.operations) ? details.operations : [];
    const command = operations.findLast(isInterruptedShell);
    if (command) {
      // Keep the most recent uncertain dispatch across consecutive steers, outside optional history.
      interruptedCommand = { evidenceId: command.id, tool: command.tool, command: command.interruptedCommand };
    }
    const targets = operations.flatMap(op => op.state === "interrupted" && typeof op.interruptedTarget === "string"
      ? [JSON.stringify({ evidenceId: op.id, tool: op.tool, target: op.interruptedTarget })] : [],
    );
    if (targets.length) {
      history.push({
        role: "user",
        content: "[Interrupted operations; outcome unknown. Verify these exact targets before retrying.]\n" + targets.join("\n"),
        timestamp: message.timestamp,
      });
    }
  }
  return { system: getCurrentSystemPrompt(messages), history, interruptedCommand };
}
