import type { KeybindingHints, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { commandLabel, diagnosticText, displayText } from "./diagnostics.ts";
import { formatDuration, formatTokens } from "./format.ts";
import { isShellTool } from "./host-tools.ts";
import type { t } from "./i18n.ts";
import {
  blockingIssue,
  completedFile,
  FOLDED_ROWS,
  logExcerpt,
  taskHighlights,
  visibleWorkers,
} from "./task-presentation.ts";
import { fitMiddle, plain } from "./terminal-text.ts";
import { renderStepSummaryLines } from "./steps-view.ts";
import { formatLiveElapsed } from "./tui-chrome.ts";
import type {
  Activity,
  FinishedDetails,
  Operation,
  WorkerBatch,
  WorkerCounts,
  WorkerRow,
  WorkflowDetails,
} from "./workflow-state.ts";

type Labels = ReturnType<typeof t>;
type Layout = { width: number; theme: Theme; m: Labels };

function elapsed(since?: number) {
  const ms = since ? Date.now() - since : 0;
  return ms >= 3000 ? " · " + formatLiveElapsed(ms) : "";
}

// Trim the middle first. Keep the worker ID and the outcome (especially an exit code).
function line(width: number, prefix: string, subject: string, suffix = "") {
  const room = Math.max(0, width - visibleWidth(prefix));
  const tail = truncateToWidth(suffix, room, "…");
  return truncateToWidth(prefix + fitMiddle(subject, Math.max(0, room - visibleWidth(tail))) + tail, width, "…");
}

function dotLine(
  { width, theme }: Layout,
  icon: string,
  iconColor: "success" | "error" | "warning" | "accent" | "muted" | "dim",
  subject: string,
  subjectColor: "text" | "error" | "warning" | "muted" | "dim",
  suffix = "",
  suffixColor: "dim" | "error" | "warning" | "success" = "dim",
) {
  const prefixWidth = visibleWidth(icon);
  const room = Math.max(0, width - prefixWidth);
  const tailText = truncateToWidth(suffix, room, "…");
  const body = fitMiddle(subject, Math.max(0, room - visibleWidth(tailText)));
  const composed =
    theme.fg(iconColor, icon) +
    theme.fg(subjectColor, body) +
    (tailText ? theme.fg(suffixColor, tailText) : "");
  return truncateToWidth(composed, width, "…");
}

function operationRow(op: Operation, layout: Layout) {
  const { m } = layout;
  const w = m.workflow;
  const interrupted = op.state === "interrupted";
  const failed = op.error || (op.exitCode != null && op.exitCode !== 0);
  const shell = isShellTool(op.tool) ? op.tool : undefined;
  const uncertain = interrupted || (!failed && shell && op.exitCode == null);
  const icon = uncertain ? "? " : failed ? "× " : "✓ ";
  const iconColor = uncertain ? "warning" : failed ? "error" : "success";
  const subjectColor = failed ? "error" : uncertain ? "warning" : "text";
  const target = op.target && shell ? commandLabel(op.target, shell, 200) : displayText(op.target ?? "");
  let subject = [plain(op.tool), target].filter(Boolean).join(" ");
  let suffix = "";
  if (interrupted) suffix = w.unknownOutcome;
  else if (shell) {
    subject = target || op.tool;
    if (op.exitCode != null) suffix = w.exitCode(op.exitCode);
    else if (!failed) suffix = m.audit.states.unverified;
  } else if (completedFile(op)) {
    subject = (op.workspaceEffect === "changed" ? w.changedFile : w.writtenFile) + " " + target;
  } else if (!failed && op.workspaceEffect === "unknown") {
    subject = plain(op.tool) + " " + w.returned;
  }
  const suffixColor = failed ? "error" : uncertain ? "warning" : "dim";
  return dotLine(layout, icon, iconColor, subject, subjectColor, suffix && " · " + suffix, suffixColor);
}

function workerRow(row: WorkerRow, { width, theme, m }: Layout, expanded: boolean) {
  const w = m.workflow;
  const { phase, mode, operation, file, preparing } = row;
  const urgent = phase === "failed" || phase === "retry" || phase === "recovery";
  const icon = urgent ? "! " : "  ";
  const iconColor = phase === "failed" ? "error" : urgent ? "warning" : "dim";
  const textColor = urgent ? "warning" : phase === "finished" ? "dim" : "muted";
  const prefix = icon + row.id + " ";
  const action = expanded || phase === "tool" || phase === "publishing" ? operation : undefined;
  const target = action || row.draft?.file || file || operation || w.workerMode[mode];
  const draft =
    preparing && Object.hasOwn(w.preparing, preparing) ? w.preparing[preparing as keyof typeof w.preparing] : undefined;
  const state = (phase === "generating" && draft) || w.workerPhase[phase];
  const time = phase === "waiting" || phase === "tool" || phase === "publishing" ? elapsed(row.since) : "";
  const sample =
    expanded && row.context
      ? " · " +
        (row.context.estimated ? "~" : "") +
        formatTokens(row.context.tokens) +
        "/" +
        formatTokens(row.context.window)
      : "";
  const count =
    phase === "generating" && row.draft?.contentChars !== undefined ? " · " + w.streamed(row.draft.contentChars) : "";
  const suffix = " · " + state + (visibleWidth(prefix + state + count + time) + 10 <= width ? count : "") + time;
  const showSample = sample && visibleWidth(prefix + suffix + sample) + 8 <= width;
  const body = fitMiddle(target, Math.max(0, width - visibleWidth(prefix) - visibleWidth(suffix + (showSample ? sample : ""))));
  return truncateToWidth(
    theme.fg(iconColor, icon) + theme.fg(textColor, row.id + " " + body) + theme.fg("dim", suffix + (showSample ? sample : "")),
    width,
    "…",
  );
}

export function batchLines(batch: WorkerBatch, layout: Layout, expanded: boolean, limit = FOLDED_ROWS) {
  const { m } = layout;
  const { rows, finished, background, failed } = batch;
  const pending = finished === rows.length && rows.some((r) => r.phase === "staged" || r.phase === "publishing");
  const title = pending ? m.workflow.pendingWrites : m.workflow.batch(finished, rows.length, background);
  const failures = failed ? " · " + m.workflow.workerFailures(failed) : "";
  const done = finished === rows.length && !pending;
  const icon = failed ? "! " : done ? "✓ " : "● ";
  const iconColor = failed ? "warning" : done ? "success" : "accent";
  const head = dotLine(layout, icon, iconColor, title, "text", failures, failed ? "warning" : "dim");
  const show = expanded ? rows : visibleWorkers(rows, limit - 1);
  return [head, ...show.map((row) => workerRow(row, layout, expanded))];
}

function workerSummary(workers: WorkerCounts, layout: Layout) {
  const { m } = layout;
  const failures = workers.failed ? " · " + m.workflow.workerFailures(workers.failed) : "";
  return dotLine(
    layout,
    failures ? "! " : "✓ ",
    failures ? "warning" : "success",
    m.workflow.batch(workers.finished, workers.total, false),
    "text",
    failures,
    failures ? "warning" : "dim",
  );
}

function liveRows(activity: Activity, layout: Layout) {
  const { theme, width, m } = layout;
  const { workers, workerBatch, operation, batchProgress, operations, toolProgress, recentOutput } = activity;
  const lines: string[] = [];
  if (workerBatch) {
    lines.push(...batchLines(workerBatch, layout, false, operation ? FOLDED_ROWS - 1 : FOLDED_ROWS));
  } else {
    const last = operations.findLast((op) => !op.state);
    const { file, command } = taskHighlights(operations);
    if (command?.error) lines.push(operationRow(command, layout));
    if (workers && workers.finished === workers.total && (last?.workerId || !last))
      lines.push(workerSummary(workers, layout));
    if (file) lines.push(operationRow(file, layout));
    if (command && !command.error) lines.push(operationRow(command, layout));
    if (last && last !== command && last !== file && (!lines.length || last.error))
      lines.push(operationRow(last, layout));
    if (activity.steps?.length && lines.length < FOLDED_ROWS) {
      const done = activity.steps.filter(s => s.status === "done" || s.status === "skipped").length;
      const active = activity.steps.find(s => s.status === "in_progress");
      const tail = active ? " · " + plain(active.title) : "";
      lines.push(dotLine(layout, done === activity.steps.length ? "✓ " : "◐ ", done === activity.steps.length ? "success" : "accent", m.steps.counter(done, activity.steps.length) + tail, "muted"));
    }
  }
  if (operation) {
    const count = batchProgress ? " · " + m.workflow.batchCount(batchProgress.completed, batchProgress.total) : "";
    const details = activity.operationDetail ? " " + plain(activity.operationDetail) : "";
    const time = elapsed(activity.operationStartedAt);
    lines.push(dotLine(layout, "→ ", "accent", displayText(operation) + details, "text", time + count, "dim"));
    for (const pending of batchProgress?.pending ?? []) {
      if (lines.length === FOLDED_ROWS) break;
      if (pending !== operation) lines.push(theme.fg("dim", line(width, "  · ", displayText(pending))));
    }
  }
  const last = operations.at(-1);
  const sameWorker =
    !workerBatch || (workerBatch.rows[0]?.mode === "work" && workerBatch.rows[0].id === last?.workerId);
  const recent = !operation && sameWorker && recentOutput?.id === last?.id ? recentOutput?.output : undefined;
  const output = toolProgress?.output ?? workerBatch?.output ?? recent;
  if (output && lines.length < FOLDED_ROWS) {
    for (const text of logExcerpt(output, FOLDED_ROWS - lines.length, recent ? operations.at(-1) : undefined)) {
      lines.push(theme.fg("borderMuted", "  │ ") + theme.fg("muted", fitMiddle(text, Math.max(0, width - 4))));
    }
  }
  return lines;
}

function finishedRows(details: FinishedDetails, layout: Layout) {
  const { width, m, theme } = layout;
  const { operations, status, workers, delivery } = details;
  const w = m.workflow;
  const { file, command } = taskHighlights(operations);
  const issue = blockingIssue(details);
  const row = (op: Operation) => operationRow(op, layout);
  const label = (text: string) => truncateToWidth(text, width, "…");
  if (status === "planned") return [dotLine(layout, "○ ", "accent", w.statusLabels.planned.replace(/^○\s*/, ""), "text")];
  if (status === "steered" || status === "partial" || issue || delivery === "interrupted") {
    const reason = details.failureReason && diagnosticText(details.failureReason, 480);
    const check = issue?.check;
    const head = issue?.operation
      ? row(issue.operation)
      : check
        ? dotLine(layout, "! ", "warning", commandLabel(check.preview, check.tool, 160), "warning", " · " + m.audit.states[check.state], "warning")
        : delivery === "interrupted"
          ? dotLine(layout, "! ", "warning", m.ext.delivery.interrupted, "warning")
          : reason
            ? dotLine(layout, "! ", "warning", reason, "warning")
            : dotLine(layout, status === "steered" ? "↻ " : "! ", status === "steered" ? "accent" : "warning", w.statusLabels[status].replace(/^[!↻]\s*/, ""), status === "steered" ? "text" : "warning");
    return file ? [head, row(file)] : [head];
  }
  if (workers) {
    const last = command ?? file;
    const summary = workerSummary(workers, layout);
    return last ? [summary, row(last)] : [summary];
  }
  const last = operations.at(-1);
  if (status === "answered" && !last) {
    return details.steps?.length ? renderStepSummaryLines(width, theme, details.steps, details.durationMs, m) : [];
  }
  const lines: string[] = [];
  if (last && !file && !command && operations.length === 1 && !details.commandChecks?.length) {
    lines.push(row(last));
  } else {
    if (file) lines.push(row(file));
    if (command) lines.push(row(command));
    let badgeAdded = false;
    if (status === "accepted" && delivery === "pending") {
      const badge = " · " + m.ext.acceptedDelivering.replace(/^✓\s*/, "");
      if (lines.length === 2 && visibleWidth(lines[0]) + visibleWidth(badge) <= width) {
        lines[0] += theme.fg("dim", badge);
        badgeAdded = true;
      } else if (lines.length < 2) {
        lines.push(dotLine(layout, "✓ ", "success", m.ext.acceptedDelivering.replace(/^✓\s*/, ""), "muted"));
        badgeAdded = true;
      }
    }
    if (!badgeAdded && status === "accepted" && lines.length === 2) {
      const accepted = " · " + m.ext.statusNames.accepted;
      if (visibleWidth(lines[0]) + visibleWidth(accepted) <= width) lines[0] += theme.fg("success", accepted);
    }
    if (!lines.length || (status === "accepted" && lines.length < 2 && !badgeAdded)) {
      if (status === "answered") {
        const target = last?.target ? " · " + plain(last.target) : "";
        const dur = details.durationMs !== undefined ? " · " + formatDuration(details.durationMs) : "";
        lines.push(dotLine(layout, "✓ ", "success", w.toolCallsCount(operations.length), "text", target + dur, "dim"));
      } else {
        lines.push(theme.fg("success", "✓ ") + theme.fg("text", label(w.statusLabels[status].replace(/^✓\s*/, ""))));
      }
    }
  }
  if (details.steps?.length) {
    lines.push(...renderStepSummaryLines(width, theme, details.steps, details.durationMs, m));
  }
  if (details.fileChanges?.length && file) {
    const stat = details.fileChanges.find(fc => plain(fc.path) === plain(file.target ?? ""));
    if (stat && (stat.added > 0 || stat.removed > 0)) {
      const badge = "  " + theme.fg("success", `+${stat.added}`) + " " + theme.fg("error", `-${stat.removed}`);
      if (visibleWidth(lines[0]) + visibleWidth(badge) <= width) lines[0] += badge;
    }
  }
  return lines;
}

export function compactRows(details: WorkflowDetails, layout: Layout, keys: KeybindingHints) {
  const { width, m, theme } = layout;
  const hint = keys.keyHint?.("app.tools.expand", m.workflow.expandHint);
  const fallback = keys.keyText?.("app.tools.expand");
  // Reserve full hint only when at least 30 columns remain for line 0; otherwise prefer compact keyText.
  const candidate = hint && width >= visibleWidth(hint) + 32 ? hint : fallback;
  const key = candidate && width >= visibleWidth(candidate) + 28 ? candidate : undefined;
  const reserve = key ? visibleWidth(key) + 2 : 0;

  const lines = details.status === "running" ? liveRows(details, layout) : finishedRows(details, layout);
  if (!lines.length) return lines;
  if (key) {
    const firstBudget = Math.max(1, width - reserve);
    if (visibleWidth(lines[0]) > firstBudget) {
      const compactLines = details.status === "running"
        ? liveRows(details, { ...layout, width: firstBudget })
        : finishedRows(details, { ...layout, width: firstBudget });
      lines[0] = compactLines[0] ?? lines[0];
    }
    const gap = width - visibleWidth(lines[0]) - visibleWidth(key);
    if (gap >= 2) lines[0] += " ".repeat(gap) + theme.fg("dim", key);
  }
  return lines;
}
