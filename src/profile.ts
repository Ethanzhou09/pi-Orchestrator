import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { clampThinkingLevel, getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isLocaleSetting, resolveLanguage, t, type Language, type LocaleSetting } from "./i18n.ts";

export const ENTRY = "orchestrator";
export const DISPATCH = "dispatch";
export const LEGACY_MODEL = "default";
export const LEGACY_PROVIDER = "pi-orchestrator-local";
export type Role = "planner" | "executor";
type Choice = { provider: string; id: string; thinkingLevel: ModelThinkingLevel };
export type Roles = Record<Role, Choice>;
export type StoredSettings = { version: 1; maxRepairRounds: number; deadlineSeconds: number; locale: LocaleSetting };
export type Profile = Roles & StoredSettings;
export type SettingsPatch = Partial<Pick<Profile, "maxRepairRounds" | "deadlineSeconds" | "locale">>;
export const SETTINGS_BOUNDS = { maxRepairRounds: [0, 5], deadlineSeconds: [1, 3600] } as const;
export const defaults: StoredSettings = { version: 1 as const, maxRepairRounds: 1, deadlineSeconds: 600, locale: "en" as LocaleSetting };
const location = () => join(getAgentDir(), "orchestrator.json");
export const modelName = (m: { provider: string; id: string }) => m.provider + "/" + m.id;

export function candidates(ctx: ExtensionContext) {
  const models = ctx.scopedModels.length ? ctx.scopedModels.map(item => item.model) : ctx.modelRegistry.getAvailable();
  return models.filter(m => m.api !== "pi-virtual" && m.provider !== ENTRY && m.provider !== LEGACY_PROVIDER);
}

export function choice(ctx: ExtensionContext, id: string, role: Role, level?: ModelThinkingLevel, lang?: Language): Choice {
  const m = t(lang);
  const model = candidates(ctx).find(item => modelName(item) === id);
  if (!model) throw new Error(m.profile.unavailableModel(role, id));
  const scoped = ctx.scopedModels.find(s => modelName(s.model) === id)?.thinkingLevel;
  const selected = scoped ?? level ?? clampThinkingLevel(model, role === "planner" ? "high" : "low");
  if (!getSupportedThinkingLevels(model).includes(selected)) throw new Error(m.profile.unsupportedThinking(id, selected));
  return { provider: model.provider, id: model.id, thinkingLevel: selected };
}

export function swapRoleChoices(ctx: ExtensionContext, roles: Roles, lang?: Language): Roles {
  return {
    planner: choice(ctx, modelName(roles.executor), "planner", roles.executor.thinkingLevel, lang),
    executor: choice(ctx, modelName(roles.planner), "executor", roles.planner.thinkingLevel, lang),
  };
}

async function readStoredProfile(path: string) {
  const data = JSON.parse(await readFile(path, "utf8"));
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

export function validateSettings(profile: { maxRepairRounds: number; deadlineSeconds: number; locale?: unknown }, lang?: Language) {
  const m = t(lang);
  for (const [key, [min, max]] of Object.entries(SETTINGS_BOUNDS) as Array<["maxRepairRounds" | "deadlineSeconds", readonly [number, number]]>) {
    if (!Number.isInteger(profile[key]) || profile[key] < min || profile[key] > max) {
      throw new Error(m.profile.settingRange(key, min, max));
    }
  }
  if (profile.locale !== undefined && !isLocaleSetting(profile.locale)) {
    throw new Error(m.profile.invalidLocale(profile.locale));
  }
}

/** Load and validate the orchestrator profile without side effects on runtime locale. */
export async function loadProfile(ctx: ExtensionContext, overrides: Partial<Record<Role, string>> = {}): Promise<Profile> {
  let data: Partial<Profile> = {};
  try {
    const raw = await readStoredProfile(location());
    if (!isSupportedProfileObject(raw)) throw new Error(t().profile.unknownVersion);
    data = raw as Partial<Profile>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(t().profile.readFailed((e as Error).message));
  }
  const lang = resolveLanguage(isLocaleSetting(data.locale) ? data.locale : defaults.locale);
  function resolve(role: Role) {
    const saved = data[role];
    const name = overrides[role] || (saved && modelName(saved));
    if (!name) throw new Error(t(lang).profile.missingProfile);
    return choice(ctx, name, role, overrides[role] ? undefined : saved?.thinkingLevel, lang);
  }
  const profile: Profile = { ...defaults, ...data, planner: resolve("planner"), executor: resolve("executor") };
  validateSettings(profile, lang);
  return profile;
}

async function updateStoredProfile(patch: Record<string, unknown>, lang?: Language): Promise<StoredSettings> {
  const dir = getAgentDir();
  const path = location();
  let settings: Record<string, unknown> = { ...defaults };
  try {
    const previous = await readStoredProfile(path);
    if (!isSupportedProfileObject(previous)) {
      throw new Error(t(lang).profile.unknownVersion);
    }
    settings = { ...defaults, ...previous };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const next = { ...settings, ...patch, version: 1 as const } as StoredSettings & Record<string, unknown>;
  const validationLang = lang ?? resolveLanguage(isLocaleSetting(next.locale) ? next.locale : undefined);
  validateSettings(next, validationLang);

  await mkdir(dir, { recursive: true });
  const tmp = path + "." + randomUUID();
  try {
    await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
  return {
    version: 1,
    maxRepairRounds: next.maxRepairRounds,
    deadlineSeconds: next.deadlineSeconds,
    locale: next.locale,
  };
}

export async function saveProfile(roles: Roles, patch?: SettingsPatch, lang?: Language): Promise<StoredSettings> {
  return updateStoredProfile({ ...roles, ...(patch ?? {}) }, lang);
}

export async function saveSettings(patch: SettingsPatch, lang?: Language): Promise<StoredSettings> {
  return updateStoredProfile(patch, lang);
}
