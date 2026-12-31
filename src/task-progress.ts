import type { TaskStep } from "./contracts.ts";
import type { CommandRequirement } from "./criteria.ts";
import { diagnosticText, displayText } from "./diagnostics.ts";
import { EvidenceLedger } from "./evidence.ts";
import type { Approval } from "./plan-approval.ts";
import type { PreparedPlanTurn } from "./planner-thread.ts";
import { modelName, type Profile } from "./profile.ts";
import { ProgressClock, type TaskMetrics } from "./task-metrics.ts";
import { cloneTotals, emptyUsage, sumUsage, type Totals } from "./usage.ts";
import { WorkerProgress, type WorkerJob } from "./worker-progress.ts";
import {
  capStreamPreview, previewHandoff, type Activity, type BudgetInfo, type CallMetric, type ContextStatus,
  type FinishedDetails, type LiveActivity, type Milestone, type Stage, type WorkerCounts, type Route,
} from "./workflow-state.ts";

// JSON/RPC snapshots stay bounded. The local TUI and final receipt keep the whole ordered ledger.
export const LIVE_OPERATION_LIMIT = 32;

type Start = {
  profile: Profile;
  local: boolean;
  receivedAt?: number;
  previousTokens?: number;
  onActivity: (activity: Activity) => void;
};

/** One owner for public snapshots, time accounting and the immutable end-of-tool receipt. */
export class TaskProgress {
  readonly #start: Start;
  readonly #startedAt = Date.now();
  readonly #timeline: Milestone[] = [];
  readonly #calls: CallMetric[] = [];
  readonly #reads: TaskMetrics["plannerReads"] = { calls: 0, groups: 0, peak: 0 };
  readonly #executor: TaskMetrics["executor"] = { requests: 0, truncated: 0, recovered: 0, overflows: 0, overflowRecovered: 0 };
  readonly totals: Totals;
  readonly clock: ProgressClock;
  #main: LiveActivity = {};
  #batch?: WorkerProgress;
  #preview?: ReturnType<typeof previewHandoff>;
  #budget?: BudgetInfo;
  #contexts?: ContextStatus["contexts"];
  #reduced = false;
  #historyChange?: ContextStatus["historyChange"];
  #continued?: boolean;
  #lastSettled?: string;
  #steps?: TaskStep[];
  #focus?: string;
  stage: Stage = "plan";
  route?: Route;
  workers?: WorkerCounts;
  ledger = new EvidenceLedger();
  repairRound = 0;
  criteria?: string[];
  bindings: CommandRequirement[] = [];
  approval?: Approval;

  constructor(start: Start) {
    this.#start = start;
    this.clock = new ProgressClock(start.receivedAt);
    this.totals = {
      planner: { model: modelName(start.profile.planner), calls: 0, usage: emptyUsage() },
      executor: { model: modelName(start.profile.executor), calls: 0, usage: emptyUsage() },
    };
  }

  prepare(turn: PreparedPlanTurn) {
    this.#historyChange = turn.historyChange;
    this.#continued = turn.continued;
    if (turn.startEvidenceId > 1) this.ledger = new EvidenceLedger(turn.startEvidenceId);
  }

  get nodeIndex() { return this.#timeline.length - 1; }

  startBatch(jobs: readonly WorkerJob[]) {
    this.#main = {};
    this.#batch = new WorkerProgress(jobs);
  }

  workerSettled(id: string, failed: boolean) {
    this.#batch?.settle(id, failed);
    this.clock.activity();
    this.#render();
  }

  filesPublished(id: string) {
    this.#batch?.published(id);
  }

  endBatch() {
    this.#batch = undefined;
  }

  #dispatchState() {
    const route = this.route ?? (this.ledger.hasActions ? "direct" : undefined);
    return {
      ...(route ? {route} : {}),
      ...(this.workers ? {workers: {...this.workers}} : {}),
    };
  }

  recordReads(count: number) {
    this.#reads.calls += count;
    this.#reads.groups++;
    this.#reads.peak = Math.max(this.#reads.peak, count);
  }

  recordRecovery(truncated: boolean, overflow: boolean) {
    if (truncated) this.#executor.recovered++;
    if (overflow) this.#executor.overflowRecovered++;
  }

