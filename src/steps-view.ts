import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { StepStatus, TaskStep } from "./contracts.ts";
import { t } from "./i18n.ts";
import { plain } from "./terminal-text.ts";
import { formatLiveElapsed, renderCard, styleBold, type TuiTheme } from "./tui-chrome.ts";
import type { Activity } from "./workflow-state.ts";

function stepGlyph(status: StepStatus): { icon: string; color: "success" | "accent" | "dim" | "error" | "muted"; bold?: boolean } {
  if (status === "done") return { icon: "✓", color: "success" };
  if (status === "in_progress") return { icon: "◐", color: "accent", bold: true };
  if (status === "failed") return { icon: "×", color: "error" };
  if (status === "skipped") return { icon: "–", color: "dim" };
  return { icon: "○", color: "dim" };
}

function countFinished(steps: readonly TaskStep[]): number {
  return steps.filter(s => s.status === "done" || s.status === "skipped").length;
}

function formatStepRow(step: TaskStep, theme: TuiTheme, maxWidth: number): string {
  const { icon, color, bold } = stepGlyph(step.status);
  const title = plain(step.title);
  const textColor = step.status === "in_progress" ? "text" : step.status === "failed" ? "error" : step.status === "done" ? "muted" : "dim";
  const label = bold ? styleBold(theme, title) : title;
  return truncateToWidth(theme.fg(color, icon + " ") + theme.fg(textColor, label), Math.max(1, maxWidth), "…");
}

function pickVisibleSteps(steps: readonly TaskStep[], limit: number): { items: readonly TaskStep[]; omitted: number } {
  if (steps.length <= limit) return { items: steps, omitted: 0 };
  const activeIdx = steps.findIndex(s => s.status === "in_progress" || s.status === "failed");
  if (activeIdx < 0) return { items: steps.slice(-limit), omitted: steps.length - limit };
  const start = Math.max(0, Math.min(activeIdx - 1, steps.length - limit));
  return { items: steps.slice(start, start + limit), omitted: steps.length - limit };
}

export function renderStepsWidget(
  width: number,
  theme: TuiTheme,
  activity: Pick<Activity, "steps" | "focus" | "startedAt">,
  m = t(),
): string[] {
  const steps = activity.steps;
  if (!steps?.length) return [];
  const done = countFinished(steps);
  const total = steps.length;
  const elapsed = formatLiveElapsed(Math.max(0, Date.now() - activity.startedAt));
  const counterIcon = done === total ? theme.fg("success", "✓ ") : theme.fg("accent", "◐ ");
  const headerBase = theme.fg("muted", m.steps.worked(elapsed)) + theme.fg("dim", " · ") + counterIcon +
    theme.fg(done === total ? "success" : "text", m.steps.counter(done, total));
  const focus = activity.focus ? theme.fg("dim", " · ") + theme.fg("muted", plain(activity.focus)) : "";
  const header = truncateToWidth(
    focus && visibleWidth(headerBase) + 12 < width ? headerBase + focus : headerBase,
    Math.max(1, width),
    "…",
  );
  const innerBudget = width >= 20 ? width - 4 : width;
  const { items, omitted } = pickVisibleSteps(steps, 6);
  const rows = items.map(step => formatStepRow(step, theme, innerBudget));
  if (omitted > 0) rows.push(theme.fg("dim", m.steps.more(omitted)));
  return [header, ...renderCard(rows, width, theme, { borderColor: "borderMuted" })];
}

export function renderStepSummaryLines(
  width: number,
  theme: TuiTheme,
  steps: readonly TaskStep[],
  durationMs: number | undefined,
  m = t(),
): string[] {
  if (!steps.length) return [];
  const done = countFinished(steps);
  const total = steps.length;
  const allDone = done === total;
  const worked = durationMs !== undefined ? theme.fg("muted", m.steps.worked(formatLiveElapsed(durationMs))) + theme.fg("dim", " · ") : "";
  const badge = theme.fg(allDone ? "success" : "warning", (allDone ? "✓ " : "! ") + m.steps.counter(done, total));
  const header = truncateToWidth(worked + badge, Math.max(1, width), "…");
  const innerBudget = width >= 20 ? width - 4 : width;
  const { items, omitted } = pickVisibleSteps(steps, 8);
  const rows = items.map(step => formatStepRow(step, theme, innerBudget));
  if (omitted > 0) rows.push(theme.fg("dim", m.steps.more(omitted)));
  return [header, ...renderCard(rows, width, theme, { borderColor: "borderMuted" })];
}
