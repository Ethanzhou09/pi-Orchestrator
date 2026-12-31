import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { decodeKittyPrintable, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { AskQuestion } from "./contracts.ts";
import { t } from "./i18n.ts";
import { plain } from "./terminal-text.ts";
import { formatLiveElapsed, highlightRow, renderCard, rule, styleBold, type TuiTheme } from "./tui-chrome.ts";

export type AskUserAnswer = {
  question: string;
  selected: string[];
  customText?: string;
};

export type AskUserResponse =
  | { status: "answered"; answers: AskUserAnswer[] }
  | { status: "cancelled" };

export type QuestionState = {
  qIndex: number;
  cursor: number;
  selected: Set<number>;
  typing: boolean;
  customText: string;
  answers: AskUserAnswer[];
};

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const recommendedPrefix = /^\((Recommended|推荐)\)\s*/i;

function styleOptionLabel(option: string, theme: TuiTheme, active: boolean, m: ReturnType<typeof t>): string {
  const clean = plain(option);
  const match = clean.match(recommendedPrefix);
  if (!match) return theme.fg(active ? "text" : "muted", active ? styleBold(theme, clean) : clean);
  const rest = clean.slice(match[0].length);
  return theme.fg("success", `(${m.ask.recommended}) `) + theme.fg(active ? "text" : "muted", active ? styleBold(theme, rest) : rest);
}

export function renderQuestionCard(
  width: number,
  height: number,
  theme: TuiTheme,
  questions: readonly AskQuestion[],
  state: QuestionState,
  m = t(),
  remainingMs?: number,
): { lines: string[]; optionStartY: number; optionCount: number } {
  const safeWidth = Math.max(12, width);
  const q = questions[Math.min(state.qIndex, Math.max(0, questions.length - 1))];
  const card = safeWidth >= 24;
  const innerWidth = card ? safeWidth - 4 : safeWidth;
  const body: string[] = [];

  const title = theme.fg("accent", styleBold(theme, m.ask.title));
  const progress = questions.length > 1 ? theme.fg("dim", " · ") + theme.fg("muted", m.ask.progress(state.qIndex + 1, questions.length)) : "";
  const timer = remainingMs !== undefined && remainingMs > 0
    ? theme.fg(remainingMs <= 30_000 ? "warning" : "dim", formatLiveElapsed(remainingMs))
    : "";
  const leftHead = title + progress;
  const gap = timer ? Math.max(1, innerWidth - visibleWidth(leftHead) - visibleWidth(timer)) : 0;
  body.push(truncateToWidth(timer && visibleWidth(leftHead) + visibleWidth(timer) + 1 <= innerWidth ? leftHead + " ".repeat(gap) + timer : leftHead, innerWidth, "…"));
  body.push(rule(theme, innerWidth));

  for (const line of wrapTextWithAnsi(theme.fg("text", styleBold(theme, plain(q.question))), innerWidth)) {
    body.push(truncateToWidth(line, innerWidth, "…"));
  }
  body.push("");

  const optionStartY = (card ? 1 : 0) + body.length;
  const optionCount = q.options.length + 1;
  const multi = Boolean(q.multiSelect);
  for (let i = 0; i < optionCount; i++) {
    const active = i === state.cursor;
    const isOther = i === q.options.length;
    const num = `${i + 1}. `;
    const marker = multi && !isOther ? (state.selected.has(i) ? theme.fg("success", "[✓] ") : theme.fg("dim", "[ ] ")) : "";
    const prefix = active ? theme.fg("accent", "▸ ") : "  ";
    let label: string;
    if (isOther) {
      if (state.typing) {
        label = theme.fg("accent", m.ask.otherPrompt + ": ") + theme.fg("text", state.customText) + theme.fg("accent", "▏");
      } else {
        label = theme.fg(active ? "text" : "muted", m.ask.other);
      }
    } else {
      label = styleOptionLabel(q.options[i], theme, active, m);
    }
    const line = prefix + theme.fg("dim", num) + marker + label;
    body.push(active ? highlightRow(theme, line, innerWidth) : truncateToWidth(line, innerWidth, "…"));
  }

  body.push(rule(theme, innerWidth));
  const rawHint = state.typing ? m.ask.inputKeys : m.ask.keys(multi);
  const hint = visibleWidth(rawHint) <= innerWidth ? rawHint : "↑↓  Enter  Esc";
  body.push(truncateToWidth(theme.fg("dim", hint), innerWidth, "…"));

  const lines = card ? renderCard(body, safeWidth, theme, { borderColor: "borderAccent" }) : body;
  return {
    lines: lines.slice(0, Math.max(1, height)),
    optionStartY,
    optionCount,
  };
}

function promptFallback(
  ctx: ExtensionContext,
  questions: readonly AskQuestion[],
  signal: AbortSignal,
): Promise<AskUserResponse> {
  return (async () => {
    const m = t();
    const answers: AskUserAnswer[] = [];
    for (const q of questions) {
      signal.throwIfAborted();
      const choices = [...q.options, m.ask.other];
      const picked = await ctx.ui.select(plain(q.question), choices, { signal });
      if (!picked) return { status: "cancelled" as const };
      if (picked === m.ask.other) {
        const custom = await ctx.ui.input(m.ask.otherPrompt, "", { signal });
        if (custom === undefined) return { status: "cancelled" as const };
        answers.push({ question: q.question, selected: [], customText: custom.trim() });
      } else {
        answers.push({ question: q.question, selected: [picked] });
      }
    }
    return { status: "answered" as const, answers };
  })().catch(() => ({ status: "cancelled" as const }));
}

export function promptUserQuestions(
  ctx: Pick<ExtensionContext, "hasUI" | "mode" | "ui">,
  questions: readonly AskQuestion[],
  signal: AbortSignal,
  deadlineAt?: number,
): Promise<AskUserResponse> {
  if (!questions.length || !ctx.hasUI || ctx.mode === "print") {
    return Promise.resolve({ status: "cancelled" });
  }
  if (signal.aborted) return Promise.resolve({ status: "cancelled" });
  if (ctx.mode !== "tui") return promptFallback(ctx as ExtensionContext, questions, signal);

  return ctx.ui.custom<AskUserResponse>((tui, theme, keys, done) => {
    const state: QuestionState = {
      qIndex: 0,
      cursor: 0,
      selected: new Set(),
      typing: false,
      customText: "",
      answers: [],
    };
    let lastOptionStartY = 0;
    let lastOptionCount = 0;
    let settled = false;
    const finish = (res: AskUserResponse) => {
      if (settled) return;
      settled = true;
      if (timer) clearInterval(timer);
      signal.removeEventListener("abort", onAbort);
      done(res);
    };
    const onAbort = () => finish({ status: "cancelled" });
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = deadlineAt ? setInterval(() => tui.requestRender(), 1000) : undefined;
    timer?.unref?.();

    const currentQuestion = () => questions[state.qIndex];

    function advance(answer: AskUserAnswer) {
      state.answers.push(answer);
      if (state.qIndex + 1 >= questions.length) {
        finish({ status: "answered", answers: state.answers });
        return;
      }
      state.qIndex++;
      state.cursor = 0;
      state.selected.clear();
      state.typing = false;
      state.customText = "";
    }

    function submitCurrent() {
      const q = currentQuestion();
      const isOther = state.cursor === q.options.length;
      if (state.typing) {
        const text = state.customText.trim();
        if (!text) return;
        const selected = q.multiSelect ? [...state.selected].sort((a, b) => a - b).map(i => q.options[i]) : [];
        advance({ question: q.question, selected, customText: text });
        return;
      }
      if (isOther) {
        state.typing = true;
        return;
      }
      if (q.multiSelect) {
        const selected = [...state.selected].sort((a, b) => a - b).map(i => q.options[i]);
        if (!selected.length) selected.push(q.options[state.cursor]);
        advance({ question: q.question, selected });
        return;
      }
      advance({ question: q.question, selected: [q.options[state.cursor]] });
    }

    function handleOptionKey(index: number) {
      const q = currentQuestion();
      if (index < 0 || index > q.options.length) return;
      state.cursor = index;
      if (index === q.options.length) {
        state.typing = true;
        return;
      }
      if (q.multiSelect) {
        if (state.selected.has(index)) state.selected.delete(index);
        else state.selected.add(index);
        return;
      }
      advance({ question: q.question, selected: [q.options[index]] });
    }

    return {
      capturesViewportInput: true,
      invalidate() {},
      dispose() {
        if (timer) clearInterval(timer);
        signal.removeEventListener("abort", onAbort);
      },
      render(width) {
        const remaining = deadlineAt ? Math.max(0, deadlineAt - Date.now()) : undefined;
        const rendered = renderQuestionCard(width, tui.terminal.rows, theme, questions, state, t(), remaining);
        lastOptionStartY = rendered.optionStartY;
        lastOptionCount = rendered.optionCount;
        return rendered.lines;
      },
      handleInput(data) {
        const q = currentQuestion();
        const optionCount = q.options.length + 1;
        if (state.typing) {
          if (keys.matches(data, "tui.select.cancel")) {
            state.typing = false;
            tui.requestRender();
            return;
          }
          if (keys.matches(data, "tui.select.confirm")) {
            submitCurrent();
            tui.requestRender();
            return;
          }
          if (matchesKey(data, "backspace") || data === "\x7f" || data === "\x08") {
            const last = graphemes.segment(state.customText).containing(state.customText.length - 1);
            if (last) state.customText = state.customText.slice(0, last.index);
            tui.requestRender();
            return;
          }
          const printable = decodeKittyPrintable(data) ??
            (data && !/[\x00-\x1f\x7f-\x9f]/.test(data) ? data : undefined);
          if (printable) {
            state.customText += printable;
            tui.requestRender();
          }
          return;
        }
        if (keys.matches(data, "tui.select.cancel")) return finish({ status: "cancelled" });
        if (keys.matches(data, "tui.select.confirm")) submitCurrent();
        else if (keys.matches(data, "tui.select.up") || data === "k") {
          state.cursor = (state.cursor - 1 + optionCount) % optionCount;
        } else if (keys.matches(data, "tui.select.down") || data === "j") {
          state.cursor = (state.cursor + 1) % optionCount;
        } else if (data === " " && q.multiSelect && state.cursor < q.options.length) {
          if (state.selected.has(state.cursor)) state.selected.delete(state.cursor);
          else state.selected.add(state.cursor);
        } else if (/^[1-9]$/.test(data)) {
          handleOptionKey(Number(data) - 1);
        } else return;
        tui.requestRender();
      },
      handleMouse(event: TuiMouseEvent) {
        if (event.button === "left" && (event.type === "click" || event.type === "press")) {
          const row = event.y - lastOptionStartY;
          if (row >= 0 && row < lastOptionCount) {
            handleOptionKey(row);
            return { handled: true, render: true };
          }
        }
        return undefined;
      },
    };
  }, { blocked: { kind: "question", message: plain(questions[0].question) } });
}
