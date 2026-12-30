import type { Usage } from "@earendil-works/pi-ai";
import { calculateContextTokens } from "@earendil-works/pi-coding-agent";
import { formatCost } from "./format.ts";
import { t } from "./i18n.ts";
import type { Role } from "./profile.ts";

export type UsageTotal = { calls: number; usage: Usage; unknownCost?: boolean };
export type Totals = Record<Role, UsageTotal & { model: string }>;
export type CacheHitSummary = { cacheRead: number; totalInput: number; ratio: number; percent: number };

export function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

// Pi 1.7 adds imageOutput as a subset of output. Retain it when present on newer hosts.
export type ReportedUsage = Usage & { imageOutput?: number };

export function sumUsage(total: ReportedUsage, item: ReportedUsage): void {
  const billed = calculateContextTokens(item);
  if (billed || item.cost.total || item.cost.totalFromProvider) {
    const first = !total.totalTokens && !total.cost.total;
    if ((first || total.cost.totalFromProvider) && item.cost.totalFromProvider) total.cost.totalFromProvider = true;
    else if (total.cost.totalFromProvider) total.cost.totalFromProvider = false;
  }
  total.totalTokens += billed;
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) total[key] += item[key];
  for (const key of ["reasoning", "imageOutput", "cacheWrite1h"] as const) if (item[key] !== undefined) total[key] = (total[key] ?? 0) + item[key];
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) total.cost[key] += item.cost[key];
}

export function cloneTotals(totals: Totals): Totals {
  const clone = ({ usage, ...role }: Totals[Role]) =>
    ({ ...role, usage: { ...usage, cost: { ...usage.cost } } });
  return { planner: clone(totals.planner), executor: clone(totals.executor) };
}

export function hasUnknownCost(role: UsageTotal): boolean {
  return role.calls > 0 && (role.unknownCost === true || (!role.usage.cost.total && !role.usage.cost.totalFromProvider));
}

export function usageCostText(roles: UsageTotal[], m = t(), compact = false): string {
  const amount = formatCost(roles.reduce((sum, role) => sum + role.usage.cost.total, 0));
  if (roles.some(hasUnknownCost)) return amount ? m.ext.knownCost(amount) : compact ? "" : m.ext.statusUnknownCost;
  return amount || (roles.some(role => role.calls) ? "$0" : "");
}

/** Summarize input prompt-cache reuse over non-overlapping input token counts (excluding output). */
export function summarizeInputCacheHit(
  usage: Pick<Usage, "input" | "cacheRead" | "cacheWrite">,
): CacheHitSummary | undefined {
  const cacheRead = Math.max(0, usage.cacheRead || 0);
  const totalInput = Math.max(0, usage.input || 0) + cacheRead + Math.max(0, usage.cacheWrite || 0);
  if (!(totalInput > 0)) return undefined;
  const ratio = Math.min(1, cacheRead / totalInput);
  return {
    cacheRead,
    totalInput,
    ratio,
    percent: Math.round(ratio * 100),
  };
}

export function summarizeTotalsCacheHit(totals?: Totals): CacheHitSummary | undefined {
  if (!totals) return undefined;
  return summarizeInputCacheHit({
    input: totals.planner.usage.input + totals.executor.usage.input,
    cacheRead: totals.planner.usage.cacheRead + totals.executor.usage.cacheRead,
    cacheWrite: totals.planner.usage.cacheWrite + totals.executor.usage.cacheWrite,
  });
}
