import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { resolveLanguage, t, type LocaleSetting } from "./i18n.ts";
import { executionModes, type ExecutionMode, type SettingsPatch, type StoredSettings } from "./settings.ts";
import { highlightRow, rule, styleBold, type TuiTheme } from "./tui-chrome.ts";

export type ConfigOverrides = { mode?: string; stream?: string; lang?: string };
type ConfigKey = "mode" | "stream" | "lang" | "repair" | "timeout";

const keysOrder: readonly ConfigKey[] = ["mode", "stream", "lang", "repair", "timeout"];
const locales: readonly LocaleSetting[] = ["auto", "zh", "en"];
const timeoutPresets = [0, 30, 60, 120, 300, 600, 1800, 3600] as const;

type ConfigDraft = {
  executionMode: ExecutionMode;
  streamFinal: boolean;
  locale: LocaleSetting;
  maxRepairRounds: number;
  deadlineSeconds: number;
};

export type ConfigState = {
  active: number;
  draft: ConfigDraft;
  editing: Partial<Record<"repair" | "timeout", string>>;
  error?: string;
};

function stepOption<T>(items: readonly T[], current: T, delta: number): T {
  const index = items.indexOf(current);
  const start = index >= 0 ? index : 0;
  return items[(start + delta + items.length) % items.length];
}

function stepTimeoutPreset(current: number, delta: number): number {
  const exact = timeoutPresets.indexOf(current as typeof timeoutPresets[number]);
  if (exact >= 0) return timeoutPresets[(exact + delta + timeoutPresets.length) % timeoutPresets.length];
  if (delta > 0) return timeoutPresets.find(v => v > current) ?? timeoutPresets[0];
  for (let i = timeoutPresets.length - 1; i >= 0; i--) {
    if (timeoutPresets[i] < current) return timeoutPresets[i];
  }
  return timeoutPresets.at(-1)!;
}

function buildPatch(current: StoredSettings, draft: ConfigDraft): SettingsPatch {
  const patch: SettingsPatch = {};
  if (draft.executionMode !== current.executionMode) patch.executionMode = draft.executionMode;
  if (draft.streamFinal !== current.streamFinal) patch.streamFinal = draft.streamFinal;
  if (draft.locale !== current.locale) patch.locale = draft.locale;
  if (draft.maxRepairRounds !== current.maxRepairRounds) patch.maxRepairRounds = draft.maxRepairRounds;
  if (draft.deadlineSeconds !== current.deadlineSeconds) patch.deadlineSeconds = draft.deadlineSeconds;
  return patch;
}

function parseDraftNumber(key: "repair" | "timeout", raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const num = Number(trimmed);
  if (key === "repair") return num >= 0 && num <= 5 ? num : undefined;
  return num >= 0 && num <= 3600 ? num : undefined;
}

function formatValue(key: ConfigKey, state: ConfigState, m: ReturnType<typeof t>): string {
  const { draft, editing } = state;
  if (key === "mode") return `${draft.executionMode} · ${m.mode.names[draft.executionMode]}`;
  if (key === "stream") return draft.streamFinal ? m.ext.streamOn.split(" · ")[0] : m.ext.streamOff.split(" · ")[0];
  if (key === "lang") return `${draft.locale} · ${m.configView.langNames[draft.locale]}`;
  if (key === "repair") return editing.repair !== undefined ? editing.repair + "▏" : m.configView.rounds(draft.maxRepairRounds);
  if (editing.timeout !== undefined) return editing.timeout + "▏";
  return draft.deadlineSeconds === 0 ? m.configView.unlimited : m.configView.seconds(draft.deadlineSeconds);
}

function describeActive(key: ConfigKey, state: ConfigState, m: ReturnType<typeof t>): string {
  const { draft, editing } = state;
  if (key === "mode") return m.mode.descriptions[draft.executionMode];
  if (key === "stream") return draft.streamFinal ? m.configView.descriptions.streamOn : m.configView.descriptions.streamOff;
  if (key === "lang") return m.configView.descriptions.lang;
  const base = key === "repair" ? m.configView.descriptions.repair : m.configView.descriptions.timeout;
  return editing[key] !== undefined ? m.configView.editing : base;
}

