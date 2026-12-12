import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { EvidenceLedger } from "./evidence.ts";
import { clip } from "./format.ts";
import { t } from "./i18n.ts";
import { hashText, hashTools, type PlannerThread, type PlannerThreadSignatureBase, type PreparedPlanTurn } from "./planner-thread.ts";
import { modelName, type Profile } from "./profile.ts";
import { buildStageConfig } from "./stage-config.ts";
import { runStage, type PlanStageResult, type StageRuntime } from "./stage-runner.ts";
import type { TaskSnapshot } from "./task-input.ts";
import {
  capStreamPreview, cloneTotals, emptyUsage, isSteerAbort, previewHandoff, sumUsage,
  type Activity, type BudgetInfo, type CallMetric, type FinishedDetails, type LiveActivity, type Milestone, type Stage, type Totals,
} from "./workflow-state.ts";

export { SteerAbortError, sumUsage } from "./workflow-state.ts";
export type { Activity, BudgetInfo, CallMetric, FinishedDetails, Milestone, ModelPhase, ModelState, Operation, RetryInfo, Stage, Totals } from "./workflow-state.ts";
export type RunTaskOptions = Pick<StageRuntime, "hostStreamOptions" | "resolveSessionId"> & {
  plannerThread?: PlannerThread;
  hostSessionId?: string;
};

// Serializing the entire ledger on every JSON/RPC event costs O(n²) over a run.
// The local TUI can expand the full in-memory list while a task is still running.
export const LIVE_OPERATION_LIMIT = 32;

