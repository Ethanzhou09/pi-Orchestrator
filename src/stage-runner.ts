import { randomUUID } from "node:crypto";
import {
  cleanupSessionResources, isContextOverflow, validateToolArguments,
  type Api, type AssistantMessage, type Message, type Model, type ImageContent, type TextContent, type ToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { reportTool, reviewTool, type DirectAnswer, type Plan, type Review, type WorkReport } from "./contracts.ts";
import { appendStageExchange, createStageContextState, prepareRoleRequest, type StageContextState } from "./context.ts";
import { formatEvidenceHeader } from "./evidence-checks.ts";
import { ReadLoopTracker, type EvidenceLedger, type RecordedResult } from "./evidence.ts";
import { READ_TOOLS } from "./host-tools.ts";
import { requestStageModel } from "./model-call.ts";
import { capturePlanReadVersions, type PlanReadRecord, type PreparedPlanTurn } from "./planner-thread.ts";
import { modelName, type Profile, type Role } from "./profile.ts";
import { buildStageConfig, validatePlanDecision, type PlanStageConfig } from "./stage-config.ts";
import { StageLoopGuard } from "./stage-loop-guard.ts";
import { interruptedCommandPageKey, interruptedCommandReminder, readInterruptedCommand, readInterruptedCommandTool } from "./steering.ts";
import type { TaskSnapshot } from "./task-input.ts";
import type { HostStreamOptions, ResolvedSessionId } from "./transport.ts";
import type { BudgetInfo, CallMetric, LiveActivity, Totals } from "./workflow-state.ts";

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
type ExecuteStage = { kind: "execute"; handoff: string };
type ReviewStage = { kind: "review"; handoff: string; plan: Plan };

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
    kind, role, thinkingLevel, model, isReadAllowed, interruptedCommand, allowedHostToolNames,
    availableHostToolNames, control, completionTools, tools, systemPrompt, labels,
  } = config;
  let handoff = stage.handoff;
  // The short reference is part of the required packet, not optional history that can be dropped.
  if (interruptedCommand) handoff += "\n" + interruptedCommandReminder(interruptedCommand);

  const { observations, validIndex: evidenceIndex } = ledger.observationsForStage(stage.kind, stage.kind === "review" ? stage.plan.criteria : undefined);
  const phase = labels.phases[kind];
  const readTracker = new ReadLoopTracker();
  const toolExecution = {
    ctx, signal, readTracker,
    nodeIndex: runtime.currentNodeIndex(),
    acceptsImages: model.input.includes("image"),
    onStart: (operation: string, operationDetail?: string) =>
      runtime.publish({ operation, operationDetail, operationStartedAt: Date.now() }),
  };
  const completionNames = completionTools.map(tool => tool.name);
  const completionChoices = completionNames.join(" or ");
  const isCompletion = (call: ToolCall) => completionNames.includes(call.name);
  const isCommandLookup = (call: ToolCall) => interruptedCommand && call.name === readInterruptedCommandTool.name;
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
  // Interrupted-command slices are pure lookups: they never enter the evidence ledger or `results`.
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
      );
      const visibleEvidenceIds = request.intactEvidenceIds;
      // Page text stays usable only while the exact message carrying it survives packing.
      const visibleMessages = interruptedCommand ? new Set<Message>(request.context.messages) : undefined;
      if (visibleMessages) {
        for (const [key, page] of lookupPages) if (!visibleMessages.has(page)) lookupPages.delete(key);
      }
      readTracker.retainVisibleCopies(visibleEvidenceIds);
      const activePriorValidReadIds = preparedTurn?.priorValidReadIds.size
        ? new Set([...preparedTurn.priorValidReadIds].filter(id => visibleEvidenceIds.has(id)))
        : undefined;
      runtime.setBudget({ model: modelName(model), estimatedInput: request.estimatedInput, contextWindow: window });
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
      if (response.stopReason === "error" && overflowRetries < 2 && isContextOverflow(response, window)) {
        overflowRetries++;
        window = Math.floor(model.contextWindow * (overflowRetries === 1 ? 0.75 : 0.55));
        continue;
      }
      if (response.stopReason !== "stop" && response.stopReason !== "toolUse") {
        throw new Error(modelName(model) + " (" + kind + "): " + (response.errorMessage || response.stopReason));
      }

      const messages: Message[] = [response];
      const batch = response.content.filter((c): c is ToolCall => c.type === "toolCall");
      let validationIssue: string | undefined;
      if (!batch.length) {
        validationIssue = labels.plainTextIssue;
        messages.push(userMessage("Submit the required tool call: " + completionChoices + ". Plain text is private and cannot complete this stage."));
      }

      const mixedCompletion = batch.length > 1 && batch.some(isCompletion);
      if (stage.kind === "plan" && batch.some(b => !isCompletion(b) && !isCommandLookup(b) && !allowedHostToolNames.has(b.name) && availableHostToolNames.has(b.name))) {
        attemptedAction = true;
      }

      const results: RecordedResult[] = [];
      let repeatedLookups = 0;
      const readVersions = preparedTurn && !mixedCompletion && !closeStage
        ? await capturePlanReadVersions(batch, ctx.cwd, signal) : undefined;
      const canRunReadBatch =
        batch.length > 1 &&
        !mixedCompletion &&
        !closeStage &&
        batch.every(b => !isCompletion(b) && READ_TOOLS.has(b.name) && allowedHostToolNames.has(b.name) && !b.argumentsError);

      if (canRunReadBatch) {
        const reads = await ledger.executeReadBatch({
          ...toolExecution, toolCalls: batch, visibleEvidenceIds,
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
        for (const toolCall of batch) {
          signal.throwIfAborted();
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
              return report;
            }
            if (closeStage) throw new Error("Conclude this stage with " + completionChoices + ".");
            if (interruptedCommand && isCommandLookup(toolCall)) {
              content = [{ type: "text", text: readInterruptedCommand(interruptedCommand, toolCall) }];
              lookupPageKey = interruptedCommandPageKey(toolCall);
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
            validationIssue = e instanceof Error ? e.message : String(e);
            content = [{ type: "text", text: validationIssue }];
          }
          const resultMessage: Message = { role: "toolResult", toolCallId: toolCall.id, toolName: toolCall.name, content, isError, timestamp: Date.now() };
          messages.push(resultMessage);
          if (lookupPageKey) {
            const previous = lookupPages.get(lookupPageKey);
            if (previous && visibleMessages?.has(previous)) repeatedLookups++;
            lookupPages.set(lookupPageKey, resultMessage);
          }
        }
      }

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
          throw new Error(labels.validationFailed(control.name, validationIssue.split("\n")[0].slice(0, 240)));
        }
      } else {
        consecutiveCorrections = 0;
      }
      appendStageExchange(contextState, messages, results.map(r => formatEvidenceHeader(r.record)));
    }
  } finally {
    if (ephemeralSession) cleanupSessionResources(stageSessionId);
  }
}
