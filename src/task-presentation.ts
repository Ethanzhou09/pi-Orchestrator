import { WRITE_TOOLS, isShellTool } from "./host-tools.ts";
import type { FinishedDetails, Operation, WorkerRow } from "./workflow-state.ts";

export const FOLDED_ROWS = 5;

export function completedFile(op: Operation): op is Operation & { target: string } {
  return (
    !op.state &&
    !op.error &&
    WRITE_TOOLS.has(op.tool) &&
    !!op.target &&
    (op.workspaceEffect === "write" || op.workspaceEffect === "changed")
  );
}

/** A failed check has precedence over the tail of the log. Never infer a
 * successful write or a passed check from console text or a worker report. */
export function blockingIssue(details: FinishedDetails) {
  const { operations, commandChecks = [] } = details;
  const interrupted = operations.findLast((op) => op.state === "interrupted");
  if (interrupted) return { operation: interrupted };
  if (details.status !== "partial") return;
  const check =
    commandChecks.find((item) => item.state === "failed") ?? commandChecks.find((item) => item.state !== "passed");
  if (check) {
    const operation = check.evidenceId && operations.find((op) => op.id === check.evidenceId);
    return operation && check.state === "failed" ? { operation } : { check };
  }
  const last = operations.at(-1);
  if (last?.error) return { operation: last };
  const { command } = taskHighlights(operations);
  if (command?.error) return { operation: command };
}

/** Preserve the last verified edit and most recent shell outcome across follow-up reads. */
export function taskHighlights(operations: readonly Operation[]) {
  const file = operations.findLast(completedFile);
  // Do not place an older check after a more recent edit.
  const last = operations.findLast((op) => completedFile(op) || (!op.state && isShellTool(op.tool)));
  const command = last !== file ? last : undefined;
  return { file, command };
}

const priority: Record<WorkerRow["phase"], number> = {
  failed: 0,
  retry: 1,
  recovery: 1,
  publishing: 2,
  waiting: 3,
  tool: 4,
  thinking: 4,
  generating: 4,
  staged: 5,
  finished: 6,
};

function before(a: WorkerRow, b: WorkerRow) {
  return priority[a.phase] < priority[b.phase] || (priority[a.phase] === priority[b.phase] && a.since < b.since);
}

/** Stable top-k selection: no sorting the whole batch on each paint. */
export function visibleWorkers(rows: readonly WorkerRow[], limit = FOLDED_ROWS - 1) {
  const result: WorkerRow[] = [];
  let pending: WorkerRow | undefined;
  for (const row of rows) {
    if (row.phase === "finished") continue;
    if (row.phase !== "failed" && (!pending || before(row, pending))) pending = row;
    const index = result.findIndex((other) => before(row, other));
    if (index >= 0) result.splice(index, 0, row);
    else if (result.length < limit) result.push(row);
    if (result.length > limit) result.pop();
  }
  // The failure count is already in the heading. Keep at least one unfinished job visible.
  if (pending && limit > 1 && result.at(-1)?.phase === "failed") result[result.length - 1] = pending;
  // Urgent rows stay at the top. Keep the other selected workers in launch
  // order so they don't trade places on every tool or model transition.
  return result.sort((a, b) =>
    Math.min(priority[a.phase], 2) - Math.min(priority[b.phase], 2) || Number(a.id.slice(1)) - Number(b.id.slice(1))
  );
}

const failure = /^\s*(?:FAIL(?:ED)?\b|[✖×]|error\b|not ok\b)/i;
const summary = /^\s*(?:(?:Tests?|Test Suites?|Test Files)\s*:?\s*\d+|\d+ (?:passed|failed)\b|# (?:pass|fail) \d+)/i;
const pass = /^\s*PASS(?:ED)?\b/i;

/** This only ranks already masked onUpdate lines for display. The ledger and
 * command checks continue to use structured Pi results. */
export function logExcerpt(output: string, limit: number, finished?: Operation) {
  if (limit < 1) return [];
  const lines = output.split("\n").filter((line) => line.trim() && !/^\s*npm notice(?:\s|$)/i.test(line));
  const failed = lines.findLastIndex((line) => failure.test(line));
  const totals = lines.findLastIndex((line) => summary.test(line));
  if (finished) {
    const highlight = finished.error ? failed : totals;
    if (highlight >= 0) return [lines[highlight]];
  }
  if (lines.length <= limit) return lines;
  // Keep a failure even when other tests pass afterwards. Fill remaining
  // space from the rolling tail, preserving the order of the original log.
  const selected = new Set<number>();
  if (failed >= 0) selected.add(failed);
  if (totals >= 0 && selected.size < limit) selected.add(totals);
  if (!selected.size) {
    const passed = lines.findLastIndex((line) => pass.test(line));
    if (passed >= 0) selected.add(passed);
  }
  for (let i = lines.length - 1; selected.size < limit; i--) selected.add(i);
  return [...selected].sort((a, b) => a - b).map((i) => lines[i]);
}
