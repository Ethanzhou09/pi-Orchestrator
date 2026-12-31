import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { Plan } from "./contracts.ts";
import { waitForReadOnly } from "./deadline.ts";
import { maskCommand, maskCredentials } from "./diagnostics.ts";
import { t } from "./i18n.ts";
import { modelName, type Profile } from "./profile.ts";
import { formatLiveElapsed, rule, scrollbarChar, styleBg, styleBold, type TuiTheme } from "./tui-chrome.ts";

type DialogContext = Pick<ExtensionToolContext, "ui" | "mode" | "hasUI">;
export type Approval = { decision: "approved" | "declined" | "unavailable" | "interrupted"; waitMs: number };

/** Keep model text out of the dialog controls. Command boundaries and newlines must remain visible. */
function displayLine(text: string) {
  return replaceControlCharacters(stripTerminalSequences(text)).replace(/[\u202a-\u202e\u2066-\u2069]/g, "");
}

export function planPreview(plan: Plan, m = t()) {
  const steps = plan.steps.map(step => maskCredentials(displayLine(step)).trim());
  const criteria = plan.criteria.map(item => maskCredentials(displayLine(item)).trim());
  const lines = [
    m.mode.steps,
    ...steps.map((step, i) => (i + 1) + ". " + step),
    "",
    m.workflow.criteriaHeader,
    ...criteria.map((item, i) => "C" + (i + 1) + " · " + item),
  ];
  for (const { criterion, path, content } of plan.requiredFiles ?? []) {
    const literal = displayLine(JSON.stringify(maskCredentials(content)));
    lines.push(criterion + " · " + displayLine(JSON.stringify(maskCredentials(path))) + " = " + literal);
  }
  if (plan.independent) lines.push(m.run.independent);
  if (plan.requiredCommands?.length) {
    lines.push("", m.mode.commands);
    for (const { criterion, tool, command } of plan.requiredCommands) {
      lines.push(criterion + " · " + tool + " · " + displayLine(JSON.stringify(maskCommand(command, tool))));
    }
  }
  return { steps, criteria, text: lines.join("\n") };
}

function styleBodyLine(raw: string, index: number, theme: TuiTheme, m: ReturnType<typeof t>): string {
  if (!raw) return "";
  if (index === 0) return theme.fg("warning", raw);
  if (raw === m.mode.steps || raw === m.workflow.criteriaHeader || raw === m.mode.commands || raw === m.run.independent) {
    return theme.fg("accent", styleBold(theme, raw));
  }
  const stepMatch = raw.match(/^(\d+\.\s+)(.*)$/);
  if (stepMatch) return theme.fg("accent", stepMatch[1]) + theme.fg("text", stepMatch[2]);
  const itemMatch = raw.match(/^(C\d+)(\s+·\s+)(.*)$/);
  if (itemMatch) return theme.fg("accent", itemMatch[1]) + theme.fg("dim", itemMatch[2]) + theme.fg("text", itemMatch[3]);
  return theme.fg("text", raw);
}

