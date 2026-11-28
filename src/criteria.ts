import type { Review } from "./contracts.ts";
import type { FinishedDetails } from "./workflow-state.ts";

export type CriterionDisplay = {
  id: string;
  passed: boolean;
  evidence: string[];
};

export function extractCriterionKeywords(criteria: string[]): string[] {
  const words = new Set<string>();
  for (const c of criteria) {
    const matches = c.toLowerCase().match(/[a-z0-9_.-]{3,}|[\u4e00-\u9fff]{2,}/g) ?? [];
    for (const w of matches) words.add(w);
  }
  return [...words];
}

/** Single canonical matcher for criterion checks shared between review validation and UI rendering. */
export function findCriterionCheck(
  checks: Review["checks"] | undefined,
  index: number,
  criterionText: string,
): Review["checks"][number] | undefined {
  const expectedText = criterionText.trim();
  const expectedNumber = String(index + 1);
  return checks?.find(c => {
    const label = c.criterion.trim();
    return label === expectedText || label.match(/^C\s*(\d+)\b/i)?.[1] === expectedNumber;
  });
}

/** Separate whether a criterion passed overall review from whether evidence IDs exist to display. */
export function resolveCriterionDisplay(
  checks: Review["checks"] | undefined,
  status: FinishedDetails["status"],
  index: number,
  criterionText: string,
): CriterionDisplay {
  const matched = findCriterionCheck(checks, index, criterionText);
  return {
    id: "C" + (index + 1),
    passed: status === "accepted" && Boolean(matched),
    evidence: matched?.evidence ?? [],
  };
}
