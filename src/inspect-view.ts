import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { t } from "./i18n.ts";
import { countBranchTasks } from "./session-recovery.ts";
import { branchStatsText, pairStatsText } from "./session-stats.ts";
import { taskAuditText } from "./task-audit.ts";
import { executionModes } from "./settings.ts";
import { rule, scrollbarChar, styleBg, styleBold, type TuiTheme } from "./tui-chrome.ts";

export type InspectTab = "status" | "audit" | "stats" | "pairs" | "help";
export const inspectTabs: readonly InspectTab[] = ["status", "audit", "stats", "pairs", "help"];

export type InspectData = {
  branch: readonly SessionEntry[];
  statusLines: readonly string[];
  statusWarning?: boolean;
  isRunning?: boolean;
  helpLines: readonly string[];
  taskCount?: number;
};

function styleLine(raw: string, tab: InspectTab, theme: TuiTheme, m: ReturnType<typeof t>): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (
    trimmed === m.workflow.criteriaHeader ||
    trimmed === m.mode.commands ||
    trimmed === m.inspect.overview ||
    trimmed === m.inspect.activity ||
    trimmed === m.inspect.usage ||
    trimmed === m.inspect.context ||
    trimmed === m.inspect.commandsHeader ||
    trimmed === m.inspect.modesHeader ||
    trimmed === m.inspect.shortcutsHeader ||
    trimmed.startsWith(m.audit.actions)
  ) {
    return theme.fg("accent", styleBold(theme, raw));
  }
  if (trimmed.startsWith("✓")) {
    const idx = raw.indexOf("✓");
    return raw.slice(0, idx) + theme.fg("success", "✓") + theme.fg("text", raw.slice(idx + 1));
  }
  if (trimmed.startsWith("!")) {
    const idx = raw.indexOf("!");
    return raw.slice(0, idx) + theme.fg("warning", "!") + theme.fg("warning", raw.slice(idx + 1));
  }
  if (trimmed.startsWith("×")) {
    const idx = raw.indexOf("×");
    return raw.slice(0, idx) + theme.fg("error", "×") + theme.fg("error", raw.slice(idx + 1));
  }
  if (trimmed.startsWith("○")) {
    const idx = raw.indexOf("○");
    return raw.slice(0, idx) + theme.fg("dim", "○") + theme.fg("muted", raw.slice(idx + 1));
  }
  if (tab === "pairs" && raw.includes(" → ") && !raw.startsWith("  ") && !raw.startsWith(m.ext.pairsHeader(0).slice(0, 4))) {
    return theme.fg("accent", styleBold(theme, raw));
  }
  if (tab === "status" && (raw.includes("--orchestrator-") || raw.includes("PI_ORCHESTRATOR_LANG"))) {
    return theme.fg("warning", raw);
  }
  if (tab === "status" && raw.startsWith(m.ext.statusHeader("").trim())) {
    const active = raw.includes(m.ext.statusActive);
    const setup = raw.includes(m.ext.statusNeedsSetup);
    return theme.fg(active ? "success" : setup ? "warning" : "muted", styleBold(theme, raw));
  }
  if (raw.startsWith("  ") && !raw.includes(" · ")) {
    return theme.fg("muted", raw);
  }
  if (raw.startsWith("  ")) {
    return theme.fg("muted", raw);
  }
  if (raw.startsWith("/orchestrator")) {
    const split = raw.indexOf(" · ");
    if (split > 0) {
      return theme.fg("accent", raw.slice(0, split)) + theme.fg("dim", " · ") + theme.fg("text", raw.slice(split + 3));
    }
    return theme.fg("accent", raw);
  }
  return theme.fg("text", raw);
}

function buildStatusBody(data: InspectData, m: ReturnType<typeof t>): string[] {
  const out: string[] = [];
  if (data.statusLines.length) {
    out.push(m.inspect.overview);
    out.push(...data.statusLines);
  }
  if (data.statusWarning) out.push("", m.ext.usageError);
  return out;
}

function buildHelpBody(data: InspectData, m: ReturnType<typeof t>): string[] {
  return [
    m.inspect.commandsHeader,
    ...data.helpLines,
    "",
    m.inspect.modesHeader,
    ...executionModes.map(mode => `  ${mode.padEnd(9)} ${m.mode.names[mode]} — ${m.mode.descriptions[mode]}`),
    "",
    m.inspect.shortcutsHeader,
    ...m.inspect.shortcuts.map(line => "  " + line),
  ];
}

