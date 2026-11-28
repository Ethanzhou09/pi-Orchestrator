import { createHash } from "node:crypto";
import type { ImageContent, TextContent, ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { Plan, Review } from "./contracts.ts";
import {
  criterionIdMatches, extractCriterionKeywords, findCriterionCheck, isShellTool, requiredCommandsForPlan, type CommandRequirement,
} from "./criteria.ts";
import { clip, clipOneLine } from "./format.ts";
import type { Operation, Stage } from "./workflow-state.ts";
import { targetFileFingerprint, workspaceFingerprint } from "./workspace.ts";

export { extractCriterionKeywords, findCriterionCheck };
export const READ_TOOLS = new Set(["read", "find", "grep", "ls"]);
export const WRITE_TOOLS = new Set(["edit", "write"]);
export const DEDUP_READ_MIN_CHARS = 1024;
export const READ_BATCH_CONCURRENCY = 4;

export type Evidence = {
  id: string;
  tool: string;
  target?: string;
  detail?: string;
  args: string;
  result: string;
  error: boolean;
  revision: number;
  mutated: boolean;
  interrupted?: true;
  /** Host-confirmed shell success, keyed by the exact, unabridged command argument. */
  commandDigest?: string;
};

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function commandDigest(command: string): string {
  return digest(JSON.stringify(command));
}

function callKey(name: string, args: Record<string, unknown>): string {
  // Tool arguments are JSON. Object key order (including nested objects) is not significant.
  return digest(JSON.stringify([name, args], (_key, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
    : value));
}

function targetArgument(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value;
  }
}

export function describeToolCall(name: string, args: Record<string, unknown>): { target?: string; detail?: string } {
  const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined;
  if (name === "read") {
    const offset = typeof args.offset === "number" ? args.offset : undefined;
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    let detail: string | undefined;
    if (offset !== undefined && limit !== undefined) detail = `L${offset}-${offset + Math.max(0, limit - 1)}`;
    else if (offset !== undefined) detail = `L${offset}+`;
    else if (limit !== undefined) detail = `L1-${limit}`;
    return { target: path, detail };
  }
  if (name === "write" || name === "edit") return { target: path };
  if (name === "grep") {
    const pattern = typeof args.pattern === "string" ? args.pattern : undefined;
    return {
      target: path ?? (pattern ? clipOneLine(pattern, 40) : undefined),
      detail: path && pattern ? `"${clipOneLine(pattern, 40)}"` : undefined,
    };
  }
  if (name === "find") {
    const pattern = typeof args.pattern === "string" ? args.pattern : undefined;
    return {
      target: path ?? (pattern ? clipOneLine(pattern, 40) : undefined),
      detail: path && pattern ? clipOneLine(pattern, 40) : undefined,
    };
  }
  if (name === "ls") return { target: path ?? "." };
  if (name === "bash" || name === "powershell") {
    const command = typeof args.command === "string" ? clipOneLine(args.command, 60) : undefined;
    return { target: command };
  }
  const target = targetArgument(args, ["path", "file_path", "url", "query", "name", "target"]);
  return target ? { target: clipOneLine(target, 60) } : {};
}

function extractWriteTargetPath(name: string, args: Record<string, unknown>): string | undefined {
  if (!WRITE_TOOLS.has(name)) return undefined;
  const p = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined;
  return p && p.trim() ? p : undefined;
}

export function formatEvidenceHeader(e: Evidence): string {
  const status = e.interrupted ? "interrupted; outcome unknown" : e.error ? "error" : "ok";
  return `[${e.id}] ${[e.tool, e.target, e.detail].filter(Boolean).join(" ")} (rev ${e.revision}, ${status})`;
}

export function formatEvidenceObservation(e: Evidence): string {
  const header = formatEvidenceHeader(e);
  return e.result ? `${header}\n${e.result}` : header;
}

function matchesCommand(e: Evidence, tool: string, digest: string, revision: number): boolean {
  return !e.error && !e.interrupted && e.revision === revision && e.tool === tool && e.commandDigest === digest;
}

export function prioritizeReviewEvidence(evidence: readonly Evidence[], criteria: string[], revision: number) {
  const keywords = extractCriterionKeywords(criteria);
  const scored = evidence.map((e, index) => {
    const tier = !e.error && e.revision === revision ? 2 : !e.error ? 1 : 0;
    const haystack = `${e.target ?? ""} ${e.tool} ${e.result}`.toLowerCase();
    let matches = 0;
    for (const kw of keywords) {
      if (haystack.includes(kw)) matches++;
    }
    return { e, index, tier, matches };
  });
  // Sort ascending so highest-priority evidence sits last (kept first by backwards budget packing).
  scored.sort((a, b) => a.tier - b.tier || a.matches - b.matches || a.index - b.index);
  const observations = scored.map(item => formatEvidenceObservation(item.e));
  const validIndex = scored
    .filter(item => item.tier === 2)
    .map(item => `${item.e.id} (${[item.e.tool, item.e.target].filter(Boolean).join(" ")})`);
  return { observations, validIndex };
}

export function checkReview(review: Review, plan: Plan, evidence: readonly Evidence[], revision: number): void {
  if (!review.message.trim()) throw new Error("Provide a non-empty review message.");
  if (review.verdict !== "accept") return;
  const byId = new Map(evidence.map(e => [e.id, e]));
  const latest = evidence.filter(e => !e.error && !e.interrupted && e.revision === revision);
  const requiredCommands = requiredCommandsForPlan(plan);
  const needsEvidence = plan.kind === "work" || evidence.length > 0;
  if (revision > 0 && !latest.some(e => !e.mutated)) {
    throw new Error("Re-read or test the final change before acceptance.");
  }
  for (const [index, criterionText] of plan.criteria.entries()) {
    const id = "C" + (index + 1);
    const required = requiredCommands.filter(binding => binding.criterion === id);
    const check = required.length
      ? review.checks.find(c => criterionIdMatches(c.criterion, index))
      : findCriterionCheck(review.checks, index, criterionText);
    const cited = check?.evidence.flatMap(ref => {
      const entry = byId.get(ref);
      return entry && !entry.error && !entry.interrupted ? [entry] : [];
    }) ?? [];
    for (const binding of required) {
      const hash = commandDigest(binding.command);
      const matches = (e: Evidence) => matchesCommand(e, binding.tool, hash, revision);
      if (!cited.some(matches)) {
        const observed = latest.filter(matches).slice(-6).map(e => e.id);
        throw new Error(`Missing successful ${binding.tool} command evidence for ${id}: ${JSON.stringify(binding.command)}. ` +
          (observed.length ? `Cite ${observed.join(", ")} in ${id}.` : "Not observed on the current revision; revise or block."));
      }
    }
    if (!check || cited.length !== check.evidence.length || (needsEvidence && !cited.some(e => e.revision === revision))) {
      throw new Error(
        "Missing valid evidence for " + id + ". Your checks must look like " +
        JSON.stringify({ criterion: id, evidence: [latest.at(-1)?.id ?? "E1"] }) +
        ". Recent current successful IDs: " + latest.slice(-20).map(e => e.id).join(", ") + ". Otherwise revise or block.",
      );
    }
  }
}

export function validateDirectAnswerEvidence(
  evidence: readonly Evidence[],
  refs: readonly string[],
  isReadAllowed: (name: string) => boolean,
  priorValidReadIds?: ReadonlySet<string>,
): void {
  const readEvidence = evidence.filter(e => isReadAllowed(e.tool));
  const hasSuccessfulRead = readEvidence.some(e => !e.error);
  const isValidRef = (ref: string) =>
    readEvidence.some(e => e.id === ref && (!hasSuccessfulRead || !e.error)) ||
    Boolean(priorValidReadIds?.has(ref));
  if (
    refs.some(ref => !isValidRef(ref)) ||
    (hasSuccessfulRead && !refs.length)
  ) {
    throw new Error("Cite successful read-only evidence IDs for your analysis, or delegate with submit_plan for further work.");
  }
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

async function dispatch(ctx: ExtensionToolContext, call: ToolCall, signal: AbortSignal): Promise<HostResult> {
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
    didMutate: boolean;
    durationMs: number;
    fingerprintMs?: number;
    interrupted?: true;
    interruptedTarget?: string;
    interruptedCommand?: string;
    commandDigest?: string;
  }): Evidence {
    const {
      toolCall, output, isError, didMutate, durationMs, fingerprintMs, interrupted, interruptedTarget, interruptedCommand, commandDigest,
    } = params;
    const { state, ...op } = this.#operations[index];
    if (state !== "running") throw new Error(`Operation ${op.id} was already settled.`);
    if (didMutate) this.#revision++;
    const record: Evidence = {
      id: op.id,
      tool: op.tool,
      target: op.target,
      detail: op.detail,
      args: clip(JSON.stringify(toolCall.arguments), 2400),
      result: clip(output, 4000),
      error: isError,
      revision: this.#revision,
      mutated: didMutate,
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
    didMutate: boolean;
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
      toolCall, operation, durationMs, host, mayMutate, didMutate, workspaceChanged, beforeFingerprint, command, fingerprintMs,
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
      isError, didMutate, durationMs, fingerprintMs,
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

  async executeAndRecordTool(params: {
    ctx: ExtensionToolContext;
    toolCall: ToolCall;
    nodeIndex: number;
    isReadAllowed: (name: string) => boolean;
    acceptsImages: boolean;
    readTracker: ReadLoopTracker;
    signal: AbortSignal;
    onStart: (label: string, detail?: string) => void;
    visibleEvidenceIds?: ReadonlySet<string>;
    dedupMinChars?: number;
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
    const captureFp = async () => {
      const start = performance.now();
      try {
        return await (writeTarget ? targetFileFingerprint(ctx.cwd, writeTarget, signal) : workspaceFingerprint(ctx.cwd, signal));
      } finally {
        fingerprintTotalMs += performance.now() - start;
      }
    };
    const beforeFp = mayMutate ? await captureFp() : null;
    signal.throwIfAborted();

    // Reserve an ID only at dispatch. A still-running write may have changed disk before it returns.
    const operation = mayMutate ? this.#beginOperation(toolCall.name, nodeIndex, desc) : undefined;
    const toolStart = performance.now();
    const host = await dispatch(ctx, toolCall, signal);
    const durationMs = Math.round(performance.now() - toolStart);
    let didMutate = false;
    let workspaceChanged = false;
    try {
      signal.throwIfAborted();
      if (mayMutate) {
        if (WRITE_TOOLS.has(toolCall.name) && !hostError(host)) {
          didMutate = true; // successful explicit write is conservatively a new revision
        } else if (beforeFp === null) {
          didMutate = true;
        } else {
          const afterFp = await captureFp();
          workspaceChanged = afterFp !== null && beforeFp !== afterFp;
          didMutate = workspaceChanged || afterFp === null;
        }
      }
      signal.throwIfAborted();
    } catch (err) {
      if (operation !== undefined) {
        readTracker.clear();
        this.#settleOperation(operation, {
          toolCall, durationMs, fingerprintMs: Math.round(fingerprintTotalMs), isError: true, didMutate: true,
          output: signal.aborted ? "Interrupted after dispatch. Check the target before retrying." : String(err),
          interrupted: signal.aborted ? true : undefined,
          interruptedTarget,
          interruptedCommand: shell && typeof command === "string" ? command : undefined,
        });
      }
      throw err;
    }
    if (didMutate) readTracker.clear();

    return this.#finalizeOutcome({
      toolCall, operation: operation ?? this.#beginOperation(toolCall.name, nodeIndex, desc),
      host, mayMutate, didMutate, workspaceChanged, beforeFingerprint: beforeFp, durationMs, command,
      fingerprintMs: mayMutate ? Math.round(fingerprintTotalMs) : undefined,
      acceptsImages, readTracker, visibleEvidenceIds, dedupMinChars,
    });
  }

  /** Execute a batch of built-in read-only tool calls with bounded concurrency and deterministic commit order. */
  async executeReadBatch(params: {
    ctx: ExtensionToolContext;
    toolCalls: readonly ToolCall[];
    nodeIndex: number;
    acceptsImages: boolean;
    readTracker: ReadLoopTracker;
    signal: AbortSignal;
    onStart: (label: string, detail?: string) => void;
    visibleEvidenceIds?: ReadonlySet<string>;
    dedupMinChars?: number;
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

    const rawResults = new Array<{ host: HostResult; durationMs: number }>(toolCalls.length);
    let cursor = 0;
    const workers = Math.min(Math.max(1, concurrency), toolCalls.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (true) {
        signal.throwIfAborted();
        const idx = cursor++;
        if (idx >= toolCalls.length) return;
        const start = performance.now();
        const host = await dispatch(ctx, toolCalls[idx], signal);
        rawResults[idx] = { host, durationMs: Math.round(performance.now() - start) };
      }
    }));
    signal.throwIfAborted();

    return rawResults.map((raw, idx) => {
      const toolCall = toolCalls[idx];
      const operation = this.#beginOperation(toolCall.name, nodeIndex, describeToolCall(toolCall.name, toolCall.arguments));
      return { toolCall, ...this.#finalizeOutcome({
        toolCall, operation, ...raw, mayMutate: false, didMutate: false, workspaceChanged: false,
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
    return bindings.map((binding, index) => {
      const hash = commandDigest(binding.command);
      const receipt = this.#entries.findLast(e => matchesCommand(e, binding.tool, hash, this.#revision));
      return `${index + 1}. ${binding.criterion}: ${receipt?.id ?? "not observed on the current revision"}`;
    }).join("\n");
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
