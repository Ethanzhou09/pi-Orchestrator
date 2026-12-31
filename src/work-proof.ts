import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { Plan, Review } from "./contracts.ts";
import { criterionIdMatches, type CommandRequirement } from "./criteria.ts";
import { diagnosticText, commandLabel } from "./diagnostics.ts";
import type { Evidence } from "./evidence-checks.ts";
import type { EvidenceLedger } from "./evidence.ts";
import { isShellTool, READ_TOOLS, WRITE_TOOLS } from "./host-tools.ts";
import { t } from "./i18n.ts";
import type { PlanReadRecord } from "./planner-thread.ts";
import { readFileVersion, resolveToolPath } from "./workspace.ts";

type Context = { cwd: string; signal: AbortSignal; ledger: EvidenceLedger; standaloneCommand?: CommandRequirement };

export async function fileDigest(path: string, signal: AbortSignal) {
  const hash = createHash("sha256");
  for await (const data of createReadStream(path, { signal })) hash.update(data);
  return hash.digest("hex");
}

/** A version promise applies only to the final successful operation on each path. */
async function currentFiles({ cwd, signal, ledger }: Context, plan: Plan, review: Review) {
  const writes = new Map<string, Evidence>();
  const verified = new Map<string, PlanReadRecord>();
  const digests = new Map<string, string>();
  const cited = new Set(review.checks.flatMap(check => check.evidence));
  const citedEntries = ledger.entries.filter(e => cited.has(e.id) && !e.error && !e.interrupted);
  const paths = new Map<string, string>();
  const pathOf = (target: string) => {
    if (!paths.has(target)) paths.set(target, resolveToolPath(cwd, target));
    return paths.get(target)!;
  };
  for (const e of ledger.entries) {
    if (!e.error && !e.interrupted && e.target && WRITE_TOOLS.has(e.tool)) writes.set(pathOf(e.target), e);
  }
  const digest = async (path: string) => {
    if (!digests.has(path)) digests.set(path, await fileDigest(path, signal));
    return digests.get(path)!;
  };
  for (const [path, entry] of writes) {
    signal.throwIfAborted();
    if (!entry.fileVersion || (entry.tool === "write" && !entry.expectedBytes)) continue;
    const version = await readFileVersion(path);
    if (!version || version !== entry.fileVersion) {
      if (cited.has(entry.id)) throw new Error("Files changed since " + entry.id + ". Check the final state.");
      continue;
    }
    if (entry.expectedBytes && (await digest(path)) !== entry.expectedBytes) {
      throw new Error("Written bytes do not match " + entry.id + ". Verify the target before continuing.");
    }
    verified.set(entry.id, { targetPath: entry.target!, version, evidenceId: entry.id });
  }
  for (const item of plan.requiredFiles ?? []) {
    const path = pathOf(item.path);
    const index = Number(item.criterion.slice(1)) - 1;
    const check = review.checks.find(c => criterionIdMatches(c.criterion, index));
    const proof = citedEntries.find(
      e =>
        check?.evidence.includes(e.id) &&
        e.target &&
        pathOf(e.target) === path &&
        (verified.has(e.id) || (e.tool === "read" && e.revision === ledger.revision))
    );
    if (!proof) throw new Error("Cite a current read or checked write of the required file for " + item.criterion + ".");
    // Never open a path taken solely from a planner assertion. It must have a matching host result.
    const version = await readFileVersion(path);
    if (!version || (await digest(path)) !== createHash("sha256").update(item.content).digest("hex")) {
      throw new Error(
        "Exact content mismatch for " + item.criterion + " (" + proof.id + "). Correct the file or report the gap."
      );
    }
    verified.set(proof.id, { targetPath: item.path, version, evidenceId: proof.id });
  }
  return { verified, writes, citedEntries, pathOf };
}

/** Prior successful custom tool outputs (whether read-only or action) can provide
 * context across an uncertain scan. Never drop built-in workspace reads, shell checks,
 * errors, or bad IDs. */
export function directChecks(ledger: EvidenceLedger, refs: string[]): Review["checks"] {
  if (!ledger.revision || ledger.hasWriteOrObservedChange) return [{ criterion: "C1", evidence: refs }];
  const prior = new Set(
    ledger.entries
      .filter(e => !READ_TOOLS.has(e.tool) && !WRITE_TOOLS.has(e.tool) && !isShellTool(e.tool) &&
        !e.error && !e.interrupted && e.revision !== ledger.revision)
      .map(e => e.id)
  );
  return [{ criterion: "C1", evidence: refs.filter(id => !prior.has(id)) }];
}

