import type { KeybindingHints, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { resolveCriterionDisplay } from "./criteria.ts";
import { formatCost, formatDuration, formatTokens, shortModelId } from "./format.ts";
import { resolveLanguage, t } from "./i18n.ts";
import {
  resolveStageStates, summarizeCallDiagnostics, summarizeInputCacheHit, summarizeTotalsCacheHit,
  type Activity, type FinishedDetails, type Operation, type StageChipState, type Totals, type WorkflowDetails,
} from "./workflow-state.ts";

export type { WorkflowDetails };
function modelPhaseLabel(activity: Activity, m: ReturnType<typeof t>) {
  if (activity.streamingPreview) return m.workflow.modelReplyReady;
  if (activity.modelState?.phase === "thinking") return m.workflow.modelThinking;
  if (activity.modelState?.phase === "generating") return m.workflow.modelGenerating;
  return m.workflow.modelWaiting;
}

function elapsedSuffix(startedAt?: number) {
  const elapsed = startedAt === undefined ? 0 : Date.now() - startedAt;
  return elapsed >= 3000 ? " · " + formatDuration(elapsed) : "";
}

function retryWait(activity: Activity, m: ReturnType<typeof t>) {
  const at = activity.retrying?.retryAt;
  return at && at > Date.now() ? " · " + m.workflow.retryIn(Math.ceil((at - Date.now()) / 1000)) : "";
}

export function workingMessage(activity: Activity, m = t()): string {
  const base = m.workflow.working[activity.stage];
  if (activity.retrying) return m.ext.retryWorking(base, activity.retrying.attempt, activity.retrying.maxAttempts) + retryWait(activity, m);
  if (activity.operation) return base + " · " + plain(activity.operation) + elapsedSuffix(activity.operationStartedAt);
  if (activity.modelState) return base + " · " + modelPhaseLabel(activity, m) + elapsedSuffix(activity.modelState.startedAt);
  return base;
}
const MAX_COLLAPSED_PREVIEW_LINES = 12;
const MAX_EXPANDED_PREVIEW_LINES = 32;

function renderStreamingPreview(preview: string, expanded: boolean, width: number, theme: Theme, lines: string[]) {
  const innerWidth = Math.max(8, width - 6);
  const visualLines: string[] = [];
  for (const rawLine of preview.split(/\r?\n/)) {
    const cleanLine = replaceControlCharacters(stripTerminalSequences(rawLine));
    if (!cleanLine) visualLines.push("");
    else visualLines.push(...wrapTextWithAnsi(cleanLine, innerWidth));
  }
  const maxLines = expanded ? MAX_EXPANDED_PREVIEW_LINES : MAX_COLLAPSED_PREVIEW_LINES;
  const clipped = visualLines.length > maxLines;
  const visible = clipped ? visualLines.slice(-maxLines) : visualLines;
  const gutter = theme.fg("borderMuted", "    │ ");
  if (clipped) lines.push(truncateToWidth(gutter + theme.fg("dim", "…"), width, "…"));
  for (const line of visible) {
    lines.push(truncateToWidth(gutter + theme.fg("muted", line), width, "…"));
  }
}

function plain(value: string) {
  return replaceControlCharacters(stripTerminalSequences(value)).replace(/\s+/g, " ").trim();
}

function summarizeTotals(totals?: Totals) {
  if (!totals) return { calls: 0, tokens: 0, cost: 0 };
  return {
    calls: totals.planner.calls + totals.executor.calls,
    tokens: totals.planner.usage.totalTokens + totals.executor.usage.totalTokens,
    cost: totals.planner.usage.cost.total + totals.executor.usage.cost.total,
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

export function workflowCallView(
  theme: Theme,
  context: { durationMs?: number; isPartial: boolean },
  pair?: { planner: string; executor: string },
): Component {
  return {
    invalidate() {},
    render(width) {
      let line = theme.fg("toolTitle", theme.bold("Orchestrator"));
      if (pair) {
        line += theme.fg("dim", " · ") + theme.fg("muted", `${shortModelId(pair.planner)} ⟶ ${shortModelId(pair.executor)}`);
      }
      if (!context.isPartial && context.durationMs !== undefined) {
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
  const states = resolveStageStates(details);
  const repairs = details.status === "running" ? details.repairRound : details.repairRounds;
  const sep = theme.fg("borderMuted", " ── ");
  let line =
    renderStageChip(m.workflow.stagePlan, states.plan, theme) +
    sep +
    renderStageChip(m.workflow.stageExecute, states.execute, theme) +
    sep +
    renderStageChip(m.workflow.stageReview, states.review, theme);
  if (repairs > 0) line += theme.fg("warning", "  ↻ " + m.workflow.repairBadge(repairs));
  return line;
}

function renderOperationLine(op: Operation, expanded: boolean, width: number, theme: Theme): string {
  const parts = [op.id, op.tool, op.target].filter(Boolean).join(" ");
  const fpSuffix = expanded && op.fingerprintMs !== undefined && op.fingerprintMs > 0
    ? ` +${formatDuration(op.fingerprintMs)} fp`
    : "";
  const suffix = (op.detail ? " " + op.detail : "") +
    (op.state === "interrupted" ? " " + t().run.actionInterrupted.trim() : "") +
    (expanded && op.durationMs !== undefined ? " · " + formatDuration(op.durationMs) + fpSuffix : "");
  const [color, icon] = op.state === "interrupted" ? ["warning", "?"] as const
    : op.state === "running" ? ["accent", "…"] as const : op.error ? ["error", "×"] as const : ["muted", "✓"] as const;
  return truncateToWidth(
    theme.fg(color, `    ${icon} ` + plain(parts)) +
      (suffix ? theme.fg("dim", " " + plain(suffix)) : ""),
    width,
    "…",
  );
}

function renderHeader(
  details: WorkflowDetails,
  theme: Theme,
  m: ReturnType<typeof t>,
  pushWrapped: (text: string) => void,
) {
  const stepper = stageStepper(details, theme, m);
  const { calls, tokens } = summarizeTotals(details.totals);
  const metricParts: string[] = [];
  if (calls > 0) metricParts.push(m.workflow.callsCount(calls));
  if (tokens > 0) metricParts.push(`${formatTokens(tokens)} tok`);
  if (details.status === "running" && details.currentBudget) {
    metricParts.push(m.workflow.contextBudget(formatTokens(details.currentBudget.estimatedInput), formatTokens(details.currentBudget.contextWindow)));
  }
  const meta = metricParts.length ? theme.fg("dim", "  " + metricParts.join(" · ")) : "";
  pushWrapped(stepper + meta);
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
) {
  const running = details.status === "running";
  const timeline = details.timeline ?? [];
  const first = expanded ? 0 : Math.max(0, timeline.length - 3);
  if (first) pushWrapped(theme.fg("dim", m.workflow.earlierStages(first)));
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
    const opCount = operations
      ? operations.length
      : (details.nodeOperationCounts !== undefined ? (details.nodeOperationCounts[index] ?? 0) : countNodeOperations(details.operations, index));
    const count = opCount ? theme.fg("dim", " · " + m.workflow.toolCallsCount(opCount)) : "";
    const modelLabel = expanded ? theme.fg("dim", "  " + plain(node.model)) : "";
    const color = current && running
      ? "accent"
      : current && details.status === "partial"
        ? "warning"
        : "muted";
    pushWrapped(theme.fg(color, mark + node.title) + count + modelLabel);

    const collapsedLimit = node.messages.length <= 3 ? node.messages.length : 2;
    const messages = expanded ? node.messages : node.messages.slice(0, collapsedLimit);
    const hasOmitted = !expanded && node.messages.length > messages.length;
    for (const [i, message] of messages.entries()) {
      const isLastRendered = i === messages.length - 1 && !hasOmitted;
      const connector = isLastRendered ? "  └ " : "  ├ ";
      if (expanded) {
        const rawLines = message.split(/\r?\n/).map(plain);
        lines.push(...wrapTextWithAnsi(connector + rawLines[0], width));
        const contPrefix = isLastRendered ? "    " : "  │ ";
        for (const extra of rawLines.slice(1)) {
          if (!extra) continue;
          lines.push(...wrapTextWithAnsi(contPrefix + extra, width));
        }
      } else {
        lines.push(truncateToWidth(theme.fg("dim", connector) + plain(message), width, "…"));
      }
    }
    if (hasOmitted) {
      pushWrapped(theme.fg("dim", "  └ " + m.workflow.omittedItems(node.messages.length - messages.length)));
    }
    if (expanded && operations) lines.push(...operations.map(op => renderOperationLine(op, true, width, theme)));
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
    const refs = item.evidence.length ? theme.fg("dim", "  [" + item.evidence.join(", ") + "]") : "";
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
  for (const [label, role] of [["Planner ", details.totals.planner], ["Executor", details.totals.executor]] as const) {
    const cost = formatCost(role.usage.cost.total);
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
  const diag = summarizeCallDiagnostics(details.callMetrics);
  if (diag) {
    const firstEvent = diag.slowestFirstEventMs !== undefined ? formatDuration(diag.slowestFirstEventMs) : undefined;
    pushWrapped(theme.fg("warning", "  " + m.workflow.transportDiagnostics(diag.count, diag.fallbacks, diag.fallbackTransport, firstEvent, diag.latestMessage)));
  }
}

function renderFinishedStatus(
  details: FinishedDetails,
  context: { durationMs?: number },
  theme: Theme,
  m: ReturnType<typeof t>,
  pushWrapped: (text: string) => void,
) {
  const label = m.workflow.statusLabels[details.status];
  const statusColor = details.status === "partial" ? "warning" : details.status === "steered" ? "accent" : "success";
  const { tokens, cost } = summarizeTotals(details.totals);
  const duration = details.durationMs ?? context.durationMs;
  const summaryMeta: string[] = [];
  if (details.totals) {
    summaryMeta.push(`P:${details.totals.planner.calls} E:${details.totals.executor.calls}`);
  }
  if (tokens > 0) summaryMeta.push(`${formatTokens(tokens)} tok`);
  const costStr = formatCost(cost);
  if (costStr) summaryMeta.push(costStr);
  if (duration !== undefined) summaryMeta.push(formatDuration(duration));
  const suffix = summaryMeta.length ? theme.fg("dim", "  ·  " + summaryMeta.join(" · ")) : "";
  pushWrapped(theme.fg(statusColor, label) + suffix);
}

export function workflowView(
  details: WorkflowDetails | undefined,
  { expanded }: ToolRenderResultOptions,
  theme: Theme,
  context: KeybindingHints & { isError: boolean; durationMs?: number },
  errorText?: string,
): Component {
  return {
    invalidate() {},
    render(width) {
      const m = t(resolveLanguage());
      // Pi stores empty details for host-generated errors, including aborted calls.
      if (!details || !Array.isArray(details.operations)) {
        const msg = context.isError ? theme.fg("error", plain(errorText ?? "") || m.workflow.aborted) : theme.fg("dim", m.workflow.waiting);
        return expanded && width > 4 ? wrapTextWithAnsi(msg, width) : [truncateToWidth(msg, width, "…")];
      }

      const running = details.status === "running";
      const timeline = details.timeline ?? [];
      const opsByNode = expanded ? getGroupedOperations(details.operations) : undefined;
      const lines: string[] = [];
      const pushWrapped = (text: string) => {
        if (width <= 4) lines.push(truncateToWidth(text, width, "…"));
        else lines.push(...wrapTextWithAnsi(text, width));
      };

      const showPipeline = running || expanded || timeline.length > 1 || details.status === "partial" || details.status === "steered";
      if (showPipeline) {
        renderHeader(details, theme, m, pushWrapped);
        renderTimeline(details, opsByNode, expanded, theme, m, width, lines, pushWrapped);
      }

      if (running) {
        const last = details.operations.at(-1);
        if (details.retrying) {
          pushWrapped(theme.fg("warning", "    ↻ " + m.workflow.retrying(details.retrying.attempt, details.retrying.maxAttempts, plain(details.retrying.reason)) + retryWait(details, m)));
        } else if (details.operation) {
          const detailSuffix = details.operationDetail ? theme.fg("dim", " " + plain(details.operationDetail)) : "";
          const elapsed = elapsedSuffix(details.operationStartedAt);
          const label = theme.fg("accent", "    → " + plain(details.operation)) + detailSuffix;
          const suffix = truncateToWidth(elapsed, width);
          lines.push(truncateToWidth(label, Math.max(0, width - visibleWidth(suffix)), "…") + theme.fg("dim", suffix));
        } else if (details.modelState) {
          const label = modelPhaseLabel(details, m) + elapsedSuffix(details.modelState.startedAt);
          pushWrapped(theme.fg("dim", "    ⋯ " + label));
          if (details.streamingPreview) renderStreamingPreview(details.streamingPreview, expanded, width, theme, lines);
        } else if (!expanded && last?.node === timeline.length - 1) {
          lines.push(renderOperationLine(last, false, width, theme));
        }
      } else {
        if (expanded && !timeline.length) lines.push(...details.operations.map(op => renderOperationLine(op, true, width, theme)));
        if (expanded) {
          renderCriteriaMatrix(details, theme, m, pushWrapped);
          renderUsageBreakdown(details, theme, m, pushWrapped);
        }
        renderFinishedStatus(details, context, theme, m, pushWrapped);
      }

      if (!expanded && (timeline.length > 1 || details.operations.length || details.criteria?.length)) {
        pushWrapped(context.keyHint("app.tools.expand", m.workflow.expandHint));
      }
      return lines;
    },
  };
}
