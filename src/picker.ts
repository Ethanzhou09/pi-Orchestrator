import { getSupportedThinkingLevels, type Api, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  decodeKittyPrintable, fuzzyFilter, getSelectPageIndex, matchesKey, replaceControlCharacters,
  stripTerminalSequences, truncateToWidth, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { resolveLanguage, t, type Language } from "./i18n.ts";
import { renderPicker, visibleRange, type ModelEntry, type PickerColumn, type PickerLayout } from "./picker-view.ts";
import { choiceForModel, modelName, type Role, type Roles } from "./profile.ts";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";

export function pickRoleModels(
  ctx: ExtensionContext,
  models: Model<Api>[],
  previous?: Partial<Roles>,
  onLocaleChange?: (lang: Language) => void,
) {
  const scoped = new Map(ctx.scopedModels.map(s => [modelName(s.model), s.thinkingLevel]));
  const entries: ModelEntry[] = models.map(model => {
    const id = modelName(model);
    const level = scoped.get(id);
    const displayName = model.name && model.name !== model.id ? " " + model.name : "";
    return { id, model, searchText: id + displayName, levels: level ? [level] : getSupportedThinkingLevels(model) };
  }).sort((a, b) => a.id.localeCompare(b.id));
  if (!entries.length) throw new Error(t().ext.noAvailableModels);
  const entryById = new Map(entries.map(e => [e.id, e]));
  const drafts: Record<Role, Map<string, ModelThinkingLevel>> = { planner: new Map(), executor: new Map() };
  const savedIds: Partial<Record<Role, string>> = {
    planner: previous?.planner ? modelName(previous.planner) : undefined,
    executor: previous?.executor ? modelName(previous.executor) : undefined,
  };
  let lang = resolveLanguage();

  function select(role: Role, entry: ModelEntry) {
    const saved = previous?.[role];
    const level = scoped.get(entry.id) ?? drafts[role].get(entry.id) ??
      (saved && modelName(saved) === entry.id && entry.levels.includes(saved.thinkingLevel) ? saved.thinkingLevel : undefined);
    return choiceForModel(entry.model, role, level, lang);
  }

  function initial(role: Role): PickerColumn {
    const preferred = previous?.[role] ?? ctx.model;
    const selected = (preferred && entryById.get(modelName(preferred))) ?? entries[0];
    return { filter: "", items: entries, index: entries.indexOf(selected), selected, spec: select(role, selected) };
  }

  const columns = { planner: initial("planner"), executor: initial("executor") };
  return ctx.ui.custom<Roles | undefined>((tui, theme, keys, done) => {
    let active: Role = "planner";
    let confirmBlocked = false;
    let lastLayout: PickerLayout | undefined;
    let paste: string | undefined;

    function moveSelection(role: Role, next: number) {
      const col = columns[role];
      if (!col.items.length) return;
      col.index = Math.max(0, Math.min(col.items.length - 1, next));
      const item = col.items[col.index];
      if (item !== col.selected) {
        col.selected = item;
        col.spec = select(role, item);
      }
    }

    function setFilter(value: string) {
      const col = columns[active];
      col.filter = value;
      const query = value.trim();
      col.items = query ? fuzzyFilter(entries, query, e => e.searchText) : entries;
      col.index = 0;
      // Keep the selection when clearing a filter. When filtering, an exact ID
      // wins over a longer variant, even if both have the same fuzzy score.
      const preferred = query ? entryById.get(query) : col.selected;
      moveSelection(active, preferred ? col.items.indexOf(preferred) : 0);
    }

    function swapRoles() {
      [columns.planner, columns.executor] = [columns.executor, columns.planner];
      [drafts.planner, drafts.executor] = [drafts.executor, drafts.planner];
      for (const role of ["planner", "executor"] as const) {
        const { selected, spec } = columns[role];
        drafts[role].set(selected.id, spec.thinkingLevel);
      }
    }

    function syncPartnerModel() {
      const col = columns[active];
      if (!col.items.length) return;
      const partner: Role = active === "planner" ? "executor" : "planner";
      const other = columns[partner];
      const target = col.selected;
      other.filter = "";
      other.items = entries;
      other.index = entries.indexOf(target);
      other.selected = target;
      other.spec = select(partner, target);
    }

    function cycleThinking(role: Role, step: 1 | -1) {
      const col = columns[role];
      const options = col.selected.levels;
      if (col.items.length && options.length > 1) {
        const next = (options.indexOf(col.spec.thinkingLevel) + step + options.length) % options.length;
        col.spec.thinkingLevel = options[next];
        drafts[role].set(col.selected.id, options[next]);
      }
    }

    function handleInput(data: string): void {
      const col = columns[active];
      if (data.startsWith(pasteStart)) {
        paste = "";
        data = data.slice(pasteStart.length);
      }
      if (paste !== undefined) {
        paste += data;
        const end = paste.indexOf(pasteEnd);
        if (end < 0) return;
        const text = replaceControlCharacters(stripTerminalSequences(paste.slice(0, end))).trim();
        const remaining = paste.slice(end + pasteEnd.length);
        paste = undefined;
        confirmBlocked = false;
        if (text) setFilter(col.filter + text);
        tui.requestRender();
        if (remaining) handleInput(remaining);
        return;
      }

      if (keys.matches(data, "tui.select.confirm")) {
        if (!columns.planner.items.length || !columns.executor.items.length) {
          if (col.items.length) active = active === "planner" ? "executor" : "planner";
          confirmBlocked = true;
          tui.requestRender();
          return;
        }
        return done({ planner: columns.planner.spec, executor: columns.executor.spec });
      }
      confirmBlocked = false;
      if (keys.matches(data, "tui.select.cancel")) {
        if (!col.filter) return done(undefined);
        setFilter("");
      } else if (matchesKey(data, "left")) active = "planner";
      else if (matchesKey(data, "right")) active = "executor";
      else if (matchesKey(data, "home")) moveSelection(active, 0);
      else if (matchesKey(data, "end")) moveSelection(active, col.items.length - 1);
      else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
        cycleThinking(active, matchesKey(data, "shift+tab") ? -1 : 1);
      } else if (matchesKey(data, "ctrl+x")) swapRoles();
      else if (matchesKey(data, "ctrl+s")) syncPartnerModel();
      else if (matchesKey(data, "ctrl+l")) {
        lang = lang === "zh" ? "en" : "zh";
        onLocaleChange?.(lang);
      } else if (matchesKey(data, "ctrl+u")) {
        if (col.filter) setFilter("");
      } else if (matchesKey(data, "backspace") || data === "\x7f" || data === "\x08") {
        const last = graphemes.segment(col.filter).containing(col.filter.length - 1);
        if (last) setFilter(col.filter.slice(0, last.index));
      } else if (keys.matches(data, "tui.select.up")) {
        moveSelection(active, col.index === 0 ? col.items.length - 1 : col.index - 1);
      } else if (keys.matches(data, "tui.select.down")) {
        moveSelection(active, col.index === col.items.length - 1 ? 0 : col.index + 1);
      } else {
        const page = getSelectPageIndex(keys, data, col.index, col.items.length, lastLayout?.visibleRows ?? 8);
        if (page !== undefined) moveSelection(active, page);
        else {
          const printable = decodeKittyPrintable(data) ??
            (data && !/[\x00-\x1f\x7f-\x9f]/.test(data) ? data : undefined);
          if (printable) setFilter(col.filter + printable);
        }
      }
      tui.requestRender();
    }

    return {
      capturesViewportInput: true,
      invalidate() {},
      render(width) {
        if (width < 3) {
          lastLayout = undefined;
          return [truncateToWidth(columns[active].selected.id, width, "")];
        }
        const { lines, layout } = renderPicker(width, tui.terminal.rows, theme, lang, active, columns, confirmBlocked, savedIds);
        lastLayout = layout;
        return lines;
      },
      handleMouse(event: TuiMouseEvent) {
        if (!lastLayout) return undefined;
        const { dividerX, roleStartY, listStartY, thinkingRowY, visibleRows } = lastLayout;
        let role = active;
        if (dividerX !== undefined) role = event.x < dividerX ? "planner" : "executor";
        else if (roleStartY !== undefined && (event.y === roleStartY || event.y === roleStartY + 1)) {
          role = event.y === roleStartY ? "planner" : "executor";
        }
        const col = columns[role];
        if (event.type === "wheel" && event.wheelDelta) {
          active = role;
          moveSelection(role, col.index + (event.wheelDelta < 0 ? -1 : 1));
          return { handled: true, render: true };
        }
        if (event.button === "left" && (event.type === "click" || event.type === "press")) {
          active = role;
          if (event.y === thinkingRowY) {
            cycleThinking(role, 1);
            return { handled: true, render: true };
          }
          const row = event.y - listStartY;
          if (row >= 0 && row < visibleRows) {
            const { start, end } = visibleRange(col, visibleRows);
            if (start + row < end) moveSelection(role, start + row);
          }
          return { handled: true, render: true };
        }
        return undefined;
      },
      handleInput,
    };
  }, { blocked: { kind: "question", message: t(lang).picker.blockedMessage } });
}
