import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { CommandRequirement } from "./criteria.ts";
import { diagnosticText, displayText } from "./diagnostics.ts";
import { EvidenceLedger } from "./evidence.ts";
import { appendControlExchange } from "./context.ts";
import { t } from "./i18n.ts";
import { canAsk, confirmPlan, planPreview, type Approval } from "./plan-approval.ts";
import { currentPlanReadIds, hashText, hashTools, type PlanReadRecord, type PlannerThread, type PlannerThreadSignatureBase, type PreparedPlanTurn } from "./planner-thread.ts";
import { modelName, type Profile } from "./profile.ts";
import { buildStageConfig } from "./stage-config.ts";
import { runStage, type PlanStageResult, type StageRuntime } from "./stage-runner.ts";
import type { TaskSnapshot } from "./task-input.ts";
import { capStreamPreview, isSteerAbort, previewHandoff, type Activity, type BudgetInfo, type CallMetric, type ContextStatus, type FinishedDetails, type LiveActivity, type Milestone, type Operation, type Stage } from "./workflow-state.ts";
import { cloneTotals, emptyUsage, sumUsage, type Totals } from "./usage.ts";

export { SteerAbortError, sumUsage } from "./workflow-state.ts";
export type { Activity, BudgetInfo, CallMetric, FinishedDetails, Milestone, ModelPhase, ModelState, Operation, RetryInfo, Stage, Totals } from "./workflow-state.ts";
export type ReplyHandoff = {
  reads: PlanReadRecord[];
  remember?: (text: string) => void;
};
export type RunTaskOptions = Pick<StageRuntime, "hostStreamOptions" | "resolveSessionId"> & {
  plannerThread?: PlannerThread;
  hostSessionId?: string;
  previousTokens?: number;
  restoreHistory?: () => TaskSnapshot["history"];
  onReplyReady?: (reply: ReplyHandoff) => void;
  onCancelled?: (stage: Stage, operations: readonly Operation[]) => void;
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
  // A caller without the outer provider must still receive a complete standalone answer.
  if (profile.streamFinal && !options.onReplyReady) profile = { ...profile, streamFinal: false };
  const startedAt = Date.now();
  const executionMode = profile.executionMode ?? "auto";
  let approval: Approval | undefined;
  const liveLimit = ctx.mode === "tui" ? undefined : LIVE_OPERATION_LIMIT;
  const totals: Totals = {
    planner: { model: modelName(profile.planner), calls: 0, usage: emptyUsage() },
    executor: { model: modelName(profile.executor), calls: 0, usage: emptyUsage() },
  };
  let repairRound = 0;
  let currentCriteria: string[] | undefined;
  let bindings: CommandRequirement[] = [];
  let currentBudget: BudgetInfo | undefined;
  let contextReduced = false;
  let contexts: ContextStatus["contexts"];
  function contextStatus(): ContextStatus {
    return {
      ...(contexts ? { contexts } : {}),
      ...(preparedTurn?.historyChange ? { historyChange: preparedTurn.historyChange } : {}),
      ...(options.previousTokens !== undefined ? {
        sessionTokens: options.previousTokens + totals.planner.usage.totalTokens + totals.executor.usage.totalTokens,
      } : {}),
    };
  }
  let ledger = new EvidenceLedger();
  const callMetrics: CallMetric[] = [];
  const timeline: Milestone[] = [];
  let preview: ReturnType<typeof previewHandoff>;
  let currentStage: Stage = "plan";
  let liveActivity: LiveActivity = {};
  const fileReads: PlanReadRecord[] = [];
  let committed = false;
  let deferredCommit: ReplyHandoff["remember"];
  let planSignature: PlannerThreadSignatureBase | undefined;
  let preparedTurn: PreparedPlanTurn | undefined;
  let planDecision: PlanStageResult | undefined;
  let lastReportSummary = "";
  let delegated = false;

  function publish(activity: LiveActivity = {}) {
    liveActivity = activity;
    const operations = ledger.operationsSnapshot(liveLimit);
    const operationOffset = ledger.operations.length - operations.length;
    const criteria = preview?.criteria ?? currentCriteria;
    onActivity({
      status: "running",
      executionMode,
      stage: currentStage,
      timeline: [...(preview?.timeline ?? timeline)],
      ...(preview ? { handoffReduced: true } : {}),
      operations,
      ...(operationOffset ? { operationOffset } : {}),
      nodeOperationCounts: ledger.nodeOperationCountsSnapshot(),
      ...(!activity.operation && !activity.streamingPreview && !activity.answerPreview && ledger.recentOutput &&
        ledger.recentOutput.id === operations.at(-1)?.id ? { recentOutput: ledger.recentOutput } : {}),
      ...activity,
      startedAt,
      totals: cloneTotals(totals),
      criteria: criteria ? [...criteria] : undefined,
      repairRound,
      currentBudget,
      ...contextStatus(),
    });
  }

  function enter(stage: Stage, title: string, messages: string[] = []) {
    currentStage = stage;
    currentBudget = undefined;
    timeline.push({
      stage, title, model: modelName(stage === "execute" ? profile.executor : profile.planner), messages: messages.map(displayText),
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
    extra: Pick<FinishedDetails, "checks" | "verdict" | "failureReason"> = {},
  ) {
    const usage = emptyUsage();
    sumUsage(usage, totals.planner.usage);
    sumUsage(usage, totals.executor.usage);
    const details: FinishedDetails = {
      status,
      executionMode,
      ...(approval ? { approval } : {}),
      stage: currentStage,
      totals,
      timeline,
      operations: [...ledger.operations],
      nodeOperationCounts: [...ledger.nodeOperationCountsSnapshot()],
      startedAt,
      durationMs: Math.max(0, Date.now() - startedAt),
      criteria: currentCriteria,
      ...(bindings.length ? { commandChecks: ledger.commandChecks(bindings) } : {}),
      repairRounds: repairRound,
      ...(contextReduced ? { contextReduced: true } : {}),
      callMetrics,
      ...contextStatus(),
      ...extra,
    };
    const publicReply = status === "answered" || status === "accepted";
    if (publicReply && profile.streamFinal && options.onReplyReady) {
      details.delivery = "pending";
      const refs = status === "answered" ? planDecision?.completionCall.arguments.evidence
        : extra.checks?.flatMap(check => check.evidence);
      const cited = new Set(Array.isArray(refs) ? refs : []);
      const reads = fileReads.concat(preparedTurn?.priorReads ?? []).filter(read => cited.has(read.evidenceId));
      options.onReplyReady({ reads, remember: deferredCommit });
    } else if (publicReply) {
      // Legacy clients still receive one validated snapshot, distinct from in-flight previews.
      publish({
        modelState: { phase: "generating", startedAt: liveActivity.modelState?.startedAt ?? Date.now() },
        streamingPreview: capStreamPreview(displayText(text)),
      });
    }
    return { content: [{ type: "text" as const, text }], details, usage };
  }

  function commitIfEligible(finalText: string, result: Record<string, unknown> & { status: string }) {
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
    const thread = options.plannerThread;
    const turn = {
      signature: planSignature,
      historyHashes: preparedTurn.historyHashes,
      contextState: planDecision.contextState,
      nextEvidenceId: ledger.nextEvidenceId,
      response: planDecision.response,
      completionCall: planDecision.completionCall,
      delegated,
      planReads: planDecision.planReads,
      cwd: ctx.cwd,
    };
    const commit = (text: string) => thread.commitTurn({
      ...turn, finalText: text,
      completionResult: JSON.stringify(text === finalText ? result : { ...result, finalReply: text }),
    });
    // Only the delivered body can provide the hash for the next user turn.
    if (profile.streamFinal && (result.status === "delivered" || result.status === "accepted")) {
      deferredCommit = commit;
      return;
    }
    commit(finalText);
    committed = true;
  }

  function partial(reason: string, extra: Pick<FinishedDetails, "checks" | "verdict"> = {}) {
    const actions = ledger.formatRecentActions(m.run);
    const gaps = ledger.commandChecks(bindings).filter(check => check.state !== "passed").length;
    const text = [m.run.notAcceptedPrefix + reason, ledger.hasInterruptedOperations && m.run.verifyInterrupted,
      gaps && m.audit.gaps(gaps) + " " + m.audit.hint, actions && m.run.recentActionsLabel + actions]
      .filter(Boolean).join("\n\n");
    commitIfEligible(text, {
      status: "partial",
      ...(extra.verdict ? { verdict: extra.verdict } : {}),
      modifiedFiles: ledger.modifiedSummary(),
      ...(lastReportSummary ? { executorSummary: lastReportSummary } : {}),
      finalReply: text,
    });
    return finish("partial", text, { ...extra, failureReason: diagnosticText(reason, 480) });
  }

  const planHandoffText = "Fulfill the latest user request. Answer questions using the conversation or read-only evidence. Delegate requested actions." +
    (snapshot.recoveryNote ? "\n" + snapshot.recoveryNote : "");

  const heartbeat = setInterval(() => {
    const since = liveActivity.approvalStartedAt ?? liveActivity.modelState?.startedAt ?? liveActivity.operationStartedAt;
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
      plannerHistory: preparedTurn && !preparedTurn.continued ? options.restoreHistory?.() : undefined,
      recordMetric: metric => {
        callMetrics.push(metric);
        const input = metric.input + metric.cacheRead + metric.cacheWrite;
        const tokens = metric.totalTokens ?? input + metric.output;
        if (metric.summary || !metric.contextWindow || !tokens || metric.stopReason === "error" || metric.stopReason === "aborted") return;
        contexts = { ...contexts, [metric.role]: {
          window: metric.contextWindow, tokens, reduction: metric.reduction,
          request: { input, output: metric.output, cacheRead: metric.cacheRead },
        } };
      },
      ledger,
      fileReads,
      currentNodeIndex: () => timeline.length - 1,
      setBudget: budget => {
        currentBudget = budget;
        const role = currentStage === "execute" ? "executor" : "planner";
        contexts = { ...contexts, [role]: {
          window: budget.contextWindow, tokens: budget.estimatedInput, estimated: true,
          reduction: budget.reduction, request: contexts?.[role]?.request,
        } };
        if (budget.contextReduced) contextReduced = true;
      },
      progress,
      publish,
    };

    planDecision = await runStage(runtime, { kind: "plan", handoff: planHandoffText, config: planConfig, preparedTurn });
    if ("answer" in planDecision) {
      commitIfEligible(planDecision.answer, { status: "delivered" });
      return finish("answered", planDecision.answer);
    }

    const { plan } = planDecision;
    bindings = plan.requiredCommands ?? [];
    const previewPlan = executionMode === "auto" ? undefined : planPreview(plan, m);
    currentCriteria = previewPlan?.criteria ?? plan.criteria.map(displayText);
    // No executor request (including repairs) can start before this decision.
    if (executionMode === "ask" && previewPlan) {
      if (canAsk(ctx)) {
        const approvalStartedAt = Date.now();
        currentBudget = undefined;
        progress(m.mode.waiting);
        publish({ approvalStartedAt });
        if (liveLimit !== undefined) preview = previewHandoff(timeline, currentCriteria);
        let decision: Approval["decision"] = "interrupted";
        try {
          decision = await confirmPlan(ctx, profile, previewPlan.text, signal, m) ? "approved" : "declined";
        } finally {
          approval = { decision, waitMs: Math.max(0, Date.now() - approvalStartedAt) };
        }
      } else {
        approval = { decision: "unavailable", waitMs: 0 };
      }
    }
    signal.throwIfAborted();
    if (previewPlan && approval?.decision !== "approved") {
      const reason = approval?.decision === "unavailable" ? m.mode.unavailable : approval ? m.mode.declined : m.mode.plan;
      const next = approval?.decision === "declined" ? m.mode.retry : m.mode.next;
      const text = [previewPlan.text, reason, next].join("\n\n");
      timeline[0] = { ...timeline[0], messages: previewPlan.steps };
      commitIfEligible(text, { status: "planned", executed: false });
      return finish("planned", text);
    }
    appendControlExchange(planDecision.contextState, planDecision.response, planDecision.completionCall,
      JSON.stringify({ status: "delegated", executed: true }));
    delegated = true;
    let refresh = false;
    if (approval?.decision === "approved" && ledger.entries.length) {
      const currentIds = await currentPlanReadIds(planDecision.planReads, ctx.cwd, signal);
      refresh = ledger.retainPlanningReads(currentIds);
    }
    const numberedCriteria = plan.criteria.map((criterion, i) => `C${i + 1}: ${criterion}`).join("\n");
    const numberedSteps = plan.steps.map((step, i) => `${i + 1}. ${step}`).join("\n");
    const commands = bindings.map(({ criterion, tool, command }, i) => `${i + 1}. ${criterion} ${tool}: ${JSON.stringify(command)}`).join("\n");
    const planHandoff = "Approved plan:\n" + numberedSteps + "\nAcceptance criteria:\n" + numberedCriteria +
      (commands ? "\nRequired commands (exact shell command arguments; run successfully on the final revision and cite under the bound criterion):\n" + commands : "") +
      (refresh ? "\nSome planning observations changed or could not be verified after approval. Re-check relevant state before acting and preserve intervening edits." : "");
    let feedback = "";

    enter("execute", m.run.titles.execute, previewPlan?.steps ?? plan.steps);
    for (let round = 0; round <= profile.maxRepairRounds; round++) {
      repairRound = round;
      const report = await runStage(runtime, {
        kind: "execute", handoff: planHandoff + feedback, workerReport: lastReportSummary || undefined,
      });
      lastReportSummary = report.summary;
      enter("review", m.run.titles.review, [report.summary]);

      const review = await runStage(runtime, {
        kind: "review",
        planner: planDecision,
        plan,
        workerReport: report.summary,
        handoff: planHandoff +
          "\nModified operations: " + ledger.modifiedSummary() +
          (commands ? "\nObserved evidence for required commands (by binding number):\n" + ledger.requiredCommandEvidence(bindings) : "") +
          "\nCurrent workspace revision: " + ledger.revision,
      });
      if (review.verdict === "accept") {
        commitIfEligible(review.message, {
          status: "accepted",
          verdict: review.verdict,
          modifiedFiles: ledger.modifiedSummary(),
          executorSummary: lastReportSummary,
        });
        return finish("accepted", review.message, { checks: review.checks, verdict: review.verdict });
      }
      if (review.verdict === "blocked" || round === profile.maxRepairRounds) {
        const reason = review.verdict === "revise" ? [m.run.maxRepairsReached, review.message].join(" ") : review.message;
        return partial(reason, { checks: review.checks, verdict: review.verdict });
      }
      repairRound = round + 1;
      enter("execute", m.run.titles.repair, [review.message]);
      feedback = "\nRequired repairs:\n" + review.message +
        (commands ? "\nLatest required command results (by binding number). Re-check after changes:\n" +
          ledger.requiredCommandEvidence(bindings) : "");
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
      if ((reason as Error | undefined)?.name !== "TimeoutError") {
        options.onCancelled?.(currentStage, ledger.operations);
        throw e;
      }
      return partial(m.run.timedOut);
    }
    return partial(e instanceof Error ? e.message : String(e));
  } finally {
    stopHeartbeat();
    signal.removeEventListener("abort", stopHeartbeat);
    if (!committed && !deferredCommit) options.plannerThread?.invalidate("interrupted");
  }
}
