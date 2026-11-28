import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  decodeKittyPrintable, fuzzyFilter, getSelectPageIndex, matchesKey,
  truncateToWidth, visibleWidth, wrapTextWithAnsi, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { formatCost, formatTokens } from "./format.ts";
import { resolveLanguage, t, type Language } from "./i18n.ts";
import { choice, modelName, swapRoleChoices, type Role, type Roles } from "./profile.ts";

type ModelEntry = {
  id: string;
  model: Model<Api>;
  searchText: string;
};

export function pickRoleModels(
  ctx: ExtensionContext,
  models: Model<Api>[],
  previous?: Roles,
  onLocaleChange?: (lang: Language) => void,
) {
  const entries: ModelEntry[] = [...models]
    .sort((a, b) => modelName(a).localeCompare(modelName(b)))
    .map(model => {
      const id = modelName(model);
      const displayName = model.name && model.name !== model.id ? " " + model.name : "";
      return { id, model, searchText: id + displayName };
    });
  const entryById = new Map(entries.map(e => [e.id, e]));

  function select(role: Role, id: string) {
    const saved = previous?.[role];
    return choice(ctx, id, role, saved && modelName(saved) === id ? saved.thinkingLevel : undefined);
  }

  function initial(role: Role) {
    const preferred = previous?.[role] ?? ctx.model;
    const id = preferred && modelName(preferred);
    return select(role, id && entryById.has(id) ? id : entries[0].id);
  }

  const roles: Roles = { planner: initial("planner"), executor: initial("executor") };
  const filters: Record<Role, string> = { planner: "", executor: "" };
  const filtered: Record<Role, ModelEntry[]> = { planner: [...entries], executor: [...entries] };
  const selectedIndex: Record<Role, number> = {
    planner: Math.max(0, filtered.planner.findIndex(e => e.id === modelName(roles.planner))),
    executor: Math.max(0, filtered.executor.findIndex(e => e.id === modelName(roles.executor))),
  };

  let lang: Language = resolveLanguage();

  return ctx.ui.custom<Roles | undefined>((tui, theme, keys, done) => {
    let active: Role = "planner";
    let confirmBlocked = false;
    const hasEmptyFilter = () => filtered.planner.length === 0 || filtered.executor.length === 0;
    const maxRows = () => Math.max(2, Math.min(8, tui.terminal.rows - 13));
    let lastLayout: { leftWidth: number; gapWidth: number; listStartY: number; visibleRows: number } | undefined;

    function levels(role: Role) {
      const spec = roles[role];
      if (ctx.scopedModels.some(s => s.thinkingLevel && modelName(s.model) === modelName(spec))) return [spec.thinkingLevel];
      const model = entryById.get(modelName(spec))?.model ?? ctx.modelRegistry.find(spec.provider, spec.id);
      return model ? getSupportedThinkingLevels(model) : [spec.thinkingLevel];
    }

    function applyFilter(role: Role, preferredId = modelName(roles[role])) {
      const q = filters[role].trim();
      filtered[role] = q ? fuzzyFilter(entries, q, e => e.searchText) : [...entries];
      if (!filtered[role].length) {
        selectedIndex[role] = 0;
        return;
      }
      const preferredIdx = filtered[role].findIndex(e => e.id === preferredId);
      if (preferredIdx >= 0) {
        selectedIndex[role] = preferredIdx;
      } else {
        selectedIndex[role] = 0;
        roles[role] = select(role, filtered[role][0].id);
      }
    }

    function moveSelection(role: Role, nextIdx: number) {
      const list = filtered[role];
      if (!list.length) return;
      const clamped = Math.max(0, Math.min(list.length - 1, nextIdx));
      selectedIndex[role] = clamped;
      const item = list[clamped];
      if (item && item.id !== modelName(roles[role])) {
        roles[role] = select(role, item.id);
      }
    }

    function visibleRange(role: Role, limit: number) {
      const list = filtered[role];
      const idx = selectedIndex[role];
      const start = Math.max(0, Math.min(idx - Math.floor(limit / 2), list.length - limit));
      const end = Math.min(list.length, start + limit);
      return { start, end };
    }

    function swapRoles() {
      const swapped = swapRoleChoices(ctx, roles, lang);
      roles.planner = swapped.planner;
      roles.executor = swapped.executor;
      if (filters.planner && !fuzzyFilter(entries, filters.planner, e => e.searchText).some(e => e.id === modelName(roles.planner))) {
        filters.planner = "";
      }
      if (filters.executor && !fuzzyFilter(entries, filters.executor, e => e.searchText).some(e => e.id === modelName(roles.executor))) {
        filters.executor = "";
      }
      applyFilter("planner", modelName(roles.planner));
      applyFilter("executor", modelName(roles.executor));
    }

    function renderColumn(role: Role, colWidth: number, rows: number, m: ReturnType<typeof t>) {
      const isFocused = active === role;
      const list = filtered[role];
      const spec = roles[role];
      const currentModel = entryById.get(modelName(spec))?.model;
      const colLines: string[] = [];

      // Filter / count line
      const q = filters[role];
      if (q) {
        const cursor = isFocused ? theme.fg("accent", "▏") : "";
        colLines.push(truncateToWidth("  " + theme.fg("muted", m.picker.filterLabel) + q + cursor + theme.fg("dim", ` (${list.length})`), colWidth, "…"));
      } else if (isFocused) {
        colLines.push(truncateToWidth(theme.fg("dim", "  " + m.picker.typeToFilter(entries.length)), colWidth, "…"));
      } else {
        colLines.push(truncateToWidth(theme.fg("dim", "  " + m.picker.modelCount(entries.length)), colWidth, "…"));
      }

      // Model rows
      const { start, end } = visibleRange(role, rows);
      if (!list.length) {
        colLines.push(truncateToWidth(theme.fg("warning", "  " + m.picker.noMatches), colWidth, "…"));
        for (let r = 1; r < rows; r++) colLines.push("");
      } else {
        for (let i = start; i < end; i++) {
          const item = list[i];
          const isSelected = i === selectedIndex[role];
          const ctxBadge = colWidth >= 28 ? " " + formatTokens(item.model.contextWindow) : "";
          const badgeWidth = visibleWidth(ctxBadge);
          const prefix = isSelected ? (isFocused ? "→ " : "• ") : "  ";
          const nameBudget = Math.max(4, colWidth - 2 - badgeWidth);
          const trimmedId = truncateToWidth(item.id, nameBudget, "…");
          let line: string;
          if (isSelected && isFocused) {
            line = theme.fg("accent", theme.bold(prefix + trimmedId)) + theme.fg("dim", ctxBadge);
          } else if (isSelected) {
            line = theme.fg("muted", prefix + trimmedId) + theme.fg("dim", ctxBadge);
          } else {
            line = "  " + trimmedId + theme.fg("dim", ctxBadge);
          }
          colLines.push(line);
        }
        for (let r = end - start; r < rows; r++) colLines.push("");
      }

      // Scroll indicator line only when either column overflows
      const needsScrollRow = filtered.planner.length > rows || filtered.executor.length > rows;
      if (needsScrollRow) {
        if (start > 0 || end < list.length) {
          colLines.push(theme.fg("dim", `  (${selectedIndex[role] + 1}/${list.length})`));
        } else {
          colLines.push("");
        }
      }

      // Thinking level line (keep prefix + level contiguous inside one theme call)
      const levelList = levels(role);
      const thinkingText = m.picker.thinkingPrefix + spec.thinkingLevel;
      const levelStyled = spec.thinkingLevel === "off"
        ? theme.fg("muted", thinkingText)
        : theme.getThinkingBorderColor(spec.thinkingLevel)(thinkingText);
      const tabBadge = levelList.length > 1 && isFocused ? theme.fg("dim", " [Tab]") : "";
      colLines.push(truncateToWidth("  " + levelStyled + tabBadge, colWidth, "…"));

      // Model capability strip
      if (currentModel) {
        const parts = [formatTokens(currentModel.contextWindow) + " " + m.picker.ctxUnit, formatTokens(currentModel.maxTokens) + " " + m.picker.outUnit];
        if (currentModel.input.includes("image")) parts.push(m.picker.imageTag);
        const inCost = formatCost(currentModel.cost.input);
        const outCost = formatCost(currentModel.cost.output);
        if (inCost || outCost) parts.push(`${inCost || "$0"}/${outCost || "$0"}`);
        colLines.push(truncateToWidth("  " + theme.fg("dim", parts.join(" · ")), colWidth, "…"));
      } else {
        colLines.push("");
      }

      return colLines;
    }

    return {
      capturesViewportInput: true,
      invalidate() {},
      render(width) {
        if (width < 3) return [truncateToWidth(modelName(roles[active]), width)];
        const m = t(lang);
        const rows = Math.min(maxRows(), Math.max(1, filtered.planner.length, filtered.executor.length));
        const plannerModel = entryById.get(modelName(roles.planner))?.model;
        const executorModel = entryById.get(modelName(roles.executor))?.model;
        const sharedWindow = plannerModel && executorModel
          ? Math.min(plannerModel.contextWindow, executorModel.contextWindow)
          : 0;

        const lines: string[] = [];

        // Top header bar with shared context window badge
        const leftHeader = theme.fg("accent", theme.bold("Pi Orchestrator")) +
          (width >= 52 ? theme.fg("muted", " · " + m.picker.subtitle) : "");
        const badgeText = sharedWindow ? m.picker.sharedWindow(formatTokens(sharedWindow)) : "";
        const badgeStyled = badgeText
          ? theme.fg(sharedWindow <= 32768 ? "warning" : "accent", badgeText)
          : "";
        const pad = Math.max(1, width - visibleWidth(leftHeader) - visibleWidth(badgeStyled));
        lines.push(truncateToWidth(leftHeader + " ".repeat(pad) + badgeStyled, width, "…"));

        // Two balanced columns
        const gap = width >= 42 ? "  │  " : "│";
        const gapWidth = visibleWidth(gap);
        const leftWidth = Math.floor((width - gapWidth) / 2);
        const rightWidth = width - gapWidth - leftWidth;
        const pair = (left: string, right: string) =>
          truncateToWidth(left, leftWidth, "", true) + theme.fg("borderMuted", gap) + truncateToWidth(right, rightWidth, "");

        const heading = (role: Role, title: string, roleTag: string) => {
          const isFocused = role === active;
          const tag = leftWidth >= 30 ? theme.fg("dim", " · " + roleTag) : "";
          return (isFocused ? theme.fg("accent", theme.bold("▸ " + title)) : theme.fg("muted", "  " + title)) + tag;
        };
        const leftTitle = wrapTextWithAnsi(heading("planner", "Orchestrator Model", m.picker.plannerRole), leftWidth);
        const rightTitle = wrapTextWithAnsi(heading("executor", "Executor Model", m.picker.executorRole), rightWidth);
        for (let i = 0; i < Math.max(leftTitle.length, rightTitle.length); i++) {
          lines.push(pair(leftTitle[i] ?? "", rightTitle[i] ?? ""));
        }

        const innerRule = "─".repeat(leftWidth) + (width >= 42 ? "──┼──" : "┼") + "─".repeat(rightWidth);
        lines.push(theme.fg("borderMuted", innerRule));

        // Record Y offset where the model list rows start (after filter line)
        lastLayout = { leftWidth, gapWidth, listStartY: lines.length + 1, visibleRows: rows };

        const leftCol = renderColumn("planner", leftWidth, rows, m);
        const rightCol = renderColumn("executor", rightWidth, rows, m);
        for (let i = 0; i < Math.max(leftCol.length, rightCol.length); i++) {
          lines.push(pair(leftCol[i] ?? "", rightCol[i] ?? ""));
        }

        // Live full pairing preview
        const preview = theme.fg("muted", m.picker.pairLabel) +
          theme.fg("accent", modelName(roles.planner)) + theme.fg("dim", ` (${roles.planner.thinkingLevel})`) +
          theme.fg("muted", "  ⟶  ") +
          theme.fg("accent", modelName(roles.executor)) + theme.fg("dim", ` (${roles.executor.thinkingLevel})`);
        lines.push("", ...wrapTextWithAnsi(preview, width));

        if (confirmBlocked && hasEmptyFilter()) {
          lines.push(...wrapTextWithAnsi(theme.fg("warning", "! " + m.picker.clearFilterToSave), width));
        }

        const hint = [
          m.picker.hintCols,
          m.picker.hintNav,
          m.picker.hintFilter,
          levels(active).length > 1 ? m.picker.hintTab : "",
          m.picker.hintSwap,
          m.picker.hintLang,
          hasEmptyFilter() ? "" : m.picker.hintSave,
          filters[active] ? m.picker.hintClearFilter : m.picker.hintCancel,
        ].filter(Boolean).join(" · ");
        lines.push(...wrapTextWithAnsi(theme.fg("dim", hint), width));
        return lines;
      },
      handleMouse(event: TuiMouseEvent) {
        if (!lastLayout) return undefined;
        const targetRole: Role = event.x < lastLayout.leftWidth + Math.floor(lastLayout.gapWidth / 2) ? "planner" : "executor";
        if (event.type === "wheel" && event.wheelDelta) {
          active = targetRole;
          const delta = event.wheelDelta < 0 ? -1 : 1;
          moveSelection(targetRole, selectedIndex[targetRole] + delta);
          return { handled: true, render: true };
        }
        if (event.button === "left" && (event.type === "click" || event.type === "press")) {
          active = targetRole;
          const rowInList = event.y - lastLayout.listStartY;
          if (rowInList >= 0 && rowInList < lastLayout.visibleRows) {
            const { start, end } = visibleRange(targetRole, lastLayout.visibleRows);
            const idx = start + rowInList;
            if (idx < end) moveSelection(targetRole, idx);
          }
          return { handled: true, render: true };
        }
        return undefined;
      },
      handleInput(data) {
        if (keys.matches(data, "tui.select.confirm")) {
          if (hasEmptyFilter()) {
            if (filtered[active].length > 0) {
              active = active === "planner" ? "executor" : "planner";
            }
            confirmBlocked = true;
            tui.requestRender();
            return;
          }
          return done(roles);
        }
        confirmBlocked = false;
        if (keys.matches(data, "tui.select.cancel")) {
          if (filters[active]) {
            filters[active] = "";
            applyFilter(active);
            tui.requestRender();
            return;
          }
          return done(undefined);
        }
        if (matchesKey(data, "left")) active = "planner";
        else if (matchesKey(data, "right")) active = "executor";
        else if (matchesKey(data, "tab")) {
          if (filtered[active].length) {
            const options = levels(active);
            const spec = roles[active];
            spec.thinkingLevel = options[(options.indexOf(spec.thinkingLevel) + 1) % options.length];
          }
        } else if (matchesKey(data, "ctrl+x")) {
          swapRoles();
        } else if (matchesKey(data, "ctrl+l")) {
          lang = lang === "zh" ? "en" : "zh";
          onLocaleChange?.(lang);
        } else if (matchesKey(data, "ctrl+u")) {
          if (filters[active]) {
            filters[active] = "";
            applyFilter(active);
          }
        } else if (matchesKey(data, "backspace") || data === "\x7f" || data === "\x08") {
          if (filters[active]) {
            filters[active] = filters[active].slice(0, -1);
            applyFilter(active);
          }
        } else if (keys.matches(data, "tui.select.up")) {
          const list = filtered[active];
          if (list.length) moveSelection(active, selectedIndex[active] === 0 ? list.length - 1 : selectedIndex[active] - 1);
        } else if (keys.matches(data, "tui.select.down")) {
          const list = filtered[active];
          if (list.length) moveSelection(active, selectedIndex[active] === list.length - 1 ? 0 : selectedIndex[active] + 1);
        } else {
          const list = filtered[active];
          const pageIdx = getSelectPageIndex(keys, data, selectedIndex[active], list.length, maxRows());
          if (pageIdx !== undefined) {
            if (list.length) moveSelection(active, pageIdx);
          } else {
            const printable = decodeKittyPrintable(data) ??
              (!data.startsWith("\x1b") && !/[\x00-\x1f\x7f]/.test(data) && data.length > 0 ? data : undefined);
            if (printable) {
              filters[active] += printable;
              applyFilter(active);
            }
          }
        }
        tui.requestRender();
      },
    };
  }, { blocked: { kind: "question", message: t(lang).picker.blockedMessage } });
}
