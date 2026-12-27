import { createHash } from "node:crypto";
import type { ImageContent, TextContent, ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { Plan, Review } from "./contracts.ts";
import type { CommandRequirement } from "./criteria.ts";
import { waitForReadOnly } from "./deadline.ts";
import { displayText } from "./diagnostics.ts";
import {
  checkReview, commandChecks, commandDigest, formatEvidenceObservation, formatRequiredCommandEvidence, prioritizeReviewEvidence,
  validateDirectAnswerEvidence, type Evidence,
} from "./evidence-checks.ts";
import { clip, clipOneLine } from "./format.ts";
import { WRITE_TOOLS, describeToolCall, extractWriteTargetPath, isShellTool, targetArgument } from "./host-tools.ts";
import { toolUpdates } from "./live-stream.ts";
import type { Activity, BatchProgress, LiveActivity, Operation, Stage } from "./workflow-state.ts";
import { targetFileFingerprint, workspaceFingerprint, type WorkspaceFileCache } from "./workspace.ts";

export { extractCriterionKeywords, findCriterionCheck } from "./criteria.ts";
export {
  checkReview, formatEvidenceHeader, formatEvidenceObservation, prioritizeReviewEvidence, validateDirectAnswerEvidence,
  type Evidence,
} from "./evidence-checks.ts";
export { READ_TOOLS, WRITE_TOOLS, describeToolCall } from "./host-tools.ts";
export const DEDUP_READ_MIN_CHARS = 1024;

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
  key?: string;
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
        if (intactEvidenceIds.has(id)) return { repeated, key, digest: hash, previousEvidenceId: id };
      }
    }
    return { repeated, key, digest: hash };
  }

  remember(toolName: string, args: Record<string, unknown>, digest: string, evidenceId?: string): void {
    this.rememberRead(callKey(toolName, args), digest, evidenceId);
  }

  rememberRead(key: string, digest: string, evidenceId?: string): void {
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

function actionKey(call: ToolCall) {
  // Timeout and presentation changes do not make a shell command a new operation.
  return isShellTool(call.name) ? callKey(call.name, { command: call.arguments.command }) : callKey(call.name, call.arguments);
}

type ToolHost = Pick<ExtensionToolContext, "cwd" | "executeTool">;

type ToolExecutionOptions = {
  ctx: ToolHost;
  nodeIndex: number;
  acceptsImages: boolean;
  readTracker: ReadLoopTracker;
  signal: AbortSignal;
  onStart: (label: string, detail?: string, batch?: BatchProgress) => void;
  onProgress?: (change: LiveActivity) => void;
  visibleEvidenceIds?: ReadonlySet<string>;
  dedupMinChars?: number;
};

type ToolOutcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;
type HostResult = ({ outcome: ToolOutcome; error?: never } | { outcome?: never; error: Error }) & { preview?: string };

export type RecordedResult = {
  content: (TextContent | ImageContent)[];
  isError: boolean;
  repeated: boolean;
  alreadyVisible: boolean;
  folded: boolean;
  foldedFrom?: string;
  record: Evidence;
  /** Actual fingerprint change; a conservative revision bump alone doesn't prove progress. */
  workspaceChanged: boolean;
  /** Hash of the exact read arguments, including offset/range. Never derived from clipped display text. */
  readKey?: string;
  failureKey?: string;
  error?: Error;
};

function hostError(result: HostResult): boolean {
  return Boolean(result.error || result.outcome?.isError || result.outcome?.result.isError);
}

function shellExitCode(call: ToolCall, outcome?: ToolOutcome): number | undefined {
  const metadata = outcome?.result.structuredContent;
  if (isShellTool(call.name) && outcome?.toolCall?.name === call.name &&
    metadata && typeof metadata === "object" && "exit_code" in metadata &&
    typeof metadata.exit_code === "number" && Number.isInteger(metadata.exit_code)) {
    return metadata.exit_code;
  }
}

async function dispatch(
  ctx: ToolHost, call: ToolCall, signal: AbortSignal, publish?: ToolExecutionOptions["onProgress"],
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

function successfulCommand(call: ToolCall, command: unknown, outcome?: ToolOutcome): boolean {
  // Pi provides exit_code as structured host metadata, separate from stdout/stderr.
  return typeof command === "string" && outcome?.durationMs !== undefined &&
    shellExitCode(call, outcome) === 0 && outcome.toolCall.arguments.command === command;
}

/** Owns the evidence, revision, and operation ledger so mutations and revision bumps stay atomic. */
export class EvidenceLedger {
  readonly #startEvidenceId: number;
  #revision = 0;
  #entries: Evidence[] = [];
  readonly #operations: Operation[] = [];
  readonly #dispatchedActions = new Map<string, string>();
  readonly #nodeOpCounts: number[] = [];
  readonly #workspaceCache: WorkspaceFileCache = new Map();
  #opsSnapshot?: readonly Operation[];
  #countsSnapshot?: readonly number[];
  #recentOutput?: Activity["recentOutput"];

  constructor(startEvidenceId = 1) {
    this.#startEvidenceId = Number.isInteger(startEvidenceId) && startEvidenceId >= 1 ? startEvidenceId : 1;
  }

  /** Freeze only fingerprints, including tools which threw after dispatch. Never retry an uncertain write. */
  recoveryGuard() {
    const earlier = new Map(this.#dispatchedActions);
    return (call: ToolCall) => {
      const id = earlier.get(actionKey(call));
      if (id) throw new Error("Already dispatched as " + id + " before recovery. Check its outcome and continue without replaying it.");
    };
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

  get recentOutput() {
    return this.#recentOutput;
  }

  /** Keep the original audit log and ID sequence, but only pass verifiable file reads across an approval wait. */
  retainPlanningReads(current: ReadonlySet<string>): boolean {
    const count = this.#entries.length;
    this.#entries = this.#entries.filter(entry => entry.tool === "read" && current.has(entry.id));
    return this.#entries.length !== count;
  }

  operationsSnapshot(limit = this.#operations.length): readonly Operation[] {
    const length = Math.min(limit, this.#operations.length);
    if (this.#opsSnapshot?.length !== length) {
      this.#opsSnapshot = this.#operations.slice(this.#operations.length - length);
    }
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
    workspaceChanged?: boolean;
    attemptedCommand?: string;
    commandSucceeded?: boolean;
    exitCode?: number;
  }): Evidence {
    const {
      toolCall, output, isError, advanceRevision, durationMs, fingerprintMs, interrupted, interruptedTarget, interruptedCommand, attemptedCommand, commandSucceeded,
    } = params;
    const { state, ...op } = this.#operations[index];
    if (state !== "running") throw new Error(`Operation ${op.id} was already settled.`);
    if (advanceRevision) this.#revision++;
    const attemptDigest = attemptedCommand === undefined ? undefined : commandDigest(attemptedCommand);
    const record: Evidence = {
      id: op.id,
      tool: op.tool,
      target: op.target,
      detail: op.detail,
      args: clip(JSON.stringify(toolCall.arguments), 2400),
      result: output,
      error: isError,
      revision: this.#revision,
      mutated: advanceRevision,
      ...(interrupted ? { interrupted } : {}),
      ...(attemptDigest ? { attemptDigest } : {}),
      ...(commandSucceeded ? { commandDigest: attemptDigest } : {}),
    };
    this.#entries.push(record);
    const effect = !advanceRevision ? undefined : params.workspaceChanged ? "changed" :
      !isError && WRITE_TOOLS.has(op.tool) ? "write" : "unknown";
    this.#operations[index] = {
      ...op,
      error: isError,
      durationMs,
      ...(effect ? { workspaceEffect: effect } : {}),
      ...(params.exitCode !== undefined ? { exitCode: params.exitCode } : {}),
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
    const exitCode = shellExitCode(toolCall, outcome);
    const isError = hostError(host) || (exitCode !== undefined && exitCode !== 0);
    const raw = outcome?.result.content ?? [];
    const text = error?.message ?? raw.filter(b => b.type === "text").map(b => b.text).join("\n");
    const output = exitCode !== undefined && exitCode !== 0 ? `[exit_code=${exitCode}]\n${text}` : text;
    const images = raw.filter(b => b.type === "image");
    const readCheck = mayMutate
      ? { repeated: false }
      : readTracker.check(toolCall.name, toolCall.arguments, isError, raw, visibleEvidenceIds);
    const alreadyVisible = Boolean(readCheck.previousEvidenceId);
    const folded = alreadyVisible && !images.length && output.length >= dedupMinChars;

    const diff = outcome?.result.details?.diff;
    const record = this.#settleOperation(operation, {
      toolCall, output: output + (typeof diff === "string" ? "\n" + diff : ""),
      isError, advanceRevision, workspaceChanged, durationMs, fingerprintMs, exitCode,
      attemptedCommand: isShellTool(toolCall.name) && typeof command === "string" ? command : undefined,
      commandSucceeded: !isError && successfulCommand(toolCall, command, outcome),
    });
    this.#recentOutput = host.preview ? { id: record.id, output: host.preview } : undefined;
    const envelopeOutput = folded
      ? `[Unchanged content already shown in ${readCheck.previousEvidenceId}]`
      : output;
    const outputReduced = folded || (!acceptsImages && images.length > 0);
    // A folded result may need to be restored if packing displaces its source.
    // Only an intact ID in the outbound request qualifies as a visible copy.
    if (readCheck.key && readCheck.digest) {
      readTracker.rememberRead(readCheck.key, readCheck.digest, !outputReduced || folded ? record.id : undefined);
    }
    const content: (TextContent | ImageContent)[] = [
      { type: "text", text: JSON.stringify({ evidenceId: record.id, isError, output: envelopeOutput, ...(outputReduced ? { outputReduced } : {}) }) },
    ];
    if (acceptsImages) content.push(...images);
    const failureKey = isError ? digest(JSON.stringify([callKey(toolCall.name, toolCall.arguments), output, beforeFingerprint])) : undefined;
    return {
      content, isError, repeated: readCheck.repeated, readKey: readCheck.key, alreadyVisible, folded,
      ...(folded ? { foldedFrom: readCheck.previousEvidenceId } : {}),
      record, workspaceChanged, failureKey, error,
    };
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
        return await (writeTarget
          ? targetFileFingerprint(ctx.cwd, writeTarget, signal)
          : workspaceFingerprint(ctx.cwd, signal, this.#workspaceCache));
      } finally {
        fingerprintTotalMs += performance.now() - start;
      }
    };
    const beforeFingerprint = mayMutate ? await captureFingerprint() : null;
    signal.throwIfAborted();

    // Reserve an ID only at dispatch. A still-running write may have changed disk before it returns.
    const operation = mayMutate ? this.#beginOperation(toolCall.name, nodeIndex, desc) : undefined;
    if (operation !== undefined) this.#dispatchedActions.set(actionKey(toolCall), this.#operations[operation].id);
    const toolStart = performance.now();
    const host = mayMutate
      ? await dispatch(ctx, toolCall, signal, params.onProgress)
      : await waitForReadOnly(signal, () => dispatch(ctx, toolCall, signal, params.onProgress));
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
          attemptedCommand: shell && typeof command === "string" ? command : undefined,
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

  /** Submit all reads to Pi's nested tool scheduler, then record evidence in call order. */
  async executeReadBatch(params: ToolExecutionOptions & {
    toolCalls: readonly ToolCall[];
  }): Promise<Array<RecordedResult & { toolCall: ToolCall }>> {
    const {
      ctx, toolCalls, nodeIndex, acceptsImages, readTracker, signal, onStart,
      visibleEvidenceIds, dedupMinChars = DEDUP_READ_MIN_CHARS,
    } = params;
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

    return rawResults.map((raw, idx) => {
      const toolCall = toolCalls[idx];
      const operation = this.#beginOperation(toolCall.name, nodeIndex, describeToolCall(toolCall.name, toolCall.arguments));
      return { toolCall, ...this.#finalizeOutcome({
        toolCall, operation, ...raw, mayMutate: false, advanceRevision: false, workspaceChanged: false,
        acceptsImages, readTracker, visibleEvidenceIds, dedupMinChars,
      }) };
    });
  }

  observationsForStage(stage: Stage, criteria?: string[], alreadyVisible?: ReadonlySet<string>) {
    if (stage === "review") {
      return prioritizeReviewEvidence(this.#entries, criteria ?? [], this.#revision, alreadyVisible);
    }
    return { observations: this.#entries.map(formatEvidenceObservation), validIndex: [] };
  }

  get hasInterruptedOperations(): boolean {
    return this.#entries.some(e => e.interrupted);
  }

  formatRecentActions(labels: { actionFailed: string; actionDone: string; actionInterrupted: string; actionSeparator: string }): string {
    const recent = this.#entries.slice(-6);
    // Prioritize uncertain dispatches in the summary. Exact destinations are handed off separately.
    return [...recent.filter(e => e.interrupted), ...recent.filter(e => !e.interrupted)]
      .map(e => {
        const target = e.interrupted && e.target ? clipOneLine(e.target, 300) : e.target;
        const status = e.interrupted ? labels.actionInterrupted : e.error ? labels.actionFailed : labels.actionDone;
        return [e.id, e.tool, target].filter(Boolean).join(" ") + status;
      })
      .join(labels.actionSeparator);
  }

  commandChecks(bindings: readonly CommandRequirement[]) {
    return commandChecks(bindings, this.#entries, this.#revision);
  }

  requiredCommandEvidence(bindings: readonly CommandRequirement[]): string {
    return formatRequiredCommandEvidence(bindings, this.#entries, this.#revision);
  }

  modifiedSummary(): string {
    const modified = this.#entries.filter(e => e.mutated);
    const uniqueTargets = [...new Set(modified.map(e => [e.tool, e.target].filter(Boolean).join(" ")).filter(Boolean))];
    if (!uniqueTargets.length) return "(none)";
    return uniqueTargets.join(", ");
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
