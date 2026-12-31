import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { FileChangeRecord, FileChangeStat } from "./change-tracker.ts";
import { t } from "./i18n.ts";
import { fitMiddle, plain } from "./terminal-text.ts";
import { highlightRow, renderCard, rule, scrollbarChar, styleBold, type TuiTheme } from "./tui-chrome.ts";

function sumChanges(records: readonly FileChangeStat[]) {
  let added = 0;
  let removed = 0;
  for (const r of records) {
    added += r.added;
    removed += r.removed;
  }
  return { files: records.length, added, removed };
}

function diffCountsLabel(added: number, removed: number, theme: TuiTheme): string {
  const parts: string[] = [];
  if (added > 0 || removed === 0) parts.push(theme.fg("success", `+${added}`));
  if (removed > 0 || added === 0) parts.push(theme.fg("error", `-${removed}`));
  return parts.join(" ");
}

export function renderChangesWidget(
  width: number,
  theme: TuiTheme,
  records: readonly FileChangeStat[],
  m = t(),
): string[] {
  if (!records.length) return [];
  const { files, added, removed } = sumChanges(records);
  const left = theme.fg("text", m.changes.summary(files)) + "  " + diffCountsLabel(added, removed, theme);
  const hint = theme.fg("accent", m.changes.reviewHint);
  const shortHint = theme.fg("accent", "Alt+R");
  const inner = width >= 54 ? width - 4 : width;
  const right = visibleWidth(left) + visibleWidth(hint) + 2 <= inner
    ? hint
    : visibleWidth(left) + visibleWidth(shortHint) + 2 <= inner
      ? shortHint
      : "";
  const gap = right ? Math.max(1, inner - visibleWidth(left) - visibleWidth(right)) : 0;
  const row = right ? left + " ".repeat(gap) + right : truncateToWidth(left, Math.max(1, inner), "…");
  if (width >= 54) {
    return renderCard([row], width, theme, { borderColor: "borderMuted" });
  }
  return [truncateToWidth(row, Math.max(1, width), "…")];
}

function styleDiffLine(raw: string, theme: TuiTheme): string {
  if (raw.startsWith("@@")) return theme.fg("accent", raw);
  if (raw.startsWith("+") && !raw.startsWith("+++")) return theme.fg("success", raw);
  if (raw.startsWith("-") && !raw.startsWith("---")) return theme.fg("error", raw);
  if (raw.startsWith("…")) return theme.fg("dim", raw);
  return theme.fg("muted", raw);
}

export type DiffReviewerLayout = {
  fileStartY: number;
  fileStartIndex: number;
  fileVisibleCount: number;
};