export function renderConfigPanel(
  width: number,
  height: number,
  theme: TuiTheme,
  current: StoredSettings,
  state: ConfigState,
  overrides: ConfigOverrides = {},
): { lines: string[]; rowStartY: number } {
  const lang = resolveLanguage(state.draft.locale);
  const m = t(lang);
  const cv = m.configView;
  const framed = height >= 14;
  const lines: string[] = [];
  const hasChanges = Object.keys(buildPatch(current, state.draft)).length > 0;
  const fit = (text: string) => truncateToWidth(text, Math.max(0, width), "…");

  if (framed) lines.push(rule(theme, width, "border"));
  const title = theme.fg("accent", styleBold(theme, cv.title));
  const badge = hasChanges ? theme.fg("warning", "● " + cv.unsaved) : "";
  const gap = badge ? Math.max(1, width - visibleWidth(title) - visibleWidth(badge)) : 0;
  lines.push(fit(title + (badge ? " ".repeat(gap) + badge : "")));

  const overrideNotes = [
    overrides.mode ? `--orchestrator-mode ${overrides.mode}` : "",
    overrides.stream ? `--orchestrator-stream ${overrides.stream}` : "",
    overrides.lang ? `PI_ORCHESTRATOR_LANG=${overrides.lang}` : "",
  ].filter(Boolean);
  if (overrideNotes.length && height >= 16) {
    lines.push(fit(theme.fg("warning", "! " + overrideNotes.join(" · "))));
  }
  lines.push(rule(theme, width));

  const rowStartY = lines.length;
  const labelCol = width >= 54 ? Math.max(...keysOrder.map(k => visibleWidth(cv.labels[k]))) + 4 : 0;
  for (let i = 0; i < keysOrder.length; i++) {
    const key = keysOrder[i];
    const active = i === state.active;
    const prefix = active ? "▸ " : "  ";
    const rawLabel = cv.labels[key];
    const value = formatValue(key, state, m);
    const modified = (
      (key === "mode" && state.draft.executionMode !== current.executionMode) ||
      (key === "stream" && state.draft.streamFinal !== current.streamFinal) ||
      (key === "lang" && state.draft.locale !== current.locale) ||
      (key === "repair" && state.draft.maxRepairRounds !== current.maxRepairRounds) ||
      (key === "timeout" && state.draft.deadlineSeconds !== current.deadlineSeconds)
    );
    const marker = modified ? " ●" : "";
    if (labelCol > 0) {
      const labelPad = " ".repeat(Math.max(1, labelCol - visibleWidth(prefix + rawLabel)));
      const arrows = active ? "‹ " : "  ";
      const tailArrows = active ? " ›" : "  ";
      const valText = arrows + value + tailArrows;
      const valColor = active ? "accent" : modified ? "warning" : "text";
      const content =
        theme.fg(active ? "accent" : "muted", active ? styleBold(theme, prefix + rawLabel) : prefix + rawLabel) +
        labelPad +
        theme.fg(valColor, valText) +
        (marker ? theme.fg("warning", marker) : "");
      lines.push(active ? highlightRow(theme, content, width) : fit(content));
    } else {
      const content = theme.fg(active ? "accent" : "muted", prefix + rawLabel + ": ") +
        theme.fg(active ? "accent" : modified ? "warning" : "text", value) +
        (marker ? theme.fg("warning", marker) : "");
      lines.push(active ? highlightRow(theme, content, width) : fit(content));
    }
  }

  lines.push(rule(theme, width));
  const descRows = height >= 16 ? 2 : 1;
  const infoLines = state.error
    ? [fit(theme.fg("error", "× " + state.error))]
    : wrapTextWithAnsi(theme.fg("muted", describeActive(keysOrder[state.active], state, m)), Math.max(8, width))
        .slice(0, descRows)
        .map(fit);
  while (infoLines.length < descRows) infoLines.push("");
  lines.push(...infoLines);
  const hint = visibleWidth(cv.keys) <= width ? cv.keys : "↑↓  ←→  Enter  Esc";
  lines.push(fit(theme.fg("dim", hint)));
  if (framed) lines.push(rule(theme, width, "border"));
  return { lines: lines.slice(0, Math.max(1, height)), rowStartY };
}

