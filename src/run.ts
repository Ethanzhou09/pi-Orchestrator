import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { promptUserQuestions } from "./ask-user.ts";
import type { FileChangeRecord } from "./change-tracker.ts";
import type { AskQuestion, Plan } from "./contracts.ts";
import { appendControlExchange } from "./context.ts";
import { delegation as createDelegate } from "./delegation.ts";
import { diagnosticText, displayText } from "./diagnostics.ts";
import { t } from "./i18n.ts";
import { canAsk, confirmPlan, planPreview, type Approval } from "./plan-approval.ts";
import {
  currentPlanReadIds, hashText, hashTools, type PlanReadRecord, type PlannerThread, type PlannerThreadSignatureBase,
  type PreparedPlanTurn,
} from "./planner-thread.ts";
import { modelName, type Profile } from "./profile.ts";
import { buildStageConfig, type PlanStageConfig } from "./stage-config.ts";
import { runStage, type PlanStageResult, type StageRuntime } from "./stage-runner.ts";
import type { TaskSnapshot } from "./task-input.ts";
import type { ProgressClock } from "./task-metrics.ts";
import { TaskProgress } from "./task-progress.ts";
import { isSteerAbort, type Activity, type FinishedDetails, type Operation, type Stage } from "./workflow-state.ts";

export { LIVE_OPERATION_LIMIT } from "./task-progress.ts";
export { SteerAbortError, sumUsage } from "./workflow-state.ts";
export type { Activity, BudgetInfo, CallMetric, FinishedDetails, Milestone, ModelPhase, ModelState, Operation, RetryInfo, Stage, Totals } from "./workflow-state.ts";

export type ReplyHandoff = {
  stage?: "plan" | "review";
  reads: PlanReadRecord[];
  remember?: (text: string) => void;
  clock?: ProgressClock;
};
export type RunTaskOptions = Pick<StageRuntime, "hostStreamOptions" | "resolveSessionId"> & {
  plannerThread?: PlannerThread;
  hostSessionId?: string;
  previousTokens?: number;
  restoreHistory?: () => TaskSnapshot["history"];
  deadlineAt?: number;
  onReplyReady?: (reply: ReplyHandoff) => void;
  onFileChanges?: (records: FileChangeRecord[]) => void;
  onCancelled?: (stage: Stage, operations: readonly Operation[]) => void;
};

type PlanningTurn = {
  thread: PlannerThread;
  signature: PlannerThreadSignatureBase;
  prepared: PreparedPlanTurn;
};

async function prepareTurn(
  options: RunTaskOptions, config: PlanStageConfig, history: TaskSnapshot["history"], cwd: string, signal: AbortSignal,
): Promise<PlanningTurn | undefined> {
  const thread = options.plannerThread;
  if (!thread) return;
  const signature = {
    hostSessionId: options.hostSessionId, cwd, plannerModel: modelName(config.model), thinkingLevel: config.thinkingLevel,
    systemHash: hashText(config.systemPrompt), toolsKey: hashTools(config.tools),
  };
  const prepared = await thread.prepareTurn({ signature, publicHistory: history, cwd, signal });
  return { thread, signature, prepared };
}

/** Defer history until the exact public body is known. Keep the delivery closure independent of the ledger. */
function historyWriter(turn: PlanningTurn, decision: PlanStageResult, delegated: boolean, nextEvidenceId: number,
  original: string, result: Record<string, unknown>) {
  const { thread, signature, prepared: { historyHashes } } = turn;
  const { contextState, response, completionCall, planReads } = decision;
  return (finalText: string) => thread.commitTurn({
    signature, historyHashes, contextState, nextEvidenceId, response, completionCall, delegated, planReads,
    cwd: signature.cwd, finalText, completionResult: JSON.stringify(finalText === original ? result : { ...result, finalReply: finalText }),
  });
}

/** Authorize a submitted plan before its execution or repairs. Restricted modes cannot start inline workers. */
async function authorizePlan(ctx: ExtensionToolContext, runtime: StageRuntime, events: TaskProgress, plan: Plan) {
  const { profile, signal } = runtime;
  const mode = profile.executionMode ?? "auto";
  const m = t();
  events.bindings = plan.requiredCommands ?? [];
  const preview = mode === "auto" || mode === "reviewed" ? undefined : planPreview(plan, m);
  events.criteria = preview?.criteria ?? plan.criteria.map(displayText);
  if (mode === "ask" && preview) {
    if (canAsk(ctx)) {
      const start = Date.now();
      runtime.progress(m.mode.waiting);
      events.waitForApproval(start);
      let decision: Approval["decision"] = "interrupted";
      try {
        decision = await confirmPlan(ctx, profile, preview.text, signal, m, runtime.deadlineAt) ? "approved" : "declined";
      } finally {
        events.clock.resume();
        events.approval = { decision, waitMs: Math.max(0, Date.now() - start) };
      }
    } else events.approval = { decision: "unavailable", waitMs: 0 };
  }
  signal.throwIfAborted();
  const { approval } = events;
  if (!preview || approval?.decision === "approved") return { steps: preview?.steps ?? plan.steps };
  const reason = approval?.decision === "unavailable" ? m.mode.unavailable : approval ? m.mode.declined : m.mode.plan;
  const next = approval?.decision === "declined" ? m.mode.retry : m.mode.next;
  events.planOnly(preview.steps);
  return { text: [preview.text, reason, next].join("\n\n") };
}

