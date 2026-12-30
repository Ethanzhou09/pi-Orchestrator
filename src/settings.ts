import { isLocaleSetting, parseLocaleInput, t, type Language, type LocaleSetting } from "./i18n.ts";

export const executionModes = ["auto", "ask", "plan", "reviewed"] as const;
export type ExecutionMode = typeof executionModes[number];
export type StoredSettings = {
  version: 1; maxRepairRounds: number; deadlineSeconds: number; locale: LocaleSetting; executionMode: ExecutionMode;
  streamFinal: boolean;
  maxWorkers: number;
};
export type SettingsPatch = Partial<Omit<StoredSettings, "version">>;
export const SETTINGS_BOUNDS = { maxRepairRounds: [0, 5], deadlineSeconds: [0, 3600], maxWorkers: [1, 32] } as const;
/** `deadlineSeconds: 0` means no task-level timeout; any positive value keeps the timer. */
export const UNLIMITED_DEADLINE = 0;
export const defaults: StoredSettings = {
  version: 1, maxRepairRounds: 3, maxWorkers: 4, deadlineSeconds: UNLIMITED_DEADLINE, locale: "en", executionMode: "auto", streamFinal: true,
};

export function parseExecutionMode(value: unknown, lang?: Language): ExecutionMode {
  const mode = executionModes.find(item => item === value);
  if (!mode) throw new Error(t(lang).ext.invalidMode);
  return mode;
}

export function parseStreamMode(value: unknown, lang?: Language): boolean {
  if (value === "on" || value === "off") return value === "on";
  throw new Error(t(lang).ext.invalidStream);
}

export function validateSettings(profile: {
  maxRepairRounds: number; maxWorkers?: number; deadlineSeconds: number; locale?: unknown; executionMode?: unknown; streamFinal?: unknown;
}, lang?: Language) {
  const m = t(lang);
  for (const [key, [min, max]] of Object.entries(SETTINGS_BOUNDS) as Array<[keyof typeof SETTINGS_BOUNDS, readonly [number, number]]>) {
    const value = key === "maxWorkers" && profile[key] === undefined ? defaults.maxWorkers : profile[key];
    if (value === undefined || !Number.isInteger(value) || value < min || value > max) {
      throw new Error(key === "deadlineSeconds" ? m.profile.deadlineRange(min, max) : m.profile.settingRange(key, min, max));
    }
  }
  if (profile.locale !== undefined && !isLocaleSetting(profile.locale)) {
    throw new Error(m.profile.invalidLocale(profile.locale));
  }
  if (profile.streamFinal !== undefined && typeof profile.streamFinal !== "boolean") throw new Error(m.ext.invalidStream);
  if (profile.executionMode !== undefined) parseExecutionMode(profile.executionMode, lang);
}

/**
 * Parse an interactive numeric answer (timeout, repair rounds).
 * Blank or whitespace-only input returns `undefined` so callers keep the current
 * value; coercing `""` to `0` would silently disable the task deadline.
 */
export function parseInteractiveNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  return Number.isInteger(num) ? num : undefined;
}

export function parseConfigArgs(tokens: string[]): SettingsPatch | undefined {
  if (!tokens.length) return undefined;
  const m = t();
  const patch: SettingsPatch = {};
  for (let i = 0; i < tokens.length; i += 2) {
    const key = tokens[i];
    const raw = tokens[i + 1];
    if (raw === undefined) throw new Error(m.ext.configUsage);
    if (key === "stream") {
      patch.streamFinal = parseStreamMode(raw);
      continue;
    }
    if (key === "mode") {
      patch.executionMode = parseExecutionMode(raw);
      continue;
    }
    if (key === "lang" || key === "locale") {
      const parsed = parseLocaleInput(raw);
      if (!parsed) throw new Error(m.ext.configLangError(raw));
      patch.locale = parsed;
      continue;
    }
    const num = Number(raw);
    if (!Number.isInteger(num)) throw new Error(m.ext.configIntError(key, raw));
    if (key === "repair") patch.maxRepairRounds = num;
    else if (key === "workers") patch.maxWorkers = num;
    else if (key === "timeout") patch.deadlineSeconds = num;
    else throw new Error(m.ext.configUnknownKey(key));
  }
  return patch;
}
