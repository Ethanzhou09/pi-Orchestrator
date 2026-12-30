import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { resolveCriterionDisplay } from "./criteria.ts";
import { commandLabel, diagnosticText } from "./diagnostics.ts";
import { formatDuration } from "./format.ts";
import { WRITE_TOOLS } from "./host-tools.ts";
import { t } from "./i18n.ts";
import { timingLine } from "./metric-report.ts";
import { actionLabel, latestTask, recoveryLines } from "./session-recovery.ts";
import type { FinishedDetails, Operation } from "./workflow-state.ts";

export function commandCheckLines(details: FinishedDetails, m = t()): string[] {
  if (!details.commandChecks?.length) return [];
  const exits = new Map(details.operations?.map(op => [op.id, op.exitCode]));
  return details.commandChecks.map(check => {
    const code = check.evidenceId ? exits.get(check.evidenceId) : undefined;
    const state = details.status === "planned" ? m.audit.pending : m.audit.states[check.state];
    return [check.criterion, state, check.evidenceId, code != null && m.workflow.exitCode(code),
      check.tool + " " + commandLabel(check.preview, check.tool, 120)].filter(Boolean).join(" · ");
  });
}

/** Keep earlier writes and failures visible even when the task ends with a long series of reads. */
function keyOperations(operations: readonly Operation[]) {
  if (operations.length <= 6) return operations;
  const selected = new Set<Operation>();
  const take = (matches: (op: Operation) => boolean) => {
    for (let i = operations.length - 1; i >= 0 && selected.size < 6; i--) {
      if (matches(operations[i])) selected.add(operations[i]);
    }
  };
  take(op => op.state === "interrupted" || op.workspaceEffect === "unknown");
  take(op => op.error || !!op.workspaceEffect || WRITE_TOOLS.has(op.tool));
  take(() => true);
  return operations.filter(op => selected.has(op));
}

/** Work can have passed validation before the user received an answer. */
export function taskStatusLabel(details: FinishedDetails, m = t()) {
  return details.status === "answered" && (details.delivery === "pending" || details.delivery === "interrupted")
    ? m.ext.verified : m.ext.statusNames[details.status] ?? details.status;
}

export function deliveryLine(details: FinishedDetails, m = t()) {
  if (!details.delivery) return "";
  const reply = details.callMetrics?.findLast(call => call.delivery);
  return [
    m.ext.delivery[details.delivery],
    details.deliveryMs !== undefined && formatDuration(details.deliveryMs),
    reply?.firstTextMs !== undefined && Number.isFinite(reply.firstTextMs) && m.ext.firstText(formatDuration(reply.firstTextMs)),
    reply?.textDeltas !== undefined && Number.isSafeInteger(reply.textDeltas) && m.ext.textDeltas(reply.textDeltas),
  ].filter(Boolean).join(" · ");
}

/** Display only public receipt fields. No user text, model drafts, raw tool payloads or tool dispatch. */
export function taskAuditText(entries: readonly SessionEntry[], position = 1, m = t()): string {
  const task = latestTask(entries, position);
  if (!task) return m.audit.empty;
  if (task.kind !== "finished") return recoveryLines(task, m, position).join("\n");
  const { details } = task;
  const stage = details.route ? m.workflow.routes[details.route] : { plan: m.workflow.stagePlan, execute: m.workflow.stageExecute, review: m.workflow.stageReview }[details.stage];
  const lines = [[m.audit.title(position), taskStatusLabel(details, m), stage,
    details.durationMs != null && formatDuration(details.durationMs),
    details.repairRounds && m.ext.statsRepairs(details.repairRounds)].filter(Boolean).join(" · ")];
  if (details.workers) lines.push(m.workflow.workerTotals(details.workers.total, details.workers.peak, details.workers.failed));
  if (details.delivery) lines.push(deliveryLine(details, m));
  const timing = timingLine(details, m);
  if (timing) lines.push(timing);
  const { executionMode, approval, totals } = details;
  const roleLabel = (label: string, role: { model: string; calls: number }) =>
    label + " " + diagnosticText(role.model, 100) + (role.calls ? "" : " (" + m.workflow.unused + ")");
  lines.push([roleLabel(m.ext.rolePlanner, totals.planner), roleLabel(m.ext.roleExecutor, totals.executor)].join(" · "));
  if (executionMode || approval) lines.push([
    executionMode && m.mode.names[executionMode], approval && m.audit.decisions[approval.decision],
    approval && approval.waitMs > 0 && m.mode.waitTime + " " + formatDuration(approval.waitMs),
  ].filter(Boolean).join(" · "));
  if (details.failureReason) lines.push(diagnosticText(details.failureReason, 480));
  const operations = details.operations ?? [];
  const ids = new Set(operations.map(op => op.id));
  if (details.criteria?.length) {
    lines.push(m.workflow.criteriaHeader);
    for (const [i, text] of details.criteria.slice(0, 24).entries()) {
      const item = resolveCriterionDisplay(details.checks, details.status, i, text);
      const references = item.evidence.filter(id => ids.has(id) && /^E[1-9]\d*$/.test(id));
      const refs = references.length ? " [" + diagnosticText(references.join(", "), 100) + "]" : "";
      const mark = item.passed ? "✓" : details.status === "partial" ? "!" : "○";
      lines.push("  " + mark + " " + item.id + " " + diagnosticText(text, 180) + refs);
    }
  }
  const commands = commandCheckLines(details, m);
  if (commands.length) lines.push(m.mode.commands, ...commands.map(line => "  " + line));
  if (operations.length) {
    lines.push(m.audit.actions + " · " + m.workflow.toolCallsCount(operations.length));
    const selected = keyOperations(operations);
    for (const op of selected) {
      const status = op.state === "interrupted" ? m.run.actionInterrupted
        : op.error ? m.run.actionFailed : op.workspaceEffect === "write" ? "" : m.run.actionDone;
      const exit = op.exitCode == null ? "" : " · " + m.workflow.exitCode(op.exitCode);
      const effect = op.workspaceEffect ? m.audit.effects[op.workspaceEffect] : "";
      lines.push("  " + actionLabel(op) + status + exit + (effect ? " · " + effect : ""));
    }
    if (selected.length < operations.length) lines.push("  " + m.workflow.omittedItems(operations.length - selected.length));
  }
  if (operations.some(op => op.state === "interrupted")) lines.push(m.run.verifyInterrupted);
  else if (details.status === "partial" && details.commandChecks?.some(check => check.state !== "passed")) lines.push(m.audit.next);
  return lines.join("\n");
}
