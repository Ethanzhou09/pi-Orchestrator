import { Type } from "typebox";
import { getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter } from "@earendil-works/pi-tui";
import { formatCost, formatDuration, formatTokens, shortModelId } from "./format.ts";
import { getLocaleSetting, parseLocaleInput, resolveLanguage, setLocaleSetting, t, type LocaleSetting } from "./i18n.ts";
import {
  candidates, choice, DISPATCH, ENTRY, LEGACY_MODEL, LEGACY_PROVIDER, loadProfile, loadStoredLocale,
  modelName, saveProfile, saveSettings, type Profile, type Roles, type SettingsPatch,
} from "./profile.ts";
import { localProvider, RUN_TOOL, type ModelLimits, type Snapshot } from "./provider.ts";
import { runTask, SteerAbortError } from "./run.ts";
import { pickRoleModels } from "./picker.ts";
import { workingMessage, workflowCallView, workflowView, type WorkflowDetails } from "./workflow.ts";

const selected = (model?: {provider: string; id: string}) => model?.provider === ENTRY && model.id === ENTRY;
function needsMigration(model?: {provider: string; id: string}) {
  return (model?.provider === ENTRY && (model.id === LEGACY_MODEL || model.id === DISPATCH)) ||
    (model?.provider === LEGACY_PROVIDER && model.id === DISPATCH);
}
const startEntry = "pi-orchestrator.started";
type Result = Awaited<ReturnType<typeof runTask>>;
function lastResult(branch: SessionEntry[]) {
  for (const entry of branch.toReversed()) {
    if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === RUN_TOOL) {
      return entry.message.details as Result["details"] | undefined;
    }
  }
}

function parseConfigArgs(tokens: string[]): SettingsPatch | undefined {
  if (!tokens.length) return undefined;
  const m = t();
  const patch: SettingsPatch = {};
  for (let i = 0; i < tokens.length; i += 2) {
    const key = tokens[i];
    const raw = tokens[i + 1];
    if (raw === undefined) throw new Error(m.ext.configUsage);
    if (key === "lang" || key === "locale") {
      const parsed = parseLocaleInput(raw);
      if (!parsed) throw new Error(m.ext.configLangError(raw));
      patch.locale = parsed;
      continue;
    }
    const num = Number(raw);
    if (!Number.isInteger(num)) throw new Error(m.ext.configIntError(key, raw));
    if (key === "repair") patch.maxRepairRounds = num;
    else if (key === "timeout") patch.deadlineSeconds = num;
    else throw new Error(m.ext.configUnknownKey(key));
  }
  return patch;
}

