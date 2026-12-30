import { calculateContextTokens, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { diagnosticText } from "./diagnostics.ts";
import { commandStates, type CommandCheck } from "./evidence-checks.ts";
import { formatCost, formatDuration, formatTokens } from "./format.ts";
import { t } from "./i18n.ts";
import { MetricReport, metricLines } from "./metric-report.ts";
import { includeDelivery, latestTask, readDelivery, receipt } from "./session-recovery.ts";
import { emptyUsage, hasUnknownCost, sumUsage, summarizeInputCacheHit, usageCostText, type UsageTotal } from "./usage.ts";
import { summarizePerformance, type FinishedDetails } from "./workflow-state.ts";

function roleStats() {
  return { calls: 0, usage: emptyUsage(), unknownCost: false };
}

function addUsage(total: UsageTotal, item: UsageTotal) {
  total.calls += item.calls;
  if (hasUnknownCost(item)) total.unknownCost = true;
  sumUsage(total.usage, item.usage);
}

const roles = ["planner", "executor"] as const;

export function lastResult(entries: readonly SessionEntry[]) {
  const latest = latestTask(entries);
  return latest?.kind === "finished" ? latest.details : undefined;
}

function executionStats() {
  return {
    tasks: 0, firstPass: 0, afterRepair: 0, withRepairs: 0, notAccepted: 0, unknownRounds: 0,
    elapsedMs: 0, timed: 0, commands: 0,
    checks: { passed: 0, failed: 0, missing: 0, stale: 0, interrupted: 0, unverified: 0 } satisfies Record<CommandCheck["state"], number>,
  };
}

/** Compare delegated outcomes separately from answers, planning failures and user interruptions. */
function delegatedResult(details: FinishedDetails) {
  if (details.route && !details.totals.executor.calls) return false;
  const delegated = details.stage === "execute" || details.stage === "review" || details.totals.executor.calls > 0;
  return details.status === "accepted" || (details.status === "partial" && delegated);
}

function countExecution(stats: ReturnType<typeof executionStats>, details: FinishedDetails) {
  stats.tasks++;
  if (details.repairRounds > 0) stats.withRepairs++;
  if (details.status === "partial") stats.notAccepted++;
  else if (details.repairRounds === 0) stats.firstPass++;
  else if (details.repairRounds > 0) stats.afterRepair++;
  else stats.unknownRounds++;
  if (details.durationMs !== undefined) {
    stats.timed++;
    stats.elapsedMs += Math.max(0, details.durationMs - (details.approval?.waitMs ?? 0));
  }
  for (const check of details.commandChecks ?? []) {
    stats.commands++;
    stats.checks[check.state]++;
  }
}

function executionLines(stats: ReturnType<typeof executionStats>, m: ReturnType<typeof t>) {
  if (!stats.tasks) return [];
  const summary = [
    m.ext.statsExecution(stats.tasks, stats.firstPass, stats.notAccepted),
    stats.withRepairs && m.ext.statsRecovered(stats.afterRepair, stats.withRepairs),
    stats.unknownRounds && m.ext.statsUnknownRounds(stats.unknownRounds),
    stats.timed === stats.tasks && m.ext.statsAverage(formatDuration(stats.elapsedMs / stats.timed)),
  ].filter(Boolean).join(" · ");
  const checks = commandStates.filter(state => stats.checks[state]).map(state => m.audit.states[state] + " " + stats.checks[state]);
  return stats.commands ? [summary, [m.mode.commands + " " + stats.commands, ...checks].join(" · ")] : [summary];
}

/** Both reports count completed receipts on this branch. A replay belongs to the same user entry. */
function* branchReceipts(entries: readonly SessionEntry[]) {
  let userId: string | undefined;
  const counted = new Set<string>();
  let pending: ReturnType<typeof receipt>;
  for (const entry of entries) {
    if (pending) {
      const item = readDelivery(entry);
      if (item?.runId === pending.toolCallId) {
        yield includeDelivery(pending.details, item);
        pending = undefined;
      } else if (entry.type === "message") {
        yield pending.details;
        pending = undefined;
      }
    }
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "user") userId = entry.id;
    const result = receipt(entry);
    if (!result) continue;
    const { details, toolCallId } = result;
    const key = userId ?? toolCallId;
    if (counted.has(key)) continue;
    counted.add(key);
    if (details.delivery === "pending") pending = result;
    else yield details;
  }
  if (pending) yield pending.details;
}

/** Task startup needs only the prior billed token count, never percentiles or a rendered report. */
export function branchTokens(entries: readonly SessionEntry[]) {
  let total = 0;
  for (const { totals } of branchReceipts(entries)) {
    for (const role of roles) total += calculateContextTokens(totals[role].usage);
  }
  return total;
}

