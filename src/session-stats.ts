import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { formatDuration, formatTokens } from "./format.ts";
import { t } from "./i18n.ts";
import { RUN_TOOL } from "./task-input.ts";
import {
  emptyUsage, hasUnknownCost, sumUsage, summarizeInputCacheHit, summarizePerformance, usableReceipt, usageCostText,
  type FinishedDetails,
} from "./workflow-state.ts";

function roleStats() {
  return { calls: 0, usage: emptyUsage(), unknownCost: false };
}

const roles = ["planner", "executor"] as const;

function receipt(entry: SessionEntry) {
  if (entry.type !== "message") return;
  const message = entry.message;
  if (message.role !== "toolResult" || message.toolName !== RUN_TOOL || message.isError) return;
  const details = message.details as FinishedDetails | undefined;
  if (!details?.totals || !usableReceipt(details)) return;
  return { details, toolCallId: message.toolCallId };
}

export function lastResult(entries: readonly SessionEntry[]) {
  for (let index = entries.length - 1; index >= 0; index--) {
    const result = receipt(entries[index]);
    if (result) return result.details;
  }
}

/** Only count completed receipts on this branch. A replay belongs to the same user entry. */
export function summarizeBranch(entries: readonly SessionEntry[]) {
  const stats = {
    tasks: 0, answered: 0, accepted: 0, partial: 0, steered: 0,
    repairs: 0, retries: 0, tools: 0, failures: 0, durationMs: 0,
    planner: roleStats(), executor: roleStats(), usage: emptyUsage(),
  };
  let userId: string | undefined;
  const counted = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "user") userId = entry.id;
    const result = receipt(entry);
    if (!result) continue;
    const { details, toolCallId } = result;
    const key = userId ?? toolCallId;
    if (counted.has(key)) continue;
    counted.add(key);
    stats.tasks++;
    stats[details.status]++;
    stats.repairs += details.repairRounds ?? 0;
    stats.tools += details.operations?.length ?? 0;
    const metrics = summarizePerformance(details);
    stats.failures += metrics.failures;
    stats.durationMs += details.durationMs ?? 0;
    stats.retries += metrics.retries;
    for (const role of roles) {
      const { calls, usage } = details.totals[role];
      stats[role].calls += calls;
      if (hasUnknownCost(details.totals[role])) stats[role].unknownCost = true;
      sumUsage(stats[role].usage, usage);
      sumUsage(stats.usage, usage);
    }
  }
  return stats;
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
  return [
    m.ext.statsHeader(stats.tasks, formatDuration(stats.durationMs)),
    m.ext.statsOutcomes(stats.answered, stats.accepted, stats.partial, stats.steered),
    tools.join(" · "),
    roleLine(m.ext.rolePlanner, stats.planner),
    roleLine(m.ext.roleExecutor, stats.executor),
    roleLine(m.ext.statsTotal, total),
    cache && m.workflow.cacheHitRate(cache.percent, formatTokens(cache.cacheRead), formatTokens(cache.totalInput)),
  ].filter(Boolean).join("\n");
}
