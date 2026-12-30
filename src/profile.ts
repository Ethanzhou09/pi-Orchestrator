import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isLocaleSetting, resolveLanguage, t, type Language, type LocaleSetting } from "./i18n.ts";
import { defaults, parseExecutionMode, parseStreamMode, validateSettings, type SettingsPatch, type StoredSettings } from "./settings.ts";

export { SETTINGS_BOUNDS, UNLIMITED_DEADLINE, defaults, validateSettings } from "./settings.ts";
export type { SettingsPatch, StoredSettings } from "./settings.ts";

export const ENTRY = "orchestrator";
export const DISPATCH = "dispatch";
export const LEGACY_MODEL = "default";
export const LEGACY_PROVIDER = "pi-orchestrator-local";
export type Role = "planner" | "executor";
type Choice = { provider: string; id: string; thinkingLevel: ModelThinkingLevel };
export type Roles = Record<Role, Choice>;
export type Profile = Roles & StoredSettings;
/** Only a missing or unusable saved model can be fixed by opening the role picker. */
export class RoleSelectionError extends Error {}
const location = () => join(getAgentDir(), "orchestrator.json");
export const modelName = (m: { provider: string; id: string }) => m.provider + "/" + m.id;

export function candidates(ctx: ExtensionContext) {
  const models = ctx.scopedModels.length ? ctx.scopedModels.map(item => item.model) : ctx.modelRegistry.getAvailable();
  return models.filter(m => m.api !== "pi-virtual" && m.provider !== ENTRY && m.provider !== LEGACY_PROVIDER);
}

export function choiceForModel(model: Model<Api>, role: Role, level?: ModelThinkingLevel, lang?: Language): Choice {
  const selected = level ?? clampThinkingLevel(model, role === "planner" ? "high" : "low");
  if (!getSupportedThinkingLevels(model).includes(selected)) throw new Error(t(lang).profile.unsupportedThinking(modelName(model), selected));
  return { provider: model.provider, id: model.id, thinkingLevel: selected };
}

export function choice(
  ctx: ExtensionContext, id: string, role: Role, level?: ModelThinkingLevel, lang?: Language,
  available = candidates(ctx),
): Choice {
  const model = available.find(item => modelName(item) === id);
  if (!model) throw new Error(t(lang).profile.unavailableModel(role, id));
  const scoped = ctx.scopedModels.find(s => modelName(s.model) === id)?.thinkingLevel;
  return choiceForModel(model, role, scoped ?? level, lang);
}

export function swapRoleChoices(ctx: ExtensionContext, roles: Roles, lang?: Language): Roles {
  const available = candidates(ctx);
  return {
    planner: choice(ctx, modelName(roles.executor), "planner", roles.executor.thinkingLevel, lang, available),
    executor: choice(ctx, modelName(roles.planner), "executor", roles.planner.thinkingLevel, lang, available),
  };
}

async function readStoredProfile(path: string) {
  const raw = await readFile(path, "utf8");
  const data = JSON.parse(raw.startsWith("\uFEFF") ? raw.slice(1) : raw);
  if (data?.version === 1) delete data.maxModelCalls;
  return data;
}

function isSupportedProfileObject(data: unknown): data is Record<string, unknown> {
  return Boolean(data) && typeof data === "object" && !Array.isArray(data) && (data as { version?: unknown }).version === 1;
}

/** Purely read the stored locale preference without mutating runtime i18n state. */
export async function readStoredLocale(): Promise<LocaleSetting> {
  try {
    const data = await readStoredProfile(location());
    if (data?.version === 1 && isLocaleSetting(data.locale)) {
      return data.locale;
    }
  } catch {
    // Ignore missing or unreadable profile before explicit load.
  }
  return defaults.locale;
}

/** Read stored settings even when one or both model roles have yet to be selected. */
export async function loadStoredSettings(): Promise<StoredSettings & Partial<Roles>> {
  let data: Partial<Profile> = {};
  try {
    const raw = await readStoredProfile(location());
    if (!isSupportedProfileObject(raw)) throw new Error(t().profile.unknownVersion);
    data = raw as Partial<Profile>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(t().profile.readFailed((e as Error).message));
  }
  return { ...defaults, ...data };
}

/** Load and validate the orchestrator profile without side effects on runtime locale. */
export async function loadProfile(ctx: ExtensionContext, overrides: Partial<Record<Role | "mode" | "stream", string>> = {}): Promise<Profile> {
  const data = await loadStoredSettings();
  const lang = resolveLanguage(isLocaleSetting(data.locale) ? data.locale : defaults.locale);
  validateSettings(data, lang);
  const executionMode = overrides.mode === undefined ? data.executionMode : parseExecutionMode(overrides.mode, lang);
  const available = candidates(ctx);
  function resolve(role: Role) {
    const override = overrides[role];
    if (override) return choice(ctx, override, role, undefined, lang, available);
    const saved = data[role];
    if (!saved) throw new RoleSelectionError(t(lang).profile.missingProfile);
    try {
      return choice(ctx, modelName(saved), role, saved.thinkingLevel, lang, available);
    } catch (error) {
      throw new RoleSelectionError((error as Error).message, { cause: error });
    }
  }
  const streamFinal = overrides.stream === undefined ? data.streamFinal : parseStreamMode(overrides.stream, lang);
  return { ...data, executionMode, streamFinal, planner: resolve("planner"), executor: resolve("executor") };
}

async function updateStoredProfile(patch: Record<string, unknown>, lang?: Language): Promise<StoredSettings> {
  const dir = getAgentDir();
  const path = location();
  let settings: Record<string, unknown> = {};
  try {
    const previous = await readStoredProfile(path);
    if (!isSupportedProfileObject(previous)) {
      throw new Error(t(lang).profile.unknownVersion);
    }
    settings = previous;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const next = { ...defaults, ...settings, ...patch, version: 1 as const } as StoredSettings & Record<string, unknown>;
  const validationLang = lang ?? resolveLanguage(isLocaleSetting(next.locale) ? next.locale : undefined);
  validateSettings(next, validationLang);

  await mkdir(dir, { recursive: true });
  const tmp = path + "." + randomUUID();
  try {
    // Leave implicit v1 defaults implicit when updating an unrelated setting.
    const stored = {
      ...next,
      ...(settings.executionMode === undefined && patch.executionMode === undefined ? { executionMode: undefined } : {}),
      ...(settings.maxWorkers === undefined && patch.maxWorkers === undefined ? { maxWorkers: undefined } : {}),
      ...(settings.streamFinal === undefined && patch.streamFinal === undefined ? { streamFinal: undefined } : {}),
    };
    await writeFile(tmp, JSON.stringify(stored, null, 2) + "\n", { mode: 0o600 });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
  return {
    version: 1,
    maxRepairRounds: next.maxRepairRounds,
    maxWorkers: next.maxWorkers,
    deadlineSeconds: next.deadlineSeconds,
    locale: next.locale,
    executionMode: next.executionMode,
    streamFinal: next.streamFinal,
  };
}

export async function saveProfile(roles: Roles, patch?: SettingsPatch, lang?: Language): Promise<StoredSettings> {
  return updateStoredProfile({ planner: roles.planner, executor: roles.executor, ...patch }, lang);
}

export async function saveSettings(patch: SettingsPatch, lang?: Language): Promise<StoredSettings> {
  return updateStoredProfile(patch, lang);
}
