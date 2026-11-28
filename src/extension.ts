import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { chooseRoles, registerOrchestratorCommand } from "./commands.ts";
import { taskSignal } from "./deadline.ts";
import { shortModelId } from "./format.ts";
import { setLocaleSetting, t } from "./i18n.ts";
import { PlannerThread } from "./planner-thread.ts";
import {
  candidates, DISPATCH, ENTRY, LEGACY_MODEL, LEGACY_PROVIDER, loadProfile,
  modelName, readStoredLocale, saveProfile, saveSettings, type Profile, type Roles, type SettingsPatch,
} from "./profile.ts";
import { localProvider, RUN_TOOL, type ModelLimits, type Snapshot } from "./provider.ts";
import { runTask } from "./run.ts";
import { resolveHostStreamOptionsForContext, RoleSessionPool } from "./transport.ts";
import { workingMessage, workflowCallView, workflowView, type WorkflowDetails } from "./workflow.ts";
import { SteerAbortError } from "./workflow-state.ts";

const selected = (model?: { provider: string; id: string }) => model?.provider === ENTRY && model.id === ENTRY;
function needsMigration(model?: { provider: string; id: string }) {
  return (model?.provider === ENTRY && (model.id === LEGACY_MODEL || model.id === DISPATCH)) ||
    (model?.provider === LEGACY_PROVIDER && model.id === DISPATCH);
}
const startEntry = "pi-orchestrator.started";
type Result = Awaited<ReturnType<typeof runTask>>;

function entryMatches(entry: SessionEntry, previousId: unknown) {
  return entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === RUN_TOOL && entry.message.toolCallId === previousId;
}

