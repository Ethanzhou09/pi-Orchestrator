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
  return ms >= 3000 ? " · " + formatDuration(ms) : "";
}

// Trim the middle first. Keep the worker ID and the outcome (especially an exit code).
function line(width: number, prefix: string, subject: string, suffix = "") {
  const room = width - visibleWidth(prefix);
  const tail = truncateToWidth(suffix, Math.max(0, room), "…");
  return truncateToWidth(prefix + fitMiddle(subject, room - visibleWidth(tail)) + tail, width, "…");
}

function operationRow(op: Operation, { width, theme, m }: Layout) {
  const w = m.workflow;
  const interrupted = op.state === "interrupted";
  const failed = op.error || (op.exitCode != null && op.exitCode !== 0);
  const shell = isShellTool(op.tool) ? op.tool : undefined;
  const uncertain = interrupted || (!failed && shell && op.exitCode == null);
  const prefix = uncertain ? "? " : failed ? "× " : "✓ ";
  const color = uncertain ? "warning" : failed ? "error" : "success";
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
  return theme.fg(color, line(width, prefix, subject, suffix && " · " + suffix));
}

function workerRow(row: WorkerRow, { width, theme, m }: Layout, expanded: boolean) {
  const w = m.workflow;
  const { phase, mode, operation, file, preparing } = row;
  const urgent = phase === "failed" || phase === "retry" || phase === "recovery";
  const color = urgent ? "warning" : phase === "finished" ? "dim" : "muted";
  const prefix = (urgent ? "! " : "  ") + row.id + " ";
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
  return theme.fg(color, line(width, prefix, target, suffix + (showSample ? sample : "")));
}

export function batchLines(batch: WorkerBatch, layout: Layout, expanded: boolean, limit = FOLDED_ROWS) {
  const { theme, m, width } = layout;
  const { rows, finished, background, failed } = batch;
  const pending = finished === rows.length && rows.some((r) => r.phase === "staged" || r.phase === "publishing");
  const title = pending ? m.workflow.pendingWrites : m.workflow.batch(finished, rows.length, background);
  const failures = failed ? " · " + m.workflow.workerFailures(failed) : "";
  const done = finished === rows.length && !pending;
  const mark = failed ? "! " : done ? "✓ " : "● ";
  const head = theme.fg(failed ? "warning" : done ? "success" : "accent", line(width, mark, title, failures));
  const show = expanded ? rows : visibleWorkers(rows, limit - 1);
  return [head, ...show.map((row) => workerRow(row, layout, expanded))];
}

function workerSummary(workers: WorkerCounts, { m, width, theme }: Layout) {
  const failures = workers.failed ? " · " + m.workflow.workerFailures(workers.failed) : "";
  const headline = line(
    width,
    failures ? "! " : "✓ ",
    m.workflow.batch(workers.finished, workers.total, false),
    failures
  );
  return theme.fg(failures ? "warning" : "success", headline);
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
  }
  if (operation) {
    const count = batchProgress ? " · " + m.workflow.batchCount(batchProgress.completed, batchProgress.total) : "";
    const details = activity.operationDetail ? " " + plain(activity.operationDetail) : "";
    const time = elapsed(activity.operationStartedAt);
    lines.push(theme.fg("accent", line(width, "→ ", displayText(operation) + details, time + count)));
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
      lines.push(theme.fg("muted", line(width, "  │ ", text)));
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
  if (status === "planned") return [theme.fg("accent", label(w.statusLabels.planned))];
  if (status === "steered" || status === "partial" || issue || delivery === "interrupted") {
    const reason = details.failureReason && diagnosticText(details.failureReason, 480);
    const check = issue?.check;
    const summary = check
      ? line(width, "! ", commandLabel(check.preview, check.tool, 160), " · " + m.audit.states[check.state])
      : delivery === "interrupted"
        ? "! " + m.ext.delivery.interrupted
        : reason
          ? "! " + reason
          : w.statusLabels[status];
    const head = issue?.operation ? row(issue.operation) : theme.fg("warning", label(summary));
    return file ? [head, row(file)] : [head];
  }
  if (workers) {
    const last = command ?? file;
    const summary = workerSummary(workers, layout);
    return last ? [summary, row(last)] : [summary];
  }
  const last = operations.at(-1);
  if (status === "answered" && !last) return [];
  if (last && !file && !command && operations.length === 1 && !details.commandChecks?.length) return [row(last)];
  const lines: string[] = [];
  if (file) lines.push(row(file));
  if (command) lines.push(row(command));
  if (status === "accepted" && lines.length === 2) {
    const accepted = " · " + m.ext.statusNames.accepted;
    if (visibleWidth(lines[0]) + visibleWidth(accepted) <= width) lines[0] += theme.fg("success", accepted);
  }
  if (!lines.length || (status === "accepted" && lines.length < 2)) {
    const text = status === "answered" ? "✓ " + w.toolCallsCount(operations.length) : w.statusLabels[status];
    lines.push(theme.fg("success", label(text)));
  }
  return lines;
}

export function compactRows(details: WorkflowDetails, layout: Layout, keys: KeybindingHints) {
  const lines = details.status === "running" ? liveRows(details, layout) : finishedRows(details, layout);
  if (!lines.length) return lines;
  const { width, m, theme } = layout;
  const room = width - visibleWidth(lines[0]);
  const hint = keys.keyHint?.("app.tools.expand", m.workflow.expandHint);
  const key = hint && visibleWidth(hint) + 2 <= room ? hint : keys.keyText?.("app.tools.expand");
  if (key && visibleWidth(key) + 2 <= room) lines[0] += " ".repeat(room - visibleWidth(key)) + theme.fg("dim", key);
  return lines;
}
