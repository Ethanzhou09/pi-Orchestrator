import { randomUUID } from "node:crypto";
import {
  cleanupSessionResources, isContextOverflow, isRecoverableLength, validateToolArguments,
  type Api, type AssistantMessage, type Message, type Model, type ImageContent, type TextContent, type ToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { reportTool, reviewTool, type DirectAnswer, type Plan, type Review, type WorkReport } from "./contracts.ts";
import { appendControlExchange, appendStageExchange, collectStateIntactEvidenceIds, createStageContextState, finishReviewContext, insertPlannerSummary, prepareRoleRequest, type HistoryCut, type StageContextState } from "./context.ts";
import { diagnosticText, modelFailure } from "./diagnostics.ts";
import { formatEvidenceHeader } from "./evidence-checks.ts";
import { ReadLoopTracker, type EvidenceLedger, type RecordedResult } from "./evidence.ts";
import { requestStageModel, summarizePlannerHistory, type StageRequest } from "./model-call.ts";
import { capturePlanReadVersions, currentPlanReadIds, type PlanReadRecord, type PreparedPlanTurn } from "./planner-thread.ts";
import { modelName, type Profile, type Role } from "./profile.ts";
import { buildStageConfig, validatePlanDecision, type PlanStageConfig } from "./stage-config.ts";
import { StageLoopGuard } from "./stage-loop-guard.ts";
import type { TaskSnapshot } from "./task-input.ts";
import type { HostStreamOptions, ResolvedSessionId } from "./transport.ts";
import type { BatchProgress, BudgetInfo, CallMetric, LiveActivity, Totals } from "./workflow-state.ts";

export type StageRuntime = {
  ctx: Pick<ExtensionToolContext, "cwd" | "tools" | "modelRegistry" | "executeTool">;
  profile: Profile;
  snapshot: TaskSnapshot;
  plannerHistory?: Message[];
  signal: AbortSignal;
  readOnlyTools: ReadonlySet<string>;
  hostStreamOptions?: HostStreamOptions;
  resolveSessionId?: (role: Role, model: Model<Api>) => ResolvedSessionId;
  totals: Totals;
  recordMetric: (metric: CallMetric) => void;
  ledger: EvidenceLedger;
  fileReads: PlanReadRecord[];
  currentNodeIndex: () => number;
  setBudget: (budget: BudgetInfo) => void;
  progress: (message: string) => void;
  publish: (activity?: LiveActivity) => void;
};

type PlanStage = {
  kind: "plan";
  handoff: string;
  config: PlanStageConfig;
  preparedTurn?: PreparedPlanTurn;
};
type ExecuteStage = { kind: "execute"; handoff: string; workerReport?: string };
type ReviewStage = { kind: "review"; planner: PlanStageResult; handoff: string; plan: Plan; workerReport: string };

export type PlanStageResult = ({ plan: Plan } | DirectAnswer) & {
  response: AssistantMessage;
  completionCall: ToolCall;
  contextState: StageContextState;
  planReads: PlanReadRecord[];
  reusable: boolean;
};

function userMessage(content: string): Message {
  return { role: "user", content, timestamp: Date.now() };
}

// Planning and review share a transcript. Executor receives only the public history and explicit handoff.
export function runStage(runtime: StageRuntime, stage: PlanStage): Promise<PlanStageResult>;
export function runStage(runtime: StageRuntime, stage: ExecuteStage): Promise<WorkReport>;
export function runStage(runtime: StageRuntime, stage: ReviewStage): Promise<Review>;
export async function runStage(runtime: StageRuntime, stage: PlanStage | ExecuteStage | ReviewStage) {
  const { ctx, profile, snapshot, signal, readOnlyTools, totals, ledger } = runtime;
  const config = stage.kind === "plan" ? stage.config : buildStageConfig(ctx, profile, snapshot, readOnlyTools, stage.kind);
  const preparedTurn = stage.kind === "plan" ? stage.preparedTurn : undefined;
  const {
    kind, role, thinkingLevel, model, isReadAllowed, steering, allowedHostToolNames, parallelReadNames,
    availableHostToolNames, control, completionTools, tools, systemPrompt, labels,
  } = config;
  let handoff = stage.handoff;
  // The short reference is part of the required packet, not optional history that can be dropped.
  if (steering) handoff += "\n" + steering.reminder;

  const { observations, validIndex: evidenceIndex } = stage.kind === "review"
    ? ledger.observationsForStage("review", stage.plan.criteria, collectStateIntactEvidenceIds(stage.planner.contextState))
    : ledger.observationsForStage(kind);
  const phase = labels.phases[kind];
  const readTracker = new ReadLoopTracker();
  let operationStartedAt: number;
  let activeTool: LiveActivity;
  const toolExecution = {
    ctx, signal, readTracker,
    nodeIndex: runtime.currentNodeIndex(),
    acceptsImages: model.input.includes("image"),
    onStart: (operation: string, operationDetail?: string, batchProgress?: BatchProgress) => {
      if (!batchProgress?.completed) operationStartedAt = Date.now();
      activeTool = { operation, operationDetail, operationStartedAt, batchProgress };
      runtime.publish(activeTool);
    },
    onProgress: (change: LiveActivity) => runtime.publish({ ...activeTool, ...change }),
  };
  const completionNames = completionTools.map(tool => tool.name);
  const completionChoices = completionNames.join(" or ");
  const isCompletion = (call: ToolCall) => completionNames.includes(call.name);
  const canBatchRead = (call: ToolCall) => !call.argumentsError && parallelReadNames.has(call.name);
  const contextState = stage.kind === "review" ? stage.planner.contextState : preparedTurn?.contextState ?? createStageContextState();
  const planReads: PlanReadRecord[] = stage.kind === "review" ? stage.planner.planReads : [];
  const compaction = runtime.hostStreamOptions?.compactionFor?.(model);
  // Version checks at turn start cannot see edits made while a model is responding.
  async function verifyCitedFiles(refs: readonly string[]) {
    if (!refs.length) return;
    const cited = new Set(refs);
    const tracked = runtime.fileReads.concat(preparedTurn?.priorReads ?? []).filter(read => cited.has(read.evidenceId));
    if (!tracked.length) return;
    const valid = await currentPlanReadIds(tracked, ctx.cwd, signal);
    const stale = tracked.filter(read => !valid.has(read.evidenceId));
    if (stale.length) throw new Error("Files changed since " + stale.map(read => read.evidenceId).join(", ") +
      ". Read the current files and verify again.");
  }
  const loopGuard = new StageLoopGuard();
  const { sessionId: stageSessionId, ephemeral: ephemeralSession } = runtime.resolveSessionId
    ? runtime.resolveSessionId(role, model)
    : { sessionId: "pi-orchestrator:" + kind + ":" + randomUUID(), ephemeral: true };

  const window = model.contextWindow;
  let overflowRetries = 0;
  let lengthRetries = 0;
  let recovering: "length" | "overflow" | undefined;
  let guardReplay: ReturnType<EvidenceLedger["recoveryGuard"]> | undefined;
  let consecutiveCorrections = 0;
  let totalCorrections = 0;
  let attemptedAction = false;
  let stageCallIndex = 0;
  let maySummarize = !!preparedTurn?.continued;
  const modelRequest: Omit<StageRequest, "sessionId" | "context" | "maxTokens"> = {
    registry: ctx.modelRegistry, model, role, stage: kind, thinking: thinkingLevel,
    signal, window, hostOptions: runtime.hostStreamOptions, totals: totals[role], publish: runtime.publish,
    record: metric => runtime.recordMetric({ ...metric, callIndex: ++stageCallIndex }),
    onRetry: retrying => {
      runtime.progress(labels.retryProgress(phase, modelName(model), retrying.attempt, retrying.maxAttempts));
      runtime.publish({ retrying });
    },
  };
  // Recovery pages never enter the current evidence ledger.
  // Track the delivered page itself so an idle repeat can be told apart from a needed re-read.
  const lookupPages = new Map<string, Message>();

  try {
    while (true) {
      signal.throwIfAborted();
      const closeStage = loopGuard.mustConclude;
      const failureBlocker = loopGuard.failureBlocker;
      const stageHandoff = closeStage
        ? handoff + (failureBlocker ? `\nTool retry stopped: ${failureBlocker}` : "") +
          "\nConclude now using a completion tool and the evidence already available. State any unresolved gaps."
        : handoff;

      let cut: HistoryCut | undefined;
      const prepare = () => prepareRoleRequest(
        model,
        systemPrompt,
        closeStage ? completionTools : tools,
        role === "planner" ? runtime.plannerHistory ?? snapshot.history : snapshot.history,
        stageHandoff,
        observations,
        contextState,
        window,
        evidenceIndex,
        stage.kind === "plan" ? undefined : stage.workerReport,
        {
          compaction, review: stage.kind === "review", recover: recovering,
          onHistoryCut: maySummarize ? input => { cut = input; } : undefined,
        },
      );
      let request = prepare();
      recovering = undefined;
      if (cut) {
        maySummarize = false;
        const summary = await summarizePlannerHistory(cut.messages, modelRequest);
        if (summary) {
          insertPlannerSummary(contextState, summary, cut.space);
          request = prepare();
        }
      }
      const visibleEvidenceIds = request.intactEvidenceIds;
      // Page text stays usable only while the exact message carrying it survives packing.
      if (lookupPages.size && request.evidenceRepacked) {
        const visibleMessages = new Set<Message>(request.context.messages);
        for (const [key, page] of lookupPages) if (!visibleMessages.has(page)) lookupPages.delete(key);
      }
      if (request.evidenceRepacked) readTracker.retainVisibleCopies(visibleEvidenceIds);
      const activePriorValidReadIds = preparedTurn?.priorValidReadIds.size
        ? new Set([...preparedTurn.priorValidReadIds].filter(id => visibleEvidenceIds.has(id)))
        : undefined;
      runtime.setBudget({
        model: modelName(model), estimatedInput: request.estimatedInput, contextWindow: window,
        maxTokens: request.maxTokens,
        ...(request.contextReduced ? { contextReduced: true, reduction: request.reduction } : {}),
      });
      runtime.progress(labels.budgetProgress(phase, modelName(model), request.estimatedInput, window));

      const { response } = await requestStageModel({
        ...modelRequest, context: request.context, maxTokens: request.maxTokens, sessionId: stageSessionId,
        record: metric => modelRequest.record({
          ...metric, estimatedInput: request.estimatedInput, contextWindow: window,
          maxTokens: request.maxTokens, reduction: request.reduction,
        }),
        allowAnswer: kind === "plan" && !profile.streamFinal && !attemptedAction ? refs => {
          try {
            ledger.validateDirectAnswer(refs, isReadAllowed, activePriorValidReadIds);
            return true;
          } catch { return false; }
        } : undefined,
      });

      // Match Pi's agent loop: even parseable calls in a length-stopped batch are unsafe.
      // The outer AgentSession sees only orchestrate_run, so recovery must happen here.
      const overflow = isContextOverflow(response, window);
      if (overflow || response.stopReason === "length") {
        const issue = overflow ? "overflow" : "length";
        if (overflow ? ++overflowRetries > 2 : ++lengthRetries > 1) {
          throw modelFailure(modelName(model), kind, issue);
        }
        if (overflow || (isRecoverableLength(response, model.maxTokens) && request.maxTokens < model.maxTokens)) {
          recovering = issue;
        }
        guardReplay = ledger.recoveryGuard();
        const hint = overflow ? "The provider reported context overflow." :
          "The last output reached its limit. Split large operations into focused edits. Keep reasoning and the report concise.";
        appendStageExchange(contextState, [userMessage(
          hint + " No calls from that response ran. Continue from the recorded results. Verify uncertain outcomes. Never replay completed writes or commands.",
        )]);
        runtime.publish({ recovery: issue });
        continue;
      }

      const messages: Message[] = [response];
      const batch = response.content.filter((c): c is ToolCall => c.type === "toolCall");
      let validationIssue: string | undefined;
      let rejectedTool: string = control.name;
      if (!batch.length) {
        validationIssue = labels.plainTextIssue;
        messages.push(userMessage("Submit the required tool call: " + completionChoices + ". Plain text is private and cannot complete this stage."));
      }

      const mixedCompletion = batch.length > 1 && batch.some(isCompletion);
      const malformed = batch.some(call => !!call.argumentsError);
      if (stage.kind === "plan" && batch.some(b => !isCompletion(b) && !steering?.lookups.has(b.name) && !allowedHostToolNames.has(b.name) && availableHostToolNames.has(b.name))) {
        attemptedAction = true;
      }

      const results: RecordedResult[] = [];
      let repeatedLookups = 0;
      function recordResult(item: RecordedResult, versions?: Map<string, string | undefined>) {
        results.push(item);
        const { record, isError } = item;
        if (record.tool !== "read" || isError || !record.target) return;
        const version = versions?.get(record.target);
        if (!version) return;
        const read = { targetPath: record.target, evidenceId: record.id, version };
        runtime.fileReads.push(read);
        if (role === "planner") planReads.push(read);
      }
      // Compare every page in a batch against the same outbound request.
      let deliveredPages: Map<string, Message> | undefined;
      for (let i = 0; i < batch.length;) {
        signal.throwIfAborted();
        const start = i;
        const toolCall = batch[i++];
        // Only group adjacent reads. A later read must observe any intervening write or command.
        if (!mixedCompletion && !malformed && !closeStage && canBatchRead(toolCall)) {
          while (i < batch.length && canBatchRead(batch[i])) i++;
        }
        if (i > start + 1) {
          const toolCalls = batch.slice(start, i);
          const versions = await capturePlanReadVersions(toolCalls, ctx.cwd, signal);
          const reads = await ledger.executeReadBatch({ ...toolExecution, toolCalls, visibleEvidenceIds });
          for (const item of reads) {
            recordResult(item, versions);
            messages.push({
              role: "toolResult",
              toolCallId: item.toolCall.id,
              toolName: item.toolCall.name,
              content: item.content,
              isError: item.isError,
              timestamp: Date.now(),
            });
          }
        } else {
          let isError = false;
          let content: (TextContent | ImageContent)[];
          let lookupPageKey: string | undefined;
          try {
            if (mixedCompletion) throw new Error("Call a completion tool alone in a separate response.");
            if (toolCall.argumentsError) throw new Error(toolCall.argumentsError);
            if (malformed) throw new Error("This batch contained invalid arguments. No tools ran. Submit complete calls.");
            if (isCompletion(toolCall)) {
              if (stage.kind === "plan") {
                const decision = validatePlanDecision(toolCall, stage.config, ledger, attemptedAction, activePriorValidReadIds);
                if ("answer" in decision && Array.isArray(toolCall.arguments.evidence)) {
                  await verifyCitedFiles(toolCall.arguments.evidence);
                }
                return {
                  ...decision,
                  response,
                  completionCall: toolCall,
                  contextState,
                  planReads,
                  reusable: !closeStage,
                };
              }
              if (stage.kind === "review") {
                const review: Review = validateToolArguments(reviewTool, toolCall);
                ledger.validateReview(review, stage.plan);
                if (review.verdict === "accept") await verifyCitedFiles(review.checks.flatMap(check => check.evidence));
                appendControlExchange(contextState, response, toolCall, JSON.stringify({
                  status: review.verdict,
                  ...(review.verdict === "revise" ? { executorSummary: stage.workerReport } : {}),
                }));
                return review;
              }
              const report: WorkReport = validateToolArguments(reportTool, toolCall);
              if (!report.summary.trim()) throw new Error("Provide a non-empty work summary with evidence and any blockers.");
              return report;
            }
            if (closeStage) throw new Error("Conclude this stage with " + completionChoices + ".");
            const lookup = steering?.lookups.get(toolCall.name);
            if (lookup) {
              const page = lookup.read(toolCall);
              content = [{ type: "text", text: page.text }];
              lookupPageKey = toolCall.name + ":" + page.key;
            } else {
              if (!allowedHostToolNames.has(toolCall.name)) {
                throw new Error("Tool unavailable for this role: " + toolCall.name);
              }
              if (guardReplay && !isReadAllowed(toolCall.name)) guardReplay(toolCall);
              // A write earlier in this response can change the file a following read will see.
              const versions = toolCall.name === "read" ? await capturePlanReadVersions([toolCall], ctx.cwd, signal) : undefined;
              const executed = await ledger.executeAndRecordTool({
                ...toolExecution, toolCall, isReadAllowed, visibleEvidenceIds,
              });
              recordResult(executed, versions);
              isError = executed.isError;
              content = executed.content;
            }
          } catch (e) {
            signal.throwIfAborted();
            isError = true;
            rejectedTool = toolCall.name;
            validationIssue = e instanceof Error ? e.message : String(e);
            content = [{ type: "text", text: validationIssue }];
          }
          const resultMessage: Message = { role: "toolResult", toolCallId: toolCall.id, toolName: toolCall.name, content, isError, timestamp: Date.now() };
          messages.push(resultMessage);
          if (lookupPageKey) {
            if (lookupPages.has(lookupPageKey)) repeatedLookups++;
            (deliveredPages ??= new Map()).set(lookupPageKey, resultMessage);
          }
        }
      }
      if (deliveredPages) for (const [key, page] of deliveredPages) lookupPages.set(key, page);

      if (batch.some(b => allowedHostToolNames.has(b.name))) runtime.publish();
      for (const warning of loopGuard.observe(batch.length, results, repeatedLookups, labels)) {
        messages.push(userMessage(warning));
      }
      if (validationIssue !== undefined) {
        if (closeStage && failureBlocker) throw new Error(failureBlocker);
        consecutiveCorrections++;
        totalCorrections++;
        if (consecutiveCorrections > 2 || totalCorrections > 6) {
          throw new Error(labels.validationFailed(diagnosticText(rejectedTool, 80), diagnosticText(validationIssue.split("\n", 1)[0], 240)));
        }
      } else {
        consecutiveCorrections = 0;
      }
      let folded: Map<string, string> | undefined;
      for (const { foldedFrom, record } of results) {
        if (foldedFrom) (folded ??= new Map()).set(record.id, foldedFrom);
      }
      appendStageExchange(contextState, messages, results.map(r => formatEvidenceHeader(r.record)), folded);
    }
  } finally {
    if (stage.kind === "review") finishReviewContext(contextState);
    if (ephemeralSession) cleanupSessionResources(stageSessionId);
  }
}