  recordMetric(metric: CallMetric) {
    this.#calls.push(metric);
    if (metric.role === "executor" && !metric.summary && !metric.delivery) {
      this.#executor.requests++;
      if (metric.stopReason === "length") this.#executor.truncated++;
      if (metric.overflow) this.#executor.overflows++;
    }
    const input = metric.input + metric.cacheRead + metric.cacheWrite;
    const tokens = metric.totalTokens ?? input + metric.output;
    if (metric.summary || !metric.contextWindow || !tokens || metric.stopReason === "error" || metric.stopReason === "aborted") return;
    const context = {
      ...(metric.workerId ? {workerId: metric.workerId} : {}),
      window: metric.contextWindow, tokens, reduction: metric.reduction,
      request: { input, output: metric.output, cacheRead: metric.cacheRead },
    };
    this.#contexts = { ...this.#contexts, [metric.role]: context };
    if (metric.workerId) this.#batch?.sample(metric.workerId, context);
  }

  setBudget(budget: BudgetInfo, role: "planner" | "executor" = this.stage === "execute" ? "executor" : "planner", workerId?: string) {
    if ((this.stage === "execute") === (role === "executor")) this.#budget = budget;
    const previous = workerId ? this.#batch?.get(workerId)?.context : this.#contexts?.[role];
    const context = {
      ...(workerId ? {workerId} : {}),
      window: budget.contextWindow, tokens: budget.estimatedInput, estimated: true as const,
      reduction: budget.reduction, request: workerId === previous?.workerId ? previous?.request : undefined,
    };
    if (workerId) this.#batch?.sample(workerId, context);
    this.#contexts = { ...this.#contexts, [role]: context };
    if (budget.contextReduced) this.#reduced = true;
  }

