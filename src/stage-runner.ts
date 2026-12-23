import { randomUUID } from "node:crypto";
import {
  cleanupSessionResources, validateToolArguments,
  type Api, type AssistantMessage, type Message, type Model, type ImageContent, type TextContent, type ToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { reportTool, reviewTool, type DirectAnswer, type Plan, type Review, type WorkReport } from "./contracts.ts";
import { appendStageExchange, createStageContextState, prepareRoleRequest, type StageContextState } from "./context.ts";
import { diagnosticText, modelFailure } from "./diagnostics.ts";
import { formatEvidenceHeader } from "./evidence-checks.ts";
import { ReadLoopTracker, type EvidenceLedger, type RecordedResult } from "./evidence.ts";
import { requestStageModel } from "./model-call.ts";
import { capturePlanReadVersions, type PlanReadRecord, type PreparedPlanTurn } from "./planner-thread.ts";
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
  signal: AbortSignal;
  readOnlyTools: ReadonlySet<string>;
  hostStreamOptions?: HostStreamOptions;
  resolveSessionId?: (role: Role, model: Model<Api>) => ResolvedSessionId;
  totals: Totals;
  recordMetric: (metric: CallMetric) => void;
  ledger: EvidenceLedger;
  currentNodeIndex: () => number;
  setBudget: (budget: BudgetInfo) => void;
  progress: (message: string) => void;
  publish: (activity?: LiveActivity) => void;
};

type PlanStage = {
  kind: "plan";
  handoff: string;
  config: PlanStageConfig;
  preparedTurn?: Pick<PreparedPlanTurn, "contextState" | "priorValidReadIds">;
};
type ExecuteStage = { kind: "execute"; handoff: string; workerReport?: string };
type ReviewStage = { kind: "review"; handoff: string; plan: Plan; workerReport: string };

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

// Each invocation has a private transcript. Only approved artifacts and observed tool results cross roles.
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

  const { observations, validIndex: evidenceIndex } = ledger.observationsForStage(stage.kind, stage.kind === "review" ? stage.plan.criteria : undefined);
  const phase = labels.phases[kind];
  const readTracker = new ReadLoopTracker();
  let operationStartedAt: number;
  const toolExecution = {
    ctx, signal, readTracker,
    nodeIndex: runtime.currentNodeIndex(),
    acceptsImages: model.input.includes("image"),
    onStart: (operation: string, operationDetail?: string, batchProgress?: BatchProgress) => {
      if (!batchProgress?.completed) operationStartedAt = Date.now();
      runtime.publish({ operation, operationDetail, operationStartedAt, batchProgress });
    },
  };
  const completionNames = completionTools.map(tool => tool.name);
  const completionChoices = completionNames.join(" or ");
  const isCompletion = (call: ToolCall) => completionNames.includes(call.name);
  const canBatchRead = (call: ToolCall) => !call.argumentsError && parallelReadNames.has(call.name);
  const contextState = preparedTurn?.contextState ?? createStageContextState();
  const planReads: PlanReadRecord[] = [];
  const loopGuard = new StageLoopGuard();
  const { sessionId: stageSessionId, ephemeral: ephemeralSession } = runtime.resolveSessionId
    ? runtime.resolveSessionId(role, model)
    : { sessionId: "pi-orchestrator:" + kind + ":" + randomUUID(), ephemeral: true };

  let window = model.contextWindow;
  let overflowRetries = 0;
  let consecutiveCorrections = 0;
  let totalCorrections = 0;
  let attemptedAction = false;
  let stageCallIndex = 0;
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

      const request = prepareRoleRequest(
        model,
        systemPrompt,
        closeStage ? completionTools : tools,
        snapshot.history,
        stageHandoff,
        observations,
        contextState,
        window,
        evidenceIndex,
        stage.kind === "plan" ? undefined : stage.workerReport,
      );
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
        ...(request.contextReduced ? { contextReduced: true } : {}),
      });
      runtime.progress(labels.budgetProgress(phase, modelName(model), request.estimatedInput, window));

      const response = await requestStageModel({
        registry: ctx.modelRegistry, model, role, stage: kind, thinking: thinkingLevel,
        context: request.context, maxTokens: request.maxTokens, sessionId: stageSessionId,
        signal, window, hostOptions: runtime.hostStreamOptions, totals,
        record: metric => runtime.recordMetric({ ...metric, callIndex: ++stageCallIndex }),
        publish: runtime.publish,
        onRetry: retrying => {
          runtime.progress(labels.retryProgress(phase, modelName(model), retrying.attempt, retrying.maxAttempts));
          runtime.publish({ retrying });
        },
      });

      // Providers tokenize differently. Shrink window up to twice on a confirmed overflow before running any tool.
      // Only confirmed context overflows return an error response from requestStageModel.
      if (response.stopReason === "error") {
        if (overflowRetries >= 2) throw modelFailure(modelName(model), kind, "overflow");
        overflowRetries++;
        window = Math.floor(model.contextWindow * (overflowRetries === 1 ? 0.75 : 0.55));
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
      if (stage.kind === "plan" && batch.some(b => !isCompletion(b) && !steering?.lookups.has(b.name) && !allowedHostToolNames.has(b.name) && availableHostToolNames.has(b.name))) {
        attemptedAction = true;
      }

      const results: RecordedResult[] = [];
      let repeatedLookups = 0;
      const trackPlan = stage.kind === "plan" && (preparedTurn || profile.executionMode === "ask");
      const readVersions = trackPlan && !mixedCompletion && !closeStage
        ? await capturePlanReadVersions(batch, ctx.cwd, signal) : undefined;
      // Compare every page in a batch against the same outbound request.
      let deliveredPages: Map<string, Message> | undefined;
      for (let i = 0; i < batch.length;) {
        signal.throwIfAborted();
        const start = i;
        const toolCall = batch[i++];
        // Only group adjacent reads. A later read must observe any intervening write or command.
        if (!mixedCompletion && !closeStage && canBatchRead(toolCall)) {
          while (i < batch.length && canBatchRead(batch[i])) i++;
        }
        if (i > start + 1) {
          const reads = await ledger.executeReadBatch({
            ...toolExecution, toolCalls: batch.slice(start, i), visibleEvidenceIds,
          });
          for (const item of reads) {
            results.push(item);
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
            if (isCompletion(toolCall)) {
              if (stage.kind === "plan") {
                const decision = validatePlanDecision(toolCall, stage.config, ledger, attemptedAction, activePriorValidReadIds);
                return {
                  ...decision,
                  response,
                  completionCall: toolCall,
                  contextState,
                  planReads,
                  reusable: !closeStage && overflowRetries === 0,
                };
              }
              if (stage.kind === "review") {
                const review: Review = validateToolArguments(reviewTool, toolCall);
                ledger.validateReview(review, stage.plan);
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
              if (toolCall.argumentsError) throw new Error(toolCall.argumentsError);

              const executed = await ledger.executeAndRecordTool({
                ...toolExecution, toolCall, isReadAllowed, visibleEvidenceIds,
              });
              results.push(executed);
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

      if (readVersions?.size) {
        for (const { record, isError } of results) {
          const version = record.target && readVersions.get(record.target);
          if (record.tool === "read" && !isError && record.target && version) {
            planReads.push({ targetPath: record.target, evidenceId: record.id, version });
          }
        }
      }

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
    if (ephemeralSession) cleanupSessionResources(stageSessionId);
  }
}
