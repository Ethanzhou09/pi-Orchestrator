import type { Assignment } from "./contracts.ts";
import { displayText } from "./diagnostics.ts";
import { clipOneLine } from "./format.ts";
import type { LiveActivity, RoleContext, WorkerBatch, WorkerRow } from "./workflow-state.ts";

export type WorkerJob = { id: string; assignment: Assignment };

// Never turn a free-form assignment (possibly a prompt or a code sample) into a TUI label.
// A single relative filename is useful even before the first tool call.
function fileLabel({ mode, paths, task }: Assignment) {
  const path = mode === "patch" ? paths?.[0] : task;
  if (
    path &&
    path.length <= 256 &&
    /^(?:\.\/)?(?:[\p{L}\p{N}_.-]+\/)*[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.[\p{L}\p{N}]{1,12}$/u.test(path) &&
    displayText(path) === path
  )
    return path;
}

/** At most one delegation batch is open. Only changed rows are replaced, so a
 * completion or an update from a sibling cannot rewrite an earlier frame. */
export class WorkerProgress {
  readonly #rows = new Map<string, WorkerRow>();
  readonly #background: boolean;
  #finished = 0;
  #failed = 0;
  #snapshot?: WorkerBatch;
  #output?: string;

  constructor(jobs: readonly WorkerJob[]) {
    this.#background = !!jobs[0].assignment.background;
    const since = Date.now();
    for (const { id, assignment } of jobs) {
      this.#rows.set(id, { id, mode: assignment.mode ?? "read", file: fileLabel(assignment), phase: "waiting", since });
    }
  }

  get(id: string) {
    return this.#rows.get(id);
  }

  #set(row: WorkerRow) {
    this.#rows.set(row.id, row);
    this.#snapshot = undefined;
  }

  sample(id: string, context: RoleContext) {
    const row = this.#rows.get(id);
    if (row) this.#set({ ...row, context });
  }

  update(id: string, activity: LiveActivity) {
    const row = this.#rows.get(id);
    if (!row) return;
    // A live work assignment runs alone. Never mix logs from different jobs.
    if (row.mode === "work" && this.#output !== activity.toolProgress?.output) {
      this.#output = activity.toolProgress?.output;
      this.#snapshot = undefined;
    }
    const model = activity.modelState;
    const publishing = row.phase === "staged" || row.phase === "publishing";
    const phase = activity.retrying
      ? "retry"
      : activity.recovery
        ? "recovery"
        : activity.operation
          ? publishing
            ? "publishing"
            : "tool"
          : (model?.phase ?? "waiting");
    const operation = activity.operation ? clipOneLine(displayText(activity.operation), 180) : row.operation;
    const preparing = model?.tool;
    const since = activity.operationStartedAt ?? model?.startedAt ?? (phase === row.phase ? row.since : Date.now());
    if (
      phase !== row.phase ||
      operation !== row.operation ||
      preparing !== row.preparing ||
      since !== row.since ||
      model?.draft !== row.draft
    ) {
      this.#set({ ...row, phase, since, operation, preparing, draft: model?.draft });
    }
  }

  settle(id: string, failed: boolean) {
    const row = this.#rows.get(id);
    if (!row) return;
    this.#finished++;
    this.#output = undefined;
    if (failed) this.#failed++;
    this.#set({ ...row, phase: failed ? "failed" : row.mode === "patch" ? "staged" : "finished", since: Date.now() });
  }

  published(id: string) {
    const row = this.#rows.get(id);
    if (row) this.#set({ ...row, phase: "finished", since: Date.now() });
  }

  snapshot(): WorkerBatch {
    return (this.#snapshot ??= {
      background: this.#background,
      finished: this.#finished,
      failed: this.#failed,
      rows: Array.from(this.#rows.values()),
      ...(this.#output ? { output: this.#output } : {}),
    });
  }
}
