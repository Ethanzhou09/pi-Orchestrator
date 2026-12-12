import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatCost, formatTokens } from "./format.ts";
import { t, type Language } from "./i18n.ts";
import type { Role, Roles } from "./profile.ts";
import { fitMiddle, plain } from "./terminal-text.ts";

export type ModelEntry = {
  id: string;
  model: Model<Api>;
  searchText: string;
  levels: ModelThinkingLevel[];
};

export type PickerColumn = {
  filter: string;
  items: readonly ModelEntry[];
  index: number;
  selected: ModelEntry;
  spec: Roles[Role];
};

export type PickerLayout = {
  listStartY: number;
  visibleRows: number;
  dividerX?: number;
  roleStartY?: number;
};

export function visibleRange(column: PickerColumn, rows: number) {
  const { index, items } = column;
  const start = Math.max(0, Math.min(index - Math.floor(rows / 2), items.length - rows));
  return { start, end: Math.min(items.length, start + rows) };
}

function capabilities(model: Model<Api>, labels: ReturnType<typeof t>["picker"], width: number): string {
  const parts = [formatTokens(model.contextWindow) + " " + labels.ctxUnit, formatTokens(model.maxTokens) + " " + labels.outUnit];
  if (model.input.includes("image")) parts.push(labels.imageTag);
  const input = formatCost(model.cost.input);
  const output = formatCost(model.cost.output);
  if (input || output) {
    const price = (input || "$0") + "/" + (output || "$0") + " /1M";
    if (visibleWidth([...parts, price].join(" · ")) <= width) parts.push(price);
  }
  return parts.join(" · ");
}