export async function runTask(
  ctx: ExtensionToolContext,
  profile: Profile,
  snapshot: TaskSnapshot,
  signal: AbortSignal,
  progress: (s: string) => void,
  onActivity: (activity: Activity) => void,
  readOnlyTools: ReadonlySet<string> = new Set(),
  options: RunTaskOptions = {},
) {
  const m = t();
  const startedAt = Date.now();
  const liveLimit = ctx.mode === "tui" ? undefined : LIVE_OPERATION_LIMIT;
  const totals: Totals = {
    planner: { model: modelName(profile.planner), calls: 0, usage: emptyUsage() },
    executor: { model: modelName(profile.executor), calls: 0, usage: emptyUsage() },
  };
  let repairRound = 0;
  let currentCriteria: string[] | undefined;
  let currentBudget: BudgetInfo | undefined;
  let contextReduced = false;
  let ledger = new EvidenceLedger();
  const callMetrics: CallMetric[] = [];
  const timeline: Milestone[] = [];
  let preview: ReturnType<typeof previewHandoff>;
  let currentStage: Stage = "plan";
  let liveActivity: LiveActivity = {};
  let committed = false;
  let planSignature: PlannerThreadSignatureBase | undefined;
  let preparedTurn: PreparedPlanTurn | undefined;
  let planDecision: PlanStageResult | undefined;
  let lastReportSummary = "";

  function publish(activity: LiveActivity = {}) {
    liveActivity = activity;
    const operations = ledger.operationsSnapshot(liveLimit);
    const operationOffset = ledger.operations.length - operations.length;
    const criteria = preview?.criteria ?? currentCriteria;
    onActivity({
      status: "running",
      stage: currentStage,
      timeline: [...(preview?.timeline ?? timeline)],
      ...(preview ? { handoffReduced: true } : {}),
      operations,
      ...(operationOffset ? { operationOffset } : {}),
      nodeOperationCounts: ledger.nodeOperationCountsSnapshot(),
      ...activity,
      startedAt,
      totals: cloneTotals(totals),
      criteria: criteria ? [...criteria] : undefined,
      repairRound,
      currentBudget,
    });
  }

  function enter(stage: Stage, title: string, messages: string[] = []) {
    currentStage = stage;
    currentBudget = undefined;
    timeline.push({
      stage, title, model: modelName(stage === "execute" ? profile.executor : profile.planner), messages,
      startedAt: timeline.length ? Date.now() : startedAt,
    });
    // Send full handoffs at each transition. Precompute compact copies for subsequent updates.
    preview = undefined;
    publish();
    if (liveLimit !== undefined) preview = previewHandoff(timeline, currentCriteria);
  }

  function finish(
    status: FinishedDetails["status"],
    text: string,
    extra: Pick<FinishedDetails, "checks" | "verdict"> = {},
  ) {
    const usage = emptyUsage();
    sumUsage(usage, totals.planner.usage);
    sumUsage(usage, totals.executor.usage);
    const details: FinishedDetails = {
      status,
      stage: currentStage,
      totals,
      timeline,
      operations: [...ledger.operations],
      nodeOperationCounts: [...ledger.nodeOperationCountsSnapshot()],
      startedAt,
      durationMs: Math.max(0, Date.now() - startedAt),
      criteria: currentCriteria,
      repairRounds: repairRound,
      ...(contextReduced ? { contextReduced: true } : {}),
      callMetrics,
      ...extra,
    };
    if (status === "answered" || status === "accepted") {
      // Only these validated terminal paths may expose reply text in tool card/RPC updates.
      publish({
        modelState: { phase: "generating", startedAt: liveActivity.modelState?.startedAt ?? Date.now() },
        streamingPreview: capStreamPreview(text),
      });
    }
    return { content: [{ type: "text" as const, text }], details, usage };
  }

  function commitIfEligible(finalText: string, completionResult: string) {
    if (
      !options.plannerThread ||
      !planSignature ||
      !preparedTurn ||
      !planDecision ||
      !planDecision.reusable ||
      signal.aborted ||
      ledger.hasInterruptedOperations
    ) {
      return;
    }
    options.plannerThread.commitTurn({
      signature: planSignature,
      historyHashes: preparedTurn.historyHashes,
      finalText,
      contextState: planDecision.contextState,
      nextEvidenceId: ledger.nextEvidenceId,
      response: planDecision.response,
      completionCall: planDecision.completionCall,
      completionResult,
      planReads: planDecision.planReads,
      cwd: ctx.cwd,
    });
    committed = true;
  }

  function partial(reason: string, extra: Pick<FinishedDetails, "checks" | "verdict"> = {}) {
    const actions = ledger.formatRecentActions(m.run);
    const text = [m.run.notAcceptedPrefix + reason, ledger.hasInterruptedOperations && m.run.verifyInterrupted, actions && m.run.recentActionsLabel + actions]
      .filter(Boolean).join("\n\n");
    commitIfEligible(
      text,
      JSON.stringify({
        status: "partial",
        ...(extra.verdict ? { verdict: extra.verdict } : {}),
        modifiedFiles: ledger.modifiedSummary(),
        ...(lastReportSummary ? { executorSummary: clip(lastReportSummary, 1600) } : {}),
        finalReply: clip(text, 2400),
      }),
    );
    return finish("partial", text, extra);
  }

  const PLAN_HANDOFF = "Fulfill the latest user request. Answer questions using the conversation or read-only evidence. Delegate requested actions.";

  const heartbeat = setInterval(() => {
    const since = liveActivity.modelState?.startedAt ?? liveActivity.operationStartedAt;
    if (!signal.aborted && (liveActivity.retrying?.retryAt || (since !== undefined && Date.now() - since >= 3000))) {
      publish(liveActivity);
    }
  }, 2000);
  // AbortSignal.timeout() does not keep Node alive. A headless run with a
  // pending provider promise still needs to deliver its configured timeout.
  const stopHeartbeat = () => clearInterval(heartbeat);
  if (profile.deadlineSeconds > 0 && !signal.aborted) {
    signal.addEventListener("abort", stopHeartbeat, { once: true });
  } else heartbeat.unref();
  try {
    enter("plan", m.run.titles.plan);
    const planConfig = buildStageConfig(ctx, profile, snapshot, readOnlyTools, "plan");
    if (options.plannerThread) {
      planSignature = {
        hostSessionId: options.hostSessionId,
        cwd: ctx.cwd,
        plannerModel: modelName(planConfig.model),
        thinkingLevel: planConfig.thinkingLevel,
        systemHash: hashText(planConfig.systemPrompt),
        toolsKey: hashTools(planConfig.tools),
      };
      preparedTurn = await options.plannerThread.prepareTurn({
        signature: planSignature,
        publicHistory: snapshot.history,
        cwd: ctx.cwd,
        signal,
      });
      if (preparedTurn.startEvidenceId > 1) ledger = new EvidenceLedger(preparedTurn.startEvidenceId);
    }

    const runtime: StageRuntime = {
      ctx,
      profile,
      snapshot,
      signal,
      readOnlyTools,
      hostStreamOptions: options.hostStreamOptions,
      resolveSessionId: options.resolveSessionId,
      totals,
      recordMetric: metric => callMetrics.push(metric),
      ledger,
      currentNodeIndex: () => timeline.length - 1,
      setBudget: budget => {
        currentBudget = budget;
        if (budget.contextReduced) contextReduced = true;
      },
      progress,
      publish,
    };

    planDecision = await runStage(runtime, { kind: "plan", handoff: PLAN_HANDOFF, config: planConfig, preparedTurn });
    if ("answer" in planDecision) {
      commitIfEligible(planDecision.answer, JSON.stringify({ status: "delivered" }));
      return finish("answered", planDecision.answer);
    }

    const { plan } = planDecision;
    currentCriteria = plan.criteria;
    const numberedCriteria = plan.criteria.map((criterion, i) => `C${i + 1}: ${criterion}`).join("\n");
    const numberedSteps = plan.steps.map((step, i) => `${i + 1}. ${step}`).join("\n");
    const bindings = plan.requiredCommands ?? [];
    const commands = bindings.map(({ criterion, tool, command }, i) => `${i + 1}. ${criterion} ${tool}: ${JSON.stringify(command)}`).join("\n");
    const planHandoff = "Approved plan:\n" + numberedSteps + "\nAcceptance criteria:\n" + numberedCriteria +
      (commands ? "\nRequired commands (exact shell command arguments; run successfully on the final revision and cite under the bound criterion):\n" + commands : "");
    let feedback = "";

    enter("execute", m.run.titles.execute, plan.steps);
    for (let round = 0; round <= profile.maxRepairRounds; round++) {
      repairRound = round;
      const report = await runStage(runtime, {
        kind: "execute", handoff: planHandoff + feedback, workerReport: lastReportSummary || undefined,
      });
      lastReportSummary = report.summary;
      enter("review", m.run.titles.review, [report.summary]);

      const review = await runStage(runtime, {
        kind: "review",
        plan,
        workerReport: report.summary,
        handoff: planHandoff +
          "\nModified operations: " + ledger.modifiedSummary() +
          (commands ? "\nObserved evidence for required commands (by binding number):\n" + ledger.requiredCommandEvidence(bindings) : "") +
          "\nCurrent workspace revision: " + ledger.revision,
      });
      if (review.verdict === "accept") {
        commitIfEligible(
          review.message,
          JSON.stringify({
            status: "accepted",
            verdict: review.verdict,
            modifiedFiles: ledger.modifiedSummary(),
            executorSummary: clip(lastReportSummary, 1600),
            finalReply: clip(review.message, 2400),
          }),
        );
        return finish("accepted", review.message, { checks: review.checks, verdict: review.verdict });
      }
      if (review.verdict === "blocked" || round === profile.maxRepairRounds) {
        const reason = review.verdict === "revise" ? [m.run.maxRepairsReached, review.message].join(" ") : review.message;
        return partial(reason, { checks: review.checks, verdict: review.verdict });
      }
      repairRound = round + 1;
      enter("execute", m.run.titles.repair, [review.message]);
      feedback = "\nRequired repairs:\n" + review.message;
    }
    throw new Error(m.run.maxRepairsReached);
  } catch (e) {
    if (signal.aborted) {
      const reason = signal.reason;
      if (isSteerAbort(reason)) {
        const actions = ledger.formatRecentActions(m.run);
        const text = [reason.message, ledger.hasInterruptedOperations && m.run.verifyInterrupted, actions && m.run.steeredActionsLabel + actions]
          .filter(Boolean).join("\n\n");
        return finish("steered", text);
      }
      if ((reason as Error | undefined)?.name !== "TimeoutError") throw e;
      return partial(m.run.timedOut);
    }
    return partial(e instanceof Error ? e.message : String(e));
  } finally {
    stopHeartbeat();
    signal.removeEventListener("abort", stopHeartbeat);
    if (!committed) options.plannerThread?.invalidate();
  }
}
