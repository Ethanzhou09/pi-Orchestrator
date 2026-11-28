import { createHash } from "node:crypto";
import type { ImageContent, TextContent, ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { Plan, Review } from "./contracts.ts";
import { extractCriterionKeywords, findCriterionCheck } from "./criteria.ts";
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
};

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
  for (const key of ["path", "file_path", "url", "query", "name", "target"]) {
    if (typeof args[key] === "string" && (args[key] as string).trim()) {
      return { target: clipOneLine(args[key] as string, 60) };
    }
  }
  return {};
}

function extractWriteTargetPath(name: string, args: Record<string, unknown>): string | undefined {
  if (!WRITE_TOOLS.has(name)) return undefined;
  const p = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined;
  return p && p.trim() ? p : undefined;
}

export function formatEvidenceObservation(e: Evidence): string {
  const status = e.error ? "error" : "ok";
  const header = `[${e.id}] ${[e.tool, e.target, e.detail].filter(Boolean).join(" ")} (rev ${e.revision}, ${status})`;
  return e.result ? `${header}\n${e.result}` : header;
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
  const latest = evidence.filter(e => !e.error && e.revision === revision);
  const needsEvidence = plan.kind === "work" || evidence.length > 0;
  if (revision > 0 && !latest.some(e => !e.mutated)) {
    throw new Error("Re-read or test the final change before acceptance.");
  }
  for (const [index, criterionText] of plan.criteria.entries()) {
    const id = "C" + (index + 1);
    const check = findCriterionCheck(review.checks, index, criterionText);
    if (
      !check ||
      check.evidence.some(ref => !evidence.some(e => e.id === ref && !e.error)) ||
      (needsEvidence && !check.evidence.some(ref => latest.some(e => e.id === ref)))
    ) {
      throw new Error(
        "Missing valid evidence for " + id + ". Your checks must look like " +
        JSON.stringify({ criterion: id, evidence: [latest.at(-1)?.id ?? "E1"] }) +
        ". Current successful IDs: " + latest.map(e => e.id).join(", ") + ". Otherwise revise or block.",
      );
    }
  }
}

export function validateDirectAnswerEvidence(
  evidence: readonly Evidence[],
  refs: readonly string[],
  isReadAllowed: (name: string) => boolean,
): void {
  const readEvidence = evidence.filter(e => isReadAllowed(e.tool));
  const hasSuccessfulRead = readEvidence.some(e => !e.error);
  if (
    refs.some(ref => !readEvidence.some(e => e.id === ref && (!hasSuccessfulRead || !e.error))) ||
    (hasSuccessfulRead && !refs.length)
  ) {
    throw new Error("Cite successful read-only evidence IDs for your analysis, or delegate with submit_plan for further work.");
  }
}

export type ReadCheckResult = {
  repeated: boolean;
  digest?: string;
  previousEvidenceId?: string;
};

/** Tracks repeated identical read-only tool outputs within a stage to detect read loops and enable safe dedup. */
export class ReadLoopTracker {
  readonly #previousReads = new Map<string, { digest: string; evidenceId: string }>();

  clear(): void {
    this.#previousReads.clear();
  }

  check(toolName: string, args: Record<string, unknown>, isError: boolean, rawContent: unknown): ReadCheckResult {
    const key = toolName + ":" + JSON.stringify(Object.keys(args).sort().map(k => [k, args[k]]));
    if (isError) {
      this.#previousReads.delete(key);
      return { repeated: false };
    }
    const digest = createHash("sha256").update(JSON.stringify(rawContent)).digest("hex");
    const prev = this.#previousReads.get(key);
    if (prev && prev.digest === digest) {
      return { repeated: true, digest, previousEvidenceId: prev.evidenceId };
    }
    return { repeated: false, digest };
  }

