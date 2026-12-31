import { validateToolArguments, type AssistantMessage, type Message, type ToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { AskUserResponse } from "./ask-user.ts";
import { askUserTool, collectTool, delegateTool, stageFileTool, updateStepsTool, type AskQuestion, type TaskStep } from "./contracts.ts";
import { ReadLoopTracker, type EvidenceLedger, type RecordedResult } from "./evidence.ts";
import { capturePlanReadVersions, hashText, type PlanReadRecord } from "./planner-thread.ts";
import type { StageConfig } from "./stage-config.ts";
import type { DispatchOptions } from "./tool-dispatch.ts";
import type { LiveActivity } from "./workflow-state.ts";

export type WorkerReply = { worker: string; summary: string; evidence: string[]; observations: string[]; error?: true };
export type Delegate = {
  run: (calls: ToolCall[], guard?: (call: ToolCall) => void) => Promise<WorkerReply[]>;
  pending: () => boolean;
  collect: () => Promise<WorkerReply[]>;
  dispose: () => Promise<void>;
  incomplete: () => boolean;
};
export type LocalTools = {
  workerId?: string;
  delegate?: Delegate;
  stageFile?: (call: ToolCall) => string;
  onSteps?: (steps: TaskStep[], focus?: string) => void;
  askUser?: (questions: AskQuestion[]) => Promise<AskUserResponse>;
};
type Setup = Pick<DispatchOptions, "ctx" | "signal"> & LocalTools & {
  config: StageConfig;
  ledger: EvidenceLedger;
  nodeIndex: () => number;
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
  localKey?: string;
  backgroundStart?: true;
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
  #backgroundGoals?: string[];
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
    const options = { ...this.#execution, nodeIndex: this.#execution.nodeIndex(), workerId: this.#setup.workerId, visibleEvidenceIds };
    if (config.parallelReadNames.has(calls[0].name)) recordReads(calls.length);
    if (calls.length > 1) {
      const reads = await ledger.executeReadBatch({ ...options, toolCalls: calls });
      for (const item of reads) this.#record(exchange, item.toolCall, item, versions);
    } else {
      const item = await ledger.executeAndRecordTool({ ...options, toolCall: calls[0], isReadAllowed: config.isReadAllowed });
      this.#record(exchange, calls[0], item, versions);
    }
  }

  // New worker and evidence IDs alone do not constitute progress. Compare the
  // assignment, observations and summary without retaining another copy of them.
  #readBatchKey(goals: string[], replies: WorkerReply[]) {
    const jobs = new Map(replies.map((r, i) => [r.worker, i]));
    const items = replies.map(() => [] as string[]);
    for (const entry of this.#setup.ledger.entries) {
      const index = entry.workerId && jobs.get(entry.workerId);
      if (typeof index === "number") {
        items[index].push(JSON.stringify([entry.tool, entry.args, entry.error, entry.revision, hashText(entry.result)]));
      }
    }
    const summaries = replies.map(r => r.summary.replace(/\b([EW])\d+\b/g, "$1"));
    return hashText(JSON.stringify([goals, items, summaries]));
  }

  async #delegate(calls: ToolCall[], exchange: ToolExchange, closed: boolean, guard?: (call: ToolCall) => void) {
    const {config, signal, delegate} = this.#setup;
    try {
      if (closed || !config.adaptive || !delegate) throw new Error("Delegation is unavailable for this role.");
      if (calls.some(call => call.name !== delegateTool.name || call.argumentsError)) {
        throw new Error("Send only complete delegate calls in this batch. No tools ran.");
      }
      const results = await delegate.run(calls, guard);
      signal.throwIfAborted();
      if (results.length !== calls.length) throw new Error("Missing delegate result.");
      if (calls.every(c => (c.arguments.mode ?? "read") === "read")) {
        const goals = calls.map(c => String(c.arguments.task));
        if (delegate.pending()) {
          this.#backgroundGoals = goals;
          exchange.backgroundStart = true;
        } else exchange.localKey = this.#readBatchKey(goals, results);
      }
      for (const [i, result] of results.entries()) {
        exchange.messages.push(toolResult(calls[i], [{type: "text", text: JSON.stringify(result)}], !!result.error));
        if (result.error) exchange.issue = {name: delegateTool.name, message: result.summary};
      }
    } catch (error) {
      signal.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      exchange.issue = {name: delegateTool.name, message};
      for (const call of calls) exchange.messages.push(toolResult(call, [{type: "text", text: message}], true));
    }
    return {exchange};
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

    const pool = this.#setup.delegate;
    if (pool?.pending() && batch.some(call => !allowed.has(call.name) || !config.isReadAllowed(call.name))) {
      const call = batch[0];
      if (!malformed && batch.length === 1 && call.name === collectTool.name && !Object.keys(call.arguments).length) {
        const results = await pool.collect();
        signal.throwIfAborted();
        exchange.localKey = this.#readBatchKey(this.#backgroundGoals ?? [], results);
        this.#backgroundGoals = undefined;
        exchange.messages.push(toolResult(call, [{type: "text", text: JSON.stringify(results)}]));
      } else {
        const message = "Read workers are pending. Call collect_workers alone before actions or completion. No tools ran.";
        exchange.issue = {name: call.name, message};
        for (const item of batch) exchange.messages.push(toolResult(item, [{type: "text", text: message}], true));
      }
      return {exchange};
    }
    const mixedAsk = batch.some(call => call.name === askUserTool.name) &&
      batch.some(call => call.name !== askUserTool.name && call.name !== updateStepsTool.name);
    if (mixedAsk) {
      const message = "Call ask_user alone (or with update_steps). No tools ran.";
      exchange.issue = { name: askUserTool.name, message };
      for (const item of batch) exchange.messages.push(toolResult(item, [{ type: "text", text: message }], true));
      return { exchange };
    }
    if (batch.some(call => call.name === delegateTool.name)) {
      if (config.kind === "plan" && !config.adaptive) this.#attemptedAction = true;
      return this.#delegate(batch, exchange, options.closeStage, options.guardReplay);
    }
    const delivered: [string, Message][] = [];
    let onlyMeta = batch.length > 0;
    let askAnswered = false;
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
        if (call.name === updateStepsTool.name) {
          const parsed = validateToolArguments(updateStepsTool, call);
          this.#setup.onSteps?.(parsed.steps, parsed.focus);
          exchange.messages.push(toolResult(call, [{ type: "text", text: "OK" }]));
          continue;
        }
        if (call.name === askUserTool.name) {
          if (!this.#setup.askUser) throw new Error("Interactive user prompts are unavailable in this mode.");
          const parsed = validateToolArguments(askUserTool, call);
          const response = await this.#setup.askUser(parsed.questions);
          signal.throwIfAborted();
          if (response.status === "answered") askAnswered = true;
          exchange.messages.push(toolResult(call, [{ type: "text", text: JSON.stringify(response) }]));
          continue;
        }
        onlyMeta = false;
        if (call.name === stageFileTool.name && config.worker === "patch" && this.#setup.stageFile) {
          exchange.messages.push(toolResult(call, [{type: "text", text: this.#setup.stageFile(call)}]));
          continue;
        }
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
    if (!exchange.issue && batch.every(call => call.name === stageFileTool.name)) {
      exchange.localKey = hashText(JSON.stringify([batch.map(call => call.arguments),
        exchange.messages.slice(1).map(m => m.content)]));
    } else if (!exchange.issue && onlyMeta && !askAnswered) {
      exchange.localKey = hashText(JSON.stringify(batch.map(call => [call.name, call.arguments])));
    }
    // A read-only batch goes straight to the next request, whose waiting snapshot
    // already carries the settled ledger before any provider I/O. Publish write
    // and sequential boundaries immediately, including when packing fails.
    if (batch.some(call => allowed.has(call.name) && !parallel.has(call.name))) publish();
    return { exchange };
  }
}
