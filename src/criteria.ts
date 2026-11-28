import type { Plan, Review } from "./contracts.ts";
import type { FinishedDetails } from "./workflow-state.ts";

export type CommandRequirement = NonNullable<Plan["requiredCommands"]>[number];
export type ShellTool = CommandRequirement["tool"];
export const defaultShell: ShellTool = process.platform === "win32" ? "powershell" : "bash";

export function isShellTool(name: string): name is ShellTool {
  return name === "bash" || name === "powershell";
}

/** Explicit bindings are authoritative. Infer only standalone command criteria, not arbitrary prose. */
export function requiredCommandsForPlan(plan: Plan, shell = defaultShell): CommandRequirement[] {
  const byKey = new Map<string, CommandRequirement>();
  for (const required of plan.requiredCommands ?? []) {
    const { criterion, command, tool } = required;
    if (!command.trim() || !isShellTool(tool) || !/^C[1-9]\d*$/.test(criterion) || Number(criterion.slice(1)) > plan.criteria.length) {
      throw new Error("Bind each required command to an existing criterion ID, a shell tool, and a non-empty command.");
    }
    byKey.set(JSON.stringify([criterion, tool, command]), { criterion, command, tool });
  }
  for (const [i, text] of plan.criteria.entries()) {
    const criterion = `C${i + 1}`;
    const c = text.trim();
    const runQuoted = c.match(/^(?:(?:run|rerun|re-run|execute|verify with)\s+|(?:重新运行|运行|执行)\s*)`([^`\r\n]+)`(?:\s*(?:and pass|successfully|并通过|通过))?[.。]?$/i)?.[1];
    const passingQuoted = c.match(/^`([^`\r\n]+)`\s*(?:must\s+)?(?:pass(?:es)?\b|succeed(?:s)?\b|通过|成功)[.。]?$/i)?.[1];
    const npmTest = c.match(/^(?:(?:run|rerun|re-run|execute)\s+|(?:重新运行|运行|执行)\s*)?(npm test)(?:\s*(?:并通过|通过|(?:and\s+)?(?:must\s+)?pass(?:es)?\b))?[.。]?$/i)?.[1];
    // A leading quoted filename or identifier followed by 'passes' is not necessarily a shell command.
    const command = runQuoted?.trim() || (passingQuoted && /\s|^\.\//.test(passingQuoted.trim()) ? passingQuoted.trim() : npmTest);
    if (command && ![...byKey.values()].some(binding => binding.criterion === criterion && binding.command.trim() === command)) {
      byKey.set(JSON.stringify([criterion, shell, command]), { criterion, command, tool: shell });
    }
  }
  return [...byKey.values()];
}

export function criterionIdMatches(label: string, index: number): boolean {
  return label.trim().match(/^C\s*(\d+)\b/i)?.[1] === String(index + 1);
}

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
  return checks?.find(c => criterionIdMatches(c.criterion, index))
    ?? checks?.find(c => c.criterion.trim() === criterionText.trim());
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
