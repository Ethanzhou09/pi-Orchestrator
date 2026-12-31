import { stepStatuses } from "./contracts.ts";
import { criterionIdMatches } from "./criteria.ts";
import { commandStates } from "./evidence-checks.ts";
import type { Role } from "./profile.ts";
import { executionModes } from "./settings.ts";
import { validMetrics } from "./task-metrics.ts";
import type { ReportedUsage, Totals } from "./usage.ts";
import type { FinishedDetails, Stage } from "./workflow-state.ts";

const nonnegative = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
const strings = (items: unknown) => Array.isArray(items) && items.every(item => typeof item === "string");
const validStage = (stage?: Stage) => stage === undefined || stage === "plan" || stage === "execute" || stage === "review";

export function usableRole(role?: Totals[Role]): boolean {
  if (!role?.usage?.cost || typeof role.model !== "string" || !nonnegative(role.calls)) return false;
  const usage: ReportedUsage = role.usage;
  const cost = usage.cost;
  return [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens,
    cost.input, cost.output, cost.cacheRead, cost.cacheWrite, cost.total].every(nonnegative)
    && [usage.reasoning, usage.imageOutput, usage.cacheWrite1h].every(n => n === undefined || nonnegative(n));
}

/** A saved summary must agree with the underlying operations before we report a pass. */
function consistentCommandChecks({ commandChecks, operations, criteria, checks, status }: FinishedDetails): boolean {
  if (commandChecks === undefined) return true;
  if (!Array.isArray(commandChecks) || commandChecks.length > 48) return false;
  const byId = new Map(operations?.map(op => [op.id, op]));
  return commandChecks.every(check => {
    if (typeof check?.criterion !== "string" || !/^C[1-9]\d*$/.test(check.criterion) ||
      (check.tool !== "bash" && check.tool !== "powershell") || typeof check.preview !== "string" ||
      !commandStates.includes(check.state)) return false;
    const index = Number(check.criterion.slice(1)) - 1;
    if (!criteria || index >= criteria.length) return false;
    if (status === "planned" && check.state !== "missing") return false;
    if (status === "accepted" && check.state !== "passed") return false;
    if (check.state === "missing") return check.evidenceId === undefined;
    const id = check.evidenceId;
    if (typeof id !== "string" || !/^E[1-9]\d*$/.test(id)) return false;
    const op = byId.get(id);
    if (!op || op.tool !== check.tool) return false;
    if (check.state === "interrupted") return op.state === "interrupted";
    if (op.state) return false;
    if (check.state === "failed") return op.error === true;
    if (op.error !== false || (op.exitCode !== undefined && op.exitCode !== 0)) return false;
    if (check.state === "unverified") return true;
    return op.exitCode === 0 && (status !== "accepted" ||
      !!checks?.some(result => criterionIdMatches(result.criterion, index) && result.evidence.includes(id)));
  });
}

function validDispatch(details: FinishedDetails) {
  const {route, workers} = details;
  if (route !== undefined && !["direct", "delegated", "reviewed", "independent"].includes(route)) return false;
  if (route === "direct" && (workers || details.totals?.executor?.calls)) return false;
  if (workers === undefined) return route !== "delegated";
  if (!workers || ![workers.total, workers.active, workers.finished, workers.peak, workers.failed]
      .every(n => nonnegative(n) && Number.isSafeInteger(n))) return false;
  return workers.active === 0 && workers.total > 0 && workers.peak <= workers.finished &&
    workers.finished <= workers.total && workers.failed <= workers.finished &&
    (workers.finished === 0 || workers.peak > 0) &&
    (details.status !== "answered" && details.status !== "accepted" || workers.finished === workers.total);
}

function validWorker(id: string | undefined, details: FinishedDetails) {
  return id === undefined || (typeof id === "string" && /^W[1-9]\d*$/.test(id) &&
    Number(id.slice(1)) <= (details.workers?.total ?? 0));
}

/** Guard persisted records before rendering or adding them to branch totals. Older versions omit some sections. */
export function usableReceipt(details: FinishedDetails): boolean {
  if (!["answered", "planned", "accepted", "partial", "steered"].includes(details.status)) return false;
  if (details.delivery !== undefined && (!["pending", "streamed", "single", "fallback", "interrupted"].includes(details.delivery) ||
    !["answered", "accepted"].includes(details.status))) return false;
  if (details.metrics !== undefined && !validMetrics(details.metrics)) return false;
  if (!validDispatch(details) || !validStage(details.stage) || (details.executionMode !== undefined && !executionModes.includes(details.executionMode))) return false;
  if (details.approval !== undefined && (!nonnegative(details.approval?.waitMs) ||
    !["approved", "declined", "interrupted", "unavailable"].includes(details.approval.decision))) return false;
  if (details.totals != null && (!usableRole(details.totals.planner) || !usableRole(details.totals.executor))) return false;
  if (![details.durationMs, details.deliveryMs, details.repairRounds, details.startedAt, details.sessionTokens].every(n => n === undefined || nonnegative(n))) return false;
  for (const role of ["planner", "executor"] as const) {
    const ctx = details.contexts?.[role];
    if (ctx === undefined) continue;
    if (!nonnegative(ctx?.window) || !nonnegative(ctx.tokens) ||
        (ctx.workerId !== undefined && (role !== "executor" || !validWorker(ctx.workerId, details)))) return false;
    const req = ctx.request;
    if (req !== undefined && ![req?.input, req?.output, req?.cacheRead].every(nonnegative)) return false;
  }
  const { operations, timeline, callMetrics, criteria, checks, failureReason, steps, fileChanges } = details;
  if (failureReason !== undefined && typeof failureReason !== "string") return false;
  const validSteps = steps == null || (Array.isArray(steps) && steps.length <= 12 &&
    steps.every(step => step && typeof step.title === "string" && stepStatuses.includes(step.status)));
  const validFileChanges = fileChanges == null || (Array.isArray(fileChanges) && fileChanges.length <= 256 &&
    fileChanges.every(fc => fc && typeof fc.path === "string" && nonnegative(fc.added) && nonnegative(fc.removed) &&
      (fc.created === undefined || fc.created === true)));
  return validSteps && validFileChanges && (operations == null || (Array.isArray(operations) && operations.every(op => typeof op?.tool === "string" && validWorker(op.workerId, details)
    && (op.state === undefined || op.state === "interrupted") && (op.error === undefined || typeof op.error === "boolean")
    && (op.workspaceEffect === undefined || ["write", "changed", "unknown"].includes(op.workspaceEffect))
    && (op.id == null || typeof op.id === "string") && (op.exitCode == null || Number.isInteger(op.exitCode))
    && (op.target == null || typeof op.target === "string") && (op.detail == null || typeof op.detail === "string"))))
    && (timeline == null || (Array.isArray(timeline) && timeline.every(node => typeof node?.title === "string"
      && validStage(node.stage) && typeof node.model === "string" && strings(node.messages))))
    && (callMetrics == null || (Array.isArray(callMetrics) && callMetrics.every(call => call && typeof call === "object" && validWorker(call.workerId, details))))
    && (criteria == null || strings(criteria))
    && (checks == null || (Array.isArray(checks) && checks.every(check => typeof check?.criterion === "string"
      && strings(check.evidence))))
    && consistentCommandChecks(details);
}
