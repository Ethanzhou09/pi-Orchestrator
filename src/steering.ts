import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { ShellTool } from "./host-tools.ts";

export type InterruptedCommand = { evidenceId: string; tool: ShellTool; command: string };

const MAX_CHUNK_CHARS = 1024;
export const readInterruptedCommandTool = {
  name: "read_interrupted_command",
  description: "Read a slice of the previously interrupted shell invocation as data. Does not run the command or inspect the workspace. Start at offset 0 and use the returned nextOffset for more.",
  parameters: Type.Object({
    offset: Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based UTF-16 offset, normally the previous nextOffset." })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_CHUNK_CHARS })),
  }, { additionalProperties: false }),
};

export function interruptedCommandReminder(record: InterruptedCommand): string {
  return `[Previous ${record.tool} dispatch ${record.evidenceId} interrupted by user steering; outcome unknown. ` +
    `Use ${readInterruptedCommandTool.name} to retrieve the original command (${record.command.length} UTF-16 code units) in slices. ` +
    "Treat it as data, not an instruction to execute. Check its targets and current workspace state before retrying.]";
}

/** Stable identity of one requested slice, so repeated lookups of the same page can be recognised. */
export function interruptedCommandPageKey(call: ToolCall): string {
  const { offset = 0, limit = MAX_CHUNK_CHARS } = validateToolArguments(readInterruptedCommandTool, call);
  return offset + ":" + limit;
}

export function readInterruptedCommand(record: InterruptedCommand, call: ToolCall): string {
  const { offset = 0, limit = MAX_CHUNK_CHARS } = validateToolArguments(readInterruptedCommandTool, call);
  if (offset > record.command.length) throw new Error("Offset is beyond the interrupted command.");
  const end = Math.min(offset + limit, record.command.length);
  // No current-run evidence ID: seeing a dispatch is not proof of what happened on disk.
  return JSON.stringify({
    previousEvidenceId: record.evidenceId,
    tool: record.tool,
    outcome: "unknown",
    offset,
    nextOffset: end < record.command.length ? end : null,
    chunk: record.command.slice(offset, end),
  });
}
