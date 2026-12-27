import type { AssistantMessageDiagnostic, Usage } from "@earendil-works/pi-ai";
import { calculateContextTokens } from "@earendil-works/pi-coding-agent";
import type { ReductionReason } from "./context.ts";
import type { HistoryChange } from "./planner-thread.ts";
import type { Review } from "./contracts.ts";
import { criterionIdMatches } from "./criteria.ts";
import { diagnosticText } from "./diagnostics.ts";
import { commandStates, type CommandCheck } from "./evidence-checks.ts";
import { formatCost, sliceText } from "./format.ts";
import { t } from "./i18n.ts";
import type { Approval } from "./plan-approval.ts";
import type { Role } from "./profile.ts";
import { executionModes, type ExecutionMode } from "./settings.ts";

export type Stage = "plan" | "execute" | "review";
export type Milestone = { stage: Stage; title: string; model: string; messages: string[]; startedAt?: number };
export type BatchProgress = { completed: number; total: number; pending?: string[] };
export type Operation = {
  id: string; tool: string; target?: string; detail?: string; error: boolean; node: number;
  durationMs?: number; fingerprintMs?: number;
  /** Structured host metadata from a completed shell command, never parsed from its output. */
  exitCode?: number;
  /** Reason for advancing the evidence revision. Absence is not proof a command had no side effects. */
  workspaceEffect?: "write" | "changed" | "unknown";
  /** Terminal success/failure omits state for compatibility with persisted records. */
  state?: "running" | "interrupted";
  /** Exact destination of an interrupted dispatch, separate from the display target. */
  interruptedTarget?: string;
  /** Original shell command of an interrupted dispatch. Read-only handoff data, not a receipt or display label. */
  interruptedCommand?: string;
};
export type BudgetInfo = {
  model: string;
  estimatedInput: number;
  contextWindow: number;
  maxTokens?: number;
  contextReduced?: true;
  reduction?: ReductionReason;
};
export type ContextStatus = {
  historyChange?: HistoryChange;
  sessionTokens?: number;
  contexts?: Partial<Record<Role, {
    window: number;
    tokens: number;
    estimated?: true;
    reduction?: ReductionReason;
    request?: { input: number; output: number; cacheRead: number };
  }>>;
};
export type RetryInfo = { attempt: number; maxAttempts: number; reason: string; retryAt?: number };
export type ModelPhase = "waiting" | "thinking" | "generating";
/** Display metadata only. A pending call has not executed or passed validation. */
export type ModelState = {
  phase: ModelPhase; startedAt: number; chars?: number; tool?: string;
  toolIndex?: number;
  draft?: {
    steps?: number; criteria?: number; checks?: number;
    file?: string; contentChars?: number; edits?: number;
  };
};
export const MAX_STREAM_PREVIEW_CHARS = 4000;
export type UsageTotal = { calls: number; usage: Usage; unknownCost?: boolean };
export type Totals = Record<Role, UsageTotal & { model: string }>;
export type CacheHitSummary = { cacheRead: number; totalInput: number; ratio: number; percent: number };
export type CallDiagnostic = {
  type: string;
  message?: string;
  code?: string | number;
  configuredTransport?: string;
  fallbackTransport?: string;
  phase?: string;
};
export type CallDiagnosticsSummary = {
  count: number;
  fallbacks: number;
  fallbackTransport?: string;
  latestMessage?: string;
  slowestFirstEventMs?: number;
};
export type CallMetric = {
  stage: Stage;
  callIndex: number;
  /** One-based retry number within a provider request. Absent on the initial attempt. */
  retryAttempt?: number;
  summary?: true;
  delivery?: true;
  /** Provider text events only. Reasoning and transport activity do not count. */
  textDeltas?: number;
  firstTextMs?: number;
  role: Role;
  estimatedInput?: number;
  totalTokens?: number;
  contextWindow?: number;
  maxTokens?: number;
  reduction?: ReductionReason;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  firstEventMs?: number;
  durationMs: number;
  stopReason: string;
  diagnostics?: CallDiagnostic[];
};