export default function orchestrator(pi: ExtensionAPI) {
  const pending = new Map<string, Snapshot>();
  const roleSessions = new RoleSessionPool();
  const plannerThread = new PlannerThread();
  let active: AbortController | undefined;
  let limits: ModelLimits = { contextWindow: 0, maxTokens: 0 };
  let lastConfig: Profile | undefined;
  let cachedCandidates: string[] = [];

  for (const role of ["planner", "executor"] as const) {
    pi.registerFlag("orchestrator-" + role, { type: "string", description: "Use provider/model for the " + role + " in this process" });
  }

  async function loadAndApplyProfile(ctx: ExtensionContext): Promise<Profile> {
    const config = await loadProfile(ctx, {
      planner: pi.getFlag("orchestrator-planner") as string,
      executor: pi.getFlag("orchestrator-executor") as string,
    });
    setLocaleSetting(config.locale);
    return config;
  }

  async function saveAndApplyProfile(roles: Roles, patch?: SettingsPatch) {
    const saved = await saveProfile(roles, patch);
    setLocaleSetting(saved.locale);
    return saved;
  }

  async function saveAndApplySettings(patch: SettingsPatch) {
    const saved = await saveSettings(patch);
    setLocaleSetting(saved.locale);
    return saved;
  }

  function refreshCandidates(ctx: ExtensionContext) {
    cachedCandidates = candidates(ctx).map(modelName).sort();
  }

  function syncIdleStatus(ctx: ExtensionContext, config?: Profile) {
    if (selected(ctx.model) && config) {
      lastConfig = config;
      const label = `Orchestrator · ${shortModelId(modelName(config.planner))} (${config.planner.thinkingLevel}) → ${shortModelId(modelName(config.executor))} (${config.executor.thinkingLevel})`;
      ctx.ui.setStatus(ENTRY, label);
    } else {
      if (config) lastConfig = config;
      ctx.ui.setStatus(ENTRY, undefined);
    }
  }

  function registerModels() {
    pi.registerProvider(localProvider(pending, limits));
    pi.registerVirtualModel({
      provider: ENTRY, id: ENTRY, name: ENTRY, ...limits,
      async route(req, ctx) {
        const config = await loadAndApplyProfile(ctx);
        lastConfig = config;
        updateLimits(ctx, config);
        if (req.reason === "direct") {
          const { executor } = config;
          return { model: ctx.modelRegistry.find(executor.provider, executor.id)!, thinkingLevel: executor.thinkingLevel };
        }
        return { model: ctx.modelRegistry.find(ENTRY, DISPATCH)!, thinkingLevel: "off" };
      },
    });
  }
  registerModels();

  function updateLimits(ctx: ExtensionContext, config: Profile): ModelLimits {
    const models = [config.planner, config.executor].map(r => ctx.modelRegistry.find(r.provider, r.id)!);
    const contextWindow = Math.min(...models.map(m => m.contextWindow));
    const maxTokens = Math.min(contextWindow, ...models.map(m => m.maxTokens));
    if (limits.contextWindow !== contextWindow || limits.maxTokens !== maxTokens) {
      limits = { contextWindow, maxTokens };
      registerModels();
    }
    return limits;
  }

  function activate(enabled: boolean) {
    const tools = pi.getActiveTools();
    if (enabled !== tools.includes(RUN_TOOL)) pi.setActiveTools(enabled ? [...tools, RUN_TOOL] : tools.filter(t => t !== RUN_TOOL));
  }

  async function configureSelection(ctx: ExtensionContext, offerPicker: boolean) {
    let config: Profile;
    try {
      config = await loadAndApplyProfile(ctx);
    } catch (error) {
      if (!offerPicker) throw error;
      const picked = await chooseRoles(ctx, [], loadAndApplyProfile, names => { cachedCandidates = names; });
      if (!picked) return false;
      try {
        await saveAndApplyProfile(picked.roles, picked.locale ? { locale: picked.locale } : undefined);
      } catch (saveError) {
        picked.restoreLocale();
        throw saveError;
      }
      config = await loadAndApplyProfile(ctx);
    }
    updateLimits(ctx, config);
    if (ctx.model?.contextWindow !== limits.contextWindow || ctx.model.maxTokens !== limits.maxTokens) {
      await pi.setModel(ctx.modelRegistry.find(ENTRY, ENTRY)!);
    }
    syncIdleStatus(ctx, config);
    return true;
  }

  pi.on("session_start", async (_, ctx) => {
    const hostSessionId = ctx.sessionManager?.getSessionId?.();
    roleSessions.syncHostSession(hostSessionId);
    plannerThread.syncHostSession(hostSessionId);
    setLocaleSetting(await readStoredLocale());
    refreshCandidates(ctx);
    const migrateSelection = needsMigration(ctx.model);
    // Pi 1.6 retains virtual model registrations across /reload. Retire the old
    // entries after binding, when unregister calls reach the live registry.
    if (ctx.modelRegistry.find(ENTRY, LEGACY_MODEL)?.api === "pi-virtual") pi.unregisterVirtualModel(ENTRY, LEGACY_MODEL);
    if (ctx.modelRegistry.find(LEGACY_PROVIDER, DISPATCH)) pi.unregisterProvider(LEGACY_PROVIDER);
    if (migrateSelection) {
      await pi.setModel(ctx.modelRegistry.find(ENTRY, ENTRY)!);
      return;
    }
    const chosen = selected(ctx.model);
    activate(chosen);
    try {
      if (chosen) await configureSelection(ctx, ctx.mode === "tui");
      else {
        const config = await loadAndApplyProfile(ctx);
        updateLimits(ctx, config);
        syncIdleStatus(ctx, config);
      }
    } catch (error) {
      if (chosen) ctx.ui.notify((error as Error).message, "error");
    }
  });

  pi.on("model_select", async (event, ctx) => {
    refreshCandidates(ctx);
    if (needsMigration(event.model)) {
      await pi.setModel(ctx.modelRegistry.find(ENTRY, ENTRY)!);
      return;
    }
    const chosen = selected(event.model);
    activate(chosen);
    if (!chosen) {
      syncIdleStatus(ctx);
      return;
    }
    try {
      const configured = await configureSelection(ctx, event.source === "set" && ctx.hasUI && ctx.isIdle());
      if (!configured && event.previousModel && event.previousModel.provider !== ENTRY) await pi.setModel(event.previousModel);
    } catch (error) {
      ctx.ui.notify((error as Error).message, "error");
    }
  });

  pi.on("before_agent_start", (_, ctx) => activate(selected(ctx.model)));
  pi.on("input", event => {
    if (event.streamingBehavior === "steer") active?.abort(new SteerAbortError());
    return { action: "continue" };
  });
  pi.on("session_shutdown", () => {
    active?.abort();
    pending.clear();
    roleSessions.cleanup();
    plannerThread.invalidate();
  });
  pi.on("agent_settled", (_, ctx) => {
    pending.clear();
    syncIdleStatus(ctx, lastConfig);
  });

  registerOrchestratorCommand(pi, {
    entryId: ENTRY,
    isEntrySelected: selected,
    loadAndApplyProfile,
    saveAndApplyProfile,
    saveAndApplySettings,
    updateLimits,
    syncIdleStatus,
    setLastConfig: config => { lastConfig = config; },
    getCachedCandidates: () => cachedCandidates,
    setCachedCandidates: names => { cachedCandidates = names; },
  });

  const runParameters = Type.Object({ runId: Type.String() });
  pi.registerTool<typeof runParameters, WorkflowDetails>({
    name: RUN_TOOL,
    label: "Orchestrator",
    description: "Let the planner answer the current request or delegate work to the executor for review.",
    exposure: "model-only",
    defaultActive: false,
    executionMode: "sequential",
    parameters: runParameters,
    async execute(id, { runId }, hostSignal, update, ctx) {
      const m = t();
      const snapshot = pending.get(runId);
      if (!selected(ctx.model) || id !== runId || !snapshot) throw new Error(m.ext.runMismatch);
      pending.delete(runId);
      const config = await loadAndApplyProfile(ctx);
      lastConfig = config;
      const branch = ctx.sessionManager.getBranch();
      const userEntry = branch.findLast(e => e.type === "message" && e.message.role === "user");
      if (!userEntry) throw new Error(m.ext.missingUserEntry);
      const started = branch.findLast(e => e.type === "custom" && e.customType === startEntry &&
        typeof e.data === "object" && e.data !== null && "userEntryId" in e.data && e.data.userEntryId === userEntry.id);
      if (started?.type === "custom" && typeof started.data === "object" && started.data !== null && "runId" in started.data) {
        const previousId = started.data.runId;
        const receipt = branch.findLast(e => e.type === "message" && e.message.role === "toolResult" && entryMatches(e, previousId));
        if (receipt?.type === "message" && receipt.message.role === "toolResult" && !receipt.message.isError) {
          return { content: receipt.message.content, details: receipt.message.details as unknown as Result["details"] };
        }
        throw new Error(m.ext.interruptedPrevious);
      }
      pi.appendEntry(startEntry, { userEntryId: userEntry.id, runId });
      const readOnlyTools = new Set(pi.getAllTools().filter(tool => tool.annotations?.readOnlyHint === true).map(tool => tool.name));
      const interrupt = new AbortController();
      active = interrupt;
      const signal = taskSignal(interrupt.signal, config.deadlineSeconds, hostSignal);
      try {
        const hostStreamOptions = await resolveHostStreamOptionsForContext(ctx);
        const hostSessionId = ctx.sessionManager?.getSessionId?.();
        let lastWorking: string | undefined;
        return await runTask(
          ctx,
          config,
          snapshot,
          signal,
          s => ctx.ui.setStatus(ENTRY, s),
          activity => {
            const base = workingMessage[activity.stage];
            const nextWorking = activity.retrying
              ? t().ext.retryWorking(base, activity.retrying.attempt, activity.retrying.maxAttempts)
              : activity.operation
                ? `${base} · ${activity.operation}`
                : activity.modelState
                  ? `${base} · ${activity.modelState.phase === "thinking"
                    ? t().ext.modelThinking
                    : activity.modelState.phase === "generating"
                      ? (activity.streamingPreview ? t().ext.modelReplyReady : t().ext.modelGenerating)
                      : t().ext.modelWaiting}`
                  : base;
            if (nextWorking !== lastWorking) ctx.ui.setWorkingMessage(nextWorking);
            lastWorking = nextWorking;
            update?.({ content: [{ type: "text", text: base }], details: activity });
          },
          readOnlyTools,
          {
            hostStreamOptions,
            resolveSessionId: (role, model) => roleSessions.sessionIdFor(role, model, hostSessionId),
            plannerThread,
            hostSessionId,
          },
        );
      } finally {
        active = undefined;
        ctx.ui.setWorkingMessage();
        syncIdleStatus(ctx, lastConfig);
      }
    },
    renderCall(_args, theme, context) {
      return workflowCallView(
        theme,
        context,
        lastConfig ? { planner: modelName(lastConfig.planner), executor: modelName(lastConfig.executor) } : undefined,
      );
    },
    renderResult(result, options, theme, context) { return workflowView(result.details, options, theme, context); },
  });
}