  remember(toolName: string, args: Record<string, unknown>, digest: string, evidenceId: string): void {
    const key = toolName + ":" + JSON.stringify(Object.keys(args).sort().map(k => [k, args[k]]));
    this.#previousReads.set(key, { digest, evidenceId });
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

/** Owns the evidence, revision, and operation ledger so mutations and revision bumps stay atomic. */
export class EvidenceLedger {
  #revision = 0;
  readonly #entries: Evidence[] = [];
  readonly #operations: Operation[] = [];
  readonly #nodeOpCounts: number[] = [];
  #opsSnapshot?: readonly Operation[];
  #countsSnapshot?: readonly number[];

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

  #recordEntry(params: {
    toolCall: ToolCall;
    target?: string;
    detail?: string;
    output: string;
    diff?: unknown;
    isError: boolean;
    didMutate: boolean;
    nodeIndex: number;
    durationMs: number;
    fingerprintMs?: number;
  }): Evidence {
    const { toolCall, target, detail, output, diff, isError, didMutate, nodeIndex, durationMs, fingerprintMs } = params;
    if (didMutate) this.#revision++;

    const id = "E" + (this.#entries.length + 1);
    const record: Evidence = {
      id,
      tool: toolCall.name,
      target,
      detail,
      args: clip(JSON.stringify(toolCall.arguments), 2400),
      result: clip(output + (typeof diff === "string" ? "\n" + diff : ""), 4000),
      error: isError,
      revision: this.#revision,
      mutated: didMutate,
    };
    this.#entries.push(record);
    this.#operations.push({
      id,
      tool: toolCall.name,
      target,
      detail,
      error: isError,
      node: nodeIndex,
      durationMs,
      ...(fingerprintMs !== undefined ? { fingerprintMs } : {}),
    });
    this.#nodeOpCounts[nodeIndex] = (this.#nodeOpCounts[nodeIndex] ?? 0) + 1;
    this.#opsSnapshot = undefined;
    this.#countsSnapshot = undefined;
    return record;
  }

  #finalizeOutcome(params: {
    toolCall: ToolCall;
    target?: string;
    detail?: string;
    nodeIndex: number;
    durationMs: number;
    outcome: ToolOutcome;
    mayMutate: boolean;
    didMutate: boolean;
    fingerprintMs?: number;
    acceptsImages: boolean;
    readTracker: ReadLoopTracker;
    visibleEvidenceIds?: Set<string>;
    dedupMinChars: number;
  }): { content: (TextContent | ImageContent)[]; isError: boolean; repeated: boolean; folded: boolean; record: Evidence } {
    const {
      toolCall, target, detail, nodeIndex, durationMs, outcome, mayMutate, didMutate, fingerprintMs,
      acceptsImages, readTracker, visibleEvidenceIds, dedupMinChars,
    } = params;
    const isError = outcome.isError;
    const output = outcome.result.content.filter(b => b.type === "text").map(b => b.text).join("\n");

    let readCheck: ReadCheckResult = { repeated: false };
    let canFold = false;
    if (!mayMutate) {
      readCheck = readTracker.check(toolCall.name, toolCall.arguments, isError, outcome.result.content);
      const hasImages = outcome.result.content.some(b => b.type === "image");
      canFold = Boolean(
        !isError &&
        readCheck.repeated &&
        readCheck.previousEvidenceId &&
        !hasImages &&
        output.length >= dedupMinChars &&
        visibleEvidenceIds?.has(readCheck.previousEvidenceId),
      );
    }

    const record = this.#recordEntry({
      toolCall,
      target,
      detail,
      output,
      diff: outcome.result.details?.diff,
      isError,
      didMutate,
      nodeIndex,
      durationMs,
      fingerprintMs,
    });

    if (!mayMutate && !isError && !canFold && readCheck.digest) {
      readTracker.remember(toolCall.name, toolCall.arguments, readCheck.digest, record.id);
      visibleEvidenceIds?.add(record.id);
    }

    const envelopeOutput = canFold
      ? `[Unchanged content already shown in ${readCheck.previousEvidenceId}]`
      : clip(output, 48000);
    const content: (TextContent | ImageContent)[] = [
      { type: "text", text: JSON.stringify({ evidenceId: record.id, isError, output: envelopeOutput }) },
    ];
    if (acceptsImages) content.push(...outcome.result.content.filter(b => b.type === "image"));
    return { content, isError, repeated: readCheck.repeated, folded: canFold, record };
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
    visibleEvidenceIds?: Set<string>;
    dedupMinChars?: number;
  }): Promise<{ content: (TextContent | ImageContent)[]; isError: boolean; repeated: boolean; folded: boolean; record: Evidence }> {
    const {
      ctx, toolCall, nodeIndex, isReadAllowed, acceptsImages, readTracker, signal, onStart,
      visibleEvidenceIds, dedupMinChars = DEDUP_READ_MIN_CHARS,
    } = params;
    const { target, detail } = describeToolCall(toolCall.name, toolCall.arguments);
    onStart([toolCall.name, target].filter(Boolean).join(" "), detail);

    const mayMutate = !isReadAllowed(toolCall.name);
    if (mayMutate) readTracker.clear();

    const writeTarget = mayMutate ? extractWriteTargetPath(toolCall.name, toolCall.arguments) : undefined;
    const captureFp = writeTarget
      ? () => targetFileFingerprint(ctx.cwd, writeTarget, signal)
      : () => workspaceFingerprint(ctx.cwd, signal);

    let beforeFp: string | null = null;
    let fingerprintTotalMs = 0;
    if (mayMutate) {
      const fpStart = performance.now();
      beforeFp = await captureFp();
      fingerprintTotalMs += performance.now() - fpStart;
    }

    const toolStart = performance.now();
    let outcome: ToolOutcome;
    try {
      outcome = await ctx.executeTool(toolCall.name, toolCall.arguments, { signal });
    } catch (err) {
      if (signal.aborted) throw err;
      const toolDuration = Math.max(0, Math.round(performance.now() - toolStart));
      if (!mayMutate) {
        readTracker.check(toolCall.name, toolCall.arguments, true, null);
      }
      let workspaceChanged = false;
      if (mayMutate) {
        if (beforeFp === null) {
          workspaceChanged = true;
        } else {
          const fpAfterStart = performance.now();
          const afterFp = await captureFp();
          fingerprintTotalMs += performance.now() - fpAfterStart;
          workspaceChanged = afterFp === null || beforeFp !== afterFp;
        }
      }
      this.#recordEntry({
        toolCall,
        target,
        detail,
        output: err instanceof Error ? err.message : String(err),
        isError: true,
        didMutate: workspaceChanged,
        nodeIndex,
        durationMs: toolDuration,
        fingerprintMs: mayMutate ? Math.round(fingerprintTotalMs) : undefined,
      });
      throw err;
    }

    const toolDuration = Math.max(0, Math.round(performance.now() - toolStart));
    let didMutate = false;
    if (WRITE_TOOLS.has(toolCall.name) && !outcome.isError) {
      didMutate = true;
    } else if (mayMutate) {
      if (beforeFp === null) {
        didMutate = true;
      } else {
        const fpAfterStart = performance.now();
        const afterFp = await captureFp();
        fingerprintTotalMs += performance.now() - fpAfterStart;
        didMutate = afterFp === null || beforeFp !== afterFp;
      }
    }

    return this.#finalizeOutcome({
      toolCall,
      target,
      detail,
      nodeIndex,
      durationMs: toolDuration,
      outcome,
      mayMutate,
      didMutate,
      fingerprintMs: mayMutate ? Math.round(fingerprintTotalMs) : undefined,
      acceptsImages,
      readTracker,
      visibleEvidenceIds,
      dedupMinChars,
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
    visibleEvidenceIds?: Set<string>;
    dedupMinChars?: number;
    concurrency?: number;
  }): Promise<Array<{
    toolCall: ToolCall;
    content: (TextContent | ImageContent)[];
    isError: boolean;
    repeated: boolean;
    folded: boolean;
    record?: Evidence;
    error?: Error;
  }>> {
    const {
      ctx, toolCalls, nodeIndex, acceptsImages, readTracker, signal, onStart,
      visibleEvidenceIds, dedupMinChars = DEDUP_READ_MIN_CHARS, concurrency = READ_BATCH_CONCURRENCY,
    } = params;
    if (!toolCalls.length) return [];

    const firstDesc = describeToolCall(toolCalls[0].name, toolCalls[0].arguments);
    const labelBase = [toolCalls[0].name, firstDesc.target].filter(Boolean).join(" ");
    onStart(toolCalls.length > 1 ? `${labelBase} (+${toolCalls.length - 1})` : labelBase, firstDesc.detail);

    type RawOutcome =
      | { ok: true; outcome: ToolOutcome; durationMs: number; desc: { target?: string; detail?: string } }
      | { ok: false; error: Error; durationMs: number; desc: { target?: string; detail?: string } };

    const rawResults = new Array<RawOutcome>(toolCalls.length);
    let cursor = 0;
    const workers = Math.min(Math.max(1, concurrency), toolCalls.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (true) {
        signal.throwIfAborted();
        const idx = cursor++;
        if (idx >= toolCalls.length) return;
        const tc = toolCalls[idx];
        const desc = describeToolCall(tc.name, tc.arguments);
        const start = performance.now();
        try {
          const outcome = await ctx.executeTool(tc.name, tc.arguments, { signal });
          rawResults[idx] = { ok: true, outcome, durationMs: Math.max(0, Math.round(performance.now() - start)), desc };
        } catch (err) {
          if (signal.aborted) throw err;
          rawResults[idx] = {
            ok: false,
            error: err instanceof Error ? err : new Error(String(err)),
            durationMs: Math.max(0, Math.round(performance.now() - start)),
            desc,
          };
        }
      }
    }));
    signal.throwIfAborted();

    return rawResults.map((raw, idx) => {
      const toolCall = toolCalls[idx];
      if (!raw.ok) {
        readTracker.check(toolCall.name, toolCall.arguments, true, null);
        const record = this.#recordEntry({
          toolCall,
          target: raw.desc.target,
          detail: raw.desc.detail,
          output: raw.error.message,
          isError: true,
          didMutate: false,
          nodeIndex,
          durationMs: raw.durationMs,
        });
        return {
          toolCall,
          content: [{ type: "text" as const, text: raw.error.message }],
          isError: true,
          repeated: false,
          folded: false,
          record,
          error: raw.error,
        };
      }
      const res = this.#finalizeOutcome({
        toolCall,
        target: raw.desc.target,
        detail: raw.desc.detail,
        nodeIndex,
        durationMs: raw.durationMs,
        outcome: raw.outcome,
        mayMutate: false,
        didMutate: false,
        acceptsImages,
        readTracker,
        visibleEvidenceIds,
        dedupMinChars,
      });
      return { toolCall, ...res };
    });
  }

  observationsForStage(stage: Stage, criteria?: string[]): { observations: string[]; validIndex: string[] } {
    if (stage === "review") {
      return prioritizeReviewEvidence(this.#entries, criteria ?? [], this.#revision);
    }
    return { observations: this.#entries.map(formatEvidenceObservation), validIndex: [] };
  }

  formatRecentActions(labels: { actionFailed: string; actionDone: string }): string {
    return this.#entries
      .slice(-6)
      .map(e => [e.id, e.tool, e.target].filter(Boolean).join(" ") + (e.error ? labels.actionFailed : labels.actionDone))
      .join("、");
  }

  modifiedSummary(): string {
    const modified = this.#entries.filter(e => e.mutated);
    const uniqueTargets = [...new Set(modified.map(e => [e.tool, e.target].filter(Boolean).join(" ")).filter(Boolean))];
    if (!uniqueTargets.length) return "(none)";
    return uniqueTargets.slice(0, 20).join(", ") + (uniqueTargets.length > 20 ? ` (+${uniqueTargets.length - 20} more)` : "");
  }

  validateDirectAnswer(refs: readonly string[], isReadAllowed: (name: string) => boolean): void {
    validateDirectAnswerEvidence(this.#entries, refs, isReadAllowed);
  }

  validateReview(review: Review, plan: Plan): void {
    checkReview(review, plan, this.#entries, this.#revision);
  }
}
