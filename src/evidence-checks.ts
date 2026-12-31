import { createHash } from "node:crypto";
import type { Plan, Review } from "./contracts.ts";
import { commandLabel } from "./diagnostics.ts";
import { criterionIdMatches, extractCriterionKeywords, findCriterionCheck, requiredCommandsForPlan, type CommandRequirement } from "./criteria.ts";

export type Evidence = {
  id: string;
  tool: string;
  target?: string;
  detail?: string;
  args: string;
  result: string;
  error: boolean;
  revision: number;
  /** Conservative invalidation, including when the workspace could not be inspected. */
  mutated: boolean;
  interrupted?: true;
  /** Private dispatch metadata. Never serialized into operation receipts. */
  workerId?: string;
  action?: true;
  fileVersion?: string;
  expectedBytes?: string;
  /** Requested command, including failed or interrupted attempts. Never sufficient for acceptance. */
  attemptDigest?: string;
  /** Host-confirmed shell success, keyed by the exact, unabridged command argument. */
  commandDigest?: string;
};

export function commandDigest(command: string): string {
  return createHash("sha256").update(JSON.stringify(command)).digest("hex");
}

export function formatEvidenceHeader(e: Evidence): string {
  const status = e.interrupted ? "interrupted; outcome unknown" : e.error ? "error" : "ok";
  return `[${e.id}] ${[e.tool, e.target, e.detail].filter(Boolean).join(" ")} (rev ${e.revision}, ${status})`;
}

export function formatEvidenceObservation(e: Evidence): string {
  const header = formatEvidenceHeader(e);
  return e.result ? `${header}\n${e.result}` : header;
}

export const commandStates = ["passed", "missing", "stale", "failed", "interrupted", "unverified"] as const;
export type CommandCheck = {
  criterion: string;
  tool: CommandRequirement["tool"];
  preview: string;
  state: typeof commandStates[number];
  evidenceId?: string;
};

/** A later failed or unconfirmed rerun supersedes a previous pass even on an unchanged workspace. */
function latestAttempt(binding: CommandRequirement, evidence: readonly Evidence[], revision: number) {
  const digest = commandDigest(binding.command);
  const entry = evidence.findLast(e => e.tool === binding.tool && (e.attemptDigest ?? e.commandDigest) === digest);
  const state: CommandCheck["state"] = !entry ? "missing" : entry.interrupted ? "interrupted" : entry.error ? "failed"
    : entry.commandDigest !== digest ? "unverified" : entry.revision !== revision ? "stale" : "passed";
  return { state, ...(entry ? { evidenceId: entry.id } : {}) };
}

export function commandChecks(
  bindings: readonly CommandRequirement[], evidence: readonly Evidence[], revision: number,
): CommandCheck[] {
  return bindings.map(binding => ({
    criterion: binding.criterion, tool: binding.tool, preview: commandLabel(binding.command, binding.tool, 120),
    ...latestAttempt(binding, evidence, revision),
  }));
}

function commandReference(result: Pick<CommandCheck, "state" | "evidenceId">): string {
  if (result.state === "passed") return result.evidenceId!;
  if (result.state === "missing") return "not observed on the current revision";
  return result.state + " (" + result.evidenceId + "), no current proof";
}

export function prioritizeReviewEvidence(
  evidence: readonly Evidence[], criteria: string[], revision: number, alreadyVisible?: ReadonlySet<string>,
) {
  const keywords = extractCriterionKeywords(criteria);
  const scored = evidence.map((e, index) => {
    const tier = !e.error && e.revision === revision ? 2 : !e.error ? 1 : 0;
    const haystack = `${e.target ?? ""} ${e.tool} ${e.result}`.toLowerCase();
    let matches = 0;
    for (const kw of keywords) {
      if (haystack.includes(kw)) matches++;
    }
    return { e, index, tier, matches };
  });
  // Sort ascending so highest-priority evidence sits last (kept first by backwards budget packing).
  scored.sort((a, b) => a.tier - b.tier || a.matches - b.matches || a.index - b.index);
  const observations = scored.map(({ e }) => alreadyVisible?.has(e.id) ? formatEvidenceHeader(e) : formatEvidenceObservation(e));
  const validIndex = scored
    .filter(item => item.tier === 2)
    .map(item => `${item.e.id} (${[item.e.tool, item.e.target].filter(Boolean).join(" ")})`);
  return { observations, validIndex };
}

