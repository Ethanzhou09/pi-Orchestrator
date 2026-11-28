import { getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter } from "@earendil-works/pi-tui";
import { formatCost, formatDuration, formatTokens } from "./format.ts";
import { getLocaleSetting, parseLocaleInput, resolveLanguage, setLocaleSetting, t, type LocaleSetting } from "./i18n.ts";
import { pickRoleModels } from "./picker.ts";
import {
  candidates, choice, defaults, modelName, readStoredLocale, swapRoleChoices,
  type Profile, type Roles, type SettingsPatch, type StoredSettings,
} from "./profile.ts";
import { RUN_TOOL, type ModelLimits } from "./provider.ts";
import { summarizeTotalsCacheHit, type FinishedDetails } from "./workflow-state.ts";

function lastResult(branch: SessionEntry[]) {
  for (const entry of branch.toReversed()) {
    if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === RUN_TOOL) {
      return entry.message.details as FinishedDetails | undefined;
    }
  }
}

export function parseConfigArgs(tokens: string[]): SettingsPatch | undefined {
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

export type RolePickSelection = {
  roles: Roles;
  locale?: LocaleSetting;
  restoreLocale: () => void;
};

export async function chooseRoles(
  ctx: ExtensionContext,
  ids: string[] = [],
  loadCurrentProfile: (ctx: ExtensionContext) => Promise<Profile>,
  onCandidatesUpdated?: (names: string[]) => void,
): Promise<RolePickSelection | undefined> {
  const m = t();
  const options = candidates(ctx);
  const names = options.map(modelName).sort();
  onCandidatesUpdated?.(names);
  if (!names.length) throw new Error(m.ext.noAvailableModels);
  if (ids.length && ids.length !== 2) throw new Error(m.ext.usageError);

  const prevLocale = getLocaleSetting();
  if (!ids.length && ctx.mode === "tui") {
    const previous = await loadCurrentProfile(ctx).catch(() => undefined);
    let pendingLocale: LocaleSetting | undefined;
    const picked = await pickRoleModels(ctx, options, previous, nextLang => {
      pendingLocale = nextLang;
      setLocaleSetting(nextLang);
    });
    if (!picked) {
      setLocaleSetting(prevLocale);
      return undefined;
    }
    return { roles: picked, locale: pendingLocale, restoreLocale: () => setLocaleSetting(prevLocale) };
  }

  const roles = {} as Roles;
  for (const [i, role] of (["planner", "executor"] as const).entries()) {
    const label = role === "planner" ? m.ext.rolePlanner : m.ext.roleExecutor;
    const id = ids[i] ?? (ctx.hasUI && await ctx.ui.select(m.ext.selectModelTitle(label), names));
    if (!id) return;
    const spec = choice(ctx, id, role);
    if (!ids.length && !ctx.scopedModels.find(s => modelName(s.model) === id)?.thinkingLevel) {
      const levels = getSupportedThinkingLevels(options.find(opt => modelName(opt) === id)!);
      if (levels.length > 1) {
        const level = await ctx.ui.select(m.ext.selectThinkingTitle(label), [spec.thinkingLevel, ...levels.filter(l => l !== spec.thinkingLevel)]);
        if (!level) return;
        spec.thinkingLevel = level as ModelThinkingLevel;
      }
    }
    roles[role] = spec;
  }
  return { roles, restoreLocale: () => setLocaleSetting(prevLocale) };
}

export function getOrchestratorCompletions(argumentPrefix: string, cachedCandidates: string[]) {
  const m = t();
  const subcommands = [
    { value: "status", label: "status", description: m.ext.autocomplete.status },
    { value: "swap", label: "swap", description: m.ext.autocomplete.swap },
    { value: "config ", label: "config", description: m.ext.autocomplete.config },
  ];
  const parts = argumentPrefix.split(/\s+/);
  if (parts.length <= 1) {
    const q = parts[0] ?? "";
    const modelItems = cachedCandidates.map(name => ({ value: name + " ", label: name, description: m.ext.autocomplete.pickPlanner }));
    const all = [...subcommands, ...modelItems];
    return q ? fuzzyFilter(all, q, item => item.label) : all;
  }
  if (parts[0] === "config") {
    const last = parts.at(-1) ?? "";
    const base = argumentPrefix.slice(0, argumentPrefix.length - last.length);
    if (parts.length % 2 === 0) {
      const opts = [
        { value: base + "lang ", label: "lang <auto|zh|en>", description: m.ext.autocomplete.lang },
        { value: base + "repair ", label: "repair <0-5>", description: m.ext.autocomplete.repair },
        { value: base + "timeout ", label: "timeout <1-3600>", description: m.ext.autocomplete.timeout },
      ];
      return last ? fuzzyFilter(opts, last, item => item.label) : opts;
    }
    if (parts.at(-2) === "lang" || parts.at(-2) === "locale") {
      const langs = ["en", "zh", "auto"].map(v => ({ value: base + v, label: v, description: m.ext.autocomplete.lang }));
      return last ? fuzzyFilter(langs, last, item => item.label) : langs;
    }
    return null;
  }
  if (parts.length === 2 && !["status", "swap"].includes(parts[0])) {
    const q = parts[1] ?? "";
    const prefix = parts[0] + " ";
    const items = cachedCandidates.map(name => ({ value: prefix + name, label: name, description: m.ext.autocomplete.pickExecutor }));
    return q ? fuzzyFilter(items, q, item => item.label) : items;
  }
  return null;
}

export type OrchestratorCommandDeps = {
  entryId: string;
  isEntrySelected: (model?: { provider: string; id: string }) => boolean;
  loadAndApplyProfile: (ctx: ExtensionContext) => Promise<Profile>;
  saveAndApplyProfile: (roles: Roles, patch?: SettingsPatch) => Promise<StoredSettings>;
  saveAndApplySettings: (patch: SettingsPatch) => Promise<StoredSettings>;
  updateLimits: (ctx: ExtensionContext, config: Profile) => ModelLimits;
  syncIdleStatus: (ctx: ExtensionContext, config?: Profile) => void;
  setLastConfig: (config: Profile) => void;
  getCachedCandidates: () => string[];
  setCachedCandidates: (names: string[]) => void;
};

async function handleStatus(ctx: ExtensionContext, deps: OrchestratorCommandDeps) {
  const current = await deps.loadAndApplyProfile(ctx);
  const m = t();
  deps.setLastConfig(current);
  const details = lastResult(ctx.sessionManager.getBranch());
  const roleInfo = (spec: Profile["planner"]) => {
    const cw = ctx.modelRegistry.find(spec.provider, spec.id)!.contextWindow;
    return `${modelName(spec)} (${spec.thinkingLevel}) · ${formatTokens(cw)} tokens`;
  };
  const limits = deps.updateLimits(ctx, current);
  const lines = [
    m.ext.statusHeader(deps.isEntrySelected(ctx.model) ? m.ext.statusActive : m.ext.statusInactive),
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
    const overall = summarizeTotalsCacheHit(details.totals);
    if (overall) {
      lines.push("  " + m.workflow.cacheHitRate(overall.percent, formatTokens(overall.cacheRead), formatTokens(overall.totalInput)));
    }
  }
  ctx.ui.notify(lines.join("\n"), "info");
}

async function handleSwap(ctx: ExtensionContext, deps: OrchestratorCommandDeps) {
  let m = t();
  if (!ctx.isIdle()) throw new Error(m.ext.waitIdleSwap);
  const current = await deps.loadAndApplyProfile(ctx);
  m = t();
  const swapped = swapRoleChoices(ctx, current);
  await deps.saveAndApplyProfile(swapped);
  const updated = await deps.loadAndApplyProfile(ctx);
  deps.updateLimits(ctx, updated);
  deps.syncIdleStatus(ctx, updated);
  ctx.ui.notify(m.ext.swappedNotify(modelName(updated.planner), modelName(updated.executor)), "info");
}

async function promptInteractiveConfig(ctx: ExtensionContext, deps: OrchestratorCommandDeps): Promise<SettingsPatch | undefined> {
  let m = t();
  if (!ctx.hasUI) throw new Error(m.ext.configUsage);
  const current = await deps.loadAndApplyProfile(ctx).catch(() => ({
    maxRepairRounds: defaults.maxRepairRounds,
    deadlineSeconds: defaults.deadlineSeconds,
    locale: getLocaleSetting(),
  }));
  m = t();
  const langOpt = m.ext.configLangOption(current.locale);
  const repairOpt = m.ext.configRepairOption(current.maxRepairRounds);
  const timeoutOpt = m.ext.configTimeoutOption(current.deadlineSeconds);
  const picked = await ctx.ui.select(m.ext.configPromptTitle, [langOpt, repairOpt, timeoutOpt]);
  if (!picked) return undefined;

  if (picked === langOpt) {
    const selectedLang = await ctx.ui.select(m.ext.configLangInput, ["en", "zh", "auto"]);
    if (!selectedLang) return undefined;
    const parsed = parseLocaleInput(selectedLang);
    if (!parsed) throw new Error(m.ext.configLangError(selectedLang));
    return { locale: parsed };
  }
  if (picked === repairOpt) {
    const raw = await ctx.ui.input(m.ext.configRepairInput, String(current.maxRepairRounds));
    if (raw === undefined) return undefined;
    const num = Number(raw.trim());
    if (!Number.isInteger(num)) throw new Error(m.ext.configRepairIntError);
    return { maxRepairRounds: num };
  }
  const raw = await ctx.ui.input(m.ext.configTimeoutInput, String(current.deadlineSeconds));
  if (raw === undefined) return undefined;
  const num = Number(raw.trim());
  if (!Number.isInteger(num)) throw new Error(m.ext.configTimeoutIntError);
  return { deadlineSeconds: num };
}

async function handleConfig(tokens: string[], ctx: ExtensionContext, deps: OrchestratorCommandDeps) {
  let m = t();
  if (!ctx.isIdle()) throw new Error(m.ext.waitIdleConfig);
  let patch = parseConfigArgs(tokens.slice(1));
  if (!patch) {
    patch = await promptInteractiveConfig(ctx, deps);
    if (!patch) return;
  }
  await deps.saveAndApplySettings(patch);
  const updated = await deps.loadAndApplyProfile(ctx).catch(() => undefined);
  if (updated) deps.setLastConfig(updated);
  m = t();
  const parts: string[] = [];
  if (patch.locale !== undefined) parts.push(m.ext.langLabel(patch.locale));
  if (patch.maxRepairRounds !== undefined) parts.push(m.ext.repairLabel(patch.maxRepairRounds));
  if (patch.deadlineSeconds !== undefined) parts.push(m.ext.timeoutLabel(patch.deadlineSeconds));
  ctx.ui.notify(m.ext.configUpdated(parts), "info");
}

async function handleSelectRoles(pi: ExtensionAPI, tokens: string[], ctx: ExtensionContext, deps: OrchestratorCommandDeps) {
  let m = t();
  if (!ctx.isIdle()) throw new Error(m.ext.waitIdleChange);
  const picked = await chooseRoles(ctx, tokens, deps.loadAndApplyProfile, deps.setCachedCandidates);
  if (!picked) return;
  try {
    await deps.saveAndApplyProfile(picked.roles, picked.locale ? { locale: picked.locale } : undefined);
  } catch (err) {
    picked.restoreLocale();
    throw err;
  }
  const updated = await deps.loadAndApplyProfile(ctx);
  m = t();
  deps.updateLimits(ctx, updated);
  const entry = ctx.modelRegistry.find(deps.entryId, deps.entryId);
  if (!entry || !await pi.setModel(entry)) throw new Error(m.ext.enableFailed);
  deps.syncIdleStatus(ctx, updated);
  ctx.ui.notify(m.ext.enabledNotify(modelName(picked.roles.planner), modelName(picked.roles.executor)), "info");
}

export function registerOrchestratorCommand(pi: ExtensionAPI, deps: OrchestratorCommandDeps) {
  pi.registerCommand("orchestrator", {
    description: t().ext.commandDescription,
    getArgumentCompletions(argumentPrefix) {
      return getOrchestratorCompletions(argumentPrefix, deps.getCachedCandidates());
    },
    async handler(args, ctx) {
      try {
        setLocaleSetting(await readStoredLocale());
        const trimmed = args.trim();
        const tokens = trimmed ? trimmed.split(/\s+/) : [];
        if (tokens[0] === "status") return await handleStatus(ctx, deps);
        if (tokens[0] === "swap") return await handleSwap(ctx, deps);
        if (tokens[0] === "config") return await handleConfig(tokens, ctx, deps);
        return await handleSelectRoles(pi, tokens, ctx, deps);
      } catch (error) {
        ctx.ui.notify((error as Error).message, "error");
      }
    },
  });
}
