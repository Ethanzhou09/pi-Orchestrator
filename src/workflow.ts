import type { KeybindingHints, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { resolveCriterionDisplay } from "./criteria.ts";
import { commandLabel, diagnosticText } from "./diagnostics.ts";
import { formatDuration, formatTokens, shortModelId } from "./format.ts";
import { isShellTool } from "./host-tools.ts";
import { resolveLanguage, t } from "./i18n.ts";
import { commandCheckLines, deliveryLine } from "./task-audit.ts";
import { fitMiddle, plain } from "./terminal-text.ts";
import { hasUnknownCost, summarizeInputCacheHit, summarizeTotalsCacheHit, usageCostText, type Totals } from "./usage.ts";
import { resolveStageStates, summarizeCallDiagnostics, summarizePerformance, type Activity, type FinishedDetails, type Operation, type StageChipState, type WorkflowDetails } from "./workflow-state.ts";
import { usableReceipt } from "./receipt.ts";

export type { WorkflowDetails };
function modelPhaseLabel(activity: Activity, m: ReturnType<typeof t>) {
  if (activity.summarizing) return m.workflow.summarizing;
  if (activity.streamingPreview) return m.workflow.modelReplyReady;
  if (activity.answerPreview) return m.workflow.answerPreview;
  const { phase, chars, tool, toolIndex, draft } = activity.modelState ?? {};
  const w = m.workflow;
  if (tool && phase === "generating") {
    const action = Object.hasOwn(w.preparing, tool) ? w.preparing[tool as keyof typeof w.preparing] : w.prepareTool(plain(tool));
    const detail = [
      draft?.steps && w.steps(draft.steps), draft?.criteria && w.criteriaCount(draft.criteria),
      draft?.edits && w.edits(draft.edits), draft?.checks && w.checks(draft.checks),
      draft?.contentChars !== undefined && w.streamed(draft.contentChars),
    ].filter(Boolean);
    // Don't count JSON scaffolding as file or reply text, then jump back to zero.
    const hasBody = tool === "write" || tool === "stage_file" || tool === "submit_work" || tool === "finish_review" || tool === "answer_directly";
    if ((!detail.length || draft?.edits) && !hasBody && chars) detail.push(w.streamed(chars));
    if (toolIndex) detail.unshift(w.toolIndex(toolIndex));
    return [action + (draft?.file ? " " + plain(draft.file) : ""), ...detail].join(" · ");
  }
  const review = activity.stage === "review" && activity.criteria?.length ? " · " + w.criteriaCount(activity.criteria.length) : "";
  const suffix = review + (chars ? " · " + w.streamed(chars) : "");
  if (phase === "thinking") return m.workflow.modelThinking + suffix;
  if (phase === "generating") return m.workflow.modelGenerating + suffix;
  return m.workflow.modelWaiting + review;
}

function elapsedSuffix(startedAt?: number) {
  const elapsed = startedAt === undefined ? 0 : Date.now() - startedAt;
  return elapsed >= 3000 ? " · " + formatDuration(elapsed) : "";
}

function retryWait(activity: Activity, m: ReturnType<typeof t>) {
  const at = activity.retrying?.retryAt;
  return at && at > Date.now() ? " · " + m.workflow.retryIn(Math.ceil((at - Date.now()) / 1000)) : "";
}

function operationSuffix(activity: Activity, m: ReturnType<typeof t>) {
  const batch = activity.batchProgress;
  const count = batch ? " · " + m.workflow.batchCount(batch.completed, batch.total) : "";
  const output = activity.toolProgress ? " · " + m.workflow.streamed(activity.toolProgress.chars) : "";
  return count + output + elapsedSuffix(activity.operationStartedAt);
}

export function workingMessage(activity: Activity, m = t()): string {
  if (activity.approvalStartedAt !== undefined) return m.mode.waiting + elapsedSuffix(activity.approvalStartedAt);
  const {workerId, workers} = activity;
  const label = activity.route === "direct" ? m.workflow.routes.direct : m.workflow.working[activity.stage];
  const base = workers && workers.finished < workers.total
    ? [workerId, m.workflow.workerProgress(workers.active, workers.finished, workers.total)].filter(Boolean).join(" · ")
    : label;
  if (activity.recovery) return base + " · " + m.workflow.resume[activity.recovery];
  if (activity.retrying) return m.ext.retryWorking(base, activity.retrying.attempt, activity.retrying.maxAttempts) + retryWait(activity, m);
  if (activity.operation) return base + " · " + plain(activity.operation) + operationSuffix(activity, m);
  if (activity.modelState) return base + " · " + modelPhaseLabel(activity, m) + elapsedSuffix(activity.modelState.startedAt);
  return base;
}

export function performanceLines(details: FinishedDetails, m = t()): string[] {
  const { stages, retries, failures, slowestFirstEventMs } = summarizePerformance(details);
  const labels = { plan: details.route === "direct" ? m.workflow.routes.direct : m.workflow.stagePlan,
    execute: m.workflow.stageExecute, review: details.route === "independent" ? m.run.independent : m.workflow.stageReview };
  const times = (["plan", "execute", "review"] as const).flatMap(stage => {
    const duration = stages[stage];
    return duration === undefined ? [] : [labels[stage] + " " + formatDuration(duration)];
  });
  if (details.approval && details.approval.decision !== "unavailable") {
    times.splice(1, 0, m.mode.waitTime + " " + formatDuration(details.approval.waitMs));
  }
  const metrics = [
    details.workers ? m.workflow.workerTotals(details.workers.total, details.workers.peak, details.workers.failed) : "",
    details.operations?.length ? m.workflow.toolCallsCount(details.operations.length) : "",
    failures ? m.workflow.failures(failures) : "",
    retries ? m.workflow.retries(retries) : "",
    slowestFirstEventMs >= 1000 ? m.workflow.firstEvent(formatDuration(slowestFirstEventMs)) : "",
    details.contextReduced ? m.workflow.contextReduced : "",
  ].filter(Boolean);
  return [times.join(" · "), metrics.join(" · ")].filter(Boolean);
}

const MAX_COLLAPSED_PREVIEW_LINES = 12;
const MAX_EXPANDED_PREVIEW_LINES = 32;

function renderStreamingPreview(preview: string, expanded: boolean, width: number, theme: Theme, lines: string[], log = false) {
  const innerWidth = Math.max(8, width - 6);
  const maxLines = log ? (expanded ? 16 : 3) : (expanded ? MAX_EXPANDED_PREVIEW_LINES : MAX_COLLAPSED_PREVIEW_LINES);
  const visualLines: string[] = [];
  const source = preview.split(/\r?\n/);
  const tail = log ? source.filter(line => line.trim()).slice(-maxLines) : source;
  for (const rawLine of tail) {
    const cleanLine = replaceControlCharacters(stripTerminalSequences(rawLine));
    if (!cleanLine) visualLines.push("");
    else if (log && !expanded && tail.length > 1) visualLines.push(fitMiddle(cleanLine, innerWidth));
    else visualLines.push(...wrapTextWithAnsi(cleanLine, innerWidth));
  }
  const clipped = visualLines.length > maxLines;
  const visible = clipped ? visualLines.slice(-maxLines) : visualLines;
  const gutter = theme.fg("borderMuted", "    │ ");
  if (clipped && !log) lines.push(truncateToWidth(gutter + theme.fg("dim", "…"), width, "…"));
  for (const line of visible) {
    lines.push(truncateToWidth(gutter + theme.fg("muted", line), width, "…"));
  }
}

function summarizeTotals(totals?: Totals) {
  if (!totals) return { calls: 0, tokens: 0 };
  return {
    calls: totals.planner.calls + totals.executor.calls,
    tokens: totals.planner.usage.totalTokens + totals.executor.usage.totalTokens,
  };
}

const groupedOpsCache = new WeakMap<readonly Operation[], Map<number, Operation[]>>();

function getGroupedOperations(operations: readonly Operation[]): Map<number, Operation[]> {
  let map = groupedOpsCache.get(operations);
  if (!map) {
    map = new Map<number, Operation[]>();
    for (const op of operations) {
      const list = map.get(op.node);
      if (list) list.push(op);
      else map.set(op.node, [op]);
    }
    groupedOpsCache.set(operations, map);
  }
  return map;
}

function countNodeOperations(operations: readonly Operation[], nodeIndex: number): number {
  let count = 0;
  for (const op of operations) if (op.node === nodeIndex) count++;
  return count;
}

type ModelPair = { planner: string; executor: string };
/** Preserve the provider when two different models would otherwise look identical. */
export function modelPairLabels(pair: ModelPair): ModelPair {
  const planner = plain(pair.planner);
  const executor = plain(pair.executor);
  const short = { planner: shortModelId(planner), executor: shortModelId(executor) };
  return planner !== executor && short.planner === short.executor ? { planner, executor } : short;
}

type LiveRows = {
  width: number; theme: Theme; lang: string; expanded: boolean;
  operations: WeakMap<Operation, string>;
  handoffs: WeakMap<readonly string[], string[]>;
};
type RenderState = { pair?: ModelPair; liveRows?: LiveRows };

export function workflowCallView(
  theme: Theme,
  context: { durationMs?: number; isPartial: boolean; state?: RenderState },
  activePair?: ModelPair,
): Component {
  return {
    invalidate() {},
    render(width) {
      let line = theme.fg("toolTitle", theme.bold("Orchestrator"));
      const pair = context.state?.pair ?? (context.isPartial ? activePair : undefined);
      if (pair) {
        const labels = modelPairLabels(pair);
        line += theme.fg("dim", " · ") + theme.fg("muted", `${labels.planner} ⟶ ${labels.executor}`);
      }
      if (!context.isPartial && !context.state?.pair && context.durationMs !== undefined) {
        line += theme.fg("dim", " · " + formatDuration(context.durationMs));
      }
      return [truncateToWidth(line, width, "…")];
    },
  };
}

function renderStageChip(label: string, state: StageChipState, theme: Theme): string {
  if (state === "active") return theme.fg("accent", theme.bold("● " + label));
  if (state === "warn") return theme.fg("warning", "! " + label);
  if (state === "steer") return theme.fg("accent", "↻ " + label);
  if (state === "done") return theme.fg("success", "✓ ") + theme.fg("muted", label);
  return theme.fg("dim", "○ " + label);
}

function stageStepper(details: WorkflowDetails, theme: Theme, m: ReturnType<typeof t>): string {
  if (details.route === "direct" || details.route === "delegated") {
    const state = details.status === "running" ? "active" : details.status === "steered" ? "steer" :
      details.status === "partial" ? "warn" : "done";
    const chip = renderStageChip(m.workflow.routes[details.route], state, theme);
    const w = details.workers;
    if (!w) return chip;
    const text = details.status === "running" ? m.workflow.workerProgress(w.active, w.finished, w.total)
      : m.workflow.workerTotals(w.total, w.peak, w.failed);
    return chip + theme.fg("muted", " · " + text);
  }
  const states = resolveStageStates(details);
  if (details.executionMode === "auto" && !details.route && details.stage === "plan") {
    return renderStageChip(m.workflow.main, states.plan, theme);
  }
  if (details.executionMode === "plan" || details.status === "planned") {
    return renderStageChip(m.workflow.stagePlan, states.plan, theme);
  }
  const repairs = details.status === "running" ? details.repairRound : details.repairRounds;
  const sep = theme.fg("borderMuted", " ── ");
  const reviewOnly = details.route === "independent" && !details.timeline?.some(node => node.stage === "execute");
  let line =
    renderStageChip(m.workflow.stagePlan, states.plan, theme) +
    sep +
    (reviewOnly ? "" : renderStageChip(m.workflow.stageExecute, states.execute, theme) + sep) +
    renderStageChip(details.route === "independent" ? m.run.independent : m.workflow.stageReview, states.review, theme);
  if (repairs > 0) line += theme.fg("warning", "  ↻ " + m.workflow.repairBadge(repairs));
  return line;
}

function renderOperationLine(op: Operation, expanded: boolean, width: number, theme: Theme): string {
  const [color, icon] = op.state === "interrupted" ? ["warning", "?"] as const
    : op.state === "running" ? ["accent", "…"] as const : op.error ? ["error", "×"] as const : ["muted", "✓"] as const;
  const prefix = (width < 40 ? "  " : "    ") + icon + " " + plain([op.workerId, op.id, op.tool].filter(Boolean).join(" "));
  const room = width - visibleWidth(prefix);
  let info = op.detail ? plain(op.detail) : "";
  if (op.state === "interrupted") {
    const label = t().run.actionInterrupted.trim();
    info = visibleWidth(label) + 16 <= room ? label : t().workflow.unknownOutcome;
  } else if (op.exitCode !== undefined) info = t().workflow.exitCode(op.exitCode);
  else if (info && op.tool !== "read" && op.target && visibleWidth(info) + 16 > room) {
    info = room > 20 ? truncateToWidth(info, Math.floor(room / 2) - 1, "…") : "";
  }
  let suffix = info ? " " + info : "";
  // Prioritize the filename and line range or exit code over optional timings.
  if (expanded && op.durationMs !== undefined) {
    const duration = " · " + formatDuration(op.durationMs);
    const available = room - visibleWidth(suffix) - (op.target ? 16 : 0);
    if (duration.length <= available) {
      suffix += duration;
      const fp = op.fingerprintMs ? " +" + formatDuration(op.fingerprintMs) + " fp" : "";
      if (duration.length + fp.length <= available) suffix += fp;
    }
  }
  // Previous versions persisted unsanitized shell and URL labels.
  const display = op.target && isShellTool(op.tool) ? commandLabel(op.target, op.tool, 300)
    : op.target && /^https?:\/\//i.test(op.target) ? diagnosticText(op.target, 300) : op.target;
  const target = display ? fitMiddle(display, room - visibleWidth(suffix) - 1) : "";
  const label = theme.fg(color, prefix + (target ? " " + target : ""));
  return truncateToWidth(label + (suffix ? theme.fg("dim", suffix) : ""), width, "…");
}

export function liveUsage(details: Activity, m = t()): string[] {
  const { calls, tokens } = summarizeTotals(details.totals);
  const metricParts: string[] = [];
  if (calls > 0) metricParts.push(m.workflow.callsCount(calls));
  if (tokens > 0) metricParts.push(`${formatTokens(tokens)} tok`);
  if (details.totals) {
    // A call is counted on dispatch. Only include usage received so far in the cost.
    const reported = [details.totals.planner, details.totals.executor].filter(({ usage }) =>
      usage.totalTokens || usage.cost.total || usage.cost.totalFromProvider);
    const cost = usageCostText(reported, m, true);
    if (cost) metricParts.push(reported.some(hasUnknownCost) ? cost : m.workflow.costSoFar(cost));
  }
  if (details.currentBudget) {
    const live = details.contexts?.[details.stage === "execute" ? "executor" : "planner"];
    const budget = m.workflow.contextBudget(formatTokens(live?.tokens ?? details.currentBudget.estimatedInput), formatTokens(details.currentBudget.contextWindow));
    metricParts.push(live?.estimated ? budget + " (" + m.workflow.estimated + ")" : budget);
    if (details.currentBudget.contextReduced) {
      const reason = details.currentBudget.reduction;
      metricParts.push(reason ? m.workflow.contextReduced + " · " + m.workflow.contextReasons[reason] : m.workflow.contextReduced);
    }
  }
  return metricParts;
}

export function contextLines(details: WorkflowDetails, m = t()) {
  const lines: string[] = [];
  for (const role of ["planner", "executor"] as const) {
    const live = details.contexts?.[role];
    if (!live) continue;
    const label = role === "planner" ? m.ext.statusRolePlanner : m.ext.statusRoleExecutor;
    const request = live.request;
    lines.push([
      label + " " + m.workflow.contextBudget(formatTokens(live.tokens), formatTokens(live.window)),
      live.estimated && m.workflow.estimated,
      request && m.workflow.lastRequest + " " + formatTokens(request.input) + "/" + formatTokens(request.output),
      request?.input && m.workflow.cacheHitRate(Math.round(100 * request.cacheRead / request.input),
        formatTokens(request.cacheRead), formatTokens(request.input)),
      live.reduction && Object.hasOwn(m.workflow.contextReasons, live.reduction) && m.workflow.contextReasons[live.reduction],
    ].filter(Boolean).join(" · "));
  }
  if (details.status !== "running" && details.delivery && details.delivery !== "pending") {
    const reply = details.callMetrics?.findLast(call => call.delivery);
    const usage = reply?.totalTokens ? " · " + m.workflow.lastRequest + " " +
      formatTokens(reply.input + reply.cacheRead + reply.cacheWrite) + "/" + formatTokens(reply.output) : "";
    lines.push(deliveryLine(details, m) + usage);
  }
  if (details.sessionTokens !== undefined) lines.push(m.workflow.sessionTotal + " " + formatTokens(details.sessionTokens) + " tok");
  return lines;
}

function renderHeader(
  details: WorkflowDetails,
  theme: Theme,
  m: ReturnType<typeof t>,
  pushWrapped: (text: string) => void,
) {
  const stepper = stageStepper(details, theme, m);
  const metricParts = details.status === "running" ? liveUsage(details, m) : [];
  const meta = metricParts.length ? theme.fg("dim", "  " + metricParts.join(" · ")) : "";
  pushWrapped(stepper + meta);
}

function appendWrapped(lines: string[], text: string, width: number) {
  if (width <= 4) lines.push(truncateToWidth(text, width, "…"));
  else for (const line of wrapTextWithAnsi(text, width)) lines.push(line);
}

function renderHandoff(handoff: readonly string[], expanded: boolean, width: number, theme: Theme, m: ReturnType<typeof t>) {
  const lines: string[] = [];
  const pushWrapped = (text: string) => appendWrapped(lines, text, width);
  const collapsedLimit = handoff.length <= 3 ? handoff.length : 2;
  const messages = expanded ? handoff : handoff.slice(0, collapsedLimit);
  const hasOmitted = !expanded && handoff.length > messages.length;
  for (const [i, message] of messages.entries()) {
    const isLastRendered = i === messages.length - 1 && !hasOmitted;
    const connector = isLastRendered ? "  └ " : "  ├ ";
    if (expanded) {
      const rawLines = message.split(/\r?\n/).map(plain);
      pushWrapped(connector + rawLines[0]);
      const contPrefix = isLastRendered ? "    " : "  │ ";
      for (const extra of rawLines.slice(1)) {
        if (!extra) continue;
        pushWrapped(contPrefix + extra);
      }
    } else {
      lines.push(truncateToWidth(theme.fg("dim", connector) + plain(message), width, "…"));
    }
  }
  if (hasOmitted) {
    pushWrapped(theme.fg("dim", "  └ " + m.workflow.omittedItems(handoff.length - messages.length)));
  }
  return lines;
}

function renderTimeline(
  details: WorkflowDetails,
  opsByNode: Map<number, Operation[]> | undefined,
  expanded: boolean,
  theme: Theme,
  m: ReturnType<typeof t>,
  width: number,
  lines: string[],
  pushWrapped: (text: string) => void,
  cachedRows?: LiveRows,
) {
  const running = details.status === "running";
  const timeline = details.timeline ?? [];
  const first = expanded ? 0 : Math.max(0, timeline.length - (running ? 1 : 3));
  if (first && !running) pushWrapped(theme.fg("dim", m.workflow.earlierStages(first)));
  for (let index = first; index < timeline.length; index++) {
    const node = timeline[index];
    const current = index === timeline.length - 1;
    const mark = current && running
      ? "● "
      : current && details.status === "partial"
        ? "! "
        : current && details.status === "steered"
          ? "↻ "
          : "✓ ";
    const operations = opsByNode ? (opsByNode.get(index) ?? []) : undefined;
    const opCount = details.nodeOperationCounts !== undefined
      ? (details.nodeOperationCounts[index] ?? 0) : operations?.length ?? countNodeOperations(details.operations, index);
    const count = opCount ? theme.fg("dim", " · " + m.workflow.toolCallsCount(opCount)) : "";
    const modelLabel = expanded ? theme.fg("dim", "  " + plain(node.model)) :
      current && running ? theme.fg("dim", "  " + fitMiddle(shortModelId(node.model), width - 2)) : "";
    const color = current && running
      ? "accent"
      : current && details.status === "partial"
        ? "warning"
        : "muted";
    pushWrapped(theme.fg(color, mark + plain(node.title)) + count + modelLabel);

    let handoff = cachedRows?.handoffs.get(node.messages);
    if (!handoff) {
      handoff = renderHandoff(node.messages, expanded, width, theme, m);
      cachedRows?.handoffs.set(node.messages, handoff);
    }
    for (const line of handoff) lines.push(line);
    if (expanded && operations) {
      if (opCount > operations.length) pushWrapped(theme.fg("dim", "    " + m.workflow.earlierOperations(opCount - operations.length)));
      for (const op of operations) {
        let line = cachedRows?.operations.get(op);
        if (line === undefined) {
          line = renderOperationLine(op, true, width, theme);
          cachedRows?.operations.set(op, line);
        }
        lines.push(line);
      }
    }
  }
}

function renderCriteriaMatrix(
  details: FinishedDetails,
  theme: Theme,
  m: ReturnType<typeof t>,
  pushWrapped: (text: string) => void,
) {
  if (!details.criteria?.length) return;
  pushWrapped(theme.fg("muted", theme.bold(m.workflow.criteriaHeader)));
  for (const [index, text] of details.criteria.entries()) {
    const item = resolveCriterionDisplay(details.checks, details.status, index, text);
    const mark = item.passed ? theme.fg("success", "✓ ") : details.status === "partial" ? theme.fg("warning", "! ") : theme.fg("dim", "○ ");
    const refs = item.evidence.length ? theme.fg("dim", "  [" + plain(item.evidence.join(", ")) + "]") : "";
    pushWrapped("  " + mark + theme.fg("muted", item.id + " ") + plain(text) + refs);
  }
}

function renderUsageBreakdown(
  details: FinishedDetails,
  theme: Theme,
  m: ReturnType<typeof t>,
  pushWrapped: (text: string) => void,
) {
  if (!details.totals) return;
  pushWrapped(theme.fg("muted", theme.bold(m.workflow.usageHeader)));
  for (const [label, role] of [[m.ext.statusRolePlanner, details.totals.planner], [m.ext.statusRoleExecutor, details.totals.executor]] as const) {
    if (!role.calls) {
      pushWrapped(theme.fg("dim", "  " + label + "  " + plain(role.model) + " · " + m.workflow.unused));
      continue;
    }
    const cost = usageCostText([role], m);
    const roleCache = summarizeInputCacheHit(role.usage);
    const totalInput = roleCache?.totalInput ?? role.usage.input;
    const cache = roleCache && roleCache.cacheRead > 0
      ? `${roleCache.percent}% (${formatTokens(roleCache.cacheRead)}/${formatTokens(roleCache.totalInput)})`
      : "";
    const row = "  " + m.workflow.usageRow(
      theme.fg("dim", label),
      plain(role.model),
      role.calls,
      formatTokens(totalInput),
      formatTokens(role.usage.output),
      cache,
      cost,
    );
    pushWrapped(theme.fg("muted", row));
  }
  const overall = summarizeTotalsCacheHit(details.totals);
  if (overall) {
    pushWrapped(theme.fg("muted", "  " + m.workflow.cacheHitRate(overall.percent, formatTokens(overall.cacheRead), formatTokens(overall.totalInput))));
  }
  for (const line of performanceLines(details, m)) pushWrapped(theme.fg("muted", "  " + line));
  const diag = summarizeCallDiagnostics(details.callMetrics);
  if (diag) {
    const firstEvent = diag.slowestFirstEventMs !== undefined ? formatDuration(diag.slowestFirstEventMs) : undefined;
    pushWrapped(theme.fg("warning", "  " + plain(m.workflow.transportDiagnostics(diag.count, diag.fallbacks, diag.fallbackTransport, firstEvent, diag.latestMessage))));
  }
}

function renderFinishedStatus(
  details: FinishedDetails,
  context: { durationMs?: number },
  theme: Theme,
  m: ReturnType<typeof t>,
  pushWrapped: (text: string) => void,
) {
  const label = details.status === "partial" && details.verdict === "blocked" ? m.workflow.blocked
    : details.status === "partial" && details.verdict === "revise" ? m.workflow.repairsExhausted
    : (details.delivery === "pending" || details.delivery === "interrupted") && details.status === "answered" ? m.ext.verified
    : m.workflow.statusLabels[details.status];
  const statusColor = details.status === "partial" ? "warning" : details.status === "steered" || details.status === "planned" ? "accent" : "success";
  const { tokens } = summarizeTotals(details.totals);
  const duration = details.durationMs ?? context.durationMs;
  const summaryMeta: string[] = [];
  if (details.status === "accepted" && details.criteria?.length) summaryMeta.push(m.workflow.criteriaPassed(details.criteria.length));
  if (details.status === "answered" && details.operations.length) summaryMeta.push(m.workflow.toolCallsCount(details.operations.length));
  if (details.totals) {
    summaryMeta.push(`P:${details.totals.planner.calls} E:${details.totals.executor.calls}`);
  }
  if (tokens > 0) summaryMeta.push(`${formatTokens(tokens)} tok`);
  const costStr = details.totals ? usageCostText([details.totals.planner, details.totals.executor], m, true) : "";
  if (costStr) summaryMeta.push(costStr);
  if (duration !== undefined) summaryMeta.push(formatDuration(duration));
  const suffix = summaryMeta.length ? theme.fg("dim", "  ·  " + summaryMeta.join(" · ")) : "";
  pushWrapped(theme.fg(statusColor, label) + suffix);
}

// Keep the active row and log at the bottom, even below a long expanded checklist.
function renderLiveActivity(
  details: Activity, expanded: boolean, width: number, theme: Theme, m: ReturnType<typeof t>, lines: string[],
) {
  const pushWrapped = (text: string) => appendWrapped(lines, text, width);
  const last = details.operations.at(-1);
  // Keep the last actions in view during the next request, including the
  // handoff to review. A running operation has its own active row below.
  if (!expanded && !details.streamingPreview && !details.answerPreview) {
    const end = details.operations.length - (last?.state === "running" ? 1 : 0);
    const count = width < 48 || details.operation ? 2 : 3;
    for (let i = Math.max(0, end - count); i < end; i++) {
      lines.push(renderOperationLine(details.operations[i], false, width, theme));
    }
  }
  if (details.recentOutput && last?.id === details.recentOutput.id) {
    renderStreamingPreview(details.recentOutput.output, expanded, width, theme, lines, true);
  }
  if (details.approvalStartedAt !== undefined) {
    pushWrapped(theme.fg("accent", "    ⋯ " + workingMessage(details, m)));
  } else if (details.recovery) {
    pushWrapped(theme.fg("warning", "    ↻ " + m.workflow.resume[details.recovery]));
  } else if (details.retrying) {
    pushWrapped(theme.fg("warning", "    ↻ " + m.workflow.retrying(details.retrying.attempt, details.retrying.maxAttempts, plain(details.retrying.reason)) + retryWait(details, m)));
  } else if (details.operation) {
    const elapsed = operationSuffix(details, m);
    const detail = details.operationDetail ? " " + plain(details.operationDetail) : "";
    const suffix = truncateToWidth(visibleWidth(detail + elapsed) + 15 <= width ? detail + elapsed : elapsed, width);
    const room = Math.max(0, width - visibleWidth(suffix));
    const prefix = width < 40 ? "  → " : "    → ";
    const active = details.workerId ? details.workerId + " " + details.operation : details.operation;
    const label = theme.fg("accent", prefix + fitMiddle(active, room - visibleWidth(prefix)));
    lines.push(truncateToWidth(label, room, "…") + theme.fg("dim", suffix));
    for (const pending of details.batchProgress?.pending ?? []) {
      if (pending === details.operation) continue;
      const indent = width < 40 ? "  · " : "    · ";
      lines.push(truncateToWidth(theme.fg("muted", indent + fitMiddle(pending, width - visibleWidth(indent))), width, "…"));
    }
    if (details.toolProgress?.output) {
      renderStreamingPreview(details.toolProgress.output, expanded, width, theme, lines, true);
    }
  } else if (details.modelState) {
    const label = modelPhaseLabel(details, m) + elapsedSuffix(details.modelState.startedAt);
    pushWrapped(theme.fg("accent", (width < 40 ? "  ⋯ " : "    ⋯ ") + label));
    const preview = details.answerPreview ?? details.streamingPreview;
    if (preview) renderStreamingPreview(preview, expanded, width, theme, lines);
  }
}

export function workflowView(
  details: WorkflowDetails | undefined,
  { expanded }: ToolRenderResultOptions,
  theme: Theme,
  context: KeybindingHints & { isError: boolean; durationMs?: number; state?: RenderState },
  errorText?: string,
): Component {
  const invalid = details?.status && details.status !== "running" && (!Array.isArray(details.operations) || !usableReceipt(details));
  // Pi creates both components before drawing a row. Keep the recorded pair local to that row.
  if (!invalid && context.state && details?.totals?.planner?.model && details.totals.executor?.model) {
    context.state.pair = { planner: details.totals.planner.model, executor: details.totals.executor.model };
  }
  // A completed component is often redrawn for each keystroke. Its receipt never changes.
  let finished: { width: number; lang: string; lines: string[] } | undefined;
  if (context.state && details?.status !== "running") context.state.liveRows = undefined;
  return {
    invalidate() {
      finished = undefined;
      if (context.state) context.state.liveRows = undefined;
    },
    render(width) {
      const lang = resolveLanguage();
      if (finished?.width === width && finished.lang === lang) return finished.lines;
      const m = t(lang);
      // Pi stores empty details for host-generated errors, including aborted calls.
      if (!details || !Array.isArray(details.operations) || invalid) {
        const msg = context.isError ? theme.fg("error", diagnosticText(errorText ?? "", 500) || m.workflow.aborted)
          : invalid ? theme.fg("warning", m.workflow.invalidReceipt) : theme.fg("dim", m.workflow.waiting);
        return expanded && width > 4 ? wrapTextWithAnsi(msg, width) : [truncateToWidth(msg, width, "…")];
      }

      const running = details.status === "running";
      const timeline = details.timeline ?? [];
      const opsByNode = expanded ? getGroupedOperations(details.operations) : undefined;
      // Snapshots share immutable handoffs and operations. Counts and elapsed times stay live.
      let rows: LiveRows | undefined;
      if (running && context.state) {
        const cached = context.state.liveRows;
        if (cached?.width !== width || cached.theme !== theme || cached.lang !== lang || cached.expanded !== expanded) {
          context.state.liveRows = { width, theme, lang, expanded, operations: new WeakMap(), handoffs: new WeakMap() };
        }
        rows = context.state.liveRows;
      }
      const lines: string[] = [];
      const pushWrapped = (text: string) => appendWrapped(lines, text, width);

      const showPipeline = running || expanded || timeline.length > 1 || details.status === "partial" || details.status === "steered";
      if (showPipeline) {
        renderHeader(details, theme, m, pushWrapped);
        renderTimeline(details, opsByNode, expanded, theme, m, width, lines, pushWrapped, rows);
      }

      if (!running) {
        if (expanded && !timeline.length) {
          for (const op of details.operations) lines.push(renderOperationLine(op, true, width, theme));
        }
        if (expanded) {
          if (details.failureReason) pushWrapped(theme.fg("warning", diagnosticText(details.failureReason, 480)));
          renderCriteriaMatrix(details, theme, m, pushWrapped);
          const checks = commandCheckLines(details, m);
          if (checks.length) {
            pushWrapped(theme.fg("muted", theme.bold(m.mode.commands)));
            for (const check of checks) pushWrapped("  " + plain(check));
          }
          renderUsageBreakdown(details, theme, m, pushWrapped);
        }
        renderFinishedStatus(details, context, theme, m, pushWrapped);
      }

      if (details.historyChange && Object.hasOwn(m.workflow.rebuild, details.historyChange) && (running || expanded)) {
        pushWrapped(theme.fg("dim", m.workflow.rebuilt + " · " + m.workflow.rebuild[details.historyChange]));
      }
      if (expanded) {
        if (running && details.stage === "review" && details.criteria?.length) {
          pushWrapped(theme.fg("muted", m.workflow.reviewing));
          for (const [i, criterion] of details.criteria.entries()) pushWrapped("  ○ C" + (i + 1) + " " + plain(criterion));
        }
        const written = new Set(details.operations.filter(op => op.workspaceEffect === "write" && op.target).map(op => plain(op.target!)));
        if (written.size) pushWrapped(theme.fg("muted", m.workflow.files + " · " + [...written].join(", ")));
        for (const line of contextLines(details, m)) pushWrapped(theme.fg("dim", "  " + line));
      }
      if (running) renderLiveActivity(details, expanded, width, theme, m, lines);
      if (!expanded && (timeline.length > 1 || details.operations.length || details.criteria?.length)) {
        pushWrapped(context.keyHint("app.tools.expand", m.workflow.expandHint));
      }
      if (!running) finished = { width, lang, lines };
      return lines;
    },
  };
}