export function checkReview(review: Review, plan: Plan, evidence: readonly Evidence[], revision: number,
  verifiedActions: ReadonlySet<string> = new Set(), direct = false): void {
  if (!review.message.trim()) throw new Error(direct ? "Provide a non-empty final answer." : "Provide a non-empty review message.");
  if (review.verdict !== "accept") return;
  const evidenceById = new Map(evidence.map(e => [e.id, e]));
  const current = (e: Evidence) => !e.error && !e.interrupted && (e.revision === revision || verifiedActions.has(e.id));
  const currentSuccessfulEvidence = evidence.filter(current);
  const requiredCommands = requiredCommandsForPlan(plan);
  const needsEvidence = plan.kind === "work" || evidence.length > 0;
  const verifies = (e: Evidence) => !e.mutated || verifiedActions.has(e.id);
  const verifications = currentSuccessfulEvidence.filter(verifies);
  if (revision > 0 && !verifications.length) {
    throw new Error("Re-read or test the final change before acceptance.");
  }
  const used = new Set<Review["checks"][number]>();
  let citedVerification = false;
  const checkFormat = "Submit exactly one check per criterion, using distinct IDs " +
    plan.criteria.map((_, i) => "C" + (i + 1)).join(", ") + ".";
  if (review.checks.length !== plan.criteria.length) throw new Error(checkFormat);
  for (const [index, criterionText] of plan.criteria.entries()) {
    const id = "C" + (index + 1);
    const required = requiredCommands.filter(binding => binding.criterion === id);
    const check = required.length
      ? review.checks.find(c => criterionIdMatches(c.criterion, index))
      : findCriterionCheck(review.checks, index, criterionText);
    if (check && used.has(check)) throw new Error(checkFormat);
    const cited = check?.evidence.flatMap(ref => {
      const entry = evidenceById.get(ref);
      return entry && current(entry) ? [entry] : [];
    }) ?? [];
    for (const binding of required) {
      const result = latestAttempt(binding, evidence, revision);
      if (result.state !== "passed" || !cited.some(e => e.id === result.evidenceId)) {
        throw new Error(`Missing successful ${binding.tool} command evidence for ${id}: ${JSON.stringify(binding.command)}. ` +
          (direct
            ? (result.state === "passed" ? `Cite ${result.evidenceId} in evidence.` : commandReference(result) + ". Run it, submit_plan, or set blocked=true.")
            : (result.state === "passed" ? `Cite ${result.evidenceId} in ${id}.` : commandReference(result) + ". Revise or block.")));
      }
    }
    if (!check || cited.length !== check.evidence.length || (needsEvidence && !cited.length)) {
      const recent = currentSuccessfulEvidence.slice(-20).map(e => e.id);
      if (direct) {
        const citedIds = new Set(cited.map(e => e.id));
        const invalid = (check?.evidence ?? []).filter(ref => !citedIds.has(ref));
        const invalidNote = invalid.length ? ` Invalid or stale IDs: ${invalid.join(", ")}.` : "";
        const exampleId = currentSuccessfulEvidence.at(-1)?.id ?? "E1";
        throw new Error(
          `Missing valid evidence for answer_directly.${invalidNote} Pass current successful IDs in evidence, e.g. ${JSON.stringify({ evidence: [exampleId] })}.` +
          (recent.length ? ` Recent current successful IDs: ${recent.join(", ")}.` : "") +
          " Otherwise investigate further or set blocked=true.",
        );
      }
      throw new Error(
        "Missing valid evidence for " + id + ". Your checks must look like " +
        JSON.stringify({ criterion: id, evidence: [currentSuccessfulEvidence.at(-1)?.id ?? "E1"] }) +
        ". Recent current successful IDs: " + recent.join(", ") + ". Otherwise revise or block.",
      );
    }
    used.add(check);
    if (cited.some(verifies)) citedVerification = true;
  }
  if (revision > 0 && !citedVerification) {
    throw new Error(
      (direct ? "Cite a successful check of the final revision in evidence. Available IDs: "
        : "Cite a successful check of the final revision under the criterion it verifies. Available IDs: ") +
      verifications.slice(-20).map(e => e.id).join(", ") + ".",
    );
  }
}

export function validateDirectAnswerEvidence(
  evidence: readonly Evidence[],
  refs: readonly string[],
  isReadAllowed: (name: string) => boolean,
  priorValidReadIds?: ReadonlySet<string>,
): void {
  const readEvidence = evidence.filter(e => isReadAllowed(e.tool));
  const hasSuccessfulRead = readEvidence.some(e => !e.error);
  const isValidRef = (ref: string) =>
    readEvidence.some(e => e.id === ref && (!hasSuccessfulRead || !e.error)) ||
    Boolean(priorValidReadIds?.has(ref));
  const invalid = refs.filter(ref => !isValidRef(ref));
  if (
    invalid.length ||
    (hasSuccessfulRead && !refs.length)
  ) {
    const valid = [
      ...readEvidence.filter(e => !hasSuccessfulRead || !e.error).map(e => e.id),
      ...(priorValidReadIds ?? []),
    ].slice(-20);
    const invalidNote = invalid.length ? ` Invalid IDs: ${invalid.join(", ")}.` : "";
    const validNote = valid.length ? ` Valid IDs: ${valid.join(", ")}.` : "";
    throw new Error(
      "Cite successful read-only evidence IDs for your analysis, or delegate with submit_plan for further work." +
      invalidNote + validNote,
    );
  }
}

export function formatRequiredCommandEvidence(
  bindings: readonly CommandRequirement[], evidence: readonly Evidence[], revision: number,
): string {
  return bindings.map((binding, index) =>
    `${index + 1}. ${binding.criterion}: ${commandReference(latestAttempt(binding, evidence, revision))}`,
  ).join("\n");
}