export type Activity = ContextStatus & {
  status: "running";
  executionMode?: ExecutionMode;
  approvalStartedAt?: number;
  stage: Stage;
  timeline: Milestone[];
  /** Headless updates can abbreviate repeated messages/criteria after the complete stage transition. */
  handoffReduced?: true;
  operations: readonly Operation[];
  /** Number of earlier operations omitted from this live snapshot. The final receipt is complete. */
  operationOffset?: number;
  nodeOperationCounts?: readonly number[];
  operation?: string;
  operationDetail?: string;
  batchProgress?: BatchProgress;
  operationStartedAt?: number;
  startedAt: number;
  totals: Totals;
  criteria?: string[];
  repairRound: number;
  currentBudget?: BudgetInfo;
  retrying?: RetryInfo;
  recovery?: "length" | "overflow";
  summarizing?: true;
  modelState?: ModelState;
  /** Transient display only. Never used as tool evidence or a final reply. */
  answerPreview?: string;
  toolProgress?: { name: string; chars: number; output?: string };
  /** Sanitized tail from the last completed tool's onUpdate. Never stored on an operation. */
  recentOutput?: { id: string; output: string };
  /** A bounded preview of a fully completed, validated reply, never of draft stream events. */
  streamingPreview?: string;
};

export type LiveActivity = Pick<Activity, "operation" | "operationDetail" | "operationStartedAt" | "batchProgress" | "modelState" | "answerPreview" | "toolProgress" | "retrying" | "recovery" | "summarizing" | "streamingPreview" | "approvalStartedAt">;

export type FinishedDetails = ContextStatus & {
  status: "answered" | "planned" | "accepted" | "partial" | "steered";
  /** A verified result exists. Delivery runs in the following host turn. */
  delivery?: "pending" | "streamed" | "single" | "fallback" | "interrupted";
  deliveryMs?: number;
  executionMode?: ExecutionMode;
  approval?: Approval;
  stage: Stage;
  totals: Totals;
  timeline: Milestone[];
  operations: Operation[];
  nodeOperationCounts?: readonly number[];
  startedAt: number;
  durationMs: number;
  criteria?: string[];
  checks?: Review["checks"];
  /** Display-only snapshot of host-confirmed checks at the end of this task. */
  commandChecks?: CommandCheck[];
  failureReason?: string;
  verdict?: Review["verdict"];
  repairRounds: number;
  /** At least one model input was shortened to fit. Independent of headless preview limits. */
  contextReduced?: true;
  callMetrics?: CallMetric[];
};

export type WorkflowDetails = Activity | FinishedDetails;
export type StageChipState = "done" | "active" | "pending" | "warn" | "steer";
export type StageStates = Record<Stage, StageChipState>;

export const LIVE_HANDOFF_CHARS = 4096;

/** Allocate a shared budget across repeated progress text, leaving short items intact. */
export function previewHandoff(timeline: readonly Milestone[], criteria?: readonly string[]) {
  const lengths = timeline.flatMap(node => node.messages.map(text => text.length));
  if (criteria) lengths.push(...criteria.map(text => text.length));
  if (lengths.reduce((sum, length) => sum + length, 0) <= LIVE_HANDOFF_CHARS) return;

  lengths.sort((a, b) => a - b);
  let left = LIVE_HANDOFF_CHARS;
  let limit = left;
  for (const [index, length] of lengths.entries()) {
    limit = Math.floor(left / (lengths.length - index));
    if (length > limit) break;
    left -= length;
  }
  const shorten = (text: string) => {
    if (text.length <= limit) return text;
    const half = Math.floor((limit - 1) / 2);
    return sliceText(text, 0, half) + "…" + sliceText(text, text.length - half);
  };
  return {
    timeline: timeline.map(node => ({ ...node, messages: node.messages.map(shorten) })),
    criteria: criteria?.map(shorten),
  };
}

export class SteerAbortError extends Error {
  constructor(message = t().run.steerDefault) {
    super(message);
    this.name = "OrchestratorSteerError";
  }
}

export function isSteerAbort(reason: unknown): reason is Error {
  return reason instanceof SteerAbortError || (reason instanceof Error && reason.name === "OrchestratorSteerError");
}

export function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

// Pi 1.7 adds imageOutput as a subset of output. Retain it when present on newer hosts.
type ReportedUsage = Usage & { imageOutput?: number };

const nonnegative = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
const strings = (items: unknown) => Array.isArray(items) && items.every(item => typeof item === "string");
const validStage = (stage?: Stage) => stage === undefined || stage === "plan" || stage === "execute" || stage === "review";

export function usableRole(role?: Totals[Role]): boolean {
  if (!role?.usage?.cost || typeof role.model !== "string" || !nonnegative(role.calls)) return false;
  const usage: ReportedUsage = role.usage;
  const cost = usage.cost;
  return [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens,
    cost.input, cost.output, cost.cacheRead, cost.cacheWrite, cost.total].every(nonnegative)
    && [usage.reasoning, usage.imageOutput, usage.cacheWrite1h].every(n => n === undefined || nonnegative(n));
}

