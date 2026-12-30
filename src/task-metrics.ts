/** Milliseconds on the extension's monotonic clock. Approval time is excluded. */
export type TaskTiming = {
  elapsedMs: number;
  firstProgressMs?: number;
  firstReplyMs?: number;
  longestSilenceMs: number;
};

export type TaskMetrics = {
  timing: TaskTiming;
  plannerContinued?: boolean;
  plannerReads: { calls: number; groups: number; peak: number };
  executor: { requests: number; truncated: number; recovered: number; overflows: number; overflowRecovered: number };
};

/** Shared across the tool and its one-shot public delivery. Store aggregates, never a stream of payloads. */
export class ProgressClock {
  readonly #now: () => number;
  readonly #start: number;
  #pausedAt?: number;
  #pausedMs = 0;
  #first?: number;
  #reply?: number;
  #last = 0;
  #longest = 0;

  constructor(start = performance.now(), now = () => performance.now()) {
    this.#start = start;
    this.#now = now;
  }

  #elapsed() {
    return Math.max(0, Math.round((this.#pausedAt ?? this.#now()) - this.#start - this.#pausedMs));
  }

  activity() {
    const at = this.#elapsed();
    this.#first ??= at;
    this.#longest = Math.max(this.#longest, at - this.#last);
    this.#last = at;
  }

  reply() {
    this.activity();
    this.#reply ??= this.#last;
  }

  pause() {
    this.#pausedAt ??= this.#now();
  }

  resume() {
    if (this.#pausedAt === undefined) return;
    this.#pausedMs += this.#now() - this.#pausedAt;
    this.#pausedAt = undefined;
  }

  snapshot(): TaskTiming {
    const elapsedMs = this.#elapsed();
    return {
      elapsedMs,
      ...(this.#first !== undefined ? { firstProgressMs: this.#first } : {}),
      ...(this.#reply !== undefined ? { firstReplyMs: this.#reply } : {}),
      longestSilenceMs: Math.max(this.#longest, elapsedMs - this.#last),
    };
  }
}

const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function validTiming(timing: TaskTiming): boolean {
  return count(timing?.elapsedMs) && count(timing.longestSilenceMs) && timing.longestSilenceMs <= timing.elapsedMs &&
    (timing.firstProgressMs === undefined || (count(timing.firstProgressMs) && timing.firstProgressMs <= timing.longestSilenceMs)) &&
    (timing.firstReplyMs === undefined || (count(timing.firstReplyMs) && timing.firstReplyMs <= timing.elapsedMs &&
      timing.firstProgressMs !== undefined && timing.firstProgressMs <= timing.firstReplyMs));
}

export function validMetrics(metrics: TaskMetrics): boolean {
  if (!validTiming(metrics?.timing)) return false;
  const { plannerContinued, plannerReads: reads, executor: worker } = metrics;
  return (plannerContinued === undefined || typeof plannerContinued === "boolean") &&
    count(reads?.calls) && count(reads.groups) && count(reads.peak) &&
    reads.groups <= reads.calls && reads.peak <= reads.calls && reads.calls <= reads.groups * reads.peak &&
    (reads.groups === 0 || reads.peak - 1 <= reads.calls - reads.groups) &&
    count(worker?.requests) && count(worker.truncated) && count(worker.recovered) &&
    count(worker.overflows) && count(worker.overflowRecovered) &&
    worker.recovered <= worker.truncated && worker.truncated <= worker.requests &&
    worker.overflowRecovered <= worker.overflows && worker.overflows <= worker.requests;
}
