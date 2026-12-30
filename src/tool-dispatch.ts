import type { ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { waitForReadOnly } from "./deadline.ts";
import { displayText } from "./diagnostics.ts";
import { clipOneLine } from "./format.ts";
import { describeToolCall, isShellTool } from "./host-tools.ts";
import { toolUpdates } from "./live-stream.ts";
import type { BatchProgress, LiveActivity } from "./workflow-state.ts";

type ToolHost = Pick<ExtensionToolContext, "cwd" | "executeTool">;

export type DispatchOptions = {
  ctx: ToolHost;
  signal: AbortSignal;
  onStart: (label: string, detail?: string, batch?: BatchProgress) => void;
  onProgress?: (change: LiveActivity) => void;
};

type ToolOutcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;
export type HostResult = ({ outcome: ToolOutcome; error?: never } | { outcome?: never; error: Error }) & { preview?: string };

export function hostError(result: HostResult): boolean {
  return Boolean(result.error || result.outcome?.isError || result.outcome?.result.isError);
}

export function shellExitCode(call: ToolCall, outcome?: ToolOutcome): number | undefined {
  const metadata = outcome?.result.structuredContent;
  if (isShellTool(call.name) && outcome?.toolCall?.name === call.name &&
    metadata && typeof metadata === "object" && "exit_code" in metadata &&
    typeof metadata.exit_code === "number" && Number.isInteger(metadata.exit_code)) {
    return metadata.exit_code;
  }
}

export function successfulCommand(call: ToolCall, command: unknown, outcome?: ToolOutcome): boolean {
  // Pi provides exit_code as structured host metadata, separate from stdout/stderr.
  return typeof command === "string" && outcome?.durationMs !== undefined &&
    shellExitCode(call, outcome) === 0 && outcome.toolCall.arguments.command === command;
}

async function dispatch(
  ctx: ToolHost, call: ToolCall, signal: AbortSignal, publish?: DispatchOptions["onProgress"],
): Promise<HostResult> {
  const updates = publish && toolUpdates(call.name, signal, publish);
  let result: HostResult;
  try {
    result = { outcome: await ctx.executeTool(call.name, call.arguments, { signal, onUpdate: updates?.onUpdate }) };
  } catch (err) {
    result = { error: err instanceof Error ? err : new Error(String(err)) };
  }
  result.preview = updates?.finish();
  return result;
}

/** Reads may detach on cancellation. A dispatched action must settle before its revision can be known. */
export async function dispatchTool({ ctx, signal, onProgress }: DispatchOptions, call: ToolCall, mayMutate: boolean) {
  const start = performance.now();
  const invoke = () => dispatch(ctx, call, signal, onProgress);
  const host = mayMutate ? await invoke() : await waitForReadOnly(signal, invoke);
  return { host, durationMs: Math.round(performance.now() - start) };
}

/** Pi owns scheduling. Only progress updates are coalesced. Promise.all preserves the request order. */
export async function dispatchReadBatch(params: DispatchOptions & { toolCalls: readonly ToolCall[] }) {
  const { ctx, signal, toolCalls, onStart } = params;
  if (!toolCalls.length) return [];
  const total = toolCalls.length;
  const pending = new Set(toolCalls.keys());
  const describe = (index: number) => {
    const call = toolCalls[index];
    const { target, detail } = describeToolCall(call.name, call.arguments);
    return { label: clipOneLine(displayText([call.name, target].filter(Boolean).join(" ")), 256), detail };
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastUpdate = 0;
  const showPending = () => {
    clearTimeout(timer);
    timer = undefined;
    if (signal.aborted || !pending.size) return;
    lastUpdate = Date.now();
    const rows = [];
    for (const index of pending) {
      rows.push(describe(index));
      if (rows.length === 3) break;
    }
    const batch = total > 1 ? { completed: total - pending.size, total, pending: rows.map(row => row.label) } : undefined;
    onStart(rows[0].label, rows[0].detail, batch);
  };
  showPending();
  const read = async (toolCall: ToolCall, index: number) => {
    signal.throwIfAborted();
    const start = performance.now();
    const host = await dispatch(ctx, toolCall, signal, params.onProgress && (change => {
      const { label, detail } = describe(index);
      params.onProgress?.({ operation: label, operationDetail: detail, ...change });
    }));
    const durationMs = Math.round(performance.now() - start);
    pending.delete(index);
    // Report a fast burst followed by one slow read even if no other callbacks
    // arrive. Only the display changes; commit evidence below in call order.
    if (!signal.aborted && pending.size) {
      const delay = 150 - (Date.now() - lastUpdate);
      if (delay <= 0) showPending();
      else timer ??= setTimeout(showPending, delay).unref();
    }
    return { host, durationMs };
  };
  const rawResults = await waitForReadOnly(signal, () => Promise.all(toolCalls.map(read)))
    .finally(() => clearTimeout(timer));
  signal.throwIfAborted();
  return rawResults;
}
