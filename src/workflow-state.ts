import type { Usage } from "@earendil-works/pi-ai";
import type { Review } from "./contracts.ts";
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
};
export type BudgetInfo = { model: string; estimatedInput: number; contextWindow: number };
export type RetryInfo = { attempt: number; maxAttempts: number; reason: string };
export type ModelPhase = "waiting" | "generating";
export type ModelState = { phase: ModelPhase; startedAt: number };
export type Totals = Record<Role, { model: string; calls: number; usage: Usage }>;
export type CacheHitSummary = { cacheRead: number; totalInput: number; ratio: number; percent: number };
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
};

export type Activity = {
  status: "running";
  stage: Stage;
  timeline: Milestone[];
  operations: readonly Operation[];
  nodeOperationCounts?: readonly number[];
  operation?: string;
  operationDetail?: string;
  startedAt: number;
  totals: Totals;
  criteria?: string[];
  repairRound: number;
  currentBudget?: BudgetInfo;
  retrying?: RetryInfo;
  modelState?: ModelState;
};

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
