import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { delegateTool, type Assignment, type WorkReport } from "./contracts.ts";
import { diagnosticText } from "./diagnostics.ts";
import { formatEvidenceHeader } from "./evidence-checks.ts";
import { ReadLoopTracker } from "./evidence.ts";
import { clip } from "./format.ts";
import { t } from "./i18n.ts";
import { runStage, type StageRuntime } from "./stage-runner.ts";
import type { Delegate, WorkerReply } from "./stage-tools.ts";
import { fileDigest } from "./work-proof.ts";
import { resolveToolPath } from "./workspace.ts";
import { WorkerWorkspace, type Publication } from "./worker-workspace.ts";

type Job = {
  id: string;
  assignment: Assignment;
  workspace?: WorkerWorkspace;
  report?: WorkReport;
  error?: string;
};
type Guard = Parameters<Delegate["run"]>[1];

function describeError(error: unknown) {
  return diagnosticText(error instanceof Error ? error.message : String(error), 360);
}

async function prepare(runtime: StageRuntime, calls: ToolCall[], offset: number) {
  if ((runtime.profile.executionMode ?? "auto") !== "auto" || runtime.workerId) throw new Error("Delegation unavailable.");
  const reserved = new Set<string>();
  const jobs: Job[] = [];
  for (const [i, call] of calls.entries()) {
    const assignment = validateToolArguments(delegateTool, call);
    const { task, mode = "read", paths } = assignment;
    if (assignment.background && mode !== "read") throw new Error("Only read-only workers can run in the background.");
    if (jobs.length && Boolean(assignment.background) !== Boolean(jobs[0].assignment.background)) {
      throw new Error("Use the same background setting for every call in the batch.");
    }
    if (!task.trim()) throw new Error("Specify a concrete worker goal.");
    if (mode === "work" && calls.length !== 1) throw new Error("Live work runs alone. Use patch for isolated changes.");
    if (mode !== "patch" && paths) throw new Error("Only patch workers take paths.");
    const id = "W" + (offset + i + 1);
    const job: Job = { id, assignment };
    if (mode === "patch") {
      if (!paths?.length || !runtime.ctx.tools.some(tool => tool.name === "write")) {
        throw new Error("Patch requires explicit paths and an available Pi write tool.");
      }
      job.workspace = await WorkerWorkspace.create(runtime.ctx.cwd, paths, runtime.signal, reserved, () =>
        runtime.ledger.entries.filter(entry => entry.workerId === id)
      );
    }
    jobs.push(job);
  }
  return jobs;
}

async function executeWorker(runtime: StageRuntime, job: Job, guard: Guard) {
  const {
    id,
    assignment: { task, mode = "read", paths },
  } = job;
  // The worker sees only the explicit assignment and host instructions. No planner transcript,
  // sibling observations, private drafts, previous turns or transport continuation are inherited.
  const child: StageRuntime = {
    ...runtime,
    workerId: id,
    workerMode: mode,
    delegate: undefined,
    stageFile: job.workspace?.stage,
    plannerHistory: undefined,
    guardReplay: guard,
    verifiedFiles: [],
    snapshot: { system: runtime.snapshot.system, history: [{ role: "user", content: task, timestamp: Date.now() }] },
  };
  const handoff = id + " · " + mode + (paths ? "\nExclusive drafts: " + JSON.stringify(paths) : "");
  const report = await runStage(child, { kind: "execute", handoff });
  if (report.blocked) throw new Error(report.summary);
  if (mode === "work" && !runtime.ledger.entries.some(e => e.workerId === id && e.action && !e.error && !e.interrupted)) {
    throw new Error("No successful live action was recorded. Inspect the result or report blocked.");
  }
  return report;
}

/** The planner chooses the batch size. Start every independent assignment and
 * join all started sessions before publishing drafts or propagating cancellation. */
async function runWorkers(runtime: StageRuntime, jobs: Job[], guard: Guard) {
  const { events, signal } = runtime;
  const counts = events.workers!;
  async function run(job: Job) {
    signal.throwIfAborted();
    counts.active++;
    counts.peak = Math.max(counts.peak, counts.active);
    try {
      job.report = await executeWorker(runtime, job, guard);
    } catch (error) {
      job.error = describeError(error);
    } finally {
      counts.active--;
      counts.finished++;
      if (!signal.aborted) {
        if (job.error) counts.failed++;
        events.workerSettled(job.id, !!job.error);
      }
    }
  }
  const settled = await Promise.allSettled(jobs.map(run));
  signal.throwIfAborted();
  for (const item of settled) if (item.status === "rejected") throw item.reason;
}