/** A saved summary must agree with the underlying operations before we report a pass. */
function consistentCommandChecks({ commandChecks, operations, criteria, checks, status }: FinishedDetails): boolean {
  if (commandChecks === undefined) return true;
  if (!Array.isArray(commandChecks) || commandChecks.length > 48) return false;
  const byId = new Map(operations?.map(op => [op.id, op]));
  return commandChecks.every(check => {
    if (typeof check?.criterion !== "string" || !/^C[1-9]\d*$/.test(check.criterion) ||
      (check.tool !== "bash" && check.tool !== "powershell") || typeof check.preview !== "string" ||
      !commandStates.includes(check.state)) return false;
    const index = Number(check.criterion.slice(1)) - 1;
    if (!criteria || index >= criteria.length) return false;
    if (status === "planned" && check.state !== "missing") return false;
    if (status === "accepted" && check.state !== "passed") return false;
    if (check.state === "missing") return check.evidenceId === undefined;
    const id = check.evidenceId;
    if (typeof id !== "string" || !/^E[1-9]\d*$/.test(id)) return false;
    const op = byId.get(id);
    if (!op || op.tool !== check.tool) return false;
    if (check.state === "interrupted") return op.state === "interrupted";
    if (op.state) return false;
    if (check.state === "failed") return op.error === true;
    if (op.error !== false || (op.exitCode !== undefined && op.exitCode !== 0)) return false;
    if (check.state === "unverified") return true;
    return op.exitCode === 0 && (status !== "accepted" ||
      !!checks?.some(result => criterionIdMatches(result.criterion, index) && result.evidence.includes(id)));
  });
}

/** Guard persisted records before rendering or adding them to branch totals. Older versions omit some sections. */
export function usableReceipt(details: FinishedDetails): boolean {
  if (!["answered", "planned", "accepted", "partial", "steered"].includes(details.status)) return false;
  if (details.delivery !== undefined && (!["pending", "streamed", "single", "fallback", "interrupted"].includes(details.delivery) ||
    !["answered", "accepted"].includes(details.status))) return false;
  if (!validStage(details.stage) || (details.executionMode !== undefined && !executionModes.includes(details.executionMode))) return false;
  if (details.approval !== undefined && (!nonnegative(details.approval?.waitMs) ||
    !["approved", "declined", "interrupted", "unavailable"].includes(details.approval.decision))) return false;
  if (details.totals != null && (!usableRole(details.totals.planner) || !usableRole(details.totals.executor))) return false;
  if (![details.durationMs, details.deliveryMs, details.repairRounds, details.startedAt, details.sessionTokens].every(n => n === undefined || nonnegative(n))) return false;
  for (const role of ["planner", "executor"] as const) {
    const ctx = details.contexts?.[role];
    if (ctx === undefined) continue;
    if (!nonnegative(ctx?.window) || !nonnegative(ctx.tokens)) return false;
    const req = ctx.request;
    if (req !== undefined && ![req?.input, req?.output, req?.cacheRead].every(nonnegative)) return false;
  }
  const { operations, timeline, callMetrics, criteria, checks, failureReason } = details;
  if (failureReason !== undefined && typeof failureReason !== "string") return false;
  return (operations == null || (Array.isArray(operations) && operations.every(op => typeof op?.tool === "string"
    && (op.state === undefined || op.state === "interrupted") && (op.error === undefined || typeof op.error === "boolean")
    && (op.workspaceEffect === undefined || ["write", "changed", "unknown"].includes(op.workspaceEffect))
    && (op.id == null || typeof op.id === "string") && (op.exitCode == null || Number.isInteger(op.exitCode))
    && (op.target == null || typeof op.target === "string") && (op.detail == null || typeof op.detail === "string"))))
    && (timeline == null || (Array.isArray(timeline) && timeline.every(node => typeof node?.title === "string"
      && validStage(node.stage) && typeof node.model === "string" && strings(node.messages))))
    && (callMetrics == null || (Array.isArray(callMetrics) && callMetrics.every(call => call && typeof call === "object")))
    && (criteria == null || strings(criteria))
    && (checks == null || (Array.isArray(checks) && checks.every(check => typeof check?.criterion === "string"
      && strings(check.evidence))))
    && consistentCommandChecks(details);
}

