import { formatDuration, formatTokens } from "./format.ts";
import { t } from "./i18n.ts";
import { timingLine } from "./metric-report.ts";
import { actionLabel } from "./session-recovery.ts";
import { taskStatusLabel } from "./task-audit.ts";
import { summarizeInputCacheHit, summarizeTotalsCacheHit, usageCostText, type Totals } from "./usage.ts";
import { summarizeCallDiagnostics, type Activity, type FinishedDetails, type WorkflowDetails } from "./workflow-state.ts";
import { contextLines, liveUsage, performanceLines, workingMessage } from "./workflow.ts";

type Labels = ReturnType<typeof t>;

function runningLines(details: Activity, m: Labels) {
  const elapsed = formatDuration(Date.now() - details.startedAt);
  const lines = [[m.workflow.currentTask, elapsed, workingMessage(details, m)].join(" · ")];
  const usage = liveUsage(details, m, false);
  const operations = (details.operationOffset ?? 0) + details.operations.length;
  if (operations) usage.push(m.workflow.toolCallsCount(operations));
  if (usage.length) lines.push("  " + usage.join(" · "));
  return lines;
}

function finishedLines(details: FinishedDetails, replyStatus: string | undefined, m: Labels) {
  const duration = details.delivery !== "pending" && details.durationMs !== undefined ? " · " + formatDuration(details.durationMs) : "";
  const lines = [m.ext.statusLastTask(taskStatusLabel(details, m), duration)];
  if (details.delivery === "pending") lines.push("  " + (replyStatus ?? m.ext.delivery.pending));
  if (details.status === "partial") lines.push(m.audit.hint);
  const interrupted = details.operations?.filter(op => op.state === "interrupted");
  if (interrupted?.length) lines.push(m.run.verifyInterrupted, ...interrupted.map(op => "  " + actionLabel(op)));
  for (const line of performanceLines(details, m)) lines.push("  " + line);
  const timing = timingLine(details, m);
  if (timing) lines.push("  " + timing);
  return lines;
}

function usageLines(totals: Totals, m: Labels) {
  const lines = [];
  for (const [label, role] of [[m.ext.statusRolePlanner, totals.planner], [m.ext.statusRoleExecutor, totals.executor]] as const) {
    const { model, calls, usage } = role;
    const totalInput = summarizeInputCacheHit(usage)?.totalInput ?? usage.input;
    lines.push(calls ? m.ext.statusRoleRow(label, model, calls, formatTokens(usage.totalTokens), formatTokens(totalInput),
      formatTokens(usage.output), usage.cacheRead ? formatTokens(usage.cacheRead) : "", usageCostText([role], m))
      : "  " + label + " " + model + " · " + m.workflow.unused);
  }
  const cache = summarizeTotalsCacheHit(totals);
  if (cache) lines.push("  " + m.workflow.cacheHitRate(cache.percent, formatTokens(cache.cacheRead), formatTokens(cache.totalInput)));
  return lines;
}

/** Render the observed task and its recorded model pair independently of the current configuration. */
export function taskStatusLines(details: WorkflowDetails, replyStatus?: string, m = t()) {
  const lines = details.status === "running" ? runningLines(details, m) : finishedLines(details, replyStatus, m);
  const reason = details.historyChange;
  if (reason && Object.hasOwn(m.workflow.rebuild, reason)) {
    lines.push("  " + m.workflow.rebuilt + " · " + m.workflow.rebuild[reason]);
  }
  for (const line of contextLines(details, m)) lines.push("  " + line);
  lines.push(...usageLines(details.totals, m));
  const diag = details.status === "running" ? undefined : summarizeCallDiagnostics(details.callMetrics);
  if (diag) {
    const firstEvent = diag.slowestFirstEventMs !== undefined ? formatDuration(diag.slowestFirstEventMs) : undefined;
    lines.push("  " + m.workflow.transportDiagnostics(diag.count, diag.fallbacks, diag.fallbackTransport, firstEvent, diag.latestMessage));
  }
  return lines;
}
