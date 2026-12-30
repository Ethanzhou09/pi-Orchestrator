import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { Plan } from "./contracts.ts";
import { waitForReadOnly } from "./deadline.ts";
import { maskCommand, maskCredentials } from "./diagnostics.ts";
import { t } from "./i18n.ts";
import { modelName, type Profile } from "./profile.ts";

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
  for (const {criterion, path, content} of plan.requiredFiles ?? []) {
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

/** TUI dialogs can be taller than the terminal. Keep both choices on screen while the plan scrolls. */
function showPlan(ctx: DialogContext, body: string, signal: AbortSignal, m: ReturnType<typeof t>) {
  return ctx.ui.custom<boolean>((tui, theme, keys, done) => {
    let run = false;
    let offset = 0;
    let page = 1;
    let width = 0;
    let lines: string[] = [];
    const cancel = () => done(false);
    signal.addEventListener("abort", cancel, { once: true });
    const scroll = (next: number) => { offset = Math.max(0, Math.min(next, lines.length - page)); };
    return {
      capturesViewportInput: true,
      dispose() { signal.removeEventListener("abort", cancel); },
      invalidate() { width = 0; },
      render(cols) {
        if (cols !== width) {
          width = cols;
          lines = body.split("\n").flatMap(line => line ? wrapTextWithAnsi(line, Math.max(2, width - 2)) : [""]);
        }
        page = Math.max(1, Math.min(22, tui.terminal.rows - 9));
        scroll(offset);
        const position = lines.length > page ? " " + (offset + 1) + "–" + (offset + page) + "/" + lines.length : "";
        const option = (label: string, active: boolean) => active ? theme.fg("accent", theme.bold("▸ " + label)) : theme.fg("muted", "  " + label);
        const choices = option(m.mode.keep, !run) + "   " + option(m.mode.run, run);
        const compact = "← " + (run ? m.mode.run : m.mode.keep) + " →";
        const hint = visibleWidth(m.mode.keys) <= cols ? m.mode.keys : "↑↓  ←→  Enter  Esc";
        return [
          theme.fg("accent", theme.bold(m.mode.title)) + theme.fg("dim", position),
          ...lines.slice(offset, offset + page).map(line => theme.fg("muted", "│ ") + line),
          visibleWidth(choices) <= cols ? choices : theme.fg("accent", compact),
          theme.fg("dim", hint),
        ].map(line => truncateToWidth(line, cols, "…"));
      },
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel")) return cancel();
        if (keys.matches(data, "tui.select.confirm")) return done(run && !signal.aborted);
        if (matchesKey(data, "left")) run = false;
        else if (matchesKey(data, "right")) run = true;
        else if (keys.matches(data, "tui.select.up")) scroll(offset - 1);
        else if (keys.matches(data, "tui.select.down")) scroll(offset + 1);
        else if (matchesKey(data, "pageUp")) scroll(offset - page);
        else if (matchesKey(data, "pageDown")) scroll(offset + page);
        else if (matchesKey(data, "home")) scroll(0);
        else if (matchesKey(data, "end")) scroll(lines.length);
        else return;
        tui.requestRender();
      },
      handleMouse(event: TuiMouseEvent) {
        if (event.type !== "wheel" || !event.wheelDelta) return;
        scroll(offset + (event.wheelDelta < 0 ? -3 : 3));
        return { handled: true, render: true };
      },
    };
  }, { blocked: { kind: "permission", message: m.mode.title } });
}

export function canAsk(ctx: DialogContext) {
  return ctx.hasUI && (ctx.mode === "tui" || ctx.mode === "rpc");
}

export async function confirmPlan(ctx: DialogContext, profile: Profile, preview: string, signal: AbortSignal, m = t()) {
  const scope = m.mode.scope(displayLine(modelName(profile.executor)), profile.maxRepairRounds);
  const body = scope + "\n\n" + preview;
  const approved = await waitForReadOnly(signal, () => ctx.mode === "tui"
    ? showPlan(ctx, body, signal, m)
    : ctx.ui.confirm(m.mode.title, body, { signal }));
  signal.throwIfAborted();
  return approved === true;
}