export function renderPicker(
  width: number,
  height: number,
  theme: Theme,
  lang: Language,
  active: Role,
  columns: Record<Role, PickerColumn>,
  confirmBlocked: boolean,
): { lines: string[]; layout: PickerLayout } {
  const m = t(lang).picker;
  const narrow = width < 62;
  const short = height < 16;
  const roles = ["planner", "executor"] as const;
  const { planner, executor } = columns;
  const hasEmptyFilter = !planner.items.length || !executor.items.length;
  const shared = Math.min(planner.selected.model.contextWindow, executor.selected.model.contextWindow);
  const lines: string[] = [];
  const footer: string[] = [];
  const layout: PickerLayout = { listStartY: 0, visibleRows: 1 };
  const fit = (text: string, size = width) => truncateToWidth(text, Math.max(0, size), "…");
  const dim = (text: string) => theme.fg("dim", text);
  const pair = (left: string, right: string, size: number) =>
    truncateToWidth(left, size, "", true) + theme.fg("borderMuted", "  │  ") + right;
  const leftWidth = Math.floor((width - 5) / 2);
  const rightWidth = width - 5 - leftWidth;

  if (height >= 10) {
    const title = theme.fg("accent", theme.bold("Pi Orchestrator")) + (narrow ? "" : theme.fg("muted", " · " + m.subtitle));
    const badge = shared ? theme.fg(shared <= 32768 ? "warning" : "accent", m.sharedWindow(formatTokens(shared))) : "";
    lines.push(fit(title + " ".repeat(Math.max(1, width - visibleWidth(title) - visibleWidth(badge))) + badge));
  }

  const selectedName = (role: Role, budget: number) => {
    const { selected, spec, items } = columns[role];
    if (!items.length) return theme.fg("warning", fit(m.noMatches, budget));
    const level = " (" + spec.thinkingLevel + ")";
    const suffix = budget >= visibleWidth(level) + 8 ? level : "";
    return theme.fg("accent", fitMiddle(selected.id, Math.max(1, budget - visibleWidth(suffix)))) + dim(suffix);
  };
  if (narrow) {
    // In a split terminal, the two summary rows double as clickable role tabs.
    layout.roleStartY = lines.length;
    for (const role of roles) {
      const label = width >= 38
        ? (role === "planner" ? m.plannerRole : m.executorRole)
        : (role === "planner" ? t(lang).workflow.stagePlan : t(lang).workflow.stageExecute);
      const prefix = role === active ? theme.fg("accent", theme.bold("▸ " + label)) : theme.fg("muted", "  " + label);
      lines.push(fit(prefix + "  " + selectedName(role, width - visibleWidth(prefix) - 2)));
    }
    if (!short) lines.push(theme.fg("borderMuted", "─".repeat(width)));
    const focused = columns[active];
    const id = plain(focused.selected.id);
    const badge = width >= 28 ? visibleWidth(formatTokens(focused.selected.model.contextWindow)) + 1 : 0;
    if (focused.items.length && height >= 19 && visibleWidth(id) > width - 2 - badge) {
      const wrapped = wrapTextWithAnsi(id, width - 2);
      if (wrapped.length <= 2) footer.push(...wrapped.map(line => theme.fg("muted", "  " + line)));
    }
  } else {
    const heading = (role: Role, title: string, tag: string) => {
      const label = role === active ? theme.fg("accent", theme.bold("▸ " + title)) : theme.fg("muted", "  " + title);
      return visibleWidth(label) + visibleWidth(tag) + 3 <= leftWidth ? label + dim(" · " + tag) : label;
    };
    layout.dividerX = leftWidth + 2;
    lines.push(pair(heading("planner", "Orchestrator Model", m.plannerRole), heading("executor", "Executor Model", m.executorRole), leftWidth));
    if (!short) lines.push(theme.fg("borderMuted", "─".repeat(leftWidth) + "──┼──" + "─".repeat(rightWidth)));
    const space = width - visibleWidth(m.pairLabel) - 5;
    const half = Math.floor(space / 2);
    const longPair = roles.some(role => visibleWidth(columns[role].selected.id + " (" + columns[role].spec.thinkingLevel + ")") > half);
    if (longPair && height >= 18) {
      const labelWidth = Math.max(visibleWidth(m.plannerRole), visibleWidth(m.executorRole)) + 2;
      for (const role of roles) {
        const label = truncateToWidth(role === "planner" ? m.plannerRole : m.executorRole, labelWidth, "", true);
        footer.push(theme.fg("muted", label) + selectedName(role, width - labelWidth));
      }
    } else {
      footer.push(theme.fg("muted", m.pairLabel) + selectedName("planner", half) + dim("  ⟶  ") + selectedName("executor", space - half));
    }
  }

  if (confirmBlocked && hasEmptyFilter) footer.push(theme.fg("warning", fit("! " + m.clearFilterToSave)));
  const actions = [hasEmptyFilter ? "" : m.hintSave, columns[active].filter ? m.hintClearFilter : m.hintCancel].filter(Boolean);
  const hints = [
    m.hintCols, m.hintNav, narrow || short ? "" : m.hintFilter,
    columns[active].selected.levels.length > 1 ? m.hintTab : "",
    m.hintSwap, m.hintLang,
  ].filter(Boolean);
  if (narrow || short) {
    if (!short) {
      const nav = wrapTextWithAnsi(hints.join(" · "), width);
      footer.push(...nav.slice(0, 2).map(dim));
    }
    const buttons = actions.join(" · ");
    const keys = short && visibleWidth(buttons) + 7 <= width ? "← →  · " : "";
    footer.push(dim(fit(keys + buttons)));
  } else {
    footer.push(...wrapTextWithAnsi(dim([...hints, ...actions].join(" · ")), width));
  }

  const showSpecs = height >= 13;
  const fixedRows = lines.length + footer.length + (showSpecs ? 3 : 2);
  const itemCount = narrow ? columns[active].items.length : Math.max(planner.items.length, executor.items.length);
  const rows = Math.max(1, Math.min(8, height - fixedRows - 2, itemCount));
  layout.listStartY = lines.length + 1;
  layout.visibleRows = rows;

  function renderColumn(role: Role, size: number) {
    const col = columns[role];
    const focused = role === active;
    const { spec, items, filter, index, selected } = col;
    const out: string[] = [];
    const count = items.length > rows ? ` ${index + 1}/${items.length}` : "";
    const qWidth = Math.max(1, size - visibleWidth(count));
    let label: string;
    if (filter) {
      const cursor = focused ? theme.fg("accent", "▏") : "";
      const prefix = qWidth > 16 ? "  " + m.filterLabel : "  ";
      const room = Math.max(1, qWidth - visibleWidth(prefix) - visibleWidth(cursor));
      const query = visibleWidth(filter) > room ? "…" + sliceByColumn(filter, visibleWidth(filter) - room + 1, room - 1, true) : filter;
      label = theme.fg("muted", prefix) + query + cursor;
    } else {
      label = dim("  " + (focused ? m.typeToFilter(items.length) : m.modelCount(items.length)));
    }
    out.push(fit(truncateToWidth(label, qWidth, "…", Boolean(count)) + dim(count), size));
    const { start, end } = visibleRange(col, rows);
    if (!items.length) out.push(fit(theme.fg("warning", "  " + m.noMatches), size));
    for (let i = start; i < end; i++) {
      const item = items[i];
      const badge = size >= 28 ? " " + formatTokens(item.model.contextWindow) : "";
      const id = fitMiddle(item.id, Math.max(1, size - 2 - visibleWidth(badge)));
      const name = i !== index ? "  " + id
        : focused ? theme.fg("accent", theme.bold("→ " + id)) : theme.fg("muted", "• " + id);
      out.push(fit(name + dim(badge), size));
    }
    while (out.length < rows + 1) out.push("");
    const text = m.thinkingPrefix + spec.thinkingLevel;
    const level = spec.thinkingLevel === "off" ? theme.fg("muted", text) : theme.getThinkingBorderColor(spec.thinkingLevel)(text);
    const tab = focused && selected.levels.length > 1 ? dim(" [Tab]") : "";
    out.push(items.length ? fit("  " + level + tab, size) : "");
    if (showSpecs) out.push(items.length ? fit(dim("  " + capabilities(selected.model, m, size - 2)), size) : "");
    return out;
  }

  if (narrow) lines.push(...renderColumn(active, width));
  else {
    const left = renderColumn("planner", leftWidth);
    const right = renderColumn("executor", rightWidth);
    for (let i = 0; i < left.length; i++) lines.push(pair(left[i], right[i], leftWidth));
  }
  if (!short && lines.length + footer.length < height - 2) lines.push("");
  lines.push(...footer);
  return { lines, layout };
}
