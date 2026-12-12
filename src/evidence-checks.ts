import { createHash } from "node:crypto";
import type { Plan, Review } from "./contracts.ts";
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
  mutated: boolean;
  interrupted?: true;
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

function matchesCommand(e: Evidence, tool: string, digest: string, revision: number): boolean {
  return !e.error && !e.interrupted && e.revision === revision && e.tool === tool && e.commandDigest === digest;
}

export function prioritizeReviewEvidence(evidence: readonly Evidence[], criteria: string[], revision: number) {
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
  const observations = scored.map(item => formatEvidenceObservation(item.e));
  const validIndex = scored
    .filter(item => item.tier === 2)
    .map(item => `${item.e.id} (${[item.e.tool, item.e.target].filter(Boolean).join(" ")})`);
  return { observations, validIndex };
}

export function checkReview(review: Review, plan: Plan, evidence: readonly Evidence[], revision: number): void {
  if (!review.message.trim()) throw new Error("Provide a non-empty review message.");
  if (review.verdict !== "accept") return;
  const evidenceById = new Map(evidence.map(e => [e.id, e]));
  const currentSuccessfulEvidence = evidence.filter(e => !e.error && !e.interrupted && e.revision === revision);
  const requiredCommands = requiredCommandsForPlan(plan);
  const needsEvidence = plan.kind === "work" || evidence.length > 0;
  const verifications = currentSuccessfulEvidence.filter(e => !e.mutated);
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
      return entry && !entry.error && !entry.interrupted ? [entry] : [];
    }) ?? [];
    for (const binding of required) {
      const hash = commandDigest(binding.command);
      const matches = (e: Evidence) => matchesCommand(e, binding.tool, hash, revision);
      if (!cited.some(matches)) {
        const observed = currentSuccessfulEvidence.filter(matches).slice(-6).map(e => e.id);
        throw new Error(`Missing successful ${binding.tool} command evidence for ${id}: ${JSON.stringify(binding.command)}. ` +
          (observed.length ? `Cite ${observed.join(", ")} in ${id}.` : "Not observed on the current revision; revise or block."));
      }
    }
    if (!check || cited.length !== check.evidence.length || (needsEvidence && !cited.some(e => e.revision === revision))) {
      throw new Error(
        "Missing valid evidence for " + id + ". Your checks must look like " +
        JSON.stringify({ criterion: id, evidence: [currentSuccessfulEvidence.at(-1)?.id ?? "E1"] }) +
        ". Recent current successful IDs: " + currentSuccessfulEvidence.slice(-20).map(e => e.id).join(", ") + ". Otherwise revise or block.",
      );
    }
    used.add(check);
    if (cited.some(e => e.revision === revision && !e.mutated)) citedVerification = true;
  }
  if (revision > 0 && !citedVerification) {
    throw new Error("Cite a successful check of the final revision under the criterion it verifies. Available IDs: " +
      verifications.slice(-20).map(e => e.id).join(", ") + ".");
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
  if (
    refs.some(ref => !isValidRef(ref)) ||
    (hasSuccessfulRead && !refs.length)
  ) {
    throw new Error("Cite successful read-only evidence IDs for your analysis, or delegate with submit_plan for further work.");
  }
}

export function formatRequiredCommandEvidence(
  bindings: readonly CommandRequirement[], evidence: readonly Evidence[], revision: number,
): string {
  return bindings.map((binding, index) => {
    const hash = commandDigest(binding.command);
    const receipt = evidence.findLast(e => matchesCommand(e, binding.tool, hash, revision));
    return `${index + 1}. ${binding.criterion}: ${receipt?.id ?? "not observed on the current revision"}`;
  }).join("\n");
}
