import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { streamPublicReply, type ReplyRequest } from "./delivery.ts";
import { t } from "./i18n.ts";
import type { PlannerThread } from "./planner-thread.ts";
import { ENTRY } from "./profile.ts";
import type { PublicReply } from "./provider.ts";
import { deliveryEntry } from "./session-recovery.ts";

type Handoff = Omit<ReplyRequest, "registry" | "cwd" | "onProgress"> & {
  deadlineSeconds: number;
  ownsRun: () => boolean;
};

/** Bridge the gap between Pi's tool result and its next provider call. The local
 * provider consumes each entry once. Only this adapter touches host billing and UI. */
export class HostReplies {
  readonly pending = new Map<string, PublicReply>();
  readonly #pi: ExtensionAPI;
  readonly #thread: Pick<PlannerThread, "invalidate">;
  readonly #restore: (ctx: ExtensionToolContext) => void;
  #active?: AbortController;
  #status?: string;

  constructor(pi: ExtensionAPI, thread: Pick<PlannerThread, "invalidate">, restore: (ctx: ExtensionToolContext) => void) {
    this.#pi = pi;
    this.#thread = thread;
    this.#restore = restore;
  }

  get status() { return this.#status; }

  abort(reason?: unknown) {
    this.#active?.abort(reason);
  }

  discardUndelivered() {
    if (!this.pending.size) return;
    this.#thread.invalidate("interrupted");
    this.#active = undefined;
    this.pending.clear();
  }

  shutdown() {
    this.abort();
    this.#active = undefined;
    this.#status = undefined;
    this.pending.clear();
  }

  enqueue(ctx: ExtensionToolContext, handoff: Handoff) {
    const { runId, status, fallback } = handoff;
    // Steering can arrive after tool completion but before Pi starts the next
    // assistant. Keep the cancelled entry so the provider cannot echo its fallback.
    this.abort();
    const active = new AbortController();
    this.#active = active;
    this.pending.set(runId, {
      status, fallback,
      generate: (emit, signal) => this.#deliver(ctx, handoff, active, emit, signal),
    });
  }

  async #deliver(ctx: ExtensionToolContext, handoff: Handoff, active: AbortController,
    emit: (delta: string) => void, outerSignal?: AbortSignal) {
    const { deadlineSeconds, ownsRun, ...request } = handoff;
    const pi = this.#pi;
    const m = t();
    if (this.#active !== active) throw new Error(m.provider.interrupted);
    if (!ownsRun()) {
      this.#active = undefined;
      throw new Error(m.provider.interrupted);
    }
    const signal = AbortSignal.any([request.signal, active.signal, ...(outerSignal ? [outerSignal] : [])]);
    // The original deadline still applies. Keep a stalled headless host alive until it fires.
    const keepAlive = deadlineSeconds > 0 ? setTimeout(() => {}, deadlineSeconds * 1000) : undefined;
    const labels = {
      checking: m.ext.checkingFiles, waiting: m.ext.waitingReply,
      thinking: m.ext.preparingReply, writing: m.ext.writing,
    };
    try {
      const { text, error, record } = await streamPublicReply({
        ...request, registry: ctx.modelRegistry, cwd: ctx.cwd, signal,
        onProgress: ({ phase, chars }) => {
          if (this.#active !== active) return;
          // Pi is already painting text deltas. A throttled count beside the
          // visible reply falls behind and causes a second redraw for each update.
          const message = labels[phase] + (chars && ctx.mode !== "tui" ? " · " + m.workflow.streamed(chars) : "");
          if (this.#status === message) return;
          this.#status = message;
          if (ctx.mode === "rpc") ctx.ui.setStatus(ENTRY, message);
          else ctx.ui.setWorkingMessage(message);
        },
      }, emit);
      if (this.#active !== active || !ownsRun()) throw new Error(m.provider.interrupted);
      pi.appendEntry(deliveryEntry, record);
      // Pi 1.6 bills the assistant message. Newer hosts can account for this call separately.
      const usage = record.planner.usage;
      const appendUsage = "appendUsage" in pi && typeof pi.appendUsage === "function" ? pi.appendUsage.bind(pi) : undefined;
      if (record.planner.calls) {
        appendUsage?.({ kind: "orchestrator-reply", provider: request.model.provider, model: request.model.id, usage });
      }
      if (error || signal.aborted) this.#thread.invalidate("interrupted");
      else request.handoff.remember?.(text);
      return { text, error, usage: appendUsage ? undefined : usage };
    } finally {
      clearTimeout(keepAlive);
      if (this.#active === active) {
        this.#active = undefined;
        this.#status = undefined;
        if (ctx.mode === "rpc") this.#restore(ctx);
        else ctx.ui.setWorkingMessage();
      }
    }
  }
}