function approvedHandoff(plan: Plan, refresh: boolean) {
  const criteria = plan.criteria.map((criterion, i) => `C${i + 1}: ${criterion}`).join("\n");
  const steps = plan.steps.map((step, i) => `${i + 1}. ${step}`).join("\n");
  const commands = plan.requiredCommands?.map(({ criterion, tool, command }, i) =>
    `${i + 1}. ${criterion} ${tool}: ${JSON.stringify(command)}`).join("\n");
  const files = plan.requiredFiles?.map(({criterion, path, content}) => criterion + " " + JSON.stringify(path) + " = " + JSON.stringify(content)).join("\n");
  return "Approved plan:\n" + steps + "\nAcceptance criteria:\n" + criteria +
    (commands ? "\nRequired commands (exact shell command arguments; run successfully on the final revision and cite under the bound criterion):\n" + commands : "") +
    (files ? "\nExact required file contents:\n" + files : "") +
    (refresh ? "\nSome planning observations changed or could not be verified after approval. Re-check relevant state before acting and preserve intervening edits." : "");
}

type Delegation = { started: boolean; report?: string };

async function executePlan(runtime: StageRuntime, events: TaskProgress, planner: PlanStageResult & { plan: Plan },
  steps: string[], delegation: Delegation) {
  const { ledger, ctx, signal, profile } = runtime;
  const { plan } = planner;
  const { bindings } = events;
  const m = t().run;
  appendControlExchange(planner.contextState, planner.response, planner.completionCall,
    JSON.stringify(plan.reviewOnly ? {status: "reviewing", executed: false} : {status: "delegated", executed: true}));
  delegation.started = true;
  events.route = plan.independent ? "independent" : "reviewed";
  let refresh = false;
  if (events.approval?.decision === "approved" && ledger.entries.length) {
    const ids = await currentPlanReadIds(planner.planReads, ctx.cwd, signal);
    refresh = ledger.retainPlanningReads(ids);
  }
  const handoff = approvedHandoff(plan, refresh);
  let feedback = "";
  if (!plan.reviewOnly) events.enter("execute", m.titles.execute, steps);
  while (true) {
    if (!plan.reviewOnly) {
      const report = await runStage(runtime, {kind: "execute", handoff: handoff + feedback, workerReport: delegation.report});
      delegation.report = report.summary;
      if (report.blocked) return {verdict: "blocked" as const, checks: [], message: report.summary};
    }
    events.enter("review", plan.independent ? m.independent : m.titles.review, delegation.report ? [delegation.report] : []);
    const review = await runStage(runtime, {
      kind: "review", planner, plan, workerReport: delegation.report,
      handoff: handoff + "\nModified operations: " + ledger.modifiedSummary() +
        (bindings.length ? "\nObserved evidence for required commands (by binding number):\n" + ledger.requiredCommandEvidence(bindings) : "") +
        "\nCurrent workspace revision: " + ledger.revision +
        (plan.reviewOnly ? "\nReview existing work only. No automatic changes are authorized." :
          "\nRemaining repair attempts: " + (profile.maxRepairRounds - events.repairRound)),
    });
    if (review.verdict !== "revise") return review;
    if (plan.reviewOnly) return {...review, verdict: "blocked" as const};
    if (events.repairRound >= profile.maxRepairRounds) return review;
    events.repairRound++;
    events.enter("execute", m.titles.repair, [review.message]);
    feedback = "\nRequired repairs:\n" + review.message +
      (bindings.length ? "\nLatest required command results (by binding number). Re-check after changes:\n" +
        ledger.requiredCommandEvidence(bindings) : "");
  }
}

