import type { RecordedResult } from "./evidence.ts";
import { diagnosticText } from "./diagnostics.ts";
import type { t } from "./i18n.ts";

const WARN_FAILURE_STREAK = 2;
const CLOSE_FAILURE_STREAK = 3;
// Retain only digests. Catch interleaved retries without counting an old failure against later work.
const PREVIOUS_FAILURE_BATCHES = 8;
type LoopLabels = Pick<ReturnType<typeof t>["run"], "commandPageRepeat" | "repeatedFailure">;

/** Counts consecutive batches without progress. Each stage starts with a fresh guard. */
export class StageLoopGuard {
  #idleBatches = 0;
  #previousReadKeys = new Set<string>();
  readonly #recentFailures: Set<string>[] = [];
  #failureBlocker?: string;

  get failureBlocker(): string | undefined {
    return this.#failureBlocker;
  }

  get mustConclude(): boolean {
    return this.#idleBatches >= 2 || Boolean(this.#failureBlocker);
  }

  observe(batchSize: number, results: readonly RecordedResult[], repeatedLookups: number, labels: LoopLabels): string[] {
    if (this.mustConclude) return [];
    const warnings: string[] = [];
    // The newest exchange is always sent, even if its output had to be shortened.
    // Repeating that exact read cannot recover its middle. A later re-read after
    // intervening work is still useful when the original copy has been evicted.
    const idleRead = (r: RecordedResult) => r.alreadyVisible ||
      (r.repeated && r.readKey !== undefined && this.#previousReadKeys.has(r.readKey));
    // A read and a recovery lookup can repeat together or alternate across responses.
    // A new page, a correction or a genuinely needed read breaks the idle sequence.
    const fullyObserved = results.length + repeatedLookups === batchSize;
    const idle = batchSize > 0 && fullyObserved && results.every(idleRead);
    this.#idleBatches = idle ? this.#idleBatches + 1 : 0;
    if (this.#idleBatches === 1) {
      if (repeatedLookups) warnings.push(labels.commandPageRepeat);
      if (results.length) warnings.push(results.every(r => r.alreadyVisible)
        ? "The last reads repeated unchanged results. Use the existing evidence or target a specific missing section."
        : "These reads repeated abbreviated results. Request a narrower range with offset and limit, or use a more specific search.");
    }

    const progress = !fullyObserved || results.some(r => r.workspaceChanged || (!r.isError && !idleRead(r)));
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
    if (progress) {
      this.#recentFailures.length = 0;
      return;
    }
    const batch = new Set<string>();
    let worst: { count: number; record: RecordedResult["record"] } | undefined;
    for (const { failureKey, record } of results) {
      if (!failureKey || batch.has(failureKey)) continue;
      batch.add(failureKey);
      let count = 1;
      for (const previous of this.#recentFailures) if (previous.has(failureKey)) count++;
      if (!worst || count > worst.count) worst = { count, record };
    }
    this.#recentFailures.push(batch);
    if (this.#recentFailures.length > PREVIOUS_FAILURE_BATCHES) this.#recentFailures.shift();
    return worst;
  }
}