function buildTabLines(
  tab: InspectTab,
  data: InspectData,
  auditPosition: number,
  taskCount: number,
  m: ReturnType<typeof t>,
): string[] {
  if (tab === "status") return buildStatusBody(data, m);
  if (tab === "audit") {
    if (auditPosition === 1 && data.isRunning) return [m.audit.running];
    if (!taskCount) return [m.inspect.noTasks];
    return taskAuditText(data.branch, auditPosition, m).split("\n");
  }
  if (tab === "stats") return branchStatsText(data.branch, m).split("\n");
  if (tab === "pairs") return pairStatsText(data.branch, m).split("\n");
  return buildHelpBody(data, m);
}

export type InspectLayout = {
  tabBarY: number;
  tabRanges: Array<{ tab: InspectTab; start: number; end: number }>;
  pagerY: number;
  prevRange?: [number, number];
  nextRange?: [number, number];
};

export function renderInspector(
  width: number,
  height: number,
  theme: TuiTheme,
  tab: InspectTab,
  data: InspectData,
  auditPosition: number,
  offset: number,
): { lines: string[]; layout: InspectLayout; maxOffset: number; page: number } {
  const m = t();
  const taskCount = data.taskCount ?? countBranchTasks(data.branch);
  const framed = height >= 12;
  const lines: string[] = [];
  const fit = (text: string) => truncateToWidth(text, Math.max(0, width), "…");

  if (framed) lines.push(rule(theme, width, "border"));

  // Tab bar with exact clickable x ranges.
  const tabBarY = lines.length;
  const tabRanges: InspectLayout["tabRanges"] = [];
  const titlePrefix = width >= 66 ? theme.fg("accent", styleBold(theme, "Pi Orchestrator")) + theme.fg("dim", "  ") : "";
  let cursorX = visibleWidth(titlePrefix);
  let bar = titlePrefix;
  for (let i = 0; i < inspectTabs.length; i++) {
    const item = inspectTabs[i];
    const active = item === tab;
    const rawLabel = ` ${i + 1}:${m.inspect.tabs[item]} `;
    const w = visibleWidth(rawLabel);
    if (cursorX + w <= width || i === 0) {
      bar += active
        ? styleBg(theme, "selectedBg", theme.fg("accent", styleBold(theme, rawLabel)))
        : theme.fg("muted", rawLabel);
      tabRanges.push({ tab: item, start: cursorX, end: cursorX + w });
      cursorX += w;
      if (i < inspectTabs.length - 1 && cursorX + 1 <= width) {
        bar += theme.fg("borderMuted", " ");
        cursorX += 1;
      }
    }
  }
  lines.push(fit(bar));
  lines.push(rule(theme, width));

  let pagerY = -1;
  let prevRange: [number, number] | undefined;
  let nextRange: [number, number] | undefined;
  if (tab === "audit" && taskCount > 0) {
    pagerY = lines.length;
    const canPrev = auditPosition < taskCount;
    const canNext = auditPosition > 1;
    const prevBtn = canPrev ? theme.fg("accent", "‹ ") : theme.fg("dim", "‹ ");
    const nextBtn = canNext ? theme.fg("accent", " ›") : theme.fg("dim", " ›");
    const mid = theme.fg("muted", m.inspect.pager(auditPosition, taskCount));
    prevRange = [0, 2];
    const nextStart = 2 + visibleWidth(mid);
    nextRange = [nextStart, nextStart + 2];
    lines.push(fit(prevBtn + mid + nextBtn));
  }

  const bodySource = buildTabLines(tab, data, auditPosition, taskCount, m);
  const bodyWidth = Math.max(4, width - 2);
  const wrapped = bodySource.flatMap(raw => {
    if (!raw) return [""];
    return wrapTextWithAnsi(styleLine(raw, tab, theme, m), bodyWidth);
  });

  const reservedBottom = (framed ? 2 : 1) + 1;
  // Cap viewport height so Pi's surrounding chat/footer stays visible above and below the panel.
  const maxBodyRows = Math.max(1, Math.min(20, height - 10));
  const page = Math.max(1, Math.min(maxBodyRows, height - lines.length - reservedBottom));
  const maxOffset = Math.max(0, wrapped.length - page);
  const clamped = Math.max(0, Math.min(offset, maxOffset));
  const showBar = wrapped.length > page && width >= 14;
  const innerBudget = Math.max(1, width - (showBar ? 1 : 0));

  for (let i = 0; i < Math.min(page, wrapped.length - clamped); i++) {
    const row = wrapped[clamped + i];
    const clipped = truncateToWidth(row, innerBudget, "…");
    const barChar = showBar ? scrollbarChar(wrapped.length, page, clamped, i, theme, true) : "";
    const pad = showBar ? " ".repeat(Math.max(0, innerBudget - visibleWidth(clipped))) : "";
    lines.push(clipped + pad + barChar);
  }

  lines.push(rule(theme, width));
  const hint = tab === "audit" ? m.inspect.auditKeys : m.inspect.keys;
  lines.push(fit(theme.fg("dim", visibleWidth(hint) <= width ? hint : "Tab  ↑↓  Esc")));
  if (framed) lines.push(rule(theme, width, "border"));
  return {
    lines: lines.slice(0, Math.max(1, height)),
    layout: { tabBarY, tabRanges, pagerY, prevRange, nextRange },
    maxOffset,
    page,
  };
}