export function sumUsage(total: ReportedUsage, item: ReportedUsage): void {
  const billed = calculateContextTokens(item);
  if (billed || item.cost.total || item.cost.totalFromProvider) {
    const first = !total.totalTokens && !total.cost.total;
    if ((first || total.cost.totalFromProvider) && item.cost.totalFromProvider) total.cost.totalFromProvider = true;
    else if (total.cost.totalFromProvider) total.cost.totalFromProvider = false;
  }
  total.totalTokens += billed;
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) total[key] += item[key];
  for (const key of ["reasoning", "imageOutput", "cacheWrite1h"] as const) if (item[key] !== undefined) total[key] = (total[key] ?? 0) + item[key];
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) total.cost[key] += item.cost[key];
}

export function cloneTotals(totals: Totals): Totals {
  const clone = ({ usage, ...role }: Totals[Role]) =>
    ({ ...role, usage: { ...usage, cost: { ...usage.cost } } });
  return { planner: clone(totals.planner), executor: clone(totals.executor) };
}

export function hasUnknownCost(role: UsageTotal): boolean {
  return role.calls > 0 && (role.unknownCost === true || (!role.usage.cost.total && !role.usage.cost.totalFromProvider));
}

export function usageCostText(roles: UsageTotal[], m = t(), compact = false): string {
  const amount = formatCost(roles.reduce((sum, role) => sum + role.usage.cost.total, 0));
  if (roles.some(hasUnknownCost)) return amount ? m.ext.knownCost(amount) : compact ? "" : m.ext.statusUnknownCost;
  return amount || (roles.some(role => role.calls) ? "$0" : "");
}

/** Wall time includes model waits, tools and retries. Concurrent reads count once. */
export function summarizePerformance(details: FinishedDetails) {
  const stages: Partial<Record<Stage, number>> = {};
  const timeline = details.timeline ?? [];
  const end = details.startedAt + details.durationMs - (details.deliveryMs ?? 0);
  for (const [index, node] of timeline.entries()) {
    const start = node.startedAt;
    const stop = index + 1 < timeline.length ? timeline[index + 1].startedAt : end;
    if (start === undefined || stop === undefined || !Number.isFinite(stop - start)) continue;
    stages[node.stage] = (stages[node.stage] ?? 0) + Math.max(0, stop - start);
  }
  if (details.approval && stages.plan !== undefined) stages.plan = Math.max(0, stages.plan - details.approval.waitMs);
  let retries = 0;
  let slowestFirstEventMs = 0;
  for (const call of details.callMetrics ?? []) {
    if (call.retryAttempt) retries++;
    if (call.firstEventMs !== undefined && Number.isFinite(call.firstEventMs)) {
      slowestFirstEventMs = Math.max(slowestFirstEventMs, call.firstEventMs);
    }
  }
  let failures = 0;
  for (const op of details.operations ?? []) if (op.error && op.state !== "interrupted") failures++;
  return { stages, retries, slowestFirstEventMs, failures };
}

/** Summarize input prompt-cache reuse over non-overlapping input token counts (excluding output). */
export function summarizeInputCacheHit(
  usage: Pick<Usage, "input" | "cacheRead" | "cacheWrite">,
): CacheHitSummary | undefined {
  const cacheRead = Math.max(0, usage.cacheRead || 0);
  const totalInput = Math.max(0, usage.input || 0) + cacheRead + Math.max(0, usage.cacheWrite || 0);
  if (!(totalInput > 0)) return undefined;
  const ratio = Math.min(1, cacheRead / totalInput);
  return {
    cacheRead,
    totalInput,
    ratio,
    percent: Math.round(ratio * 100),
  };
}

export function summarizeTotalsCacheHit(totals?: Totals): CacheHitSummary | undefined {
  if (!totals) return undefined;
  return summarizeInputCacheHit({
    input: totals.planner.usage.input + totals.executor.usage.input,
    cacheRead: totals.planner.usage.cacheRead + totals.executor.usage.cacheRead,
    cacheWrite: totals.planner.usage.cacheWrite + totals.executor.usage.cacheWrite,
  });
}