/** TUI dialogs can be taller than the terminal. Keep both choices on screen while the plan scrolls. */
function showPlan(ctx: DialogContext, body: string, signal: AbortSignal, m: ReturnType<typeof t>, deadlineAt?: number) {
  return ctx.ui.custom<boolean>((tui, theme, keys, done) => {
    let run = false;
    let offset = 0;
    let page = 1;
    let width = 0;
    let lines: string[] = [];
    let choiceY = -1;
    let keepRange: [number, number] = [0, 0];
    let runRange: [number, number] = [0, 0];
    const cancel = () => done(false);
    signal.addEventListener("abort", cancel, { once: true });
    const timer = deadlineAt !== undefined ? setInterval(() => {
      if (!signal.aborted) tui.requestRender();
    }, 1000) : undefined;
    timer?.unref?.();
    const scroll = (next: number) => { offset = Math.max(0, Math.min(next, Math.max(0, lines.length - page))); };
    return {
      capturesViewportInput: true,
      dispose() {
        signal.removeEventListener("abort", cancel);
        if (timer) clearInterval(timer);
      },
      invalidate() { width = 0; },
      render(cols) {
        const rows = tui.terminal.rows;
        const framed = rows >= 18;
        const bodyWidth = Math.max(2, cols - 3);
        if (cols !== width) {
          width = cols;
          lines = body.split("\n").flatMap((raw, idx) => {
            if (!raw) return [""];
            const styled = styleBodyLine(raw, idx, theme, m);
            return wrapTextWithAnsi(styled, bodyWidth);
          });
        }
        // Account for Pi's surrounding viewport rows (footer/spacers) so choices always stay on screen.
        const chromeRows = (framed ? 3 : 0) + 9;
        page = Math.max(1, Math.min(22, rows - chromeRows));
        scroll(offset);

        const out: string[] = [];
        if (framed) out.push(rule(theme, cols, "borderAccent"));

        const posText = lines.length > page ? ` ${offset + 1}–${offset + page}/${lines.length}` : "";
        let countdown = "";
        if (deadlineAt !== undefined) {
          const leftMs = Math.max(0, deadlineAt - Date.now());
          const leftSec = Math.ceil(leftMs / 1000);
          const color = leftSec <= 5 ? "error" : leftSec <= 15 ? "warning" : "dim";
          countdown = theme.fg(color, m.mode.remaining(formatLiveElapsed(leftMs)));
        }
        const title = theme.fg("accent", styleBold(theme, m.mode.title)) + theme.fg("dim", posText);
        const rightMeta = countdown;
        const gap = rightMeta ? Math.max(1, cols - visibleWidth(title) - visibleWidth(rightMeta)) : 0;
        out.push(truncateToWidth(title + (rightMeta ? " ".repeat(gap) + rightMeta : ""), cols, "…"));

        const showBar = lines.length > page && cols >= 12;
        const rail = theme.fg("borderMuted", "│ ");
        const innerBudget = Math.max(1, cols - 2 - (showBar ? 1 : 0));
        for (let i = 0; i < Math.min(page, lines.length - offset); i++) {
          const line = truncateToWidth(lines[offset + i], innerBudget, "…");
          const bar = showBar ? scrollbarChar(lines.length, page, offset, i, theme, true) : "";
          const pad = showBar ? " ".repeat(Math.max(0, innerBudget - visibleWidth(line))) : "";
          out.push(rail + line + pad + bar);
        }

        if (framed) out.push(rule(theme, cols, "borderMuted"));

        const keepLabel = (run ? "  " : "▸ ") + m.mode.keep + " ";
        const runLabel = (run ? "▸ " : "  ") + m.mode.run + " ";
        const keepStyled = !run
          ? styleBg(theme, "selectedBg", theme.fg("accent", styleBold(theme, keepLabel)))
          : theme.fg("muted", keepLabel);
        const runStyled = run
          ? styleBg(theme, "selectedBg", theme.fg("warning", styleBold(theme, runLabel)))
          : theme.fg("muted", runLabel);
        const spacer = "   ";
        const choicesLine = keepStyled + spacer + runStyled;
        choiceY = out.length;
        keepRange = [0, visibleWidth(keepLabel)];
        runRange = [visibleWidth(keepLabel) + spacer.length, visibleWidth(keepLabel) + spacer.length + visibleWidth(runLabel)];
        const compact = "← " + (run ? m.mode.run : m.mode.keep) + " →";
        out.push(truncateToWidth(visibleWidth(choicesLine) <= cols ? choicesLine : theme.fg(run ? "warning" : "accent", compact), cols, "…"));

        const hint = visibleWidth(m.mode.keys) <= cols ? m.mode.keys : "↑↓  ←→  Tab  Enter  Esc";
        out.push(truncateToWidth(theme.fg("dim", hint), cols, "…"));
        if (framed) out.push(rule(theme, cols, "border"));
        return out;
      },
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel")) return cancel();
        if (keys.matches(data, "tui.select.confirm")) return done(run && !signal.aborted);
        if (matchesKey(data, "left")) run = false;
        else if (matchesKey(data, "right")) run = true;
        else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) run = !run;
        else if (keys.matches(data, "tui.select.up") || data === "k") scroll(offset - 1);
        else if (keys.matches(data, "tui.select.down") || data === "j") scroll(offset + 1);
        else if (matchesKey(data, "pageUp")) scroll(offset - page);
        else if (matchesKey(data, "pageDown")) scroll(offset + page);
        else if (matchesKey(data, "home")) scroll(0);
        else if (matchesKey(data, "end")) scroll(lines.length);
        else return;
        tui.requestRender();
      },
      handleMouse(event: TuiMouseEvent) {
        if (event.type === "wheel" && event.wheelDelta) {
          scroll(offset + (event.wheelDelta < 0 ? -3 : 3));
          return { handled: true, render: true };
        }
        if (event.button === "left" && (event.type === "click" || event.type === "press") && event.y === choiceY) {
          if (event.x >= keepRange[0] && event.x < keepRange[1]) {
            if (!run) { done(false); return { handled: true, render: true }; }
            run = false;
            return { handled: true, render: true };
          }
          if (event.x >= runRange[0] && event.x < runRange[1]) {
            if (run) { done(!signal.aborted); return { handled: true, render: true }; }
            run = true;
            return { handled: true, render: true };
          }
        }
        return undefined;
      },
    };
  }, { blocked: { kind: "permission", message: m.mode.title } });
}

export function canAsk(ctx: DialogContext) {
  return ctx.hasUI && (ctx.mode === "tui" || ctx.mode === "rpc");
}

export async function confirmPlan(
  ctx: DialogContext,
  profile: Profile,
  preview: string,
  signal: AbortSignal,
  m = t(),
  deadlineAt?: number,
) {
  const scope = m.mode.scope(displayLine(modelName(profile.executor)), profile.maxRepairRounds);
  const body = scope + "\n\n" + preview;
  const approved = await waitForReadOnly(signal, () => ctx.mode === "tui"
    ? showPlan(ctx, body, signal, m, deadlineAt)
    : ctx.ui.confirm(m.mode.title, body, { signal }));
  signal.throwIfAborted();
  return approved === true;
}
