import { isContextOverflow, isRecoverableLength, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { Stage } from "./contracts.ts";
import type { EvidenceLedger, RecordedResult } from "./evidence.ts";
import { diagnosticText, modelFailure } from "./diagnostics.ts";
import type { t } from "./i18n.ts";
import { modelName } from "./profile.ts";

const WARN_FAILURE_STREAK = 2;
const CLOSE_FAILURE_STREAK = 3;
// Retain only digests. Catch interleaved retries without counting an old failure against later work.
const PREVIOUS_FAILURE_BATCHES = 8;
type LoopLabels = Pick<ReturnType<typeof t>["run"], "commandPageRepeat" | "repeatedFailure">;

/** Counts consecutive batches without progress. Each stage starts with a fresh guard. */
export class StageLoopGuard {
  #consecutiveCorrections = 0;
  #totalCorrections = 0;
  #idleBatches = 0;
  #previousReadKeys = new Set<string>();
  #previousLocalKey?: string;
  readonly #recentFailures: Set<string>[] = [];
  #failureBlocker?: string;

  get failureBlocker(): string | undefined {
    return this.#failureBlocker;
  }

  get mustConclude(): boolean {
    return this.#idleBatches >= 2 || Boolean(this.#failureBlocker);
  }

  checkCorrection(issue: { name: string; message: string } | undefined, labels: Pick<ReturnType<typeof t>["run"], "validationFailed">) {
    if (!issue) {
      this.#consecutiveCorrections = 0;
      return;
    }
    if (this.#failureBlocker) throw new Error(this.#failureBlocker);
    this.#consecutiveCorrections++;
    this.#totalCorrections++;
    if (this.#consecutiveCorrections > 2 || this.#totalCorrections > 6) {
      throw new Error(labels.validationFailed(diagnosticText(issue.name, 80), diagnosticText(issue.message.split("\n", 1)[0], 240)));
    }
  }

  observe(batchSize: number, results: readonly RecordedResult[], repeatedLookups: number, labels: LoopLabels, localKey?: string): string[] {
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
    const repeatedLocal = localKey !== undefined && localKey === this.#previousLocalKey;
    this.#previousLocalKey = localKey;
    const idle = repeatedLocal || (batchSize > 0 && fullyObserved && results.every(idleRead));
    this.#idleBatches = idle ? this.#idleBatches + 1 : 0;
    if (this.#idleBatches === 1) {
      if (repeatedLocal) warnings.push("These calls returned the same result. Reuse it or investigate a specific remaining gap.");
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

/** An incomplete batch is discarded in full. A recovery guard survives subsequent successful responses. */
export class StageRecovery {
  readonly #attempts = { overflow: 0, length: 0 };
  guardReplay?: ReturnType<EvidenceLedger["recoveryGuard"]>;

  check(response: AssistantMessage, model: Model<Api>, stage: Stage, maxTokens: number, ledger: EvidenceLedger) {
    const overflow = isContextOverflow(response, model.contextWindow);
    if (!overflow && response.stopReason !== "length") return;
    const issue = overflow ? "overflow" as const : "length" as const;
    if (++this.#attempts[issue] > (overflow ? 2 : 1)) throw modelFailure(modelName(model), stage, issue);
    this.guardReplay = ledger.recoveryGuard();
    const repack = overflow || (isRecoverableLength(response, model.maxTokens) && maxTokens < model.maxTokens);
    const reason = overflow ? "The provider reported context overflow." :
      "The last output reached its limit. Split large operations into focused edits. Keep reasoning and the report concise.";
    const hint = reason + " No calls from that response ran. Continue from the recorded results. Verify uncertain outcomes. Never replay completed writes or commands.";
    return { issue, repack, hint, truncated: response.stopReason === "length" };
  }
}