  #contextStatus(): ContextStatus {
    const { previousTokens } = this.#start;
    return {
      ...(this.#contexts ? { contexts: this.#contexts } : {}),
      ...(this.#historyChange ? { historyChange: this.#historyChange } : {}),
      ...(previousTokens !== undefined ? {
        sessionTokens: previousTokens + this.totals.planner.usage.totalTokens + this.totals.executor.usage.totalTokens,
      } : {}),
    };
  }

  #render(activity = this.#main) {
    const { local, onActivity, profile } = this.#start;
    const operations = this.ledger.operationsSnapshot(local ? undefined : LIVE_OPERATION_LIMIT);
    const operationOffset = this.ledger.operations.length - operations.length;
    const criteria = this.#preview?.criteria ?? this.criteria;
    const fileChanges = this.ledger.changes.stats();
    const { recentOutput } = this.ledger;
    onActivity({
      status: "running", executionMode: profile.executionMode ?? "auto", stage: this.stage,
      timeline: [...(this.#preview?.timeline ?? this.#timeline)],
      ...(this.#preview ? { handoffReduced: true } : {}),
      operations,
      ...(operationOffset ? { operationOffset } : {}),
      nodeOperationCounts: this.ledger.nodeOperationCountsSnapshot(),
      ...(!activity.operation && !activity.streamingPreview && !activity.answerPreview && recentOutput &&
        recentOutput.id === operations.at(-1)?.id ? { recentOutput } : {}),
      ...activity,
      ...(local && this.#batch ? {workerBatch: this.#batch.snapshot()} : {}),
      startedAt: this.#startedAt, totals: cloneTotals(this.totals),
      criteria: criteria ? [...criteria] : undefined,
      ...(this.#steps?.length ? { steps: this.#steps.map(s => ({ ...s })) } : {}),
      ...(this.#focus ? { focus: this.#focus } : {}),
      ...(fileChanges.length ? { fileChanges } : {}),
      repairRound: this.repairRound, currentBudget: this.#budget,
      ...this.#contextStatus(), ...this.#dispatchState(),
    });
  }

  setSteps(steps: readonly TaskStep[], focus?: string) {
    this.#steps = steps.slice(0, 12).map(step => ({
      title: diagnosticText(step.title, 120),
      status: step.status,
    }));
    this.#focus = focus?.trim() ? diagnosticText(focus.trim(), 120) : undefined;
    this.clock.activity();
    this.#render();
  }

  waitForInput(startedAt: number) {
    this.publish({ inputWaitingStartedAt: startedAt });
    this.clock.pause();
  }

  publish = (activity: LiveActivity = {}) => {
    const model = activity.modelState;
    const id = activity.workerId;
    const previous = id && this.#batch ? this.#batch.get(id)?.phase : this.#main.modelState?.phase;
    const last = this.ledger.operations.at(-1);
    const settled = last && !last.state && last.id !== this.#lastSettled;
    if (settled) this.#lastSettled = last.id;
    // A phase transition, a real draft/tool event or a settled operation is meaningful.
    // A heartbeat, a waiting spinner or another private reasoning character is not.
    if (settled || activity.operation || activity.retrying || activity.recovery || activity.answerPreview ||
        activity.streamingPreview || activity.approvalStartedAt !== undefined ||
        (model && model.phase !== "waiting" && (model.phase !== previous || model.tool))) {
      this.clock.activity();
    }
    // TUI can keep a complete batch alongside the parent. Preserve individual
    // worker events on the wire, without serializing a whole batch for each delta.
    if (id) this.#batch?.update(id, activity);
    else this.#main = activity;
    this.#render(this.#start.local ? this.#main : activity);
  };

  enter(stage: Stage, title: string, messages: string[] = []) {
    this.stage = stage;
    this.#budget = undefined;
    if (this.#timeline.length) this.clock.activity();
    this.#timeline.push({
      stage, title, model: this.totals[stage === "execute" ? "executor" : "planner"].model,
      messages: messages.map(displayText), startedAt: this.#timeline.length ? Date.now() : this.#startedAt,
    });
    this.#preview = undefined;
    this.publish();
    if (!this.#start.local) this.#preview = previewHandoff(this.#timeline, this.criteria);
  }

  waitForApproval(startedAt: number) {
    this.#budget = undefined;
    this.publish({ approvalStartedAt: startedAt });
    if (!this.#start.local) this.#preview = previewHandoff(this.#timeline, this.criteria);
    this.clock.pause();
  }

  planOnly(steps: string[]) {
    this.#timeline[0] = { ...this.#timeline[0], messages: steps };
  }

  heartbeat(signal: AbortSignal) {
    const timer = setInterval(() => {
      const live = this.#main;
      const since = live.approvalStartedAt ?? live.inputWaitingStartedAt ?? live.modelState?.startedAt ?? live.operationStartedAt;
      if (!signal.aborted && (this.#batch || this.#steps?.length || live.retrying?.retryAt || (since !== undefined && Date.now() - since >= 3000))) this.#render();
    }, 2000);
    const stop = () => clearInterval(timer);
    // Keep timed headless runs alive when only AbortSignal.timeout() remains.
    if (this.#start.profile.deadlineSeconds > 0 && !signal.aborted) signal.addEventListener("abort", stop, { once: true });
    else timer.unref();
    return () => {
      stop();
      signal.removeEventListener("abort", stop);
    };
  }

  finish(status: FinishedDetails["status"], text: string, extra: Pick<FinishedDetails, "checks" | "verdict" | "failureReason"> = {}) {
    const totals = this.totals;
    const usage = emptyUsage();
    sumUsage(usage, totals.planner.usage);
    sumUsage(usage, totals.executor.usage);
    const { profile } = this.#start;
    const success = status === "answered" || status === "accepted";
    if (success && !profile.streamFinal) this.publish({
      modelState: { phase: "generating", startedAt: this.#main.modelState?.startedAt ?? Date.now() },
      streamingPreview: capStreamPreview(displayText(text)),
    });
    const fileChanges = this.ledger.changes.stats();
    const details: FinishedDetails = {
      status, executionMode: profile.executionMode ?? "auto",
      ...(this.approval ? { approval: this.approval } : {}),
      ...(success && profile.streamFinal ? { delivery: "pending" } : {}),
      stage: this.stage, totals, timeline: this.#timeline,
      operations: [...this.ledger.operations], nodeOperationCounts: [...this.ledger.nodeOperationCountsSnapshot()],
      startedAt: this.#startedAt, durationMs: Math.max(0, Date.now() - this.#startedAt),
      criteria: this.criteria,
      ...(this.#steps?.length ? { steps: this.#steps.map(s => ({ ...s })) } : {}),
      ...(fileChanges.length ? { fileChanges } : {}),
      ...(this.bindings.length ? { commandChecks: this.ledger.commandChecks(this.bindings) } : {}),
      repairRounds: this.repairRound,
      ...(this.#reduced ? { contextReduced: true } : {}),
      callMetrics: this.#calls,
      metrics: {
        timing: this.clock.snapshot(), plannerReads: { ...this.#reads }, executor: { ...this.#executor },
        ...(this.#continued !== undefined ? { plannerContinued: this.#continued } : {}),
      },
      ...this.#contextStatus(), ...this.#dispatchState(), ...extra,
    };
    return { content: [{ type: "text" as const, text }], details, usage };
  }
}
