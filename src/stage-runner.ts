import { randomUUID } from "node:crypto";
import {
  cleanupSessionResources, validateToolArguments,
  type Api, type AssistantMessage, type Message, type Model, type ToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { collectTool, reportTool, reviewTool, type DirectAnswer, type Plan, type Review, type WorkReport } from "./contracts.ts";
import { appendControlExchange, appendStageExchange, collectStateIntactEvidenceIds, createStageContextState, finishReviewContext, insertPlannerSummary, prepareRoleRequest, type HistoryCut, type StageContextState } from "./context.ts";
import { formatEvidenceHeader } from "./evidence-checks.ts";
import type { EvidenceLedger } from "./evidence.ts";
import { requestStageModel, summarizePlannerHistory, type StageRequest } from "./model-call.ts";
import { currentPlanReadIds, type PlanReadRecord, type PreparedPlanTurn } from "./planner-thread.ts";
import { directPlan } from "./requirements.ts";
import { directChecks, operationReceipt, verifyWork } from "./work-proof.ts";
import { modelName, type Profile, type Role } from "./profile.ts";
import { buildStageConfig, validatePlanDecision, type PlanStageConfig, type StageConfig, type WorkerMode } from "./stage-config.ts";
import { StageLoopGuard, StageRecovery } from "./stage-loop-guard.ts";
import { StageTools, type LocalTools, type ToolExchange } from "./stage-tools.ts";
import type { TaskSnapshot } from "./task-input.ts";
import type { HostStreamOptions, ResolvedSessionId } from "./transport.ts";
import type { TaskProgress } from "./task-progress.ts";

export type StageRuntime = LocalTools & {
  workerMode?: WorkerMode;
  deadlineAt?: number;
  guardReplay?: (call: ToolCall) => void;
  verifiedFiles: PlanReadRecord[];
  ctx: Pick<ExtensionToolContext, "cwd" | "tools" | "modelRegistry" | "executeTool">;
  profile: Profile;
  snapshot: TaskSnapshot;
  plannerHistory?: Message[];
  signal: AbortSignal;
  readOnlyTools: ReadonlySet<string>;
  hostStreamOptions?: HostStreamOptions;
  resolveSessionId?: (role: Role, model: Model<Api>) => ResolvedSessionId;
  events: TaskProgress;
  ledger: EvidenceLedger;
  fileReads: PlanReadRecord[];
  progress: (message: string) => void;
};

type PlanStage = {
  kind: "plan";
  handoff: string;
  config: PlanStageConfig;
  preparedTurn?: PreparedPlanTurn;
};
type ExecuteStage = { kind: "execute"; handoff: string; workerReport?: string };
type ReviewStage = { kind: "review"; planner: PlanStageResult; handoff: string; plan: Plan; workerReport?: string };

export type PlanStageResult = ({ plan: Plan } | (DirectAnswer & { work?: {plan: Plan; checks: Review["checks"]} })) & {
  response: AssistantMessage;
  completionCall: ToolCall;
  contextState: StageContextState;
  planReads: PlanReadRecord[];
  reusable: boolean;
};

type Stage = PlanStage | ExecuteStage | ReviewStage;
type StageScope = {
  runtime: StageRuntime;
  stage: Stage;
  config: StageConfig;
  contextState: StageContextState;
  planReads: PlanReadRecord[];
};
type Recovery = ReturnType<StageRecovery["check"]>;

function userMessage(content: string): Message {
  return { role: "user", content, timestamp: Date.now() };
}

// Version checks at turn start cannot see edits made while a model is responding.
async function verifyCitedFiles({ runtime, stage }: StageScope, refs: readonly string[]) {
  if (!refs.length && !runtime.verifiedFiles.length) return;
  const cited = new Set(refs);
  const prior = stage.kind === "plan" ? stage.preparedTurn?.priorReads : undefined;
  const tracked = runtime.fileReads.concat(prior ?? []).filter(read => cited.has(read.evidenceId)).concat(runtime.verifiedFiles);
  if (!tracked.length) return;
  const valid = await currentPlanReadIds(tracked, runtime.ctx.cwd, runtime.signal);
  const stale = new Set(tracked.map(read => read.evidenceId).filter(id => !valid.has(id)));
  if (stale.size) throw new Error("Files changed since " + [...stale].join(", ") +
    ". Read the current files and verify again.");
}

async function checkCompletion(scope: StageScope, plan: Plan, review: Review, direct: boolean) {
  const {runtime} = scope;
  runtime.verifiedFiles = await verifyWork({
    cwd: runtime.ctx.cwd, signal: runtime.signal, ledger: runtime.ledger,
    standaloneCommand: scope.config.requirements.standaloneCommand,
  }, plan, review, direct);
  if (review.verdict === "accept") await verifyCitedFiles(scope, review.checks.flatMap(c => c.evidence));
}

async function completeStage(scope: StageScope, call: ToolCall, params: {
  attemptedAction: boolean; priorIds?: Set<string>; response: AssistantMessage; reusable: boolean;
}): Promise<PlanStageResult | Review | WorkReport> {
  const { stage, runtime: { ledger }, contextState, planReads } = scope;
  const { response, attemptedAction, priorIds, reusable } = params;
  if (stage.kind === "plan") {
    const decision = validatePlanDecision(call, stage.config, ledger, attemptedAction, priorIds);
    const metadata = {response, completionCall: call, contextState, planReads, reusable};
    if ("plan" in decision || decision.blocked) return {...decision, ...metadata};
    if (scope.runtime.delegate?.incomplete()) {
      throw new Error("An action worker failed. Complete the remaining work, submit a reviewed plan, or report blocked.");
    }
    const refs = decision.evidence ?? [];
    if (!ledger.hasActions) {
      await verifyCitedFiles(scope, refs);
      return {...decision, ...metadata};
    }
    const plan = directPlan(decision, stage.config.requirements, stage.config.shell);
    // A failed attempt must not erase a named check on retry or escalation.
    stage.config.requirements.commands = plan.requiredCommands ?? [];
    scope.runtime.events.criteria = plan.criteria;
    scope.runtime.events.bindings = stage.config.requirements.commands;
    const answer = decision.answer.trim() || operationReceipt(ledger, refs);
    const checks = directChecks(ledger, refs);
    await checkCompletion(scope, plan, {verdict: "accept", checks, message: answer}, true);
    return {...decision, answer, work: {plan, checks}, ...metadata};
  }
  if (stage.kind === "review") {
    const review: Review = validateToolArguments(reviewTool, call);
    const receipt = review.verdict === "accept" && !review.message.trim();
    if (receipt) {
      review.message = operationReceipt(ledger, review.checks.flatMap(c => c.evidence));
    }
    await checkCompletion(scope, stage.plan, review, false);
    appendControlExchange(contextState, response, call, JSON.stringify({
      status: review.verdict,
      ...(receipt ? {finalReply: review.message} : {}),
      ...(review.verdict === "revise" ? { executorSummary: stage.workerReport } : {}),
    }));
    return review;
  }
  const report: WorkReport = validateToolArguments(reportTool, call);
  if (!report.summary.trim()) throw new Error("Provide a non-empty work summary with evidence and any blockers.");
  return report;
}

function stageRequests(scope: StageScope, sessionId: string, tools: StageTools) {
  const { runtime, stage, config, contextState } = scope;
  const { ctx, signal, ledger, snapshot } = runtime;
  const { kind, role, model, labels, steering, isReadAllowed } = config;
  const window = model.contextWindow;
  const phase = labels.phases[kind];
  const preparedTurn = stage.kind === "plan" ? stage.preparedTurn : undefined;
  const handoff = stage.handoff + (steering ? "\n" + steering.reminder : "") +
    (runtime.deadlineAt ? "\nTask deadline: " + new Date(runtime.deadlineAt).toISOString() + ". " +
      Math.max(0, Math.ceil((runtime.deadlineAt - Date.now()) / 1000)) + "s remaining at stage start." : "");
  const { observations, validIndex: evidenceIndex } = stage.kind === "review"
    ? ledger.observationsForStage("review", stage.plan.criteria, collectStateIntactEvidenceIds(contextState))
    : runtime.workerId ? {observations: [], validIndex: []} : ledger.observationsForStage(kind);
  const compaction = runtime.hostStreamOptions?.compactionFor?.(model);
  const history = role === "planner" && !(stage.kind === "review" && stage.plan.independent)
    ? runtime.plannerHistory ?? snapshot.history : snapshot.history;
  let maySummarize = !!preparedTurn?.continued;
  let stageCallIndex = 0;
  const publish: StageRequest["publish"] = activity => runtime.events.publish(runtime.workerId ? {...activity, workerId: runtime.workerId} : activity);
  const base: Omit<StageRequest, "sessionId" | "context" | "maxTokens"> = {
    registry: ctx.modelRegistry, model, role, stage: kind, thinking: config.thinkingLevel,
    signal, window, hostOptions: runtime.hostStreamOptions, totals: runtime.events.totals[role], publish,
    record: metric => runtime.events.recordMetric({ ...metric, ...(runtime.workerId ? {workerId: runtime.workerId} : {}), callIndex: ++stageCallIndex }),
    onRetry: retrying => {
      runtime.progress(labels.retryProgress(phase, modelName(model), retrying.attempt, retrying.maxAttempts));
      publish({ retrying });
    },
  };

  return async (guard: StageLoopGuard, recovery: Recovery) => {
    let cut: HistoryCut | undefined;
    const blocker = guard.failureBlocker;
    const stageHandoff = guard.mustConclude
      ? handoff + (blocker ? "\nTool retry stopped: " + blocker : "") +
        "\nConclude now using a completion tool and the evidence already available. State any unresolved gaps."
      : handoff;
    const available = guard.mustConclude ? config.completionTools : config.tools;
    const prepare = () => prepareRoleRequest({
      model, systemPrompt: config.systemPrompt, tools: runtime.delegate?.pending() ? [...available, collectTool] : available,
      history, handoff: stageHandoff, observations, state: contextState, evidenceIndex,
      workerReport: stage.kind === "plan" ? undefined : stage.workerReport,
      compaction, review: stage.kind === "review", recover: recovery?.repack ? recovery.issue : undefined,
      onHistoryCut: maySummarize ? input => { cut = input; } : undefined,
    });
    let request = prepare();
    if (cut) {
      maySummarize = false;
      const summary = await summarizePlannerHistory(cut.messages, base);
      if (summary) {
        insertPlannerSummary(contextState, summary, cut.space);
        request = prepare();
      }
    }
    const visible = request.intactEvidenceIds;
    if (request.evidenceRepacked) tools.retainVisible(visible, request.context.messages);
    const priorIds = preparedTurn?.priorValidReadIds.size
      ? new Set([...preparedTurn.priorValidReadIds].filter(id => visible.has(id))) : undefined;
    const { maxTokens, estimatedInput, reduction } = request;
    runtime.events.setBudget({
      model: modelName(model), estimatedInput, contextWindow: window, maxTokens,
      ...(request.contextReduced ? { contextReduced: true, reduction } : {}),
    }, role, runtime.workerId);
    runtime.progress(labels.budgetProgress(phase, modelName(model), estimatedInput, window));
    const { response } = await requestStageModel({
      ...base, context: request.context, maxTokens, sessionId,
      record: metric => base.record({ ...metric, estimatedInput, contextWindow: window, maxTokens, reduction }),
      allowAnswer: kind === "plan" && !runtime.profile.streamFinal && !tools.attemptedAction && !ledger.hasActions &&
          !runtime.delegate?.pending() && !runtime.delegate?.incomplete() &&
          !config.requirements.commands.length && !config.requirements.files.length && !config.requirements.independent ? refs => {
        try {
          ledger.validateDirectAnswer(refs, isReadAllowed, priorIds);
          return true;
        } catch { return false; }
      } : undefined,
    });
    return { response, maxTokens, visible, priorIds };
  };
}

function rememberExchange({ config, contextState, runtime }: StageScope, guard: StageLoopGuard, exchange: ToolExchange) {
  const { messages, results, size, repeatedLookups, issue } = exchange;
  // Append changing resource data at the tail, preserving the stable system prompt and prefix.
  const last = messages.at(-1);
  if (last?.role === "toolResult" && (runtime.deadlineAt || last.toolName === "delegate" || last.toolName === collectTool.name)) {
    const {planner, executor} = runtime.events.totals;
    const elapsed = runtime.events.clock.snapshot().elapsedMs;
    const remaining = runtime.deadlineAt ? ", remaining " + Math.max(0, runtime.deadlineAt - Date.now()) + " ms" : "";
    const tokens = planner.usage.totalTokens + executor.usage.totalTokens;
    const cost = planner.usage.cost.total + executor.usage.cost.total;
    const spend = cost > 0 ? ", reported cost $" + cost.toFixed(4) : "";
    const text = "[Host: elapsed " + elapsed + " ms" + remaining + ", reported usage " + tokens + " tokens" + spend + "]";
    messages[messages.length - 1] = {...last, content: [...last.content, {type: "text", text}]};
  }
  if (!exchange.backgroundStart) {
    for (const warning of guard.observe(size, results, repeatedLookups, config.labels, exchange.localKey)) {
      messages.push(userMessage(warning));
    }
  }
  guard.checkCorrection(issue, config.labels);
  let folded: Map<string, string> | undefined;
  for (const { foldedFrom, record } of results) {
    if (foldedFrom) (folded ??= new Map()).set(record.id, foldedFrom);
  }
  appendStageExchange(contextState, messages, results.map(r => formatEvidenceHeader(r.record)), folded);
}

// Independent reviews and inline workers never inherit the planner's private transcript.
export function runStage(runtime: StageRuntime, stage: PlanStage): Promise<PlanStageResult>;
export function runStage(runtime: StageRuntime, stage: ExecuteStage): Promise<WorkReport>;
export function runStage(runtime: StageRuntime, stage: ReviewStage): Promise<Review>;
export async function runStage(runtime: StageRuntime, stage: Stage) {
  const { ctx, profile, snapshot, signal, readOnlyTools, ledger } = runtime;
  const config = stage.kind === "plan" ? stage.config : buildStageConfig(ctx, profile, snapshot, readOnlyTools, stage.kind, runtime.workerMode);
  const { role, model, kind } = config;
  const preparedTurn = stage.kind === "plan" ? stage.preparedTurn : undefined;
  const independent = stage.kind === "review" && stage.plan.independent;
  const shared = stage.kind === "review" && !independent ? stage.planner : undefined;
  const contextState = shared?.contextState ?? preparedTurn?.contextState ?? createStageContextState();
  const planReads = shared?.planReads ?? [];
  const scope = { runtime, stage, config, contextState, planReads };
  const tools = new StageTools({
    ctx, signal, config, ledger, nodeIndex: () => runtime.events.nodeIndex,
    workerId: runtime.workerId, delegate: runtime.delegate, stageFile: runtime.stageFile,
    onSteps: runtime.onSteps, askUser: runtime.askUser,
    planReads, fileReads: runtime.fileReads,
    publish: activity => runtime.events.publish(runtime.workerId ? {...activity, workerId: runtime.workerId} : activity),
    recordReads: count => { if (role === "planner") runtime.events.recordReads(count); },
  });
  const guard = new StageLoopGuard();
  const recovery = new StageRecovery();
  const session = (independent || runtime.workerId ? undefined : runtime.resolveSessionId?.(role, model)) ??
    { sessionId: "pi-orchestrator:" + kind + ":" + randomUUID(), ephemeral: true };
  try {
    const request = stageRequests(scope, session.sessionId, tools);
    let pending: Recovery;
    while (true) {
      signal.throwIfAborted();
      const { response, maxTokens, visible, priorIds } = await request(guard, pending);
      const previous = pending;
      pending = recovery.check(response, model, kind, maxTokens, ledger);
      if (pending) {
        appendStageExchange(contextState, [userMessage(pending.hint)]);
        runtime.events.publish({ recovery: pending.issue, workerId: runtime.workerId });
        continue;
      }
      const outcome = await tools.handle(response, {
        visibleEvidenceIds: visible, closeStage: guard.mustConclude,
        guardReplay: call => { runtime.guardReplay?.(call); recovery.guardReplay?.(call); },
        complete: call => completeStage(scope, call, {
          response, priorIds, attemptedAction: tools.attemptedAction, reusable: !guard.mustConclude,
        }),
      });
      if (previous && role === "executor" && ("completed" in outcome || !outcome.exchange.issue)) {
        runtime.events.recordRecovery(previous.truncated, previous.issue === "overflow");
      }
      if ("completed" in outcome) return outcome.completed;
      rememberExchange(scope, guard, outcome.exchange);
    }
  } finally {
    if (stage.kind === "plan") await runtime.delegate?.dispose();
    if (stage.kind === "review") finishReviewContext(contextState);
    if (session.ephemeral) cleanupSessionResources(session.sessionId);
  }
}
