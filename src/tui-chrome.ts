import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type TuiTheme = Pick<Theme, "fg"> & Partial<Pick<Theme, "bg" | "bold">>;

export function styleBg(theme: TuiTheme, token: ThemeBg, text: string): string {
  return typeof theme.bg === "function" ? theme.bg(token, text) : text;
}

export function styleBold(theme: TuiTheme, text: string): string {
  return typeof theme.bold === "function" ? theme.bold(text) : text;
}

export function rule(theme: TuiTheme, width: number, color: ThemeColor = "borderMuted"): string {
  return theme.fg(color, "─".repeat(Math.max(0, width)));
}

export function padToWidth(text: string, width: number): string {
  const safeWidth = Math.max(0, width);
  const clipped = truncateToWidth(text, safeWidth, "…");
  const gap = safeWidth - visibleWidth(clipped);
  return gap > 0 ? clipped + " ".repeat(gap) : clipped;
}

export function highlightRow(theme: TuiTheme, text: string, width: number): string {
  return styleBg(theme, "selectedBg", padToWidth(text, width));
}

export function scrollbarChar(
  total: number,
  visible: number,
  offset: number,
  rowIndex: number,
  theme: TuiTheme,
  focused = true,
): string {
  if (total <= visible || visible < 1) return "";
  const thumbSize = Math.max(1, Math.round((visible * visible) / total));
  const maxOffset = Math.max(1, total - visible);
  const clamped = Math.max(0, Math.min(offset, maxOffset));
  const thumbStart = Math.round((clamped / maxOffset) * (visible - thumbSize));
  return rowIndex >= thumbStart && rowIndex < thumbStart + thumbSize
    ? theme.fg(focused ? "accent" : "muted", "┃")
    : theme.fg("borderMuted", "│");
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Highlight ordered case-insensitive subsequence matches in plain text. */
export function highlightQuery(text: string, query: string, theme: TuiTheme, baseColor?: ThemeColor): string {
  const q = query.trim();
  const wrapBase = (s: string) => (!s ? "" : baseColor ? theme.fg(baseColor, s) : s);
  if (!q) return wrapBase(text);
  const textChars = Array.from(graphemes.segment(text), seg => seg.segment);
  const queryChars = Array.from(graphemes.segment(q), seg => seg.segment.toLowerCase());
  const matches = new Set<number>();
  let qi = 0;
  for (let ti = 0; ti < textChars.length && qi < queryChars.length; ti++) {
    if (textChars[ti].toLowerCase() === queryChars[qi]) {
      matches.add(ti);
      qi++;
    }
  }
  if (qi < queryChars.length) return wrapBase(text);
  let out = "";
  let buffer = "";
  let inMatch = false;
  for (let ti = 0; ti < textChars.length; ti++) {
    const matched = matches.has(ti);
    if (matched !== inMatch && buffer) {
      out += inMatch ? theme.fg("accent", styleBold(theme, buffer)) : wrapBase(buffer);
      buffer = "";
    }
    inMatch = matched;
    buffer += textChars[ti];
  }
  if (buffer) {
    out += inMatch ? theme.fg("accent", styleBold(theme, buffer)) : wrapBase(buffer);
  }
  return out;
}

/** Calm whole-second elapsed formatting for live running timers (avoids decimal jitter on 2s heartbeats). */
export function formatLiveElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  return `${minutes}m ${seconds}s`;
}

/** Wrap lines in a subtle Unicode rounded box when terminal width allows. */
export function renderCard(
  bodyLines: readonly string[],
  width: number,
  theme: TuiTheme,
  options: { borderColor?: ThemeColor; padX?: number } = {},
): string[] {
  const safeWidth = Math.max(1, width);
  if (safeWidth < 20) {
    return bodyLines.map(line => truncateToWidth(line, safeWidth, "…"));
  }
  const color = options.borderColor ?? "borderMuted";
  const padX = Math.max(0, Math.min(options.padX ?? 1, Math.floor((safeWidth - 6) / 2)));
  const inner = Math.max(1, safeWidth - 2 - padX * 2);
  const padStr = " ".repeat(padX);
  const left = theme.fg(color, "│") + padStr;
  const right = padStr + theme.fg(color, "│");
  const top = theme.fg(color, "╭" + "─".repeat(safeWidth - 2) + "╮");
  const bottom = theme.fg(color, "╰" + "─".repeat(safeWidth - 2) + "╯");
  const middle = bodyLines.map(line => left + padToWidth(line, inner) + right);
  return [top, ...middle, bottom];
}