export default function orchestrator(pi: ExtensionAPI) {
  const pending = new Map<string, Snapshot>();
  let active: AbortController | undefined;
  let limits: ModelLimits = {contextWindow: 0, maxTokens: 0};
  let lastConfig: Profile | undefined;
  let cachedCandidates: string[] = [];

  for (const role of ["planner", "executor"] as const) {
    pi.registerFlag("orchestrator-" + role, {type: "string", description: "Use provider/model for the " + role + " in this process"});
  }
  function profile(ctx: ExtensionContext) {
    return loadProfile(ctx, {planner: pi.getFlag("orchestrator-planner") as string, executor: pi.getFlag("orchestrator-executor") as string});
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
        const config = await profile(ctx);
        lastConfig = config;
        updateLimits(ctx, config);
        if (req.reason === "direct") {
          const {executor} = config;
          return {model: ctx.modelRegistry.find(executor.provider, executor.id)!, thinkingLevel: executor.thinkingLevel};
        }
        return {model: ctx.modelRegistry.find(ENTRY, DISPATCH)!, thinkingLevel: "off"};
      },
    });
  }
  registerModels();

  function updateLimits(ctx: ExtensionContext, config: Profile) {
    const models = [config.planner, config.executor].map(r => ctx.modelRegistry.find(r.provider, r.id)!);
    const contextWindow = Math.min(...models.map(m => m.contextWindow));
    const maxTokens = Math.min(contextWindow, ...models.map(m => m.maxTokens));
    if (limits.contextWindow !== contextWindow || limits.maxTokens !== maxTokens) {
      limits = {contextWindow, maxTokens};
      registerModels();
    }
  }

  function activate(enabled: boolean) {
    const tools = pi.getActiveTools();
    if (enabled !== tools.includes(RUN_TOOL)) pi.setActiveTools(enabled ? [...tools, RUN_TOOL] : tools.filter(t => t !== RUN_TOOL));
  }

  async function chooseRoles(ctx: ExtensionContext, ids: string[] = []): Promise<{roles: Roles; locale?: LocaleSetting} | undefined> {
    const m = t();
    const options = candidates(ctx);
    const names = options.map(modelName).sort();
    cachedCandidates = names;
    if (!names.length) throw new Error(m.ext.noAvailableModels);
    if (ids.length && ids.length !== 2) throw new Error(m.ext.usageError);
    if (!ids.length && ctx.mode === "tui") {
      const previous = await profile(ctx).catch(() => undefined);
      const prevLocale = getLocaleSetting();
      let pendingLocale: LocaleSetting | undefined;
      const picked = await pickRoleModels(ctx, names, previous, nextLang => {
        pendingLocale = nextLang;
        setLocaleSetting(nextLang);
      });
      if (!picked) {
        setLocaleSetting(prevLocale);
        return undefined;
      }
      return {roles: picked, locale: pendingLocale};
    }
    const roles = {} as Roles;
    for (const [i, role] of (["planner", "executor"] as const).entries()) {
      const label = role === "planner" ? m.ext.rolePlanner : m.ext.roleExecutor;
      const id = ids[i] ?? (ctx.hasUI && await ctx.ui.select(m.ext.selectModelTitle(label), names));
      if (!id) return;
      const spec = choice(ctx, id, role);
      if (!ids.length && !ctx.scopedModels.find(s => modelName(s.model) === id)?.thinkingLevel) {
        const levels = getSupportedThinkingLevels(options.find(m => modelName(m) === id)!);
        if (levels.length > 1) {
          const level = await ctx.ui.select(m.ext.selectThinkingTitle(label), [spec.thinkingLevel, ...levels.filter(l => l !== spec.thinkingLevel)]);
          if (!level) return;
          spec.thinkingLevel = level as ModelThinkingLevel;
        }
      }
      roles[role] = spec;
    }
    return {roles};
  }

  async function configureSelection(ctx: ExtensionContext, offerPicker: boolean) {
    let config: Profile;
    try {
      config = await profile(ctx);
    } catch (error) {
      if (!offerPicker) throw error;
      const picked = await chooseRoles(ctx);
      if (!picked) return false;
      await saveProfile(picked.roles, picked.locale ? {locale: picked.locale} : undefined);
      config = await profile(ctx);
    }
    updateLimits(ctx, config);
    if (ctx.model?.contextWindow !== limits.contextWindow || ctx.model.maxTokens !== limits.maxTokens) {
      await pi.setModel(ctx.modelRegistry.find(ENTRY, ENTRY)!);
    }
    syncIdleStatus(ctx, config);
    return true;
  }

  pi.on("session_start", async (_, ctx) => {
    await loadStoredLocale();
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
        const config = await profile(ctx);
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
    return {action: "continue"};
  });
  pi.on("session_shutdown", () => { active?.abort(); pending.clear(); });
  pi.on("agent_settled", (_, ctx) => {
    pending.clear();
    syncIdleStatus(ctx, lastConfig);
  });

  pi.registerCommand("orchestrator", {
    description: t().ext.commandDescription,
    getArgumentCompletions(argumentPrefix) {
      const m = t();
      const subcommands = [
        {value: "status", label: "status", description: m.ext.autocomplete.status},
        {value: "swap", label: "swap", description: m.ext.autocomplete.swap},
        {value: "config ", label: "config", description: m.ext.autocomplete.config},
      ];
      const parts = argumentPrefix.split(/\s+/);
      if (parts.length <= 1) {
        const q = parts[0] ?? "";
        const modelItems = cachedCandidates.map(name => ({value: name + " ", label: name, description: m.ext.autocomplete.pickPlanner}));
        const all = [...subcommands, ...modelItems];
        return q ? fuzzyFilter(all, q, item => item.label) : all;
      }
      if (parts[0] === "config") {
        const last = parts.at(-1) ?? "";
        const base = argumentPrefix.slice(0, argumentPrefix.length - last.length);
        if (parts.length % 2 === 0) {
          const opts = [
            {value: base + "lang ", label: "lang <auto|zh|en>", description: m.ext.autocomplete.lang},
            {value: base + "repair ", label: "repair <0-5>", description: m.ext.autocomplete.repair},
            {value: base + "timeout ", label: "timeout <1-3600>", description: m.ext.autocomplete.timeout},
          ];
          return last ? fuzzyFilter(opts, last, item => item.label) : opts;
        }
        if (parts.at(-2) === "lang" || parts.at(-2) === "locale") {
          const langs = ["en", "zh", "auto"].map(v => ({value: base + v, label: v, description: m.ext.autocomplete.lang}));
          return last ? fuzzyFilter(langs, last, item => item.label) : langs;
        }
        return null;
      }
      if (parts.length === 2 && !["status", "swap"].includes(parts[0])) {
        const q = parts[1] ?? "";
        const prefix = parts[0] + " ";
        const items = cachedCandidates.map(name => ({value: prefix + name, label: name, description: m.ext.autocomplete.pickExecutor}));
        return q ? fuzzyFilter(items, q, item => item.label) : items;
      }
      return null;
    },
    async handler(args, ctx) {
      try {
        await loadStoredLocale();
        let m = t();
        const trimmed = args.trim();
        const tokens = trimmed ? trimmed.split(/\s+/) : [];
        if (tokens[0] === "status") {
          const current = await profile(ctx);
          m = t();
          lastConfig = current;
          const details = lastResult(ctx.sessionManager.getBranch());
          const roleInfo = (spec: Profile["planner"]) => {
            const cw = ctx.modelRegistry.find(spec.provider, spec.id)!.contextWindow;
            return `${modelName(spec)} (${spec.thinkingLevel}) · ${formatTokens(cw)} tokens`;
          };
          updateLimits(ctx, current);
          const lines = [
            m.ext.statusHeader(selected(ctx.model) ? m.ext.statusActive : m.ext.statusInactive),
            m.ext.statusPlanner(roleInfo(current.planner)),
            m.ext.statusExecutor(roleInfo(current.executor)),
            m.ext.statusShared(formatTokens(limits.contextWindow), current.maxRepairRounds, current.deadlineSeconds, current.locale, resolveLanguage(current.locale)),
          ];
          if (details?.totals) {
            const statusText = m.ext.statusNames[details.status] ?? details.status;
            const dur = details.durationMs !== undefined ? " · " + formatDuration(details.durationMs) : "";
            lines.push(m.ext.statusLastTask(statusText, dur));
            for (const [label, roleTotals] of [
              [m.ext.statusRolePlanner, details.totals.planner],
              [m.ext.statusRoleExecutor, details.totals.executor],
            ] as const) {
              const cost = formatCost(roleTotals.usage.cost.total) || m.ext.statusUnknownCost;
              lines.push(m.ext.statusRoleRow(
                label,
                roleTotals.model,
                roleTotals.calls,
                roleTotals.usage.totalTokens,
                roleTotals.usage.input,
                roleTotals.usage.output,
                roleTotals.usage.cacheRead,
                cost,
              ));
            }
          }
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }
        if (tokens[0] === "swap") {
          if (!ctx.isIdle()) throw new Error(m.ext.waitIdleSwap);
          const current = await profile(ctx);
          m = t();
          const swapped: Roles = {
            planner: choice(ctx, modelName(current.executor), "planner", current.executor.thinkingLevel),
            executor: choice(ctx, modelName(current.planner), "executor", current.planner.thinkingLevel),
          };
          await saveProfile(swapped);
          const updated = await profile(ctx);
          updateLimits(ctx, updated);
          syncIdleStatus(ctx, updated);
          ctx.ui.notify(m.ext.swappedNotify(modelName(updated.planner), modelName(updated.executor)), "info");
          return;
        }
        if (tokens[0] === "config") {
          if (!ctx.isIdle()) throw new Error(m.ext.waitIdleConfig);
          let patch = parseConfigArgs(tokens.slice(1));
          if (!patch) {
            if (!ctx.hasUI) throw new Error(m.ext.configUsage);
            const current = await profile(ctx).catch(() => ({maxRepairRounds: 1, deadlineSeconds: 600, locale: getLocaleSetting()}));
            m = t();
            const langOpt = m.ext.configLangOption(current.locale);
            const repairOpt = m.ext.configRepairOption(current.maxRepairRounds);
            const timeoutOpt = m.ext.configTimeoutOption(current.deadlineSeconds);
            const picked = await ctx.ui.select(m.ext.configPromptTitle, [langOpt, repairOpt, timeoutOpt]);
            if (!picked) return;
            if (picked === langOpt) {
              const selectedLang = await ctx.ui.select(m.ext.configLangInput, ["en", "zh", "auto"]);
              if (!selectedLang) return;
              const parsed = parseLocaleInput(selectedLang);
              if (!parsed) throw new Error(m.ext.configLangError(selectedLang));
              patch = {locale: parsed};
            } else if (picked === repairOpt) {
              const raw = await ctx.ui.input(m.ext.configRepairInput, String(current.maxRepairRounds));
              if (raw === undefined) return;
              const num = Number(raw.trim());
              if (!Number.isInteger(num)) throw new Error(m.ext.configRepairIntError);
              patch = {maxRepairRounds: num};
            } else {
              const raw = await ctx.ui.input(m.ext.configTimeoutInput, String(current.deadlineSeconds));
              if (raw === undefined) return;
              const num = Number(raw.trim());
              if (!Number.isInteger(num)) throw new Error(m.ext.configTimeoutIntError);
              patch = {deadlineSeconds: num};
            }
          }
          await saveSettings(patch);
          const updated = await profile(ctx).catch(() => undefined);
          if (updated) lastConfig = updated;
          m = t();
          const parts: string[] = [];
          if (patch.locale !== undefined) parts.push(m.ext.langLabel(patch.locale));
          if (patch.maxRepairRounds !== undefined) parts.push(m.ext.repairLabel(patch.maxRepairRounds));
          if (patch.deadlineSeconds !== undefined) parts.push(m.ext.timeoutLabel(patch.deadlineSeconds));
          ctx.ui.notify(m.ext.configUpdated(parts), "info");
          return;
        }
        if (!ctx.isIdle()) throw new Error(m.ext.waitIdleChange);
        const picked = await chooseRoles(ctx, tokens);
        if (!picked) return;
        await saveProfile(picked.roles, picked.locale ? {locale: picked.locale} : undefined);
        const updated = await profile(ctx);
        m = t();
        updateLimits(ctx, updated);
        const entry = ctx.modelRegistry.find(ENTRY, ENTRY);
        if (!entry || !await pi.setModel(entry)) throw new Error(m.ext.enableFailed);
        syncIdleStatus(ctx, updated);
        ctx.ui.notify(m.ext.enabledNotify(modelName(picked.roles.planner), modelName(picked.roles.executor)), "info");
      } catch (error) { ctx.ui.notify((error as Error).message, "error"); }
    },
  });

  const runParameters = Type.Object({runId: Type.String()});
  pi.registerTool<typeof runParameters, WorkflowDetails>({
    name: RUN_TOOL, label: "Orchestrator", description: "Let the planner answer the current request or delegate work to the executor for review.",
    exposure: "model-only", defaultActive: false, executionMode: "sequential",
    parameters: runParameters,
    async execute(id, {runId}, hostSignal, update, ctx) {
      const m = t();
      const snapshot = pending.get(runId);
      if (!selected(ctx.model) || id !== runId || !snapshot) throw new Error(m.ext.runMismatch);
      pending.delete(runId);
      const config = await profile(ctx);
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
          return {content: receipt.message.content, details: receipt.message.details as unknown as Result["details"]};
        }
        throw new Error(m.ext.interruptedPrevious);
      }
      pi.appendEntry(startEntry, {userEntryId: userEntry.id, runId});
      const readOnlyTools = new Set(pi.getAllTools().filter(tool => tool.annotations?.readOnlyHint === true).map(tool => tool.name));
      const interrupt = new AbortController();
      active = interrupt;
      const timeout = AbortSignal.timeout(config.deadlineSeconds * 1000);
      const signal = AbortSignal.any([interrupt.signal, timeout, ...(hostSignal ? [hostSignal] : [])]);
      try {
        let lastWorking: string | undefined;
        return await runTask(ctx, config, snapshot, signal, s => ctx.ui.setStatus(ENTRY, s), activity => {
          const base = workingMessage[activity.stage];
          const nextWorking = activity.retrying
            ? t().ext.retryWorking(base, activity.retrying.attempt, activity.retrying.maxAttempts)
            : activity.operation
              ? `${base} · ${activity.operation}`
              : base;
          if (nextWorking !== lastWorking) ctx.ui.setWorkingMessage(nextWorking);
          lastWorking = nextWorking;
          update?.({content: [{type: "text", text: base}], details: activity});
        }, readOnlyTools);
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
        lastConfig ? {planner: modelName(lastConfig.planner), executor: modelName(lastConfig.executor)} : undefined,
      );
    },
    renderResult(result, options, theme, context) { return workflowView(result.details, options, theme, context); },
  });
}

function entryMatches(entry: SessionEntry, previousId: unknown) {
  return entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === RUN_TOOL && entry.message.toolCallId === previousId;
}