/** Compare only delegated work. Never attribute old tasks to the currently selected models. */
export function pairStatsText(entries: readonly SessionEntry[], m = t()): string {
  const pairs = new Map<string, {
    planner: string; executor: string; execution: ReturnType<typeof executionStats>; total: UsageTotal; metrics: MetricReport;
  }>();
  for (const details of branchReceipts(entries)) {
    if (!delegatedResult(details)) continue;
    const planner = details.totals.planner.model;
    const executor = details.totals.executor.model;
    const key = JSON.stringify([planner, executor]);
    let pair = pairs.get(key);
    if (!pair) {
      pair = { planner, executor, execution: executionStats(), total: roleStats(), metrics: new MetricReport() };
      pairs.set(key, pair);
    }
    countExecution(pair.execution, details);
    pair.metrics.add(details, true);
    for (const role of roles) addUsage(pair.total, details.totals[role]);
  }
  if (!pairs.size) return m.ext.emptyPairs;
  const lines = [m.ext.pairsHeader(pairs.size)];
  for (const { planner, executor, execution, total, metrics } of pairs.values()) {
    lines.push(diagnosticText(planner, 120) + " → " + diagnosticText(executor, 120));
    for (const line of executionLines(execution, m)) lines.push("  " + line);
    const accepted = execution.tasks - execution.notAccepted;
    for (const line of metricLines(metrics.summary(), m)) lines.push("  " + line);
    if (accepted && total.usage.totalTokens) {
      lines.push("  " + m.metrics.perAccepted(formatTokens(Math.round(total.usage.totalTokens / accepted))));
    }
    // Charge failed attempts to the same group. Never extrapolate from partial prices.
    const perAccepted = accepted && total.calls && !hasUnknownCost(total) &&
      m.ext.perAccepted(formatCost(total.usage.cost.total / accepted) || "$0");
    lines.push("  " + [m.workflow.callsCount(total.calls), formatTokens(total.usage.totalTokens) + " tok",
      usageCostText([total], m), perAccepted].filter(Boolean).join(" · "));
  }
  return lines.join("\n");
}

export function summarizeBranch(entries: readonly SessionEntry[]) {
  const metrics = new MetricReport();
  const stats = {
    tasks: 0, answered: 0, planned: 0, accepted: 0, partial: 0, steered: 0,
    repairs: 0, retries: 0, tools: 0, failures: 0, durationMs: 0,
    execution: executionStats(),
    routes: {direct: 0, delegated: 0, reviewed: 0, independent: 0},
    workers: {total: 0, peak: 0, failed: 0},
    approval: { approved: 0, declined: 0, unavailable: 0, interrupted: 0, waitMs: 0 },
    planner: roleStats(), executor: roleStats(), usage: emptyUsage(),
  };
  for (const details of branchReceipts(entries)) {
    stats.tasks++;
    stats[details.status]++;
    const delegated = delegatedResult(details);
    if (delegated) countExecution(stats.execution, details);
    metrics.add(details, delegated || details.route === "direct" || details.status === "accepted");
    if (details.route) stats.routes[details.route]++;
    if (details.workers) {
      stats.workers.total += details.workers.total;
      stats.workers.peak = Math.max(stats.workers.peak, details.workers.peak);
      stats.workers.failed += details.workers.failed;
    }
    if (details.approval) {
      stats.approval[details.approval.decision]++;
      stats.approval.waitMs += details.approval.waitMs;
    }
    stats.repairs += details.repairRounds ?? 0;
    stats.tools += details.operations?.length ?? 0;
    const performance = summarizePerformance(details);
    stats.failures += performance.failures;
    stats.durationMs += details.durationMs ?? 0;
    stats.retries += performance.retries;
    for (const role of roles) {
      addUsage(stats[role], details.totals[role]);
      sumUsage(stats.usage, details.totals[role].usage);
    }
  }
  return { ...stats, metrics: metrics.summary() };
}

export function branchStatsText(entries: readonly SessionEntry[], m = t()): string {
  const stats = summarizeBranch(entries);
  if (!stats.tasks) return m.ext.emptyStats;
  const roleLine = (label: string, role: ReturnType<typeof roleStats>) => {
    if (!role.calls) return label + " · " + m.workflow.unused;
    const cost = usageCostText([role], m);
    return [label, m.workflow.callsCount(role.calls), formatTokens(role.usage.totalTokens) + " tok", cost].join(" · ");
  };
  const cache = summarizeInputCacheHit(stats.usage);
  const total = {
    calls: stats.planner.calls + stats.executor.calls,
    usage: stats.usage,
    unknownCost: stats.planner.unknownCost || stats.executor.unknownCost,
  };
  const tools = [m.workflow.toolCallsCount(stats.tools), m.ext.statsRepairs(stats.repairs), m.workflow.retries(stats.retries)];
  if (stats.failures) tools.push(m.workflow.failures(stats.failures));
  const { approved, declined, unavailable, interrupted, waitMs } = stats.approval;
  const decisions = approved + declined + interrupted + unavailable;
  return [
    m.ext.statsHeader(stats.tasks, formatDuration(stats.durationMs)),
    [m.ext.statsOutcomes(stats.answered, stats.accepted, stats.partial, stats.steered),
      stats.planned && m.mode.plannedCount(stats.planned)].filter(Boolean).join(" · "),
    (Object.keys(stats.routes) as (keyof typeof stats.routes)[]).filter(key => stats.routes[key])
      .map(key => m.workflow.routes[key] + " " + stats.routes[key]).join(" · "),
    stats.workers.total && m.workflow.workerTotals(stats.workers.total, stats.workers.peak, stats.workers.failed),
    ...executionLines(stats.execution, m),
    ...metricLines(stats.metrics, m),
    decisions && m.mode.stats(approved, declined, unavailable, interrupted, formatDuration(waitMs)),
    tools.join(" · "),
    roleLine(m.ext.rolePlanner, stats.planner),
    roleLine(m.ext.roleExecutor, stats.executor),
    roleLine(m.ext.statsTotal, total),
    cache && m.workflow.cacheHitRate(cache.percent, formatTokens(cache.cacheRead), formatTokens(cache.totalInput)),
  ].filter(Boolean).join("\n");
}