function verifyDirectActions(ledger: EvidenceLedger, cited: Evidence[], verifiedActions: Set<string>) {
  const last = ledger.entries.findLast(e => e.action);
  if (!last || last.error || last.interrupted)
    throw new Error("The latest action did not succeed. Resolve it or report blocked.");
  if (cited.some(e => isShellTool(e.tool) && !e.commandDigest)) {
    throw new Error("Command lacks a host-confirmed zero exit code. Check it or report blocked.");
  }
  if (isShellTool(last.tool) && (!last.commandDigest || !cited.includes(last))) {
    throw new Error("Cite the latest successful command " + last.id + " or report blocked.");
  }
  if (ledger.hasWriteOrObservedChange) return;

  // A failed scan invalidates earlier evidence. A successful tool result
  // on the new revision can still establish the operation's own outcome.
  const current = cited.filter(e => e.action && e.revision === ledger.revision);
  if (!current.length) {
    throw new Error("Cite the current tool result " + last.id + ". No extra test of your reply is needed.");
  }
  for (const e of current) verifiedActions.add(e.id);
}

/** A successful unrelated lookup cannot substantiate a file change. A named test can. */
export async function verifyWork(ctx: Context, plan: Plan, review: Review, direct: boolean) {
  if (review.verdict !== "accept") {
    ctx.ledger.validateReview(review, plan, undefined, direct);
    return [];
  }
  const { ledger, signal } = ctx;
  const { verified, writes, citedEntries, pathOf } = await currentFiles(ctx, plan, review);
  const verifiedActions = new Set([...writes.values()].map(e => e.id).filter(id => verified.has(id)));
  if (direct) verifyDirectActions(ledger, citedEntries, verifiedActions);
  const bindings = plan.requiredCommands ?? [];
  const checks = ledger.commandChecks(bindings);
  const passed = new Set(checks.flatMap(check => (check.state === "passed" && check.evidenceId ? [check.evidenceId] : [])));
  // Running a specified command is itself a verifiable goal, including builds
  // that produced files. This does not certify the contents of those files.
  const requested = ctx.standaloneCommand;
  if (
    requested &&
    !writes.size &&
    !plan.requiredFiles?.length &&
    bindings.length === 1 &&
    requested.tool === bindings[0].tool &&
    requested.command === bindings[0].command
  ) {
    for (const id of passed) verifiedActions.add(id);
  }
  ledger.validateReview(review, plan, verifiedActions, direct);
  const command = citedEntries.some(e => passed.has(e.id));
  const checkedByCommand = command && (!direct || Boolean(requested));
  const readTargets = new Set(
    citedEntries.filter(e => e.tool === "read" && e.target && e.revision === ledger.revision).map(e => pathOf(e.target!))
  );
  if (
    writes.size &&
    !checkedByCommand &&
    ![...writes].some(
      ([path, entry]) => readTargets.has(path) || (verifiedActions.has(entry.id) && citedEntries.includes(entry))
    )
  ) {
    throw new Error("Cite a checked write, a read of the changed file, or a successful test on the final revision.");
  }
  if (direct) {
    if (
      !checkedByCommand &&
      [...writes].some(([path, entry]) => !readTargets.has(path) && !verifiedActions.has(entry.id))
    ) {
      throw new Error("Some files have changed or lack a verified write. Check the final targets.");
    }
    if (!citedEntries.some(e => e.action) && ![...writes.keys()].some(path => readTargets.has(path))) {
      throw new Error("Cite successful action evidence, not only unrelated reads.");
    }
  }
  signal.throwIfAborted();
  return [...verified.values()];
}

/** For mechanical tasks a model may request a compact, auditable answer without drafting prose. */
export function operationReceipt(ledger: EvidenceLedger, refs: readonly string[]) {
  const ids = new Set(refs);
  const actions = ledger.entries.filter(
    e => ids.has(e.id) && e.action && !e.error && !e.interrupted && (e.commandDigest || e.fileVersion)
  );
  if (!actions.length || actions.length > 24) throw new Error("Provide a non-empty final answer.");
  return (
    t().run.checkedActions +
    "\n" +
    actions
      .map(e => {
        const name = isShellTool(e.tool) ? commandLabel(e.target ?? "", e.tool, 120) : diagnosticText(e.target ?? "", 160);
        return "- " + e.tool + " " + name + (e.commandDigest ? " (exit 0)" : "") + " [" + e.id + "]";
      })
      .join("\n")
  );
}
