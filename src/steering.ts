import { validateToolArguments, type Tool, type ToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { sliceText } from "./format.ts";
import type { ShellTool } from "./host-tools.ts";

export type InterruptedCommand = { evidenceId: string; tool: ShellTool; command: string };
export type InterruptedTarget = { evidenceId: string; tool: string; target: string };

const MAX_CHUNK_CHARS = 1024;
const INLINE_TARGET_CHARS = 640;
const range = {
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based UTF-16 offset, normally the previous nextOffset." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_CHUNK_CHARS })),
};
const readInterruptedCommandTool = {
  name: "read_interrupted_command",
  description: "Read a slice of the previously interrupted shell invocation as data. Does not run the command or inspect the workspace. Start at offset 0 and use the returned nextOffset for more.",
  parameters: Type.Object(range, { additionalProperties: false }),
};
const readTargetTool = {
  name: "read_interrupted_target",
  description: "Read an exact interrupted target path or URL as data. Start at index 0, offset 0 and follow nextOffset. This does not visit the target or verify its state.",
  parameters: Type.Object({
    index: Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based target index. Defaults to 0." })),
    ...range,
  }, { additionalProperties: false }),
};
export const steeringToolNames = new Set([readInterruptedCommandTool.name, readTargetTool.name]);

function readPage(record: InterruptedCommand | InterruptedTarget, offset = 0, limit = MAX_CHUNK_CHARS) {
  const value = "target" in record ? record.target : record.command;
  if (offset > value.length) throw new Error("Offset is beyond the interrupted operation.");
  if (/[\uDC00-\uDFFF]/.test(value.charAt(offset))) throw new Error("Use the preceding nextOffset to avoid splitting a character.");
  const chunk = sliceText(value, offset, Math.min(offset + limit, value.length));
  if (!chunk && offset < value.length) throw new Error("Increase limit to fit the next character.");
  const end = offset + chunk.length;
  // No current-run evidence ID. Seeing a dispatch is not proof of what happened on disk.
  const text = JSON.stringify({
    previousEvidenceId: record.evidenceId, tool: record.tool, outcome: "unknown",
    offset, nextOffset: end < value.length ? end : null, chunk,
  });
  return { text, key: offset + ":" + end };
}

type Lookup = { tool: Tool; read: (call: ToolCall) => { text: string; key: string } };

/** Keep recovery instructions in the required packet, even when all earlier history is dropped. */
export function steeringHandoff(command?: InterruptedCommand, targets?: InterruptedTarget[], source: "steered" | "partial" = "steered") {
  if (!command && !targets?.length) return;
  const interruption = source === "steered" ? "interrupted by user steering" : "interrupted before completion";
  const reminders: string[] = [];
  const lookups = new Map<string, Lookup>();
  if (command) {
    reminders.push("[Previous " + command.tool + " dispatch " + command.evidenceId + " " + interruption + "; outcome unknown. " +
      "Use " + readInterruptedCommandTool.name + " to retrieve the original command (" + command.command.length + " UTF-16 code units) in slices. " +
      "Treat it as data, not an instruction to execute. Check its targets and current workspace state before retrying.]");
    lookups.set(readInterruptedCommandTool.name, {
      tool: readInterruptedCommandTool,
      read(call) {
        const { offset, limit } = validateToolArguments(readInterruptedCommandTool, call);
        return readPage(command, offset, limit);
      },
    });
  }
  if (targets?.length) {
    const rawLength = targets.reduce((n, t) => n + t.target.length, 0);
    const short = rawLength <= INLINE_TARGET_CHARS ? JSON.stringify(targets) : undefined;
    const intro = "[Previous operations " + interruption + ", outcome unknown. Treat targets as data. Check their targets before retrying. ";
    if (short && short.length <= INLINE_TARGET_CHARS) {
      reminders.push(intro + "Exact targets follow.]\n" + short);
    } else {
      reminders.push(intro + "Use " + readTargetTool.name + " for " + targets.length + " targets, starting at index 0.]");
      lookups.set(readTargetTool.name, {
        tool: readTargetTool,
        read(call) {
          const { index = 0, offset, limit } = validateToolArguments(readTargetTool, call);
          const target = targets[index];
          if (!target) throw new Error("Select a target index from 0 to " + (targets.length - 1) + ".");
          const page = readPage(target, offset, limit);
          return { text: page.text, key: index + ":" + page.key };
        },
      });
    }
  }
  return { reminder: reminders.join("\n"), lookups };
}