export function renderDiffReviewer(
  width: number,
  height: number,
  theme: TuiTheme,
  records: readonly FileChangeRecord[],
  selectedIndex: number,
  offset: number,
  m = t(),
): { lines: string[]; layout: DiffReviewerLayout; maxOffset: number; page: number } {
  const safeWidth = Math.max(10, width);
  const safeHeight = Math.max(6, height);
  const framed = safeHeight >= 14;
  const lines: string[] = [];
  const fit = (text: string) => truncateToWidth(text, safeWidth, "…");
  const { files, added, removed } = sumChanges(records);

  if (framed) lines.push(rule(theme, safeWidth, "border"));
  const title = theme.fg("accent", styleBold(theme, m.changes.title)) + theme.fg("dim", " · ") + theme.fg("muted", m.changes.fileCount(files));
  const badge = diffCountsLabel(added, removed, theme);
  const headerGap = Math.max(1, safeWidth - visibleWidth(title) - visibleWidth(badge));
  lines.push(fit(title + (visibleWidth(title) + visibleWidth(badge) + 1 <= safeWidth ? " ".repeat(headerGap) + badge : "")));
  lines.push(rule(theme, safeWidth));

  if (!records.length) {
    lines.push(fit(theme.fg("muted", m.changes.empty)));
    lines.push(rule(theme, safeWidth));
    lines.push(fit(theme.fg("dim", "Esc/q")));
    if (framed) lines.push(rule(theme, safeWidth, "border"));
    return {
      lines: lines.slice(0, safeHeight),
      layout: { fileStartY: 0, fileStartIndex: 0, fileVisibleCount: 0 },
      maxOffset: 0,
      page: 1,
    };
  }

  const idx = Math.max(0, Math.min(selectedIndex, records.length - 1));
  const fileVisibleCount = Math.min(records.length, safeHeight >= 22 ? 5 : safeHeight >= 16 ? 3 : 2);
  const fileStartIndex = Math.max(0, Math.min(idx - Math.floor(fileVisibleCount / 2), records.length - fileVisibleCount));
  const fileStartY = lines.length;
  const showFileBar = records.length > fileVisibleCount && safeWidth >= 18;
  const fileBudget = safeWidth - (showFileBar ? 1 : 0);

  for (let i = 0; i < fileVisibleCount; i++) {
    const fileIdx = fileStartIndex + i;
    const rec = records[fileIdx];
    const active = fileIdx === idx;
    const tag = rec.created && safeWidth >= 42 ? " " + m.changes.newTag : "";
    const counts = diffCountsLabel(rec.added, rec.removed, theme);
    const prefix = active ? "▸ " : "  ";
    const rightWidth = visibleWidth(counts) + visibleWidth(tag);
    const nameWidth = Math.max(4, fileBudget - visibleWidth(prefix) - rightWidth - 2);
    const name = fitMiddle(plain(rec.path), nameWidth);
    const gap = Math.max(1, fileBudget - visibleWidth(prefix + name) - rightWidth);
    const content =
      theme.fg(active ? "accent" : "muted", active ? styleBold(theme, prefix + name) : prefix + name) +
      " ".repeat(gap) +
      (tag ? theme.fg("success", tag) : "") +
      counts;
    const row = active ? highlightRow(theme, content, fileBudget) : truncateToWidth(content, fileBudget, "…");
    const bar = showFileBar ? scrollbarChar(records.length, fileVisibleCount, fileStartIndex, i, theme, true) : "";
    lines.push(row + bar);
  }

  lines.push(rule(theme, safeWidth));
  const current = records[idx];
  const rawDiff = current.diff ? current.diff.split(/\r?\n/) : [];
  const diffLines = rawDiff.length
    ? rawDiff.flatMap(raw => wrapTextWithAnsi(styleDiffLine(raw, theme), Math.max(8, safeWidth - 2)))
    : [theme.fg("dim", m.changes.noDiff)];

  const reservedBottom = framed ? 3 : 2;
  const maxBodyRows = Math.max(1, Math.min(24, safeHeight - 9));
  const page = Math.max(1, Math.min(maxBodyRows, safeHeight - lines.length - reservedBottom));
  const maxOffset = Math.max(0, diffLines.length - page);
  const clamped = Math.max(0, Math.min(offset, maxOffset));
  const showDiffBar = diffLines.length > page && safeWidth >= 14;
  const innerBudget = Math.max(1, safeWidth - (showDiffBar ? 1 : 0));

  for (let i = 0; i < Math.min(page, diffLines.length - clamped); i++) {
    const row = truncateToWidth(diffLines[clamped + i], innerBudget, "…");
    const bar = showDiffBar ? scrollbarChar(diffLines.length, page, clamped, i, theme, true) : "";
    const pad = showDiffBar ? " ".repeat(Math.max(0, innerBudget - visibleWidth(row))) : "";
    lines.push(row + pad + bar);
  }

  lines.push(rule(theme, safeWidth));
  const hint = visibleWidth(m.changes.keys) <= safeWidth ? m.changes.keys : "←→  ↑↓  Esc";
  lines.push(fit(theme.fg("dim", hint)));
  if (framed) lines.push(rule(theme, safeWidth, "border"));
  return {
    lines: lines.slice(0, safeHeight),
    layout: { fileStartY, fileStartIndex, fileVisibleCount },
    maxOffset,
    page,
  };
}

export function openDiffReviewer(
  ctx: ExtensionContext,
  records: readonly FileChangeRecord[],
): Promise<void> {
  return ctx.ui.custom<void>((tui, theme, keys, done) => {
    let selectedIndex = 0;
    let offset = 0;
    let maxOffset = 0;
    let page = 1;
    let lastLayout: DiffReviewerLayout | undefined;

    function selectFile(next: number) {
      if (!records.length) return;
      const clamped = (next + records.length) % records.length;
      if (clamped !== selectedIndex) {
        selectedIndex = clamped;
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
        const rendered = renderDiffReviewer(width, tui.terminal.rows, theme, records, selectedIndex, offset);
        lastLayout = rendered.layout;
        maxOffset = rendered.maxOffset;
        page = rendered.page;
        return rendered.lines;
      },
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel") || data === "q") return done();
        if (matchesKey(data, "left") || matchesKey(data, "shift+tab") || data === "[") selectFile(selectedIndex - 1);
        else if (matchesKey(data, "right") || matchesKey(data, "tab") || data === "]") selectFile(selectedIndex + 1);
        else if (keys.matches(data, "tui.select.up") || data === "k") scroll(offset - 1);
        else if (keys.matches(data, "tui.select.down") || data === "j") scroll(offset + 1);
        else if (matchesKey(data, "pageUp")) scroll(offset - page);
        else if (matchesKey(data, "pageDown")) scroll(offset + page);
        else if (matchesKey(data, "home")) scroll(0);
        else if (matchesKey(data, "end")) scroll(maxOffset);
        else return;
        tui.requestRender();
      },
      handleMouse(event: TuiMouseEvent) {
        if (event.type === "wheel" && event.wheelDelta) {
          scroll(offset + (event.wheelDelta < 0 ? -3 : 3));
          return { handled: true, render: true };
        }
        if (event.button === "left" && (event.type === "click" || event.type === "press") && lastLayout) {
          const row = event.y - lastLayout.fileStartY;
          if (row >= 0 && row < lastLayout.fileVisibleCount) {
            selectFile(lastLayout.fileStartIndex + row);
            return { handled: true, render: true };
          }
        }
        return undefined;
      },
    };
  }, { blocked: { kind: "question", message: t().changes.title } });
}