export function openConfigPanel(
  ctx: ExtensionContext,
  current: StoredSettings,
  overrides: ConfigOverrides = {},
): Promise<SettingsPatch | undefined> {
  return ctx.ui.custom<SettingsPatch | undefined>((tui, theme, keys, done) => {
    const state: ConfigState = {
      active: 0,
      draft: {
        executionMode: current.executionMode,
        streamFinal: current.streamFinal,
        locale: current.locale,
        maxRepairRounds: current.maxRepairRounds,
        deadlineSeconds: current.deadlineSeconds,
      },
      editing: {},
    };
    let lastRowStartY = 0;

    function commitEditing(key: "repair" | "timeout"): boolean {
      const raw = state.editing[key];
      if (raw === undefined) return true;
      if (!raw.trim()) {
        delete state.editing[key];
        return true;
      }
      const parsed = parseDraftNumber(key, raw);
      if (parsed === undefined) {
        const m = t(resolveLanguage(state.draft.locale)).configView;
        state.error = key === "repair" ? m.invalidRepair : m.invalidTimeout;
        return false;
      }
      if (key === "repair") state.draft.maxRepairRounds = parsed;
      else state.draft.deadlineSeconds = parsed;
      delete state.editing[key];
      state.error = undefined;
      return true;
    }

    function changeActive(delta: 1 | -1) {
      const key = keysOrder[state.active];
      state.error = undefined;
      if (key === "mode") state.draft.executionMode = stepOption(executionModes, state.draft.executionMode, delta);
      else if (key === "stream") state.draft.streamFinal = !state.draft.streamFinal;
      else if (key === "lang") state.draft.locale = stepOption(locales, state.draft.locale, delta);
      else if (key === "repair") {
        commitEditing("repair");
        state.draft.maxRepairRounds = Math.max(0, Math.min(5, state.draft.maxRepairRounds + delta));
      } else {
        commitEditing("timeout");
        state.draft.deadlineSeconds = stepTimeoutPreset(state.draft.deadlineSeconds, delta);
      }
    }

    function moveActive(next: number) {
      const key = keysOrder[state.active];
      if (key === "repair" || key === "timeout") commitEditing(key);
      state.active = (next + keysOrder.length) % keysOrder.length;
    }

    function save() {
      if (!commitEditing("repair") || !commitEditing("timeout")) {
        tui.requestRender();
        return;
      }
      const patch = buildPatch(current, state.draft);
      done(Object.keys(patch).length ? patch : undefined);
    }

    return {
      capturesViewportInput: true,
      invalidate() {},
      render(width) {
        const rendered = renderConfigPanel(width, tui.terminal.rows, theme, current, state, overrides);
        lastRowStartY = rendered.rowStartY;
        return rendered.lines;
      },
      handleInput(data) {
        const key = keysOrder[state.active];
        if (keys.matches(data, "tui.select.cancel")) {
          if ((key === "repair" || key === "timeout") && state.editing[key] !== undefined) {
            delete state.editing[key];
            state.error = undefined;
            tui.requestRender();
            return;
          }
          return done(undefined);
        }
        if (keys.matches(data, "tui.select.confirm") || matchesKey(data, "ctrl+s")) return save();
        if (keys.matches(data, "tui.select.up") || (data === "k" && !state.editing[key as "repair" | "timeout"])) moveActive(state.active - 1);
        else if (keys.matches(data, "tui.select.down") || (data === "j" && !state.editing[key as "repair" | "timeout"])) moveActive(state.active + 1);
        else if (matchesKey(data, "left")) changeActive(-1);
        else if (matchesKey(data, "right") || data === " ") changeActive(1);
        else if ((key === "repair" || key === "timeout") && /^[0-9]$/.test(data)) {
          const prev = state.editing[key] ?? "";
          if (prev.length < 4) state.editing[key] = prev + data;
          state.error = undefined;
        } else if ((key === "repair" || key === "timeout") && (matchesKey(data, "backspace") || data === "\x7f" || data === "\x08")) {
          const prev = state.editing[key];
          if (prev !== undefined) {
            if (prev.length <= 1) delete state.editing[key];
            else state.editing[key] = prev.slice(0, -1);
            state.error = undefined;
          }
        } else return;
        tui.requestRender();
      },
      handleMouse(event: TuiMouseEvent) {
        if (event.type === "wheel" && event.wheelDelta) {
          moveActive(state.active + (event.wheelDelta < 0 ? -1 : 1));
          return { handled: true, render: true };
        }
        if (event.button === "left" && (event.type === "click" || event.type === "press")) {
          const idx = event.y - lastRowStartY;
          if (idx >= 0 && idx < keysOrder.length) {
            if (idx === state.active) changeActive(1);
            else moveActive(idx);
            return { handled: true, render: true };
          }
        }
        return undefined;
      },
    };
  }, { blocked: { kind: "question", message: t().configView.title } });
}
