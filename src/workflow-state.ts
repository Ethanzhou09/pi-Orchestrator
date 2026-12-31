import type { AssistantMessageDiagnostic } from "@earendil-works/pi-ai";
import type { ReductionReason } from "./context.ts";
import type { HistoryChange } from "./planner-thread.ts";
import type { Assignment, Review, Stage, TaskStatus, TaskStep } from "./contracts.ts";
import type { FileChangeStat } from "./change-tracker.ts";
import { diagnosticText } from "./diagnostics.ts";
import type { CommandCheck } from "./evidence-checks.ts";
import { sliceText } from "./format.ts";
import { t } from "./i18n.ts";
import type { Approval } from "./plan-approval.ts";
import type { Role } from "./profile.ts";
import type { ExecutionMode } from "./settings.ts";
import type { TaskMetrics } from "./task-metrics.ts";
import type { Totals } from "./usage.ts";

export type { Stage } from "./contracts.ts";
export type { Totals } from "./usage.ts";
// Existing integrations import these accounting helpers from this module.
export { emptyUsage, sumUsage, summarizeInputCacheHit, summarizeTotalsCacheHit, usageCostText } from "./usage.ts";

export type Milestone = { stage: Stage; title: string; model: string; messages: string[]; startedAt?: number };
export type BatchProgress = { completed: number; total: number; pending?: string[] };
export type Operation = {
  workerId?: string;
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
export type RoleContext = {
  /** Concurrent executors have separate windows. This sample belongs to this worker only. */
  workerId?: string;
  window: number;
  tokens: number;
  estimated?: true;
  reduction?: ReductionReason;
  request?: { input: number; output: number; cacheRead: number };
};
export type ContextStatus = {
  historyChange?: HistoryChange;
  sessionTokens?: number;
  contexts?: Partial<Record<Role, RoleContext>>;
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
  workerId?: string;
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
  overflow?: true;
  diagnostics?: CallDiagnostic[];
};

export type Route = "direct" | "delegated" | "reviewed" | "independent";
export type WorkerCounts = {total: number; active: number; finished: number; peak: number; failed: number};
/** Transient TUI metadata. Never store assignments, worker replies or tool output here. */
export type WorkerRow = {
  id: string;
  mode: NonNullable<Assignment["mode"]>;
  file?: string;
  phase: ModelPhase | "tool" | "retry" | "recovery" | "staged" | "publishing" | "finished" | "failed";
  since: number;
  operation?: string;
  preparing?: string;
  draft?: ModelState["draft"];
  context?: RoleContext;
};
export type WorkerBatch = {
  background: boolean;
  finished: number;
  failed: number;
  rows: readonly WorkerRow[];
  /** Sanitized, transient onUpdate output of a single live work assignment. */
  output?: string;
};
export type Activity = ContextStatus & {
  route?: Route;
  workers?: WorkerCounts;
  workerBatch?: WorkerBatch;
  workerId?: string;
  status: "running";
  executionMode?: ExecutionMode;
  approvalStartedAt?: number;
  inputWaitingStartedAt?: number;
  focus?: string;
  steps?: readonly TaskStep[];
  fileChanges?: readonly FileChangeStat[];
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

export type LiveActivity = Pick<Activity, "workerId" | "operation" | "operationDetail" | "operationStartedAt" | "batchProgress" | "modelState" | "answerPreview" | "toolProgress" | "retrying" | "recovery" | "summarizing" | "streamingPreview" | "approvalStartedAt" | "inputWaitingStartedAt">;

export type FinishedDetails = ContextStatus & {
  route?: Route;
  workers?: WorkerCounts;
  status: TaskStatus;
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
  steps?: TaskStep[];
  fileChanges?: FileChangeStat[];
  checks?: Review["checks"];
  /** Display-only snapshot of host-confirmed checks at the end of this task. */
  commandChecks?: CommandCheck[];
  failureReason?: string;
  verdict?: Review["verdict"];
  repairRounds: number;
  /** At least one model input was shortened to fit. Independent of headless preview limits. */
  contextReduced?: true;
  callMetrics?: CallMetric[];
  metrics?: TaskMetrics;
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
  if (details.status === "accepted") {
    const reviewed = details.route !== "direct" && details.route !== "delegated";
    return {plan: "done", execute: "done", review: reviewed ? "done" : "pending"};
  }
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
