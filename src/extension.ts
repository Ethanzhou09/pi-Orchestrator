import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FileChangeRecord, FileChangeStat } from "./change-tracker.ts";
import { chooseRoles, registerOrchestratorCommand } from "./commands.ts";
import { taskSignal } from "./deadline.ts";
import { openDiffReviewer, renderChangesWidget } from "./diff-view.ts";
import { HostReplies } from "./host-replies.ts";
import { setLocaleSetting, t } from "./i18n.ts";
import { PlannerThread } from "./planner-thread.ts";
import {
  candidates, DISPATCH, ENTRY, LEGACY_MODEL, LEGACY_PROVIDER, loadProfile,
  modelName, readStoredLocale, RoleSelectionError, saveProfile, saveSettings, type Profile, type Roles, type SettingsPatch,
} from "./profile.ts";
import { localProvider, type ModelLimits } from "./provider.ts";
import { runTask, type ReplyHandoff } from "./run.ts";
import { applyRecovery, cancellationEntry, cancellationRecord, latestTask, replayResult, restoredPlannerHistory, startEntry } from "./session-recovery.ts";
import { branchTokens } from "./session-stats.ts";
import { renderStepsWidget } from "./steps-view.ts";
import { RUN_TOOL, type TaskSnapshot } from "./task-input.ts";
import { resolveHostStreamOptionsForContext, RoleSessionPool } from "./transport.ts";
import { modelPairLabels, tuiWorkingMessage, workingMessage, workflowCallView, workflowView, type WorkflowDetails } from "./workflow.ts";
import { SteerAbortError, type Activity } from "./workflow-state.ts";

const selected = (model?: { provider: string; id: string }) => model?.provider === ENTRY && model.id === ENTRY;
function needsMigration(model?: { provider: string; id: string }) {
  return (model?.provider === ENTRY && (model.id === LEGACY_MODEL || model.id === DISPATCH)) ||
    (model?.provider === LEGACY_PROVIDER && model.id === DISPATCH);
}

