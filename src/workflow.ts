import type { KeybindingHints, Theme, ToolRenderContext, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { formatCost, formatDuration, formatTokens, shortModelId } from "./format.ts";
import { resolveLanguage, t } from "./i18n.ts";
import type { Activity, FinishedDetails, Totals } from "./run.ts";

export type WorkflowDetails = Activity | FinishedDetails;
export const workingMessage = {plan: "Orchestrator is planning", execute: "Executor is working", review: "Orchestrator is reviewing"};

function plain(value: string) {
  return replaceControlCharacters(stripTerminalSequences(value)).trim();
}

function summarizeTotals(totals?: Totals) {
  if (!totals) return {calls: 0, tokens: 0, cost: 0};
  return {
    calls: totals.planner.calls + totals.executor.calls,
    tokens: totals.planner.usage.totalTokens + totals.executor.usage.totalTokens,
    cost: totals.planner.usage.cost.total + totals.executor.usage.cost.total,
  };
}

export function workflowCallView(
  theme: Theme,
  context: Pick<ToolRenderContext, "durationMs" | "isPartial">,
  pair?: {planner: string; executor: string},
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

function stageStepper(details: WorkflowDetails, theme: Theme, m: ReturnType<typeof t>): string {
  const running = details.status === "running";
  const stage = running ? details.stage : undefined;
  const hasExecute = details.timeline.length > 1 || stage === "execute" || stage === "review";
  const hasReview = details.timeline.length > 2 || stage === "review";
  const repairs = running ? details.repairRound : details.repairRounds;

  const chip = (label: string, state: "done" | "active" | "pending" | "warn" | "steer") => {
    if (state === "active") return theme.fg("accent", theme.bold("● " + label));
    if (state === "warn") return theme.fg("warning", "! " + label);
    if (state === "steer") return theme.fg("accent", "↻ " + label);
    if (state === "done") return theme.fg("success", "✓ ") + theme.fg("muted", label);
    return theme.fg("dim", "○ " + label);
  };

  const planState = running && stage === "plan" ? "active" : "done";
  const execState = running && stage === "execute"
    ? "active"
    : !running && details.status === "steered" && !hasReview
      ? "steer"
      : !running && details.status === "partial" && !hasReview
        ? "warn"
        : hasExecute
          ? "done"
          : "pending";
  const reviewState = running && stage === "review"
    ? "active"
    : !running && details.status === "accepted"
      ? "done"
      : !running && details.status === "partial" && hasReview
        ? "warn"
        : !running && details.status === "steered" && hasReview
          ? "steer"
          : hasReview
            ? "done"
            : "pending";

  const sep = theme.fg("borderMuted", " ── ");
  let line = chip(m.workflow.stagePlan, planState) + sep + chip(m.workflow.stageExecute, execState) + sep + chip(m.workflow.stageReview, reviewState);
  if (repairs > 0) line += theme.fg("warning", "  ↻ " + m.workflow.repairBadge(repairs));
  return line;
}

export function workflowView(
  details: WorkflowDetails | undefined,
  {expanded}: ToolRenderResultOptions,
  theme: Theme,
  context: KeybindingHints & {isError: boolean; durationMs?: number},
): Component {
  return {
    invalidate() {},
    render(width) {
      const m = t(resolveLanguage());
      if (!details) {
        const msg = context.isError ? theme.fg("error", m.workflow.aborted) : theme.fg("dim", m.workflow.waiting);
        return [truncateToWidth(msg, width, "…")];
      }

      const running = details.status === "running";
      const timeline = details.timeline ?? [];
      const lines: string[] = [];
      const pushWrapped = (text: string) => {
        if (width <= 4) lines.push(truncateToWidth(text, width, "…"));
        else lines.push(...wrapTextWithAnsi(text, width));
      };

      const operationLine = (op: FinishedDetails["operations"][number]) => {
        const parts = [op.id, op.tool, op.target].filter(Boolean).join(" ");
        const suffix = (op.detail ? " " + op.detail : "") +
          (expanded && op.durationMs !== undefined ? " · " + formatDuration(op.durationMs) : "");
        return truncateToWidth(
          theme.fg(op.error ? "error" : "muted", "    " + (op.error ? "× " : "✓ ") + plain(parts)) +
            (suffix ? theme.fg("dim", plain(suffix)) : ""),
          width,
          "…",
        );
      };

      // Stage pipeline + live budget/metrics header
      if (running || expanded || timeline.length > 1) {
        const stepper = stageStepper(details, theme, m);
        const {calls, tokens} = summarizeTotals(details.totals);
        const metricParts: string[] = [];
        if (calls > 0) metricParts.push(m.workflow.callsCount(calls));
        if (tokens > 0) metricParts.push(`${formatTokens(tokens)} tok`);
        if (running && details.currentBudget) {
          metricParts.push(m.workflow.contextBudget(formatTokens(details.currentBudget.estimatedInput), formatTokens(details.currentBudget.contextWindow)));
        }
        const meta = metricParts.length ? theme.fg("dim", "  " + metricParts.join(" · ")) : "";
        pushWrapped(stepper + meta);
      }

      // Timeline milestones
      if (running || expanded || timeline.length > 1) {
        for (const [index, node] of timeline.entries()) {
          const current = index === timeline.length - 1;
          const mark = current && running
            ? "● "
            : current && details.status === "partial"
              ? "! "
              : current && details.status === "steered"
                ? "↻ "
                : "✓ ";
          const operations = details.operations.filter(op => op.node === index);
          const count = operations.length ? theme.fg("dim", " · " + m.workflow.toolCallsCount(operations.length)) : "";
          const modelLabel = expanded ? theme.fg("dim", "  " + plain(node.model)) : "";
          const color = current && running
            ? "accent"
            : current && details.status === "partial"
              ? "warning"
              : "muted";
          pushWrapped(theme.fg(color, mark + node.title) + count + modelLabel);

          const collapsedLimit = (current && running) || node.messages.length <= 3 ? node.messages.length : 2;
          const messages = expanded ? node.messages : node.messages.slice(0, collapsedLimit);
          const hasOmitted = !expanded && node.messages.length > messages.length;
          for (const [i, message] of messages.entries()) {
            const isLastRendered = i === messages.length - 1 && !hasOmitted;
            const connector = isLastRendered ? "  └ " : "  ├ ";
            if (expanded) {
              const rawLines = message.split(/\r?\n/).map(plain);
              const first = wrapTextWithAnsi(connector + rawLines[0], width);
              lines.push(...first);
              const contPrefix = isLastRendered ? "    " : "  │ ";
              for (const extra of rawLines.slice(1)) {
                if (!extra) continue;
                lines.push(...wrapTextWithAnsi(contPrefix + extra, width));
              }
            } else {
              const budget = Math.max(12, width - 4);
              lines.push(theme.fg("dim", connector) + truncateToWidth(plain(message), budget, "…"));
            }
          }
          if (hasOmitted) {
            lines.push(theme.fg("dim", "  └ " + m.workflow.omittedItems(node.messages.length - messages.length)));
          }
          if (expanded) lines.push(...operations.map(operationLine));
        }
      }

      // Live running operation / retry indicator
      if (running) {
        const last = details.operations.at(-1);
        if (details.retrying) {
          pushWrapped(theme.fg("warning", "    ↻ " + m.workflow.retrying(details.retrying.attempt, details.retrying.maxAttempts, details.retrying.reason)));
        } else if (details.operation) {
          const detailSuffix = details.operationDetail ? theme.fg("dim", " " + plain(details.operationDetail)) : "";
          lines.push(truncateToWidth(theme.fg("accent", "    → " + plain(details.operation)) + detailSuffix, width, "…"));
        } else if (!expanded && last?.node === timeline.length - 1) {
          lines.push(operationLine(last));
        }
      } else {
        if (expanded && !timeline.length) lines.push(...details.operations.map(operationLine));

        // Acceptance criteria matrix when expanded
        if (expanded && details.criteria?.length) {
          lines.push(theme.fg("muted", theme.bold(m.workflow.criteriaHeader)));
          for (const [index, text] of details.criteria.entries()) {
            const id = "C" + (index + 1);
            const matched = details.checks?.find(
              c => c.criterion.trim() === text || c.criterion.trim().match(/^C\s*(\d+)\b/i)?.[1] === String(index + 1),
            );
            const verified = Boolean(matched?.evidence.length) && details.status === "accepted";
            const mark = verified ? theme.fg("success", "✓ ") : details.status === "partial" ? theme.fg("warning", "! ") : theme.fg("dim", "○ ");
            const refs = matched?.evidence.length ? theme.fg("dim", "  [" + matched.evidence.join(", ") + "]") : "";
            pushWrapped("  " + mark + theme.fg("muted", id + " ") + plain(text) + refs);
          }
        }

        // Per-role usage & cost breakdown when expanded
        if (expanded && details.totals) {
          lines.push(theme.fg("muted", theme.bold(m.workflow.usageHeader)));
          for (const [label, role] of [["Planner ", details.totals.planner], ["Executor", details.totals.executor]] as const) {
            const cost = formatCost(role.usage.cost.total);
            const cache = role.usage.cacheRead > 0 ? formatTokens(role.usage.cacheRead) : "";
            const row = "  " + m.workflow.usageRow(
              theme.fg("dim", label),
              plain(role.model),
              role.calls,
              formatTokens(role.usage.input),
              formatTokens(role.usage.output),
              cache,
              cost,
            );
            pushWrapped(theme.fg("muted", row));
          }
        }

        // Finished status line
        const label = m.workflow.statusLabels[details.status];
        const statusColor = details.status === "partial" ? "warning" : details.status === "steered" ? "accent" : "success";
        const {tokens, cost} = summarizeTotals(details.totals);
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

      if (!expanded && (timeline.length > 1 || details.operations.length || details.criteria?.length)) {
        lines.push(context.keyHint("app.tools.expand", m.workflow.expandHint));
      }
      return lines;
    },
  };
}
