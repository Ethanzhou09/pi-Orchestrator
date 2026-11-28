import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isLocaleSetting, setLocaleSetting, t, type LocaleSetting } from "./i18n.ts";

export const ENTRY = "orchestrator";
export const DISPATCH = "dispatch";
export const LEGACY_MODEL = "default";
export const LEGACY_PROVIDER = "pi-orchestrator-local";
export type Role = "planner" | "executor";
type Choice = { provider: string; id: string; thinkingLevel: ModelThinkingLevel };
export type Roles = Record<Role, Choice>;
export type Profile = Roles & { version: 1; maxRepairRounds: number; deadlineSeconds: number; locale: LocaleSetting };
export type SettingsPatch = Partial<Pick<Profile, "maxRepairRounds" | "deadlineSeconds" | "locale">>;
export type Member = { model: Model<Api>; level: ModelThinkingLevel };
export const defaults = { version: 1 as const, maxRepairRounds: 1, deadlineSeconds: 600, locale: "en" as LocaleSetting };
const location = () => join(getAgentDir(), "orchestrator.json");
export const modelName = (m: {provider: string; id: string}) => m.provider + "/" + m.id;

export function candidates(ctx: ExtensionContext) {
  const models = ctx.scopedModels.length ? ctx.scopedModels.map(item => item.model) : ctx.modelRegistry.getAvailable();
  return models.filter(m => m.api !== "pi-virtual" && m.provider !== ENTRY && m.provider !== LEGACY_PROVIDER);
}

export function choice(ctx: ExtensionContext, id: string, role: Role, level?: ModelThinkingLevel): Choice {
  const m = t();
  const model = candidates(ctx).find(item => modelName(item) === id);
  if (!model) throw new Error(m.profile.unavailableModel(role, id));
  const scoped = ctx.scopedModels.find(s => modelName(s.model) === id)?.thinkingLevel;
  const selected = scoped ?? level ?? clampThinkingLevel(model, role === "planner" ? "high" : "low");
  if (!getSupportedThinkingLevels(model).includes(selected)) throw new Error(m.profile.unsupportedThinking(id, selected));
  return { provider: model.provider, id: model.id, thinkingLevel: selected };
}

async function readStoredProfile(path: string) {
  const data = JSON.parse(await readFile(path, "utf8"));
  if (data?.version === 1) delete data.maxModelCalls;
  return data;
}

export async function loadStoredLocale(): Promise<LocaleSetting> {
  try {
    const data = await readStoredProfile(location());
    if (data?.version === 1 && isLocaleSetting(data.locale)) {
      setLocaleSetting(data.locale);
      return data.locale;
    }
  } catch {
    // Ignore missing or unreadable profile before explicit load.
  }
  setLocaleSetting("en");
  return "en";
}

function validateSettings(profile: { maxRepairRounds: number; deadlineSeconds: number; locale?: unknown }) {
  const m = t();
  for (const [key, min, max] of [["maxRepairRounds", 0, 5], ["deadlineSeconds", 1, 3600]] as const) {
    if (!Number.isInteger(profile[key]) || profile[key] < min || profile[key] > max) {
      throw new Error(m.profile.settingRange(key, min, max));
    }
  }
  if (profile.locale !== undefined && !isLocaleSetting(profile.locale)) {
    throw new Error(m.profile.invalidLocale(profile.locale));
  }
}

export async function loadProfile(ctx: ExtensionContext, overrides: Partial<Record<Role, string>> = {}): Promise<Profile> {
  let data: Partial<Profile> = {};
  try {
    data = await readStoredProfile(location());
    if (!data || data.version !== 1) throw new Error(t().profile.unknownVersion);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(t().profile.readFailed((e as Error).message));
  }
  const nextLocale: LocaleSetting = isLocaleSetting(data.locale) ? data.locale : defaults.locale;
  if (data.locale === undefined || isLocaleSetting(data.locale)) setLocaleSetting(nextLocale);
  function resolve(role: Role) {
    const saved = data[role];
    const name = overrides[role] || (saved && modelName(saved));
    if (!name) throw new Error(t().profile.missingProfile);
    return choice(ctx, name, role, overrides[role] ? undefined : saved?.thinkingLevel);
  }
  const profile = { ...defaults, ...data, planner: resolve("planner"), executor: resolve("executor") };
  validateSettings(profile);
  setLocaleSetting(profile.locale);
  return profile;
}

async function updateStoredProfile(patch: Record<string, unknown>) {
  const dir = getAgentDir();
  await mkdir(dir, {recursive: true});
  const path = location();
  const tmp = path + "." + randomUUID();
  let settings: Record<string, unknown> = {...defaults};
  try {
    const previous = await readStoredProfile(path);
    if (previous?.version === 1) settings = { ...defaults, ...previous };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const next = { ...settings, ...patch, version: 1 as const };
  try {
    await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", {mode: 0o600});
    await rename(tmp, path);
  } finally {
    await rm(tmp, {force: true});
  }
}

export async function saveProfile(roles: Roles, patch?: SettingsPatch) {
  if (patch) validateSettings({ ...defaults, ...patch });
  if (patch?.locale) setLocaleSetting(patch.locale);
  await updateStoredProfile({ ...roles, ...(patch ?? {}) });
}

export async function saveSettings(patch: SettingsPatch) {
  const next = { ...defaults, ...patch };
  try {
    const previous = await readStoredProfile(location());
    if (previous?.version === 1) Object.assign(next, previous, patch);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  validateSettings(next);
  if (patch.locale) setLocaleSetting(patch.locale);
  await updateStoredProfile(patch);
}
