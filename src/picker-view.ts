import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatCost, formatTokens } from "./format.ts";
import { t, type Language } from "./i18n.ts";
import type { Role, Roles } from "./profile.ts";
import { fitMiddle, plain } from "./terminal-text.ts";
import { highlightQuery, highlightRow, rule, scrollbarChar, styleBold, type TuiTheme } from "./tui-chrome.ts";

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
  thinkingRowY: number;
  visibleRows: number;
  dividerX?: number;
  roleStartY?: number;
};

export function visibleRange(column: PickerColumn, rows: number) {
  const { index, items } = column;
  const start = Math.max(0, Math.min(index - Math.floor(rows / 2), items.length - rows));
  return { start, end: Math.min(items.length, start + rows) };
}

function packHints(items: readonly string[], width: number): string[] {
  const sep = " · ";
  const sepWidth = visibleWidth(sep);
  const lines: string[] = [];
  let current = "";
  let currentWidth = 0;
  for (const item of items) {
    const itemWidth = visibleWidth(item);
    if (!current) {
      current = item;
      currentWidth = itemWidth;
    } else if (currentWidth + sepWidth + itemWidth <= width) {
      current += sep + item;
      currentWidth += sepWidth + itemWidth;
    } else {
      lines.push(current);
      current = item;
      currentWidth = itemWidth;
    }
  }
  if (current) lines.push(current);
  return lines;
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
  theme: TuiTheme & Pick<Theme, "getThinkingBorderColor">,
  lang: Language,
  active: Role,
  columns: Record<Role, PickerColumn>,
  confirmBlocked: boolean,
  savedIds: Partial<Record<Role, string>> = {},
): { lines: string[]; layout: PickerLayout } {
  const m = t(lang).picker;
  const narrow = width < 62;
  const short = height < 16;
  const framed = height >= 18;
  const roles = ["planner", "executor"] as const;
  const { planner, executor } = columns;
  const hasEmptyFilter = !planner.items.length || !executor.items.length;
  const shared = Math.min(planner.selected.model.contextWindow, executor.selected.model.contextWindow);
  const lines: string[] = [];
  const footer: string[] = [];
  const layout: PickerLayout = { listStartY: 0, thinkingRowY: 0, visibleRows: 1 };
  const fit = (text: string, size = width) => truncateToWidth(text, Math.max(0, size), "…");
  const dim = (text: string) => theme.fg("dim", text);
  const sepStr = theme.fg("borderMuted", " │ ");
  const leftWidth = Math.floor((width - 3) / 2);
  const rightWidth = width - 3 - leftWidth;
  const pair = (left: string, right: string) =>
    truncateToWidth(left, leftWidth, "", true) + sepStr + truncateToWidth(right, rightWidth, "", true);

  if (framed) lines.push(rule(theme, width, "border"));

  if (height >= 10) {
    const title = theme.fg("accent", styleBold(theme, "Pi Orchestrator")) + (narrow ? "" : theme.fg("muted", " · " + m.subtitle));
    const badge = shared ? theme.fg(shared <= 32768 ? "warning" : "accent", m.sharedWindow(formatTokens(shared))) : "";
    lines.push(fit(title + " ".repeat(Math.max(1, width - visibleWidth(title) - visibleWidth(badge))) + badge));
    if (!narrow && height >= 22) lines.push(fit(dim(m.roleGuide)));
  }

  const selectedName = (role: Role, budget: number) => {
    const { selected, spec, items } = columns[role];
    if (!items.length) return theme.fg("warning", fit(m.noMatches, budget));
    const level = " (" + spec.thinkingLevel + ")";
    const suffix = budget >= visibleWidth(level) + 8 ? level : "";
    return theme.fg("accent", fitMiddle(selected.id, Math.max(1, budget - visibleWidth(suffix)))) + dim(suffix);
  };

  const sameSelection = planner.items.length > 0 && executor.items.length > 0 &&
    planner.selected.id === executor.selected.id &&
    planner.spec.thinkingLevel === executor.spec.thinkingLevel;

  if (narrow) {
    layout.roleStartY = lines.length;
    for (const role of roles) {
      const label = width >= 38
        ? (role === "planner" ? m.plannerHeading : m.executorHeading)
        : (role === "planner" ? m.plannerRole : m.executorRole);
      const isActive = role === active;
      const prefix = isActive ? theme.fg("accent", styleBold(theme, "▸ " + label)) : theme.fg("muted", "  " + label);
      const row = prefix + "  " + selectedName(role, width - visibleWidth(prefix) - 2);
      lines.push(isActive ? highlightRow(theme, row, width) : fit(row));
    }
    if (!short) lines.push(rule(theme, width));
    const focused = columns[active];
    const id = plain(focused.selected.id);
    const badge = width >= 28 ? visibleWidth(formatTokens(focused.selected.model.contextWindow)) + 1 : 0;
    if (focused.items.length && height >= 19 && visibleWidth(id) > width - 2 - badge) {
      const wrapped = wrapTextWithAnsi(id, width - 2);
      if (wrapped.length <= 2) footer.push(...wrapped.map(line => theme.fg("muted", "  " + line)));
    }
  } else {
    const heading = (role: Role, title: string, tag: string, size: number) => {
      const isActive = role === active;
      const label = isActive ? theme.fg("accent", styleBold(theme, "▸ " + title)) : theme.fg("muted", "  " + title);
      return visibleWidth(label) + visibleWidth(tag) + 3 <= size ? label + dim(" · " + tag) : label;
    };
    layout.dividerX = leftWidth + 1;
    lines.push(pair(
      heading("planner", m.plannerHeading, m.plannerRole, leftWidth),
      heading("executor", m.executorHeading, m.executorRole, rightWidth),
    ));
    if (!short) lines.push(theme.fg("borderMuted", "─".repeat(leftWidth) + "─┼─" + "─".repeat(rightWidth)));
    const space = width - visibleWidth(m.pairLabel) - 5;
    const half = Math.floor(space / 2);
    const longPair = roles.some(role => visibleWidth(columns[role].selected.id + " (" + columns[role].spec.thinkingLevel + ")") > half);
    if (longPair && height >= 18) {
      const labelWidth = Math.max(visibleWidth(m.plannerHeading), visibleWidth(m.executorHeading)) + 2;
      for (const role of roles) {
        const label = truncateToWidth(role === "planner" ? m.plannerHeading : m.executorHeading, labelWidth, "", true);
        footer.push(theme.fg("muted", label) + selectedName(role, width - labelWidth));
      }
    } else {
      const pairLine = theme.fg("muted", m.pairLabel) + selectedName("planner", half) + dim("  →  ") + selectedName("executor", space - half);
      const sameSuffix = sameSelection ? dim(" · " + m.sameModelNote) : "";
      footer.push(sameSuffix && visibleWidth(pairLine) + visibleWidth(sameSuffix) <= width ? pairLine + sameSuffix : pairLine);
    }
  }

  if (confirmBlocked && hasEmptyFilter) footer.push(theme.fg("warning", fit("! " + m.clearFilterToSave)));
  const actions = [hasEmptyFilter ? "" : m.hintSave, columns[active].filter ? m.hintClearFilter : m.hintCancel].filter(Boolean);
  const hints = [
    m.hintCols, m.hintNav, narrow || short ? "" : m.hintFilter,
    columns[active].selected.levels.length > 1 ? m.hintTab : "",
    m.hintSwap, m.hintSync, m.hintLang,
  ].filter(Boolean);
  if (narrow || short) {
    if (!short) {
      const nav = packHints(hints, width);
      footer.push(...nav.slice(0, 2).map(line => dim(fit(line))));
    }
    const buttons = actions.join(" · ");
    const keys = short && visibleWidth(buttons) + 7 <= width ? "← →  · " : "";
    footer.push(dim(fit(keys + buttons)));
  } else {
    footer.push(...packHints(hints, width).slice(0, 2).map(line => dim(fit(line))));
    footer.push(dim(fit(actions.join(" · "))));
  }

  const showSpecs = height >= 13;
  const dividerRows = height >= 17 ? 1 : 0;
  const bottomBorderRows = framed ? 1 : 0;
  const fixedRows = lines.length + footer.length + (showSpecs ? 3 : 2) + dividerRows + bottomBorderRows;
  const itemCount = narrow ? columns[active].items.length : Math.max(planner.items.length, executor.items.length);
  const rows = Math.max(1, Math.min(12, height - fixedRows, itemCount));
  layout.listStartY = lines.length + 1;
  layout.thinkingRowY = layout.listStartY + rows;
  layout.visibleRows = rows;

  function renderColumn(role: Role, size: number) {
    const col = columns[role];
    const focused = role === active;
    const { spec, items, filter, index, selected } = col;
    const savedId = savedIds[role];
    const out: string[] = [];
    const showScrollbar = items.length > rows && size >= 24;
    const bodyWidth = showScrollbar ? size - 1 : size;
    const count = items.length > rows ? ` ${index + 1}/${items.length}` : "";
    const qWidth = Math.max(1, bodyWidth - visibleWidth(count));

    let label: string;
    if (filter) {
      const cursor = focused ? theme.fg("accent", "▏") : "";
      const prefixText = qWidth > 18 ? "  / " + m.filterLabel : "  / ";
      const prefix = focused ? theme.fg("accent", prefixText) : theme.fg("muted", prefixText);
      const room = Math.max(1, qWidth - visibleWidth(prefixText) - visibleWidth(cursor));
      const query = visibleWidth(filter) > room ? "…" + sliceByColumn(filter, visibleWidth(filter) - room + 1, room - 1, true) : filter;
      const queryColor = !items.length ? "warning" : focused ? "text" : "muted";
      label = prefix + theme.fg(queryColor, query) + cursor;
    } else {
      label = focused
        ? theme.fg("muted", "  ") + theme.fg("accent", "/") + dim(" " + m.typeToFilter(items.length))
        : dim("  " + m.modelCount(items.length));
    }
    const filterLine = truncateToWidth(label, qWidth, "…", Boolean(count)) + dim(count);
    out.push(fit(filterLine, size));

    const { start, end } = visibleRange(col, rows);
    if (!items.length) {
      out.push(fit(theme.fg("warning", "  " + m.noMatches), size));
    }
    for (let i = start; i < end; i++) {
      const item = items[i];
      const isSelected = i === index;
      const isSaved = savedId === item.id;
      const badge = bodyWidth >= 28 ? " " + formatTokens(item.model.contextWindow) : "";
      const savedTag = isSaved && bodyWidth >= 34 && !isSelected ? " ●" : "";
      const savedWidth = savedTag ? visibleWidth(savedTag) : 0;
      const idWidth = Math.max(1, bodyWidth - 2 - visibleWidth(badge) - savedWidth);
      const id = fitMiddle(item.id, idWidth);
      const padGap = Math.max(0, bodyWidth - 2 - visibleWidth(id) - savedWidth - visibleWidth(badge));
      const gap = " ".repeat(padGap);
      let row: string;
      if (isSelected && focused) {
        row = highlightRow(theme, theme.fg("accent", styleBold(theme, "→ " + id)) + gap + theme.fg("muted", badge), bodyWidth);
      } else if (isSelected) {
        row = fit(theme.fg("text", styleBold(theme, "• " + id)) + gap + dim(badge), bodyWidth);
      } else {
        const renderedId = focused ? highlightQuery(id, filter, theme, "text") : theme.fg("muted", id);
        const marker = savedTag ? theme.fg("success", savedTag) : "";
        row = fit("  " + renderedId + marker + gap + dim(badge), bodyWidth);
      }
      const bar = showScrollbar ? scrollbarChar(items.length, rows, start, i - start, theme, focused) : "";
      out.push(fit(row + bar, size));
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
    for (let i = 0; i < left.length; i++) lines.push(pair(left[i], right[i]));
  }
  if (height >= 17) lines.push(rule(theme, width));
  lines.push(...footer);
  if (framed) lines.push(rule(theme, width, "border"));
  return { lines, layout };
}