export function openInspector(
  ctx: ExtensionContext,
  initial: { tab: InspectTab; auditPosition?: number },
  data: InspectData,
): Promise<void> {
  const taskCount = data.taskCount ?? countBranchTasks(data.branch);
  return ctx.ui.custom<void>((tui, theme, keys, done) => {
    let tab: InspectTab = initial.tab;
    let auditPosition = Math.max(1, Math.min(Math.max(1, taskCount), initial.auditPosition ?? 1));
    let offset = 0;
    let maxOffset = 0;
    let page = 1;
    let lastLayout: InspectLayout | undefined;

    function switchTab(next: InspectTab) {
      if (tab === next) return;
      tab = next;
      offset = 0;
    }

    function pageAudit(delta: number) {
      if (!taskCount) return;
      const next = Math.max(1, Math.min(taskCount, auditPosition + delta));
      if (next !== auditPosition) {
        auditPosition = next;
        offset = 0;
      }
    }

    function scroll(next: number) {
      offset = Math.max(0, Math.min(next, maxOffset));
    }

    return {
      capturesViewportInput: true,
      invalidate() {},
      render(width) {
        const rendered = renderInspector(width, tui.terminal.rows, theme, tab, data, auditPosition, offset);
        lastLayout = rendered.layout;
        maxOffset = rendered.maxOffset;
        page = rendered.page;
        return rendered.lines;
      },
      handleInput(dataInput) {
        if (
          keys.matches(dataInput, "tui.select.cancel") ||
          keys.matches(dataInput, "tui.select.confirm") ||
          dataInput === "q"
        ) {
          return done();
        }
        if (matchesKey(dataInput, "tab")) {
          switchTab(inspectTabs[(inspectTabs.indexOf(tab) + 1) % inspectTabs.length]);
        } else if (matchesKey(dataInput, "shift+tab")) {
          switchTab(inspectTabs[(inspectTabs.indexOf(tab) - 1 + inspectTabs.length) % inspectTabs.length]);
        } else if (/^[1-5]$/.test(dataInput)) {
          switchTab(inspectTabs[Number(dataInput) - 1]);
        } else if (matchesKey(dataInput, "left") || dataInput === "[") {
          if (tab === "audit") pageAudit(1);
          else switchTab(inspectTabs[(inspectTabs.indexOf(tab) - 1 + inspectTabs.length) % inspectTabs.length]);
        } else if (matchesKey(dataInput, "right") || dataInput === "]") {
          if (tab === "audit") pageAudit(-1);
          else switchTab(inspectTabs[(inspectTabs.indexOf(tab) + 1) % inspectTabs.length]);
        } else if (keys.matches(dataInput, "tui.select.up") || dataInput === "k") {
          scroll(offset - 1);
        } else if (keys.matches(dataInput, "tui.select.down") || dataInput === "j") {
          scroll(offset + 1);
        } else if (matchesKey(dataInput, "pageUp")) scroll(offset - page);
        else if (matchesKey(dataInput, "pageDown")) scroll(offset + page);
        else if (matchesKey(dataInput, "home")) scroll(0);
        else if (matchesKey(dataInput, "end")) scroll(maxOffset);
        else return;
        tui.requestRender();
      },
      handleMouse(event: TuiMouseEvent) {
        if (event.type === "wheel" && event.wheelDelta) {
          scroll(offset + (event.wheelDelta < 0 ? -3 : 3));
          return { handled: true, render: true };
        }
        if (event.button === "left" && (event.type === "click" || event.type === "press") && lastLayout) {
          if (event.y === lastLayout.tabBarY) {
            const hit = lastLayout.tabRanges.find(r => event.x >= r.start && event.x < r.end);
            if (hit) {
              switchTab(hit.tab);
              return { handled: true, render: true };
            }
          }
          if (tab === "audit" && event.y === lastLayout.pagerY) {
            if (lastLayout.prevRange && event.x >= lastLayout.prevRange[0] && event.x < lastLayout.prevRange[1]) {
              pageAudit(1);
              return { handled: true, render: true };
            }
            if (lastLayout.nextRange && event.x >= lastLayout.nextRange[0] && event.x < lastLayout.nextRange[1]) {
              pageAudit(-1);
              return { handled: true, render: true };
            }
          }
        }
        return undefined;
      },
    };
  }, { blocked: { kind: "question", message: t().inspect.tabs[initial.tab] } });
}