export default function orchestrator(pi: ExtensionAPI) {
  const pending = new Map<string, TaskSnapshot>();
  const roleSessions = new RoleSessionPool();
  const plannerThread = new PlannerThread();
  let active: AbortController | undefined;
  let currentActivity: Activity | undefined;
  let limits: ModelLimits = { contextWindow: 0, maxTokens: 0 };
  let lastConfig: Profile | undefined;
  let cachedCandidates: string[] = [];
  let lastChanges: FileChangeRecord[] = [];
  const STEPS_WIDGET = "orchestrator-steps";
  const CHANGES_WIDGET = "orchestrator-changes";
  const replies = new HostReplies(pi, plannerThread, ctx => syncIdleStatus(ctx, lastConfig));

  function updateStepsWidget(ctx: ExtensionContext, activity?: Activity) {
    if (ctx.mode !== "tui" || typeof ctx.ui.setWidget !== "function") return;
    if (!activity?.steps?.length) {
      ctx.ui.setWidget(STEPS_WIDGET, undefined);
      return;
    }
    const snapshot = activity;
    ctx.ui.setWidget(STEPS_WIDGET, (_tui, theme) => ({
      invalidate() {},
      render(width) {
        return renderStepsWidget(width, theme, snapshot);
      },
    }), { placement: "aboveEditor" });
  }

  function updateChangesWidget(ctx: ExtensionContext, stats?: readonly FileChangeStat[]) {
    if (ctx.mode !== "tui" || typeof ctx.ui.setWidget !== "function") return;
    if (!stats?.length) {
      ctx.ui.setWidget(CHANGES_WIDGET, undefined);
      return;
    }
    const snapshot = stats;
    ctx.ui.setWidget(CHANGES_WIDGET, (_tui, theme) => ({
      invalidate() {},
      render(width) {
        return renderChangesWidget(width, theme, snapshot);
      },
    }), { placement: "aboveEditor" });
  }

  function clearWidgets(ctx: ExtensionContext) {
    updateStepsWidget(ctx, undefined);
    updateChangesWidget(ctx, undefined);
  }

  async function openChangesReview(ctx: ExtensionContext) {
    const m = t();
    let records: FileChangeRecord[] = lastChanges;
    if (!records.length && ctx.sessionManager?.getBranch) {
      const latest = latestTask(ctx.sessionManager.getBranch());
      if (latest?.kind === "finished" && latest.details.fileChanges?.length) {
        records = latest.details.fileChanges;
      }
    }
    if (!records.length) {
      ctx.ui.notify(m.changes.empty, "info");
      return;
    }
    if (ctx.mode === "tui") {
      await openDiffReviewer(ctx, records);
      return;
    }
    const summary = records.map(r => `${r.path} (+${r.added} -${r.removed})`).join("\n");
    ctx.ui.notify(`${m.changes.summary(records.length)}\n${summary}`, "info");
  }

  pi.registerShortcut("alt+r", {
    description: t().changes.reviewHint,
    handler: ctx => openChangesReview(ctx),
  });

  for (const role of ["planner", "executor"] as const) {
    pi.registerFlag("orchestrator-" + role, { type: "string", description: "Use provider/model for the " + role + " in this process" });
  }
  pi.registerFlag("orchestrator-mode", { type: "string", description: "Override execution for this process (auto, ask, plan, reviewed)" });
  pi.registerFlag("orchestrator-stream", { type: "string", description: "Stream verified replies with an extra planner call (on, off)" });
  const getStreamOverride = () => pi.getFlag("orchestrator-stream") as string | undefined;
  const getModeOverride = () => pi.getFlag("orchestrator-mode") as string | undefined;

  async function loadAndApplyProfile(ctx: ExtensionContext): Promise<Profile> {
    const config = await loadProfile(ctx, {
      planner: pi.getFlag("orchestrator-planner") as string,
      executor: pi.getFlag("orchestrator-executor") as string,
      mode: getModeOverride(),
      stream: getStreamOverride(),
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
      const pair = modelPairLabels({ planner: modelName(config.planner), executor: modelName(config.executor) });
      const mode = config.executionMode === "auto" ? "" : " · " + t().mode.names[config.executionMode];
      const hasCliOverride = Boolean(
        pi.getFlag("orchestrator-planner") || pi.getFlag("orchestrator-executor") || getModeOverride() || getStreamOverride(),
      );
      const tag = hasCliOverride ? " · CLI" : "";
      const label = `Orchestrator${mode} · ${pair.planner} (${config.planner.thinkingLevel}) → ${pair.executor} (${config.executor.thinkingLevel})${tag}`;
      ctx.ui.setStatus(ENTRY, label);
    } else {
      if (config) lastConfig = config;
      ctx.ui.setStatus(ENTRY, undefined);
    }
  }

  function registerModels() {
    pi.registerProvider(localProvider(pending, limits, replies.pending));
    pi.registerVirtualModel({
      provider: ENTRY, id: ENTRY, name: ENTRY, ...limits,
      async route(req, ctx) {
        // The receipt already contains the verified reply. Deliver it even if role settings changed mid-run.
        const last = req.messages.at(-1);
        if (req.reason !== "direct" && last?.role === "toolResult" && last.toolName === RUN_TOOL) {
          return { model: ctx.modelRegistry.find(ENTRY, DISPATCH)!, thinkingLevel: "off" };
        }
        const config = await loadAndApplyProfile(ctx);
        lastConfig = config;
        updateLimits(ctx, config);
        if (req.reason === "direct") {
          // Host compaction may run before a plan is approved. Keep it on the planner in guarded modes.
          const role = config.executionMode === "auto" ? config.executor : config.planner;
          return { model: ctx.modelRegistry.find(role.provider, role.id)!, thinkingLevel: role.thinkingLevel };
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
      if (!offerPicker || !(error instanceof RoleSelectionError)) throw error;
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

  pi.on("session_compact", event => plannerThread.invalidate(event.reason ?? "manual"));
  pi.on("session_tree", (_, ctx) => {
    replies.abort();
    plannerThread.invalidate("branch");
    lastChanges = [];
    clearWidgets(ctx);
  });
  pi.on("session_start", async (event, ctx) => {
    if (event.reason === "resume" || event.reason === "reload") plannerThread.invalidate("restore");
    else if (event.reason === "fork") plannerThread.invalidate("branch");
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
      if (plannerThread.isActive) plannerThread.invalidate("model");
      lastChanges = [];
      clearWidgets(ctx);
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
    if (event.streamingBehavior === "steer") {
      const reason = new SteerAbortError();
      active?.abort(reason);
      replies.abort(reason);
    }
    return { action: "continue" };
  });
  pi.on("session_shutdown", (_, ctx) => {
    active?.abort();
    currentActivity = undefined;
    lastChanges = [];
    clearWidgets(ctx);
    pending.clear();
    replies.shutdown();
    roleSessions.cleanup();
    plannerThread.invalidate();
  });

  pi.on("agent_settled", (_, ctx) => {
    pending.clear();
    replies.discardUndelivered();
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
    getActivity: () => currentActivity,
    getReplyStatus: () => replies.status,
    getModeOverride,
    getStreamOverride,
    getRoleOverrides: () => ["orchestrator-planner", "orchestrator-executor"]
      .filter(name => pi.getFlag(name)).map(name => "--" + name),
    getCachedCandidates: () => cachedCandidates,
    setCachedCandidates: names => { cachedCandidates = names; },
    openDiff: openChangesReview,
  });

  const runParameters = Type.Object({ runId: Type.String() });
  pi.registerTool<typeof runParameters, WorkflowDetails>({
    name: RUN_TOOL,
    label: "Orchestrator",
    description: "Complete the current request with authorized Pi tools, optional delegation and evidence checks.",
    exposure: "model-only",
    defaultActive: false,
    executionMode: "sequential",
    renderShell: "self",
    parameters: runParameters,
    async execute(id, { runId }, hostSignal, update, ctx) {
      const m = t();
      const snapshot = pending.get(runId);
      if (!selected(ctx.model) || id !== runId || !snapshot) throw new Error(m.ext.runMismatch);
      pending.delete(runId);
      // Pi can queue steering between a receipt and the following provider request.
      replies.discardUndelivered();
      const branch = ctx.sessionManager.getBranch();
      const userEntry = branch.findLast(e => e.type === "message" && e.message.role === "user");
      if (!userEntry) throw new Error(m.ext.missingUserEntry);
      const previous = replayResult(branch, userEntry.id);
      if (previous) return previous;
      const config = await loadAndApplyProfile(ctx);
      lastConfig = config;
      applyRecovery(snapshot, branch);
      pi.appendEntry(startEntry, { userEntryId: userEntry.id, runId });
      const readOnlyTools = new Set(pi.getAllTools().filter(tool => tool.annotations?.readOnlyHint === true).map(tool => tool.name));
      const interrupt = new AbortController();
      active = interrupt;
      lastChanges = [];
      clearWidgets(ctx);
      const deadlineAt = config.deadlineSeconds > 0 ? Date.now() + config.deadlineSeconds * 1000 : undefined;
      const signal = taskSignal(interrupt.signal, config.deadlineSeconds, hostSignal);
      try {
        const hostStreamOptions = await resolveHostStreamOptionsForContext(ctx);
        const hostSessionId = ctx.sessionManager.getSessionId();
        const ownsRun = () => {
          if (ctx.sessionManager.getSessionId() !== hostSessionId) return false;
          const latest = ctx.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === startEntry);
          return latest?.type === "custom" && (latest.data as { runId?: string })?.runId === runId;
        };
        let lastWorking: string | undefined;
        let handoff: ReplyHandoff | undefined;
        // Plain print mode consumes only the last message. Avoid an invisible extra request.
        const model = config.streamFinal && ctx.mode !== "print"
          ? ctx.modelRegistry.find(config.planner.provider, config.planner.id) : undefined;
        const result = await runTask(
          ctx,
          { ...config, streamFinal: !!model },
          snapshot,
          signal,
          s => { if (ctx.mode !== "tui") ctx.ui.setStatus(ENTRY, s); },
          activity => {
            currentActivity = activity;
            const nextWorking = ctx.mode === "tui" ? tuiWorkingMessage(activity, m) : workingMessage(activity, m);
            if (nextWorking !== lastWorking) ctx.ui.setWorkingMessage(nextWorking);
            lastWorking = nextWorking;
            const publicOutput = activity.answerPreview ?? activity.toolProgress?.output;
            const text = publicOutput ? nextWorking + "\n" + publicOutput : nextWorking;
            updateStepsWidget(ctx, activity);
            if (activity.fileChanges?.length) updateChangesWidget(ctx, activity.fileChanges);
            update?.({ content: [{ type: "text", text }], details: activity });
          },
          readOnlyTools,
          {
            hostStreamOptions, deadlineAt,
            onReplyReady: reply => { handoff = reply; },
            onFileChanges: records => { lastChanges = records; },
            resolveSessionId: (role, model) => roleSessions.sessionIdFor(role, model, hostSessionId),
            plannerThread,
            hostSessionId,
            previousTokens: branchTokens(branch),
            restoreHistory: () => restoredPlannerHistory(snapshot, branch),
            onCancelled(stage, operations) {
              try {
                if (!ownsRun()) return;
                pi.appendEntry(cancellationEntry, cancellationRecord(runId, stage, operations, readOnlyTools));
              } catch {
                // Session shutdown may close the writer. Leave the start marker and preserve the host abort.
              }
            },
          },
        );
        const { status } = result.details;
        if (handoff && model && (status === "answered" || status === "accepted")) {
          replies.enqueue(ctx, {
            runId, status, handoff, snapshot, signal, model, ownsRun, fallback: result.content[0].text.trim(),
            thinking: config.planner.thinkingLevel, hostOptions: hostStreamOptions, deadlineSeconds: config.deadlineSeconds,
          });
        }
        return result;
      } finally {
        active = undefined;
        currentActivity = undefined;
        updateStepsWidget(ctx, undefined);
        updateChangesWidget(ctx, lastChanges);
        ctx.ui.setWorkingMessage();
        syncIdleStatus(ctx, lastConfig);
      }
    },
    renderCall(_args, theme, context) {
      return workflowCallView(theme, context);
    },
    renderResult(result, options, theme, context) {
      const errorText = context.isError ? result.content.filter(b => b.type === "text").map(b => b.text).join(" ") : undefined;
      return workflowView(result.details, options, theme, context, errorText);
    },
  });
}
