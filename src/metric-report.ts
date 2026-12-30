import { formatDuration } from "./format.ts";
import { t } from "./i18n.ts";
import type { HistoryChange } from "./planner-thread.ts";
import type { TaskMetrics, TaskTiming } from "./task-metrics.ts";
import type { FinishedDetails } from "./workflow-state.ts";

type Labels = ReturnType<typeof t>;
type Distribution = { n: number; p50: number; p95: number };
type WindowCount = { requests: number; truncated: number };
type Samples = { firstProgressMs: number[]; firstReplyMs: number[]; longestSilenceMs: number[]; elapsedMs: number[] };

function samples(): Samples {
  return { firstProgressMs: [], firstReplyMs: [], longestSilenceMs: [], elapsedMs: [] };
}

function percentiles(values: number[]): Distribution | undefined {
  const n = values.length;
  if (!n) return;
  values.sort((a, b) => a - b);
  return { n, p50: values[Math.ceil(n * 0.5) - 1], p95: values[Math.ceil(n * 0.95) - 1] };
}

function distribution(samples: Samples) {
  return {
    firstProgressMs: percentiles(samples.firstProgressMs),
    firstReplyMs: percentiles(samples.firstReplyMs),
    longestSilenceMs: percentiles(samples.longestSilenceMs),
    elapsedMs: percentiles(samples.elapsedMs),
  };
}

/** Use the physical window recorded at dispatch. A later profile can have a different limit. */
function countWindows(windows: Map<number, WindowCount>, details: FinishedDetails) {
  const calls = details.callMetrics?.filter(call => call.role === "executor" && !call.summary && !call.delivery);
  if (!calls || calls.length !== details.metrics?.executor.requests ||
      calls.filter(call => call.stopReason === "length").length !== details.metrics.executor.truncated) return;
  for (const { contextWindow, stopReason } of calls) {
    if (!contextWindow || !Number.isSafeInteger(contextWindow) || contextWindow < 1) continue;
    const count = windows.get(contextWindow) ?? { requests: 0, truncated: 0 };
    count.requests++;
    if (stopReason === "length") count.truncated++;
    windows.set(contextWindow, count);
  }
}

/** Aggregate only measured fields. Old receipts remain in usage and outcome totals. */
export class MetricReport {
  readonly #answers = samples();
  readonly #work = samples();
  readonly #reads: TaskMetrics["plannerReads"] = { calls: 0, groups: 0, peak: 0 };
  readonly #worker: TaskMetrics["executor"] = { requests: 0, truncated: 0, recovered: 0, overflows: 0, overflowRecovered: 0 };
  readonly #rebuilds = new Map<HistoryChange, number>();
  readonly #windows = new Map<number, WindowCount>();
  #continued = 0;
  #initial = 0;
  #unknownEffects = 0;
  #fallbacks = 0;

  add(details: FinishedDetails, engineering: boolean) {
    const metrics = details.metrics;
    if (!metrics) return;
    const { plannerReads, executor, timing, plannerContinued } = metrics;
    if (details.delivery === "fallback") this.#fallbacks++;
    for (const operation of details.operations ?? []) if (operation.workspaceEffect === "unknown") this.#unknownEffects++;
    this.#reads.calls += plannerReads.calls;
    this.#reads.groups += plannerReads.groups;
    this.#reads.peak = Math.max(this.#reads.peak, plannerReads.peak);
    if (executor.requests) countWindows(this.#windows, details);
    for (const key of Object.keys(this.#worker) as (keyof typeof executor)[]) this.#worker[key] += executor[key];
    const reason = details.historyChange;
    if (plannerContinued) this.#continued++;
    else if (reason && typeof reason === "string") this.#rebuilds.set(reason, (this.#rebuilds.get(reason) ?? 0) + 1);
    else if (plannerContinued === false) this.#initial++;

    if (details.delivery === "pending") return; // The tool snapshot excludes public delivery.
    const group = engineering ? this.#work : details.status === "answered" ? this.#answers : undefined;
    if (!group) return;
    for (const key of Object.keys(group) as (keyof TaskTiming)[]) {
      const value = timing[key];
      if (value !== undefined) group[key].push(value);
    }
  }

  summary() {
    return {
      answers: distribution(this.#answers), work: distribution(this.#work),
      reads: { ...this.#reads }, executor: { ...this.#worker },
      windows: Array.from(this.#windows, ([size, count]) => ({ size, ...count })).sort((a, b) => a.size - b.size),
      initial: this.#initial, continued: this.#continued, rebuilds: new Map(this.#rebuilds),
      unknownEffects: this.#unknownEffects, fallbacks: this.#fallbacks,
    };
  }
}

const timings = ["firstProgressMs", "firstReplyMs", "longestSilenceMs", "elapsedMs"] as const;

export function timingLine(details: FinishedDetails, m: Labels) {
  const timing = details.metrics?.timing;
  if (!timing || details.delivery === "pending") return "";
  return timings.flatMap(key => timing[key] !== undefined ? [m.metrics[key] + " " + formatDuration(timing[key])] : []).join(" · ");
}

function timingLines(label: string, sample: ReturnType<typeof distribution>, m: Labels) {
  const lines: string[] = [];
  for (const key of timings) {
    const value = sample[key];
    if (!value) continue;
    lines.push(m.metrics[key] + " " + formatDuration(value.p50) + "/" + formatDuration(value.p95) + " (n=" + value.n + ")");
  }
  return lines.length ? [label + " · P50/P95", ...lines.map(line => "  " + line)] : [];
}

const percent = (n: number, total: number) => Number((100 * n / total).toFixed(2));

export function metricLines(report: ReturnType<MetricReport["summary"]>, m: Labels = t()) {
  const { reads, executor, windows, initial, continued, rebuilds, unknownEffects, fallbacks } = report;
  const labels = m.metrics;
  const history = [...rebuilds].flatMap(([reason, n]) => Object.hasOwn(m.workflow.rebuild, reason)
    ? [m.workflow.rebuild[reason] + " ×" + n] : []);
  const lines = [
    ...timingLines(labels.answers, report.answers, m),
    ...timingLines(labels.work, report.work, m),
  ];
  if (reads.calls) lines.push(labels.reads(reads.calls, reads.groups, reads.peak));
  if (initial || continued || history.length) lines.push([labels.history(initial, continued), ...history].join(" · "));
  if (executor.requests) {
    const { requests, truncated, recovered, overflows, overflowRecovered } = executor;
    const single = windows.length === 1 && windows[0].requests === requests;
    lines.push(labels.truncated(truncated, requests, percent(truncated, requests), recovered) +
      (overflows ? " · " + labels.overflows(overflows, overflowRecovered) : "") +
      (single ? " · " + labels.window(windows[0].size) : ""));
    if (!single) for (const w of windows) {
      lines.push("  " + labels.window(w.size) + " · " + w.truncated + "/" + w.requests +
        " (" + percent(w.truncated, w.requests) + "%)");
    }
  }
  if (unknownEffects) lines.push(labels.unknownEffects(unknownEffects));
  if (fallbacks) lines.push(labels.fallbacks(fallbacks));
  return lines;
}
