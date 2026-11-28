import type { AssistantMessageDiagnostic, Usage } from "@earendil-works/pi-ai";
import type { Review } from "./contracts.ts";
import { clipOneLine } from "./format.ts";
import { t } from "./i18n.ts";
import type { Role } from "./profile.ts";

export type Stage = "plan" | "execute" | "review";
export type Milestone = { stage: Stage; title: string; model: string; messages: string[] };
export type Operation = {
  id: string; tool: string; target?: string; detail?: string; error: boolean; node: number;
  durationMs?: number; fingerprintMs?: number;
  /** Terminal success/failure omits state for compatibility with persisted records. */
  state?: "running" | "interrupted";
  /** Exact destination of an interrupted dispatch, separate from the display target. */
  interruptedTarget?: string;
  /** Original shell command of an interrupted dispatch. Read-only handoff data, not a receipt or display label. */
  interruptedCommand?: string;
};
export type BudgetInfo = { model: string; estimatedInput: number; contextWindow: number };
export type RetryInfo = { attempt: number; maxAttempts: number; reason: string; retryAt?: number };
export type ModelPhase = "waiting" | "thinking" | "generating";
export type ModelState = { phase: ModelPhase; startedAt: number };
export const MAX_STREAM_PREVIEW_CHARS = 4000;
export type Totals = Record<Role, { model: string; calls: number; usage: Usage }>;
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
  role: Role;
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

export type Activity = {
  status: "running";
  stage: Stage;
  timeline: Milestone[];
  operations: readonly Operation[];
  nodeOperationCounts?: readonly number[];
  operation?: string;
  operationDetail?: string;
  operationStartedAt?: number;
  startedAt: number;
  totals: Totals;
  criteria?: string[];
  repairRound: number;
  currentBudget?: BudgetInfo;
  retrying?: RetryInfo;
  modelState?: ModelState;
  /** A bounded preview of a fully completed, validated reply, never of draft stream events. */
  streamingPreview?: string;
};

export type LiveActivity = Pick<Activity, "operation" | "operationDetail" | "operationStartedAt" | "modelState" | "retrying" | "streamingPreview">;

export type FinishedDetails = {
  status: "answered" | "accepted" | "partial" | "steered";
  stage: Stage;
  totals: Totals;
  timeline: Milestone[];
  operations: Operation[];
  nodeOperationCounts?: readonly number[];
  startedAt: number;
  durationMs: number;
  criteria?: string[];
  checks?: Review["checks"];
  verdict?: Review["verdict"];
  repairRounds: number;
  callMetrics?: CallMetric[];
};

export type WorkflowDetails = Activity | FinishedDetails;
export type StageChipState = "done" | "active" | "pending" | "warn" | "steer";
export type StageStates = Record<Stage, StageChipState>;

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

export function sumUsage(total: Usage, item: Usage): void {
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) total[key] += item[key];
  for (const key of ["reasoning", "cacheWrite1h"] as const) if (item[key] !== undefined) total[key] = (total[key] ?? 0) + item[key];
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) total.cost[key] += item.cost[key];
}

export function cloneTotals(totals: Totals): Totals {
  return {
    planner: { model: totals.planner.model, calls: totals.planner.calls, usage: structuredClone(totals.planner.usage) },
    executor: { model: totals.executor.model, calls: totals.executor.calls, usage: structuredClone(totals.executor.usage) },
  };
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
  if (!diagnostics?.length) return undefined;
  const out: CallDiagnostic[] = [];
  for (const item of diagnostics.slice(0, 4)) {
    const details = item.details && typeof item.details === "object" && !Array.isArray(item.details)
      ? item.details as Record<string, unknown>
      : undefined;
    const entry: CallDiagnostic = {
      type: clipOneLine(String(item.type || "diagnostic"), 64),
    };
    if (item.error?.message) entry.message = clipOneLine(item.error.message, 160);
    if (typeof item.error?.code === "string" || typeof item.error?.code === "number") entry.code = item.error.code;
    if (typeof details?.configuredTransport === "string") {
      entry.configuredTransport = clipOneLine(details.configuredTransport, 32);
    }
    if (typeof details?.fallbackTransport === "string") {
      entry.fallbackTransport = clipOneLine(details.fallbackTransport, 32);
    }
    if (typeof details?.phase === "string") {
      entry.phase = clipOneLine(details.phase, 64);
    }
    out.push(entry);
  }
  return out;
}

export function summarizeCallDiagnostics(
  callMetrics?: readonly CallMetric[],
): CallDiagnosticsSummary | undefined {
  if (!callMetrics?.length) return undefined;
  let count = 0;
  let fallbacks = 0;
  let fallbackTransport: string | undefined;
  let latestMessage: string | undefined;
  let slowestFirstEventMs: number | undefined;
  for (const metric of callMetrics) {
    const items = metric.diagnostics;
    if (!items?.length) continue;
    count += items.length;
    if (typeof metric.firstEventMs === "number" && Number.isFinite(metric.firstEventMs)) {
      slowestFirstEventMs = slowestFirstEventMs === undefined
        ? metric.firstEventMs
        : Math.max(slowestFirstEventMs, metric.firstEventMs);
    }
    for (const diag of items) {
      if (diag.fallbackTransport) {
        fallbacks++;
        fallbackTransport = diag.fallbackTransport;
      }
      if (diag.message) latestMessage = diag.message;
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
  if (details.status === "answered") return "plan";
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
  if (details.status === "answered") return { plan: "done", execute: "pending", review: "pending" };
  if (details.status === "accepted") return { plan: "done", execute: "done", review: "done" };
  const terminal: StageChipState = details.status === "partial" ? "warn" : "steer";
  const stopped = resolveStoppedStage(details);
  if (stopped === "plan") return { plan: terminal, execute: "pending", review: "pending" };
  if (stopped === "execute") return { plan: "done", execute: terminal, review: "pending" };
  return { plan: "done", execute: "done", review: terminal };
}

export function capStreamPreview(raw: string): string {
  if (raw.length <= MAX_STREAM_PREVIEW_CHARS) return raw;
  let tail = raw.slice(-MAX_STREAM_PREVIEW_CHARS);
  const nl = tail.indexOf("\n");
  if (nl > 0 && nl < 160) tail = tail.slice(nl + 1);
  return "…\n" + tail;
}