/** Compact provider stream/transport diagnostics for persistence without retaining large stacks. */
export function summarizeDiagnostics(
  diagnostics?: readonly AssistantMessageDiagnostic[],
): CallDiagnostic[] | undefined {
  if (!Array.isArray(diagnostics) || !diagnostics.length) return undefined;
  const out: CallDiagnostic[] = [];
  for (const item of diagnostics.slice(0, 4)) {
    if (!item || typeof item !== "object") continue;
    const details = item.details && typeof item.details === "object" && !Array.isArray(item.details)
      ? item.details as Record<string, unknown>
      : undefined;
    const entry: CallDiagnostic = {
      type: diagnosticText(String(item.type || "diagnostic"), 64),
    };
    if (typeof item.error?.message === "string") entry.message = diagnosticText(item.error.message, 160);
    if (typeof item.error?.code === "string") entry.code = diagnosticText(item.error.code, 64);
    if (typeof item.error?.code === "number") entry.code = item.error.code;
    if (typeof details?.configuredTransport === "string") {
      entry.configuredTransport = diagnosticText(details.configuredTransport, 32);
    }
    if (typeof details?.fallbackTransport === "string") {
      entry.fallbackTransport = diagnosticText(details.fallbackTransport, 32);
    }
    if (typeof details?.phase === "string") {
      entry.phase = diagnosticText(details.phase, 64);
    }
    out.push(entry);
  }
  return out.length ? out : undefined;
}

export function summarizeCallDiagnostics(
  callMetrics?: readonly CallMetric[],
): CallDiagnosticsSummary | undefined {
  if (!Array.isArray(callMetrics) || !callMetrics.length) return undefined;
  let count = 0;
  let fallbacks = 0;
  let fallbackTransport: string | undefined;
  let latestMessage: string | undefined;
  let slowestFirstEventMs: number | undefined;
  for (const metric of callMetrics) {
    const items = metric?.diagnostics;
    if (!Array.isArray(items) || !items.length) continue;
    const previous = count;
    for (const diag of items) {
      if (!diag || typeof diag !== "object") continue;
      count++;
      if (typeof diag.fallbackTransport === "string" && diag.fallbackTransport) {
        fallbacks++;
        fallbackTransport = diagnosticText(diag.fallbackTransport, 32);
      }
      if (typeof diag.message === "string" && diag.message) latestMessage = diagnosticText(diag.message, 160);
    }
    if (count === previous) continue;
    if (typeof metric.firstEventMs === "number" && Number.isFinite(metric.firstEventMs)) {
      slowestFirstEventMs = slowestFirstEventMs === undefined
        ? metric.firstEventMs
        : Math.max(slowestFirstEventMs, metric.firstEventMs);
    }
  }
  if (!count) return undefined;
  return {
    count,
    fallbacks,
    ...(fallbackTransport ? { fallbackTransport } : {}),
    ...(latestMessage ? { latestMessage } : {}),
    ...(slowestFirstEventMs !== undefined ? { slowestFirstEventMs } : {}),
  };
}

/** Resolve the stage where an orchestration stopped, supporting legacy persisted records without `stage`. */
export function resolveStoppedStage(details: WorkflowDetails): Stage {
  if ("stage" in details && details.stage) return details.stage;
  const lastNodeStage = details.timeline?.at(-1)?.stage;
  if (lastNodeStage) return lastNodeStage;
  if (details.status === "answered" || details.status === "planned") return "plan";
  if (details.status === "accepted") return "review";
  const count = details.timeline?.length ?? 0;
  if (count >= 3) return "review";
  if (count >= 2) return "execute";
  return "plan";
}

/** Derive the visual chip state for each pipeline stage directly from workflow status and stage. */
export function resolveStageStates(details: WorkflowDetails): StageStates {
  if (details.status === "running") {
    if (details.stage === "plan") return { plan: "active", execute: "pending", review: "pending" };
    if (details.stage === "execute") return { plan: "done", execute: "active", review: "pending" };
    return { plan: "done", execute: "done", review: "active" };
  }
  if (details.status === "answered" || details.status === "planned") return { plan: "done", execute: "pending", review: "pending" };
  if (details.status === "accepted") return { plan: "done", execute: "done", review: "done" };
  const terminal: StageChipState = details.status === "partial" ? "warn" : "steer";
  const stopped = resolveStoppedStage(details);
  if (stopped === "plan") return { plan: terminal, execute: "pending", review: "pending" };
  if (stopped === "execute") return { plan: "done", execute: terminal, review: "pending" };
  return { plan: "done", execute: "done", review: terminal };
}

export function capStreamPreview(raw: string): string {
  if (raw.length <= MAX_STREAM_PREVIEW_CHARS) return raw;
  let tail = sliceText(raw, raw.length - MAX_STREAM_PREVIEW_CHARS);
  const nl = tail.indexOf("\n");
  if (nl > 0 && nl < 160) tail = tail.slice(nl + 1);
  return "…\n" + tail;
}
