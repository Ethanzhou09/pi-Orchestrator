import { getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter } from "@earendil-works/pi-tui";
import { openConfigPanel } from "./config-view.ts";
import { formatTokens } from "./format.ts";
import { getLocaleSetting, normalizeLanguage, parseLocaleInput, resolveLanguage, setLocaleSetting, t, type LocaleSetting } from "./i18n.ts";
import { openInspector, type InspectTab } from "./inspect-view.ts";
import { pickRoleModels } from "./picker.ts";
import {
  candidates, choice, loadProfile, loadStoredSettings, modelName, readStoredLocale, swapRoleChoices,
  type Profile, type Roles, type SettingsPatch, type StoredSettings,
} from "./profile.ts";
import type { ModelLimits } from "./provider.ts";
import { latestTask, recoveryLines } from "./session-recovery.ts";
import { taskAuditText } from "./task-audit.ts";
import { taskStatusLines } from "./task-status.ts";
import { branchStatsText, pairStatsText } from "./session-stats.ts";
import { executionModes, parseConfigArgs, parseInteractiveNumber } from "./settings.ts";
import type { Activity } from "./workflow-state.ts";

export { parseConfigArgs, parseInteractiveNumber } from "./settings.ts";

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
    // Keep a valid role selected if its partner is no longer in this session's model scope.
    const previous = await loadCurrentProfile(ctx).catch(() => loadStoredSettings().catch(() => undefined));
    const initialLang = resolveLanguage(prevLocale);
    let pendingLocale: LocaleSetting | undefined;
    const picked = await pickRoleModels(ctx, options, previous, nextLang => {
      pendingLocale = nextLang === initialLang ? undefined : nextLang;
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
    const spec = choice(ctx, id, role, undefined, undefined, options);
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

const standaloneCommands = new Set(["status", "audit", "stats", "swap", "help", "diff"]);

export function getOrchestratorCompletions(argumentPrefix: string, cachedCandidates: string[]) {
  const m = t();
  const subcommands = [
    { value: "status", label: "status", description: m.ext.autocomplete.status },
    { value: "audit", label: "audit", description: m.ext.autocomplete.audit },
    { value: "diff", label: "diff", description: m.ext.autocomplete.diff },
    { value: "stats", label: "stats", description: m.ext.autocomplete.stats },
    { value: "swap", label: "swap", description: m.ext.autocomplete.swap },
    { value: "config ", label: "config", description: m.ext.autocomplete.config },
    { value: "help", label: "help", description: m.ext.autocomplete.help },
  ];
  const parts = argumentPrefix.split(/\s+/);
  if (parts.length <= 1) {
    const q = parts[0] ?? "";
    const modelItems = cachedCandidates.map(name => ({ value: name + " ", label: name, description: m.ext.autocomplete.pickPlanner }));
    if (!q) return [...subcommands, ...modelItems];
    const matchedSubs = fuzzyFilter(subcommands, q, item => item.label);
    const matchedModels = fuzzyFilter(modelItems, q, item => item.label);
    return q.includes("/") ? [...matchedModels, ...matchedSubs] : [...matchedSubs, ...matchedModels];
  }
  if (parts[0] === "stats" && parts.length === 2) {
    const opts = [{ value: "stats pairs", label: "pairs", description: m.ext.autocomplete.pairs }];
    return parts[1] ? fuzzyFilter(opts, parts[1], item => item.label) : opts;
  }
  if (parts[0] === "config") {
    const last = parts.at(-1) ?? "";
    const base = argumentPrefix.slice(0, argumentPrefix.length - last.length);
    if (parts.length % 2 === 0) {
      const opts = [
        { value: base + "lang ", label: "lang <auto|zh|en>", description: m.ext.autocomplete.lang },
        { value: base + "mode ", label: "mode <auto|ask|plan|reviewed>", description: m.mode.label },
        { value: base + "stream ", label: "stream <on|off>", description: m.ext.streamLabel },
        { value: base + "repair ", label: "repair <0-5>", description: m.ext.autocomplete.repair },
        { value: base + "timeout ", label: "timeout <0|1-3600>", description: m.ext.autocomplete.timeout },
      ];
      return last ? fuzzyFilter(opts, last, item => item.label) : opts;
    }
    if (parts.at(-2) === "stream") {
      const choices = ["on", "off"].map(v => ({ value: base + v, label: v, description: v === "on" ? m.ext.streamOn : m.ext.streamOff }));
      return last ? fuzzyFilter(choices, last, item => item.label) : choices;
    }
    if (parts.at(-2) === "mode") {
      const modes = executionModes.map(v => ({ value: base + v, label: v, description: m.mode.names[v] }));
      return last ? fuzzyFilter(modes, last, item => item.label) : modes;
    }
    if (parts.at(-2) === "lang" || parts.at(-2) === "locale") {
      const langs = ["en", "zh", "auto"].map(v => ({ value: base + v, label: v, description: m.ext.autocomplete.lang }));
      return last ? fuzzyFilter(langs, last, item => item.label) : langs;
    }
    return null;
  }
  if (parts.length === 2 && !standaloneCommands.has(parts[0])) {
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
  getActivity: () => Activity | undefined;
  getReplyStatus: () => string | undefined;
  getModeOverride: () => string | undefined;
  getStreamOverride: () => string | undefined;
  getRoleOverrides: () => string[];
  getCachedCandidates: () => string[];
  setCachedCandidates: (names: string[]) => void;
  openDiff?: (ctx: ExtensionContext) => Promise<void> | void;
};

function languageNotice(saved?: LocaleSetting) {
  const override = normalizeLanguage(process.env.PI_ORCHESTRATOR_LANG);
  return override && saved && saved !== override ? t().ext.languageOverride(override) : "";
}

function modeNotice(deps: OrchestratorCommandDeps) {
  const override = deps.getModeOverride();
  if (override === undefined) return "";
  return executionModes.some(mode => mode === override) ? t().mode.override(override) : t().ext.invalidMode;
}

function streamLabel(enabled: boolean, m = t()) {
  return m.ext.streamLabel + " · " + (enabled ? m.ext.streamOn : m.ext.streamOff);
}

function helpText(m = t()) {
  const labels = m.ext.autocomplete;
  return [
    "/orchestrator · " + m.picker.blockedMessage,
    "/orchestrator <provider/model> <provider/model> · " + m.picker.plannerRole + " → " + m.picker.executorRole,
    ...(["status", "audit", "diff", "stats", "pairs", "swap", "config"] as const).map(name =>
      "/orchestrator " + (name === "pairs" ? "stats pairs" : name) + " · " + labels[name]),
    m.ext.configUsage,
    "stream on · " + m.ext.streamOn,
    executionModes.map(mode => mode + " · " + m.mode.names[mode]).join("   "),
  ].join("\n");
}

async function collectStatusLines(ctx: ExtensionContext, deps: OrchestratorCommandDeps) {
  let current: Profile | undefined;
  let issue: string | undefined;
  try {
    current = await deps.loadAndApplyProfile(ctx);
  } catch (error) {
    issue = error instanceof Error ? error.message : String(error);
  }
  const m = t();
  const branch = ctx.sessionManager.getBranch();
  const activity = deps.getActivity();
  const latest = activity ? undefined : latestTask(branch);
  const details = activity ?? (latest?.kind === "finished" ? latest.details : undefined);
  const lines: string[] = [];
  if (current) {
    deps.setLastConfig(current);
    const roleInfo = (spec: Profile["planner"]) => {
      const cw = ctx.modelRegistry.find(spec.provider, spec.id)!.contextWindow;
      return `${modelName(spec)} (${spec.thinkingLevel}) · ${formatTokens(cw)} tokens`;
    };
    const limits = deps.updateLimits(ctx, current);
    lines.push(
      m.ext.statusHeader(deps.isEntrySelected(ctx.model) ? m.ext.statusActive : m.ext.statusInactive),
      m.ext.statusPlanner(roleInfo(current.planner)),
      m.ext.statusExecutor(roleInfo(current.executor)),
      m.mode.label + " · " + current.executionMode + " · " + m.mode.names[current.executionMode],
      streamLabel(current.streamFinal, m),
      m.ext.statusShared(formatTokens(limits.contextWindow), current.maxRepairRounds, current.deadlineSeconds, current.locale, resolveLanguage(current.locale)),
    );
  } else {
    const names = candidates(ctx).map(modelName).sort();
    deps.setCachedCandidates(names);
    lines.push(m.ext.statusHeader(m.ext.statusNeedsSetup), issue ?? m.profile.missingProfile);
    lines.push(names.length ? m.ext.statusAvailable(names.length) : m.ext.noAvailableModels);
  }
  const flags = deps.getRoleOverrides();
  if (flags.length) lines.push(m.ext.roleOverrides(flags.join(" ")));
  const mode = modeNotice(deps);
  if (mode) lines.push(mode);
  if (deps.getStreamOverride() !== undefined) lines.push(m.ext.streamOverride);
  const language = languageNotice(current?.locale);
  if (language) lines.push(language);
  if (latest && latest.kind !== "finished") lines.push(...recoveryLines(latest, m));
  if (details?.totals) lines.push(...taskStatusLines(details, deps.getReplyStatus(), m));
  if (current?.streamFinal) lines.push(m.ext.streamTip);
  return { lines, current, branch, isRunning: Boolean(activity) };
}

async function openTuiInspector(
  ctx: ExtensionContext,
  deps: OrchestratorCommandDeps,
  tab: InspectTab,
  auditPosition = 1,
) {
  const status = await collectStatusLines(ctx, deps);
  await openInspector(ctx, { tab, auditPosition }, {
    branch: status.branch,
    statusLines: status.lines,
    statusWarning: !status.current,
    isRunning: status.isRunning,
    helpLines: helpText().split("\n"),
  });
}

async function handleStatus(ctx: ExtensionContext, deps: OrchestratorCommandDeps) {
  if (ctx.mode === "tui") return openTuiInspector(ctx, deps, "status");
  const { lines, current } = await collectStatusLines(ctx, deps);
  ctx.ui.notify(lines.join("\n"), current ? "info" : "warning");
}

function pairingNotice(deps: OrchestratorCommandDeps, updated: Profile, message: string) {
  const flags = deps.getRoleOverrides();
  if (!flags.length) return message;
  const m = t().ext;
  return [message, m.roleOverrides(flags.join(" ")), m.effectivePair(modelName(updated.planner), modelName(updated.executor))].join("\n");
}

async function handleSwap(ctx: ExtensionContext, deps: OrchestratorCommandDeps) {
  const m = t();
  if (!ctx.isIdle()) {
    ctx.ui.notify(m.ext.waitIdleSwap, "warning");
    return;
  }
  // /swap updates the saved pair. Process-only overrides must never replace a stored role.
  const current = await loadProfile(ctx);
  const swapped = swapRoleChoices(ctx, current);
  await deps.saveAndApplyProfile(swapped);
  const updated = await deps.loadAndApplyProfile(ctx);
  deps.updateLimits(ctx, updated);
  deps.syncIdleStatus(ctx, updated);
  ctx.ui.notify(pairingNotice(deps, updated, m.ext.swappedNotify(modelName(swapped.planner), modelName(swapped.executor))), "info");
}

async function promptInteractiveConfig(ctx: ExtensionContext): Promise<SettingsPatch | undefined> {
  const m = t();
  if (!ctx.hasUI) throw new Error(m.ext.configUsage);
  const current = await loadStoredSettings();
  const langOpt = m.ext.configLangOption(current.locale);
  const repairOpt = m.ext.configRepairOption(current.maxRepairRounds);
  const timeoutOpt = m.ext.configTimeoutOption(current.deadlineSeconds);
  const modeOpt = m.mode.label + " · " + (executionModes.includes(current.executionMode) ? current.executionMode : "?");
  const streamOpt = streamLabel(current.streamFinal, m);
  const picked = await ctx.ui.select(m.ext.configPromptTitle, [langOpt, repairOpt, timeoutOpt, modeOpt, streamOpt]);
  if (!picked) return undefined;

  if (picked === streamOpt) {
    const choices = [m.ext.streamOn, m.ext.streamOff];
    if (!current.streamFinal) choices.reverse();
    const selected = await ctx.ui.select(m.ext.streamLabel, choices);
    return selected ? { streamFinal: selected === m.ext.streamOn } : undefined;
  }
  if (picked === modeOpt) {
    const modes = [...executionModes].sort((a, b) => Number(b === current.executionMode) - Number(a === current.executionMode));
    const choices = modes.map(mode => mode + " · " + m.mode.names[mode]);
    const selected = await ctx.ui.select(m.mode.label, choices);
    const executionMode = selected && modes[choices.indexOf(selected)];
    return executionMode ? { executionMode } : undefined;
  }
  if (picked === langOpt) {
    const selectedLang = await ctx.ui.select(m.ext.configLangInput, ["en", "zh", "auto"]);
    if (!selectedLang) return undefined;
    const parsed = parseLocaleInput(selectedLang);
    if (!parsed) throw new Error(m.ext.configLangError(selectedLang));
    return { locale: parsed };
  }
  const repair = picked === repairOpt;
  const key = repair ? "maxRepairRounds" : "deadlineSeconds";
  const raw = await ctx.ui.input(repair ? m.ext.configRepairInput : m.ext.configTimeoutInput, String(current[key]));
  if (!raw?.trim()) return undefined;
  const num = parseInteractiveNumber(raw);
  if (num === undefined) throw new Error(repair ? m.ext.configRepairIntError : m.ext.configTimeoutIntError);
  return { [key]: num };
}

async function handleConfig(tokens: string[], ctx: ExtensionContext, deps: OrchestratorCommandDeps) {
  let m = t();
  if (!ctx.isIdle()) {
    ctx.ui.notify(m.ext.waitIdleConfig, "warning");
    return;
  }
  let patch = parseConfigArgs(tokens.slice(1));
  if (!patch) {
    if (ctx.mode === "tui") {
      const current = await loadStoredSettings();
      patch = await openConfigPanel(ctx, current, {
        mode: deps.getModeOverride(),
        stream: deps.getStreamOverride(),
        lang: normalizeLanguage(process.env.PI_ORCHESTRATOR_LANG),
      });
    } else {
      patch = await promptInteractiveConfig(ctx);
    }
    if (!patch) return;
  }
  await deps.saveAndApplySettings(patch);
  const updated = await deps.loadAndApplyProfile(ctx).catch(() => undefined);
  if (updated) deps.syncIdleStatus(ctx, updated);
  m = t();
  const parts: string[] = [];
  if (patch.streamFinal !== undefined) {
    parts.push(streamLabel(patch.streamFinal, m));
    if (deps.getStreamOverride() !== undefined) parts.push(m.ext.streamOverride);
  }
  if (patch.locale !== undefined) parts.push(m.ext.langLabel(patch.locale));
  if (patch.maxRepairRounds !== undefined) parts.push(m.ext.repairLabel(patch.maxRepairRounds));
  if (patch.deadlineSeconds !== undefined) parts.push(m.ext.timeoutLabel(patch.deadlineSeconds));
  if (patch.executionMode) parts.push(patch.executionMode + " · " + m.mode.names[patch.executionMode]);
  ctx.ui.notify([m.ext.configUpdated(parts), patch.executionMode && modeNotice(deps), languageNotice(patch.locale)].filter(Boolean).join("\n"), "info");
}

async function handleSelectRoles(pi: ExtensionAPI, tokens: string[], ctx: ExtensionContext, deps: OrchestratorCommandDeps) {
  let m = t();
  if (!ctx.isIdle()) {
    ctx.ui.notify(m.ext.waitIdleChange, "warning");
    return;
  }
  const picked = await chooseRoles(ctx, tokens, loadProfile, deps.setCachedCandidates);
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
  const label = deps.getRoleOverrides().length ? m.ext.savedPair : m.ext.enabledNotify;
  const notice = pairingNotice(deps, updated, label(modelName(picked.roles.planner), modelName(picked.roles.executor)));
  ctx.ui.notify([notice, languageNotice(picked.locale)].filter(Boolean).join("\n"), "info");
}

export function registerOrchestratorCommand(pi: ExtensionAPI, deps: OrchestratorCommandDeps) {
  pi.registerCommand("orchestrator", {
    description: t().ext.commandDescription,
    getArgumentCompletions(argumentPrefix) {
      // Pi consumes Enter to apply an argument suggestion, even when it matches the typed text exactly.
      if (argumentPrefix === "config") return null;
      const items = getOrchestratorCompletions(argumentPrefix, deps.getCachedCandidates());
      return items?.some(item => item.value === argumentPrefix) ? null : items;
    },
    async handler(args, ctx) {
      try {
        setLocaleSetting(await readStoredLocale());
        const trimmed = args.trim();
        const tokens = trimmed ? trimmed.split(/\s+/) : [];
        if (tokens[0] === "audit") {
          const number = tokens[1] ?? "1";
          if (tokens.length > 2 || !/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number))) throw new Error(t().audit.usage);
          const position = Number(number);
          if (ctx.mode === "tui") return await openTuiInspector(ctx, deps, "audit", position);
          if (number === "1" && deps.getActivity()) return ctx.ui.notify(t().audit.running, "info");
          return ctx.ui.notify(taskAuditText(ctx.sessionManager.getBranch(), position), "info");
        }
        if (tokens[0] === "stats" && tokens.length === 2 && tokens[1] === "pairs") {
          if (ctx.mode === "tui") return await openTuiInspector(ctx, deps, "pairs");
          return ctx.ui.notify(pairStatsText(ctx.sessionManager.getBranch()), "info");
        }
        if (tokens.length > 1 && standaloneCommands.has(tokens[0])) throw new Error(t().ext.usageError);
        if (tokens[0] === "help") {
          if (ctx.mode === "tui") return await openTuiInspector(ctx, deps, "help");
          return ctx.ui.notify(helpText(), "info");
        }
        if (tokens[0] === "status") return await handleStatus(ctx, deps);
        if (tokens[0] === "diff") {
          if (deps.openDiff) return await deps.openDiff(ctx);
          return ctx.ui.notify(t().changes.empty, "info");
        }
        if (tokens[0] === "stats") {
          if (ctx.mode === "tui") return await openTuiInspector(ctx, deps, "stats");
          return ctx.ui.notify(branchStatsText(ctx.sessionManager.getBranch()), "info");
        }
        if (tokens[0] === "swap") return await handleSwap(ctx, deps);
        if (tokens[0] === "config") return await handleConfig(tokens, ctx, deps);
        return await handleSelectRoles(pi, tokens, ctx, deps);
      } catch (error) {
        ctx.ui.notify((error as Error).message, "error");
      }
    },
  });
}