async function publish(runtime: StageRuntime, jobs: Job[], guard: Guard) {
  const { ctx, signal, events, ledger } = runtime;
  const drafts = jobs.filter(job => job.workspace);
  if (!drafts.length) return;
  const pending: (Publication & { job: Job })[] = [];
  try {
    if (jobs.some(job => job.error)) throw new Error("Worker failed. No drafts were published.");
    for (const job of drafts) {
      for (const entry of job.workspace!.publications()) {
        guard?.(entry.call);
        await entry.check();
        pending.push({ ...entry, job });
      }
    }
    // No publication until every target passes. Pi still authorizes each individual
    // write. Never replay or undo earlier writes if a later target is rejected.
    for (const [index, { job, call, check }] of pending.entries()) {
      signal.throwIfAborted();
      const result = await ledger.executeAndRecordTool({
        ctx,
        signal,
        workerId: job.id,
        nodeIndex: events.nodeIndex,
        toolCall: call,
        isReadAllowed: () => false,
        acceptsImages: false,
        readTracker: new ReadLoopTracker(),
        beforeDispatch: check,
        onStart: operation => events.publish({ operation, workerId: job.id, operationStartedAt: Date.now() }),
      });
      const { record } = result;
      if (
        result.isError ||
        !record.fileVersion ||
        !record.expectedBytes ||
        !record.target ||
        (await fileDigest(resolveToolPath(ctx.cwd, record.target), signal)) !== record.expectedBytes
      ) {
        throw new Error(
          "Publication not confirmed at " + result.record.id + ". Inspect the operation ledger before continuing."
        );
      }
      // Publications from one job are contiguous. Don't report completion on its first file.
      if (job !== pending[index + 1]?.job) events.filesPublished(job.id);
      events.publish();
    }
  } catch (error) {
    signal.throwIfAborted();
    for (const job of drafts) job.error ??= "Patch batch stopped. Check actual writes. " + describeError(error);
  }
}

function reply(runtime: StageRuntime, job: Job): WorkerReply {
  const entries = runtime.ledger.entries.filter(e => e.workerId === job.id);
  const observations = entries.slice(-24).map(entry => diagnosticText(formatEvidenceHeader(entry), 180));
  return {
    worker: job.id,
    summary: clip(job.error || job.report?.summary || "No report.", 4000),
    evidence: entries.slice(-24).map(entry => entry.id),
    observations,
    ...(job.error ? { error: true } : {}),
  };
}

/** One optional read batch can overlap the main model. No job outlives its parent. */
export function delegation(runtime: StageRuntime): Delegate {
  const { events, signal, ledger } = runtime;
  let pending: { cancel: AbortController; result: Promise<WorkerReply[]> } | undefined;
  let lastFailure: number | undefined;
  const run: Delegate["run"] = async (calls, guard) => {
    const labels = t().run;
    if (pending) throw new Error("Collect the previous read batch first.");
    const jobs = await prepare(runtime, calls, events.workers?.total ?? 0);
    signal.throwIfAborted();
    const counts = (events.workers ??= { total: 0, active: 0, peak: 0, finished: 0, failed: 0 });
    counts.total += jobs.length;
    events.route = "delegated";
    events.startBatch(jobs);
    const execute = async (scope: StageRuntime) => {
      const previousFailures = counts.failed;
      try {
        await runWorkers(scope, jobs, guard);
        await publish(scope, jobs, guard);
      } finally {
        // A rejected publication may fail additional jobs after execution ended.
        if (!scope.signal.aborted) counts.failed = previousFailures + jobs.filter(job => job.error).length;
        events.endBatch();
      }
      if (jobs.some(j => j.error && j.assignment.mode && j.assignment.mode !== "read")) lastFailure = ledger.entries.length;
      return jobs.map(job => reply(scope, job));
    };
    if (jobs[0].assignment.background) {
      const cancel = new AbortController();
      const result = execute({ ...runtime, signal: AbortSignal.any([signal, cancel.signal]) });
      // The parent can be interrupted before it reaches collect_workers.
      void result.catch(() => {});
      pending = { cancel, result };
      return jobs.map(job => ({
        worker: job.id,
        summary: "Started. Call collect_workers for results.",
        evidence: [],
        observations: [],
      }));
    }
    events.enter(
      "execute",
      labels.workerBatch,
      jobs.map(j => j.id + " · " + (j.assignment.mode ?? "read"))
    );
    const results = await execute(runtime);
    events.enter("plan", labels.continued);
    return results;
  };
  return {
    run,
    pending: () => !!pending,
    incomplete: () => lastFailure !== undefined && !ledger.entries.slice(lastFailure).some(e => e.action && !e.error),
    async collect() {
      if (!pending) throw new Error("No running background workers.");
      try {
        events.publish();
        return await pending.result;
      } finally {
        pending = undefined;
      }
    },
    async dispose() {
      if (!pending) return;
      pending.cancel.abort();
      await pending.result.catch(() => {});
      pending = undefined;
    },
  };
}
