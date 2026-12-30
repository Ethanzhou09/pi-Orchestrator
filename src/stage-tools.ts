import type { AssistantMessage, Message, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { ReadLoopTracker, type EvidenceLedger, type RecordedResult } from "./evidence.ts";
import { capturePlanReadVersions, type PlanReadRecord } from "./planner-thread.ts";
import type { StageConfig } from "./stage-config.ts";
import type { DispatchOptions } from "./tool-dispatch.ts";
import type { LiveActivity } from "./workflow-state.ts";

type Setup = Pick<DispatchOptions, "ctx" | "signal"> & {
  config: StageConfig;
  ledger: EvidenceLedger;
  nodeIndex: number;
  fileReads: PlanReadRecord[];
  planReads: PlanReadRecord[];
  publish: (change?: LiveActivity) => void;
  recordReads: (count: number) => void;
};

export type ToolExchange = {
  messages: Message[];
  results: RecordedResult[];
  size: number;
  repeatedLookups: number;
  issue?: { name: string; message: string };
};

function toolResult(call: ToolCall, content: ToolResultMessage["content"], isError = false): ToolResultMessage {
  return { role: "toolResult", toolCallId: call.id, toolName: call.name, content, isError, timestamp: Date.now() };
}

function executionOptions({ ctx, signal, config, nodeIndex, publish }: Setup) {
  let activeTool: LiveActivity = {};
  const options: DispatchOptions = {
    ctx, signal,
    onStart(operation, operationDetail, batchProgress) {
      const operationStartedAt = batchProgress?.completed ? activeTool.operationStartedAt : Date.now();
      activeTool = { operation, operationDetail, operationStartedAt, batchProgress };
      publish(activeTool);
    },
    onProgress: change => publish({ ...activeTool, ...change }),
  };
  return { ...options, nodeIndex, acceptsImages: config.model.input.includes("image"), readTracker: new ReadLoopTracker() };
}

/** State local to one stage. Recovery lookups are historical pages, never current evidence. */
export class StageTools {
  readonly #setup: Setup;
  readonly #execution: ReturnType<typeof executionOptions>;
  readonly #completion: Set<string>;
  readonly #pages = new Map<string, Message>();
  #attemptedAction = false;

  constructor(setup: Setup) {
    this.#setup = setup;
    this.#execution = executionOptions(setup);
    this.#completion = new Set(setup.config.completionTools.map(tool => tool.name));
  }

  get attemptedAction() {
    return this.#attemptedAction;
  }

  retainVisible(intact: Set<string>, messages: Message[]) {
    this.#execution.readTracker.retainVisibleCopies(intact);
    if (!this.#pages.size) return;
    const visible = new Set(messages);
    for (const [key, page] of this.#pages) if (!visible.has(page)) this.#pages.delete(key);
  }

  #record(exchange: ToolExchange, call: ToolCall, item: RecordedResult, versions?: Map<string, string | undefined>) {
    exchange.results.push(item);
    exchange.messages.push(toolResult(call, item.content, item.isError));
    const { record } = item;
    if (record.tool !== "read" || item.isError || !record.target) return;
    const version = versions?.get(record.target);
    if (!version) return;
    const read = { targetPath: record.target, evidenceId: record.id, version };
    this.#setup.fileReads.push(read);
    if (this.#setup.config.role === "planner") this.#setup.planReads.push(read);
  }

  async #hostCalls(exchange: ToolExchange, calls: ToolCall[], visibleEvidenceIds: Set<string>) {
    const { config, ledger, ctx, signal, recordReads } = this.#setup;
    // Capture versions immediately before dispatch, after any earlier mutation in the same response.
    const versions = calls.length > 1 || calls[0].name === "read"
      ? await capturePlanReadVersions(calls, ctx.cwd, signal) : undefined;
    const options = { ...this.#execution, visibleEvidenceIds };
    if (config.parallelReadNames.has(calls[0].name)) recordReads(calls.length);
    if (calls.length > 1) {
      const reads = await ledger.executeReadBatch({ ...options, toolCalls: calls });
      for (const item of reads) this.#record(exchange, item.toolCall, item, versions);
    } else {
      const item = await ledger.executeAndRecordTool({ ...options, toolCall: calls[0], isReadAllowed: config.isReadAllowed });
      this.#record(exchange, calls[0], item, versions);
    }
  }

  /** Reject malformed or mixed batches as a whole and still pair every call with a result. */
  async handle<T>(response: AssistantMessage, options: {
    closeStage: boolean;
    visibleEvidenceIds: Set<string>;
    guardReplay?: (call: ToolCall) => void;
    complete: (call: ToolCall) => Promise<T>;
  }): Promise<{ completed: T } | { exchange: ToolExchange }> {
    const { config, signal, publish } = this.#setup;
    const { allowedHostToolNames: allowed, parallelReadNames: parallel, steering } = config;
    const batch = response.content.filter((block): block is ToolCall => block.type === "toolCall");
    const exchange: ToolExchange = { messages: [response], results: [], size: batch.length, repeatedLookups: 0 };
    const choices = [...this.#completion].join(" or ");
    if (!batch.length) {
      exchange.issue = { name: config.control.name, message: config.labels.plainTextIssue };
      exchange.messages.push({ role: "user", timestamp: Date.now(),
        content: "Submit the required tool call: " + choices + ". Plain text is private and cannot complete this stage." });
      return { exchange };
    }
    const mixed = batch.length > 1 && batch.some(call => this.#completion.has(call.name));
    const malformed = batch.some(call => !!call.argumentsError);
    if (config.kind === "plan" && batch.some(call => !this.#completion.has(call.name) && !steering?.lookups.has(call.name) &&
        !allowed.has(call.name) && config.availableHostToolNames.has(call.name))) this.#attemptedAction = true;

    const delivered: [string, Message][] = [];
    for (let i = 0; i < batch.length;) {
      signal.throwIfAborted();
      const start = i;
      const call = batch[i++];
      try {
        if (mixed) throw new Error("Call a completion tool alone in a separate response.");
        if (call.argumentsError) throw new Error(call.argumentsError);
        if (malformed) throw new Error("This batch contained invalid arguments. No tools ran. Submit complete calls.");
        if (this.#completion.has(call.name)) return { completed: await options.complete(call) };
        if (options.closeStage) throw new Error("Conclude this stage with " + choices + ".");
        const lookup = steering?.lookups.get(call.name);
        if (lookup) {
          const page = lookup.read(call);
          const key = call.name + ":" + page.key;
          const message = toolResult(call, [{ type: "text", text: page.text }]);
          if (this.#pages.has(key)) exchange.repeatedLookups++;
          delivered.push([key, message]);
          exchange.messages.push(message);
          continue;
        }
        if (!allowed.has(call.name)) throw new Error("Tool unavailable for this role: " + call.name);
        if (!config.isReadAllowed(call.name)) options.guardReplay?.(call);
        // A write, shell command or sequential tool is a barrier in both directions.
        if (parallel.has(call.name)) while (i < batch.length && parallel.has(batch[i].name)) i++;
        await this.#hostCalls(exchange, batch.slice(start, i), options.visibleEvidenceIds);
      } catch (error) {
        signal.throwIfAborted();
        // A scheduler failure cannot safely be represented by a single tool result.
        if (i > start + 1) throw error;
        const message = error instanceof Error ? error.message : String(error);
        exchange.issue = { name: call.name, message };
        exchange.messages.push(toolResult(call, [{ type: "text", text: message }], true));
      }
    }
    for (const [key, page] of delivered) this.#pages.set(key, page);
    // A read-only batch goes straight to the next request, whose waiting snapshot
    // already carries the settled ledger before any provider I/O. Publish write
    // and sequential boundaries immediately, including when packing fails.
    if (batch.some(call => allowed.has(call.name) && !parallel.has(call.name))) publish();
    return { exchange };
  }
}
