import type { RecordedResult } from "./evidence.ts";
import { diagnosticText } from "./diagnostics.ts";
import type { t } from "./i18n.ts";

const WARN_FAILURE_STREAK = 2;
const CLOSE_FAILURE_STREAK = 3;
type LoopLabels = Pick<ReturnType<typeof t>["run"], "commandPageRepeat" | "repeatedFailure">;

/** Counts consecutive batches without progress. Each stage starts with a fresh guard. */
export class StageLoopGuard {
  #repeatedReadBatches = 0;
  #previousReadKeys = new Set<string>();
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
    // The newest exchange is always sent, even if its output had to be shortened.
    // Repeating that exact read cannot recover its middle. A later re-read after
    // intervening work is still useful when the original copy has been evicted.
    const idleRead = (r: RecordedResult) => r.alreadyVisible ||
      (r.repeated && r.readKey !== undefined && this.#previousReadKeys.has(r.readKey));
    const allReadsIdle = batchSize > 0 && results.length === batchSize && results.every(idleRead);
    this.#repeatedReadBatches = allReadsIdle ? this.#repeatedReadBatches + 1 : 0;
    if (this.#repeatedReadBatches === 1) {
      warnings.push(results.every(r => r.alreadyVisible)
        ? "The last reads repeated unchanged results. Use the existing evidence or target a specific missing section."
        : "These reads repeated abbreviated results. Request a narrower range with offset and limit, or use a more specific search.");
    }

    // Only pages still visible in the request count. A different page or a necessary re-read resets the streak.
    this.#repeatedLookupBatches = batchSize > 0 && repeatedLookups === batchSize ? this.#repeatedLookupBatches + 1 : 0;
    if (this.#repeatedLookupBatches === 1) warnings.push(labels.commandPageRepeat);

    const progress = results.some(r => r.workspaceChanged || (!r.isError && !idleRead(r)));
    this.#previousReadKeys.clear();
    for (const result of results) if (result.readKey) this.#previousReadKeys.add(result.readKey);
    const failure = this.#observeFailures(results, progress);
    if (failure && failure.count >= WARN_FAILURE_STREAK) {
      const { record } = failure;
      const label = [record.id, record.tool, diagnosticText(record.target ?? "", 120)].filter(Boolean).join(" ");
      const reason = diagnosticText(record.result, 200) || "tool reported an error";
      if (failure.count >= CLOSE_FAILURE_STREAK) this.#failureBlocker = labels.repeatedFailure(label, reason);
      else warnings.push(`${label} returned the same error without progress: ${reason}. Change approach or report the blocker; do not keep repeating this call.`);
    }
    return warnings;
  }

  #observeFailures(results: readonly RecordedResult[], progress: boolean) {
    const next = new Map<string, number>();
    let worst: { count: number; record: RecordedResult["record"] } | undefined;
    if (!progress) {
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
