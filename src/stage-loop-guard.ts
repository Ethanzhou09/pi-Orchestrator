import type { RecordedResult } from "./evidence.ts";
import { clipOneLine } from "./format.ts";
import type { t } from "./i18n.ts";

const WARN_FAILURE_STREAK = 2;
const CLOSE_FAILURE_STREAK = 3;
type LoopLabels = Pick<ReturnType<typeof t>["run"], "commandPageRepeat" | "repeatedFailure">;

/** Counts consecutive batches without progress. Each stage starts with a fresh guard. */
export class StageLoopGuard {
  #repeatedReadBatches = 0;
  #repeatedLookupBatches = 0;
  #previousFailures = new Map<string, number>();
  #failureBlocker?: string;

  get failureBlocker(): string | undefined {
    return this.#failureBlocker;
  }

  get mustConclude(): boolean {
    return this.#repeatedReadBatches >= 2 || this.#repeatedLookupBatches >= 2 || Boolean(this.#failureBlocker);
  }

  observe(batchSize: number, results: readonly RecordedResult[], repeatedLookups: number, labels: LoopLabels): string[] {
    if (this.mustConclude) return [];
    const warnings: string[] = [];
    const allReadsVisible = batchSize > 0 && results.length === batchSize && results.every(result => result.alreadyVisible);
    this.#repeatedReadBatches = allReadsVisible ? this.#repeatedReadBatches + 1 : 0;
    if (this.#repeatedReadBatches === 1) {
      warnings.push("The last reads repeated unchanged results. Use the existing evidence or target a specific missing section.");
    }

    // Only pages still visible in the request count. A different page or a necessary re-read resets the streak.
    this.#repeatedLookupBatches = batchSize > 0 && repeatedLookups === batchSize ? this.#repeatedLookupBatches + 1 : 0;
    if (this.#repeatedLookupBatches === 1) warnings.push(labels.commandPageRepeat);

    const failure = this.#observeFailures(results);
    if (failure && failure.count >= WARN_FAILURE_STREAK) {
      const { record } = failure;
      const label = [record.id, record.tool, clipOneLine(record.target ?? "", 120)].filter(Boolean).join(" ");
      const reason = clipOneLine(record.result, 200) || "tool reported an error";
      if (failure.count >= CLOSE_FAILURE_STREAK) this.#failureBlocker = labels.repeatedFailure(label, reason);
      else warnings.push(`${label} returned the same error without progress: ${reason}. Change approach or report the blocker; do not keep repeating this call.`);
    }
    return warnings;
  }

  #observeFailures(results: readonly RecordedResult[]) {
    const next = new Map<string, number>();
    let worst: { count: number; record: RecordedResult["record"] } | undefined;
    if (!results.some(r => r.workspaceChanged || (!r.isError && !r.alreadyVisible))) {
      for (const { failureKey, record } of results) {
        if (!failureKey || next.has(failureKey)) continue;
        const count = (this.#previousFailures.get(failureKey) ?? 0) + 1;
        next.set(failureKey, count);
        if (!worst || count > worst.count) worst = { count, record };
      }
    }
    this.#previousFailures = next;
    return worst;
  }
}