function createUserPrompter(ctx: ExtensionToolContext, signal: AbortSignal, events: TaskProgress, deadlineAt?: number) {
  return async (questions: AskQuestion[]) => {
    events.waitForInput(Date.now());
    try {
      return await promptUserQuestions(ctx, questions, signal, deadlineAt);
    } finally {
      events.clock.resume();
    }
  };
}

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
  const events = new TaskProgress({
    profile, local: ctx.mode === "tui", onActivity, previousTokens: options.previousTokens, receivedAt: snapshot.receivedAt,
  });
  const fileReads: PlanReadRecord[] = [];
  let runtime: StageRuntime | undefined;
  const delegation: Delegation = { started: false };
  let turn: PlanningTurn | undefined;
  let decision: PlanStageResult | undefined;
  let savedOrDeferred = false;

  function finish(status: FinishedDetails["status"], text: string,
    extra: Pick<FinishedDetails, "checks" | "verdict" | "failureReason"> = {}) {
    const { ledger } = events;
    const receipt = events.finish(status, text, extra);
    let remember: ReplyHandoff["remember"];
    if (turn && decision?.reusable && !signal.aborted && !ledger.hasInterruptedOperations) {
      const includeReply = status === "partial" || ("plan" in decision
        ? decision.plan.independent : !String(decision.completionCall.arguments.answer ?? "").trim());
      const result = status === "answered" ? { status: "delivered" }
        : status === "planned" ? { status, executed: false }
        : { status, verdict: extra.verdict, modifiedFiles: ledger.modifiedSummary(), executorSummary: delegation.report,
          ...(includeReply ? { finalReply: text } : {}) };
      remember = historyWriter(turn, decision, delegation.started, ledger.nextEvidenceId, text, result);
    }
    if (receipt.details.delivery === "pending" && options.onReplyReady) {
      const refs = status === "answered" ? decision?.completionCall.arguments.evidence : extra.checks?.flatMap(check => check.evidence);
      const cited = new Set(Array.isArray(refs) ? refs : []);
      const reads = fileReads.concat(turn?.prepared.priorReads ?? []).filter(read => cited.has(read.evidenceId));
      options.onReplyReady({ stage: events.stage === "review" ? "review" : "plan", reads: reads.concat(runtime?.verifiedFiles ?? []), remember, clock: events.clock });
    } else remember?.(text);
    savedOrDeferred = !!remember;
    options.onFileChanges?.(events.ledger.changes.records());
    return receipt;
  }

  function partial(reason: string, extra: Pick<FinishedDetails, "checks" | "verdict"> = {}) {
    const { ledger, bindings } = events;
    const actions = ledger.formatRecentActions(m.run);
    const gaps = ledger.commandChecks(bindings).filter(check => check.state !== "passed").length;
    const text = [m.run.notAcceptedPrefix + reason, ledger.hasInterruptedOperations && m.run.verifyInterrupted,
      gaps && m.audit.gaps(gaps) + " " + m.audit.hint, actions && m.run.recentActionsLabel + actions]
      .filter(Boolean).join("\n\n");
    return finish("partial", text, { ...extra, failureReason: diagnosticText(reason, 480) });
  }

  const stopHeartbeat = events.heartbeat(signal);
  try {
    events.enter("plan", m.run.titles.plan);
    const config = buildStageConfig(ctx, profile, snapshot, readOnlyTools, "plan");
    turn = await prepareTurn(options, config, snapshot.history, ctx.cwd, signal);
    const preparedTurn = turn?.prepared;
    if (preparedTurn) events.prepare(preparedTurn);
    runtime = {
      verifiedFiles: [], deadlineAt: options.deadlineAt,
      ctx, profile, snapshot, signal, readOnlyTools, fileReads, progress, events, ledger: events.ledger,
      hostStreamOptions: options.hostStreamOptions, resolveSessionId: options.resolveSessionId,
      plannerHistory: preparedTurn && !preparedTurn.continued ? options.restoreHistory?.() : undefined,
      onSteps: (steps, focus) => events.setSteps(steps, focus),
      askUser: ctx.hasUI && ctx.mode !== "print" ? createUserPrompter(ctx, signal, events, options.deadlineAt) : undefined,
    };
    if (config.adaptive) {
      runtime.delegate = createDelegate(runtime);
      if (config.requirements.commands.length || config.requirements.files.length) {
        events.bindings = config.requirements.commands;
        events.criteria = [m.run.directCriterion];
      }
    }
    const handoff = "Fulfill the latest user request. Respect its constraints. Check actual changes in proportion to risk." +
      (snapshot.recoveryNote ? "\n" + snapshot.recoveryNote : "");
    decision = await runStage(runtime, { kind: "plan", handoff, config, preparedTurn });
    if ("answer" in decision) {
      if (decision.blocked) return partial(decision.answer);
      if (!decision.work) return finish("answered", decision.answer);
      return finish("accepted", decision.answer, {checks: decision.work.checks, verdict: "accept"});
    }
    const access = await authorizePlan(ctx, runtime, events, decision.plan);
    if (access.text !== undefined) return finish("planned", access.text);
    const { verdict, message, checks } = await executePlan(runtime, events, decision, access.steps, delegation);
    if (verdict === "accept") return finish("accepted", message, { checks, verdict });
    return partial(
      verdict === "revise" ? [m.run.maxRepairsReached, message, m.run.maxRepairsHint].filter(Boolean).join(" ") : message,
      { checks, verdict },
    );
  } catch (e) {
    if (!signal.aborted) return partial(e instanceof Error ? e.message : String(e));
    const reason = signal.reason;
    if (isSteerAbort(reason)) {
      const actions = events.ledger.formatRecentActions(m.run);
      const text = [reason.message, events.ledger.hasInterruptedOperations && m.run.verifyInterrupted, actions && m.run.steeredActionsLabel + actions]
        .filter(Boolean).join("\n\n");
      return finish("steered", text);
    }
    if ((reason as Error | undefined)?.name === "TimeoutError") return partial(m.run.timedOut);
    options.onCancelled?.(events.stage, events.ledger.operations);
    throw e;
  } finally {
    stopHeartbeat();
    if (!savedOrDeferred) options.plannerThread?.invalidate("interrupted");
  }
}
