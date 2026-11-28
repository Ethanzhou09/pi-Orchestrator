import { createHash } from "node:crypto";
import type { ImageContent, TextContent, ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { mapConcurrent } from "./concurrency.ts";
import type { Plan, Review } from "./contracts.ts";
import type { CommandRequirement } from "./criteria.ts";
import {
  checkReview, commandDigest, formatEvidenceObservation, formatRequiredCommandEvidence, prioritizeReviewEvidence,
  validateDirectAnswerEvidence, type Evidence,
} from "./evidence-checks.ts";
import { clip, clipOneLine } from "./format.ts";
import { WRITE_TOOLS, describeToolCall, extractWriteTargetPath, isShellTool, targetArgument } from "./host-tools.ts";
import type { Operation, Stage } from "./workflow-state.ts";
import { targetFileFingerprint, workspaceFingerprint } from "./workspace.ts";

export { extractCriterionKeywords, findCriterionCheck } from "./criteria.ts";
export {
  checkReview, formatEvidenceHeader, formatEvidenceObservation, prioritizeReviewEvidence, validateDirectAnswerEvidence,
  type Evidence,
} from "./evidence-checks.ts";
export { READ_TOOLS, WRITE_TOOLS, describeToolCall } from "./host-tools.ts";
export const DEDUP_READ_MIN_CHARS = 1024;
export const READ_BATCH_CONCURRENCY = 4;

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function callKey(name: string, args: Record<string, unknown>): string {
  // Tool arguments are JSON. Object key order (including nested objects) is not significant.
  return digest(JSON.stringify([name, args], (_key, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
    : value));
}

export type ReadCheckResult = {
  repeated: boolean;
  digest?: string;
  /** A matching copy that was intact in the request that produced this call. */
  previousEvidenceId?: string;
};

/** Track content equality separately from the presence of full copies in the model's context. */
export class ReadLoopTracker {
  readonly #lastDigests = new Map<string, string>();
  readonly #fullCopies = new Map<string, Set<string>>();

  clear(): void {
    this.#lastDigests.clear();
    this.#fullCopies.clear();
  }

  /** Packed exchanges cannot resurrect discarded output. Keep copy IDs only for the current window. */
  retainVisibleCopies(intactEvidenceIds: ReadonlySet<string>): void {
    for (const [key, copies] of this.#fullCopies) {
      for (const id of copies) if (!intactEvidenceIds.has(id)) copies.delete(id);
      if (!copies.size) this.#fullCopies.delete(key);
    }
  }

  check(
    toolName: string, args: Record<string, unknown>, isError: boolean, rawContent: unknown,
    intactEvidenceIds?: ReadonlySet<string>,
  ): ReadCheckResult {
    const key = callKey(toolName, args);
    if (isError) {
      this.#lastDigests.delete(key);
      this.#fullCopies.delete(key);
      return { repeated: false };
    }
    const hash = digest(JSON.stringify(rawContent));
    const repeated = this.#lastDigests.get(key) === hash;
    if (repeated && intactEvidenceIds) {
      for (const id of this.#fullCopies.get(key) ?? []) {
        if (intactEvidenceIds.has(id)) return { repeated, digest: hash, previousEvidenceId: id };
      }
    }
    return { repeated, digest: hash };
  }

  remember(toolName: string, args: Record<string, unknown>, digest: string, evidenceId?: string): void {
    const key = callKey(toolName, args);
    if (this.#lastDigests.get(key) !== digest) {
      this.#lastDigests.set(key, digest);
      this.#fullCopies.delete(key);
    }
    if (evidenceId) {
      const copies = this.#fullCopies.get(key);
      if (copies) copies.add(evidenceId);
      else this.#fullCopies.set(key, new Set([evidenceId]));
    }
  }

  record(toolName: string, args: Record<string, unknown>, isError: boolean, rawContent: unknown, evidenceId = ""): boolean {
    const res = this.check(toolName, args, isError, rawContent);
    if (!isError && res.digest && (!res.repeated || evidenceId)) {
      this.remember(toolName, args, res.digest, evidenceId);
    }
    return res.repeated;
  }
}

type ToolHost = Pick<ExtensionToolContext, "cwd" | "executeTool">;

type ToolExecutionOptions = {
  ctx: ToolHost;
  nodeIndex: number;
  acceptsImages: boolean;
  readTracker: ReadLoopTracker;
  signal: AbortSignal;
  onStart: (label: string, detail?: string) => void;
  visibleEvidenceIds?: ReadonlySet<string>;
  dedupMinChars?: number;
};

type ToolOutcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;
type HostResult = { outcome: ToolOutcome; error?: never } | { outcome?: never; error: Error };

export type RecordedResult = {
  content: (TextContent | ImageContent)[];
  isError: boolean;
  repeated: boolean;
  alreadyVisible: boolean;
  folded: boolean;
  record: Evidence;
  /** Actual fingerprint change; a conservative revision bump alone doesn't prove progress. */
  workspaceChanged: boolean;
  failureKey?: string;
  error?: Error;
};

function hostError(result: HostResult): boolean {
  return Boolean(result.error || result.outcome?.isError || result.outcome?.result.isError);
}

async function dispatch(ctx: ToolHost, call: ToolCall, signal: AbortSignal): Promise<HostResult> {
  try {
    return { outcome: await ctx.executeTool(call.name, call.arguments, { signal }) };
  } catch (err) {
    return { error: err instanceof Error ? err : new Error(String(err)) };
  }
}

function successfulCommand(call: ToolCall, command: unknown, outcome?: ToolOutcome): string | undefined {
  // Pi provides exit_code as structured host metadata, separate from stdout/stderr.
  const metadata = outcome?.result.structuredContent;
  if (isShellTool(call.name) && typeof command === "string" && outcome?.durationMs !== undefined &&
    outcome.toolCall.name === call.name && outcome.toolCall.arguments.command === command &&
    metadata && typeof metadata === "object" && "exit_code" in metadata && metadata.exit_code === 0) {
    return commandDigest(command);
  }
}

/** Owns the evidence, revision, and operation ledger so mutations and revision bumps stay atomic. */
export class EvidenceLedger {
  readonly #startEvidenceId: number;
  #revision = 0;
  readonly #entries: Evidence[] = [];
  readonly #operations: Operation[] = [];
  readonly #nodeOpCounts: number[] = [];
  #opsSnapshot?: readonly Operation[];
  #countsSnapshot?: readonly number[];

  constructor(startEvidenceId = 1) {
    this.#startEvidenceId = Number.isInteger(startEvidenceId) && startEvidenceId >= 1 ? startEvidenceId : 1;
  }

  get nextEvidenceId(): number {
    return this.#startEvidenceId + this.#operations.length;
  }

  get revision(): number {
    return this.#revision;
  }

  get entries(): readonly Evidence[] {
    return this.#entries;
  }

  get operations(): readonly Operation[] {
    return this.#operations;
  }

  operationsSnapshot(): readonly Operation[] {
    if (!this.#opsSnapshot) this.#opsSnapshot = [...this.#operations];
    return this.#opsSnapshot;
  }

  nodeOperationCountsSnapshot(): readonly number[] {
    if (!this.#countsSnapshot) {
      this.#countsSnapshot = Array.from({ length: this.#nodeOpCounts.length }, (_, i) => this.#nodeOpCounts[i] ?? 0);
    }
    return this.#countsSnapshot;
  }

  #beginOperation(tool: string, node: number, desc: ReturnType<typeof describeToolCall>): number {
    const index = this.#operations.length;
    this.#operations.push({ id: `E${this.#startEvidenceId + index}`, tool, ...desc, node, error: false, state: "running" });
    this.#nodeOpCounts[node] = (this.#nodeOpCounts[node] ?? 0) + 1;
    this.#opsSnapshot = undefined;
    this.#countsSnapshot = undefined;
    return index;
  }

  #settleOperation(index: number, params: {
    toolCall: ToolCall;
    output: string;
    isError: boolean;
    advanceRevision: boolean;
    durationMs: number;
    fingerprintMs?: number;
    interrupted?: true;
    interruptedTarget?: string;
    interruptedCommand?: string;
    commandDigest?: string;
  }): Evidence {
    const {
      toolCall, output, isError, advanceRevision, durationMs, fingerprintMs, interrupted, interruptedTarget, interruptedCommand, commandDigest,
    } = params;
    const { state, ...op } = this.#operations[index];
    if (state !== "running") throw new Error(`Operation ${op.id} was already settled.`);
    if (advanceRevision) this.#revision++;
    const record: Evidence = {
      id: op.id,
      tool: op.tool,
      target: op.target,
      detail: op.detail,
      args: clip(JSON.stringify(toolCall.arguments), 2400),
      result: clip(output, 4000),
      error: isError,
      revision: this.#revision,
      mutated: advanceRevision,
      ...(interrupted ? { interrupted } : {}),
      ...(commandDigest ? { commandDigest } : {}),
    };
    this.#entries.push(record);
    this.#operations[index] = {
      ...op,
      error: isError,
      durationMs,
      ...(fingerprintMs !== undefined ? { fingerprintMs } : {}),
      ...(interrupted ? { state: "interrupted" } : {}),
      ...(interrupted && interruptedTarget !== undefined ? { interruptedTarget } : {}),
      ...(interrupted && interruptedCommand !== undefined ? { interruptedCommand } : {}),
    };
    this.#opsSnapshot = undefined;
    return record;
  }

  #finalizeOutcome(params: {
    toolCall: ToolCall;
    operation: number;
    durationMs: number;
    host: HostResult;
    mayMutate: boolean;
    advanceRevision: boolean;
    workspaceChanged: boolean;
    beforeFingerprint?: string | null;
    command?: unknown;
    fingerprintMs?: number;
    acceptsImages: boolean;
    readTracker: ReadLoopTracker;
    visibleEvidenceIds?: ReadonlySet<string>;
    dedupMinChars: number;
  }): RecordedResult {
    const {
      toolCall, operation, durationMs, host, mayMutate, advanceRevision, workspaceChanged, beforeFingerprint, command, fingerprintMs,
      acceptsImages, readTracker, visibleEvidenceIds, dedupMinChars,
    } = params;
    const { outcome, error } = host;
    const isError = hostError(host);
    const raw = outcome?.result.content ?? [];
    const output = error?.message ?? raw.filter(b => b.type === "text").map(b => b.text).join("\n");
    const images = raw.filter(b => b.type === "image");
    const readCheck = mayMutate
      ? { repeated: false }
      : readTracker.check(toolCall.name, toolCall.arguments, isError, raw, visibleEvidenceIds);
    const alreadyVisible = Boolean(readCheck.previousEvidenceId);
    const folded = alreadyVisible && !images.length && output.length >= dedupMinChars;

    const diff = outcome?.result.details?.diff;
    const record = this.#settleOperation(operation, {
      toolCall, output: output + (typeof diff === "string" ? "\n" + diff : ""),
      isError, advanceRevision, durationMs, fingerprintMs,
      commandDigest: isError ? undefined : successfulCommand(toolCall, command, outcome),
    });
    const envelopeOutput = folded
      ? `[Unchanged content already shown in ${readCheck.previousEvidenceId}]`
      : clip(output, 48000);
    const outputReduced = folded || output.length > 48000 || (!acceptsImages && images.length > 0);
    // Even an unchanged short result is a new full copy. It can outlive the older one after packing.
    if (readCheck.digest) {
      readTracker.remember(toolCall.name, toolCall.arguments, readCheck.digest, outputReduced ? undefined : record.id);
    }
    const content: (TextContent | ImageContent)[] = [
      { type: "text", text: JSON.stringify({ evidenceId: record.id, isError, output: envelopeOutput, ...(outputReduced ? { outputReduced } : {}) }) },
    ];
    if (acceptsImages) content.push(...images);
    const failureKey = isError ? digest(JSON.stringify([callKey(toolCall.name, toolCall.arguments), output, beforeFingerprint])) : undefined;
    return { content, isError, repeated: readCheck.repeated, alreadyVisible, folded, record, workspaceChanged, failureKey, error };
  }

  async executeAndRecordTool(params: ToolExecutionOptions & {
    toolCall: ToolCall;
    isReadAllowed: (name: string) => boolean;
  }): Promise<RecordedResult> {
    const {
      ctx, toolCall, nodeIndex, isReadAllowed, acceptsImages, readTracker, signal, onStart,
      visibleEvidenceIds, dedupMinChars = DEDUP_READ_MIN_CHARS,
    } = params;
    signal.throwIfAborted();
    const desc = describeToolCall(toolCall.name, toolCall.arguments);
    onStart([toolCall.name, desc.target].filter(Boolean).join(" "), desc.detail);
    signal.throwIfAborted();

    const mayMutate = !isReadAllowed(toolCall.name);
    const command = toolCall.arguments.command;
    const shell = isShellTool(toolCall.name);
    const writeTarget = mayMutate ? extractWriteTargetPath(toolCall.name, toolCall.arguments) : undefined;
    // Capture the exact destination or command before dispatch. Don't infer paths from shell syntax.
    const interruptedTarget = mayMutate && !shell
      ? writeTarget ?? targetArgument(toolCall.arguments, ["path", "file_path", "url", "target", "name"])
      : undefined;
    let fingerprintTotalMs = 0;
    const captureFingerprint = async () => {
      const start = performance.now();
      try {
        return await (writeTarget ? targetFileFingerprint(ctx.cwd, writeTarget, signal) : workspaceFingerprint(ctx.cwd, signal));
      } finally {
        fingerprintTotalMs += performance.now() - start;
      }
    };
    const beforeFingerprint = mayMutate ? await captureFingerprint() : null;
    signal.throwIfAborted();

    // Reserve an ID only at dispatch. A still-running write may have changed disk before it returns.
    const operation = mayMutate ? this.#beginOperation(toolCall.name, nodeIndex, desc) : undefined;
    const toolStart = performance.now();
    const host = await dispatch(ctx, toolCall, signal);
    const durationMs = Math.round(performance.now() - toolStart);
    let advanceRevision = false;
    let workspaceChanged = false;
    try {
      signal.throwIfAborted();
      if (mayMutate) {
        if (WRITE_TOOLS.has(toolCall.name) && !hostError(host)) {
          advanceRevision = true; // successful explicit write is conservatively a new revision
        } else if (beforeFingerprint === null) {
          advanceRevision = true;
        } else {
          const afterFingerprint = await captureFingerprint();
          workspaceChanged = afterFingerprint !== null && beforeFingerprint !== afterFingerprint;
          advanceRevision = workspaceChanged || afterFingerprint === null;
        }
      }
      signal.throwIfAborted();
    } catch (err) {
      if (operation !== undefined) {
        readTracker.clear();
        this.#settleOperation(operation, {
          toolCall, durationMs, fingerprintMs: Math.round(fingerprintTotalMs), isError: true, advanceRevision: true,
          output: signal.aborted ? "Interrupted after dispatch. Check the target before retrying." : String(err),
          interrupted: signal.aborted ? true : undefined,
          interruptedTarget,
          interruptedCommand: shell && typeof command === "string" ? command : undefined,
        });
      }
      throw err;
    }
    if (advanceRevision) readTracker.clear();

    return this.#finalizeOutcome({
      toolCall, operation: operation ?? this.#beginOperation(toolCall.name, nodeIndex, desc),
      host, mayMutate, advanceRevision, workspaceChanged, beforeFingerprint, durationMs, command,
      fingerprintMs: mayMutate ? Math.round(fingerprintTotalMs) : undefined,
      acceptsImages, readTracker, visibleEvidenceIds, dedupMinChars,
    });
  }

  /** Execute a batch of built-in read-only tool calls with bounded concurrency and deterministic commit order. */
  async executeReadBatch(params: ToolExecutionOptions & {
    toolCalls: readonly ToolCall[];
    concurrency?: number;
  }): Promise<Array<RecordedResult & { toolCall: ToolCall }>> {
    const {
      ctx, toolCalls, nodeIndex, acceptsImages, readTracker, signal, onStart,
      visibleEvidenceIds, dedupMinChars = DEDUP_READ_MIN_CHARS, concurrency = READ_BATCH_CONCURRENCY,
    } = params;
    if (!toolCalls.length) return [];

    const firstDesc = describeToolCall(toolCalls[0].name, toolCalls[0].arguments);
    const labelBase = [toolCalls[0].name, firstDesc.target].filter(Boolean).join(" ");
    onStart(toolCalls.length > 1 ? `${labelBase} (+${toolCalls.length - 1})` : labelBase, firstDesc.detail);

    const rawResults = await mapConcurrent(toolCalls, concurrency, signal, async toolCall => {
      const start = performance.now();
      const host = await dispatch(ctx, toolCall, signal);
      return { host, durationMs: Math.round(performance.now() - start) };
    });

    return rawResults.map((raw, idx) => {
      const toolCall = toolCalls[idx];
      const operation = this.#beginOperation(toolCall.name, nodeIndex, describeToolCall(toolCall.name, toolCall.arguments));
      return { toolCall, ...this.#finalizeOutcome({
        toolCall, operation, ...raw, mayMutate: false, advanceRevision: false, workspaceChanged: false,
        acceptsImages, readTracker, visibleEvidenceIds, dedupMinChars,
      }) };
    });
  }

  observationsForStage(stage: Stage, criteria?: string[]): { observations: string[]; validIndex: string[] } {
    if (stage === "review") {
      return prioritizeReviewEvidence(this.#entries, criteria ?? [], this.#revision);
    }
    return { observations: this.#entries.map(formatEvidenceObservation), validIndex: [] };
  }

  get hasInterruptedOperations(): boolean {
    return this.#entries.some(e => e.interrupted);
  }

  formatRecentActions(labels: { actionFailed: string; actionDone: string; actionInterrupted: string }): string {
    const recent = this.#entries.slice(-6);
    // Prioritize uncertain dispatches in the summary. Exact destinations are handed off separately.
    return [...recent.filter(e => e.interrupted), ...recent.filter(e => !e.interrupted)]
      .map(e => {
        const target = e.interrupted
          ? (e.target && !isShellTool(e.tool) ? clipOneLine(e.target, 300) : clipOneLine(clip(e.args, 300), 340))
          : e.target;
        const status = e.interrupted ? labels.actionInterrupted : e.error ? labels.actionFailed : labels.actionDone;
        return [e.id, e.tool, target].filter(Boolean).join(" ") + status;
      })
      .join("、");
  }

  requiredCommandEvidence(bindings: readonly CommandRequirement[]): string {
    return formatRequiredCommandEvidence(bindings, this.#entries, this.#revision);
  }

  modifiedSummary(): string {
    const modified = this.#entries.filter(e => e.mutated);
    const uniqueTargets = [...new Set(modified.map(e => [e.tool, e.target].filter(Boolean).join(" ")).filter(Boolean))];
    if (!uniqueTargets.length) return "(none)";
    return uniqueTargets.slice(0, 20).join(", ") + (uniqueTargets.length > 20 ? ` (+${uniqueTargets.length - 20} more)` : "");
  }

  validateDirectAnswer(
    refs: readonly string[],
    isReadAllowed: (name: string) => boolean,
    priorValidReadIds?: ReadonlySet<string>,
  ): void {
    validateDirectAnswerEvidence(this.#entries, refs, isReadAllowed, priorValidReadIds);
  }

  validateReview(review: Review, plan: Plan): void {
    checkReview(review, plan, this.#entries, this.#revision);
  }
}
