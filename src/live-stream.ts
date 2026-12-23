import { ToolCallArgumentsStream, type AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { answerTool } from "./contracts.ts";
import { displayText } from "./diagnostics.ts";
import { sliceText } from "./format.ts";
import { READ_TOOLS, WRITE_TOOLS } from "./host-tools.ts";
import { capStreamPreview, MAX_STREAM_PREVIEW_CHARS, type LiveActivity, type ModelPhase } from "./workflow-state.ts";

// Bound repaint work independently of provider chunk size. First output and transitions are immediate.
const refreshMs = 100;

/** Display only. Never send this rolling tail to a model, an evidence record or the session file. */
export function liveText(raw: string): string {
  let text = raw;
  if (text.length > MAX_STREAM_PREVIEW_CHARS * 2) {
    text = sliceText(text, text.length - MAX_STREAM_PREVIEW_CHARS * 2);
    const newline = text.indexOf("\n");
    // Do not show a credential whose field name fell off the left edge.
    if (newline < 0) return "…";
    text = "…\n" + text.slice(newline + 1);
  }
  return capStreamPreview(displayText(text));
}

type Publish = (change: LiveActivity) => void;

/** Plain model text and thinking are private in the control-tool protocol. Only an explicit
 * answer can preview text. Partial argument objects are mutable, so consume Pi's actual deltas. */
export function modelUpdates(
  startedAt: number, publish: Publish, tools: ReadonlySet<string>,
  allowAnswer?: (evidence: string[]) => boolean,
) {
  let last = -Infinity;
  let phase: ModelPhase = "waiting";
  let chars = 0;
  let tool: string | undefined;
  let answer: ToolCallArgumentsStream | undefined;
  let answerIndex: number | undefined;
  let preview: string | undefined;
  let visible: string | undefined;
  let toolCount = 0;
  let checkedRefs: unknown;
  let validRefs = false;
  const emit = (force: boolean) => {
    const now = Date.now();
    if (!force && now - last < refreshMs) return;
    last = now;
    visible = preview && liveText(preview);
    publish({
      modelState: { phase, startedAt, ...(chars ? { chars } : {}), ...(tool ? { tool } : {}) },
      ...(visible ? { answerPreview: visible } : {}),
    });
  };
  return (event: AssistantMessageEvent) => {
    if (event.type === "start") return;
    if (event.type === "done" || event.type === "error") {
      if (visible && (event.type === "error" || event.reason === "length")) publish({});
      return;
    }
    const next = event.type.startsWith("thinking_") ? "thinking" : "generating";
    const changed = phase !== next;
    phase = next;
    if ("delta" in event) chars += event.delta.length;
    if (event.type === "toolcall_start") {
      toolCount++;
      const block = event.partial.content[event.contentIndex];
      tool = block?.type === "toolCall" && tools.has(block.name) ? block.name : undefined;
      if (allowAnswer && toolCount === 1 && tool === answerTool.name &&
        event.partial.content.every((b, index) => index === event.contentIndex || b.type === "thinking")) {
        answer = new ToolCallArgumentsStream();
        answerIndex = event.contentIndex;
      } else answer = undefined;
      preview = undefined;
      emit(changed || toolCount === 1 || !!visible);
      return;
    }
    if (event.type === "toolcall_delta" && answer && event.contentIndex === answerIndex) {
      const args = answer.append(event.delta);
      if (args.evidence !== checkedRefs) {
        checkedRefs = args.evidence;
        validRefs = Array.isArray(checkedRefs) && checkedRefs.every(id => typeof id === "string") &&
          !!allowAnswer?.(checkedRefs);
      }
      const safe = args.preview === true && validRefs && typeof args.answer === "string" &&
        Object.keys(args).at(-1) === "answer" &&
        event.partial.content.every((b, i) => b.type === "thinking" ||
          (i === answerIndex && b.type === "toolCall" && b.name === answerTool.name && !b.argumentsError));
      // Some providers deliver the entire JSON in a single event. Leave it for normal validation.
      preview = safe && (visible || !event.delta.trimEnd().endsWith("}")) ? args.answer as string : undefined;
      emit(changed || !!preview !== !!visible);
      return;
    }
    if (event.type === "toolcall_end") {
      if (event.toolCall.argumentsError || event.toolCall.name !== answerTool.name) preview = undefined;
      answer = undefined;
      emit(changed || toolCount === 1 || !!preview || !!visible);
      return;
    }
    if (event.type === "text_start" || event.type === "thinking_start") {
      answer = undefined;
      tool = undefined;
      preview = undefined;
    }
    emit(changed || event.type.endsWith("_end") || (!!visible && !preview));
  };
}

/** Pi supplies result snapshots. Keep only the latest, including across a burst of MCP updates. */
export function toolUpdates(name: string, signal: AbortSignal, publish: Publish) {
  let active = true;
  let last = -Infinity;
  let pending: AgentToolResult | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    const result = pending;
    pending = undefined;
    if (!result || !active || signal.aborted) return;
    const blocks = result.content.filter(b => b.type === "text");
    const chars = blocks.reduce((sum, block) => sum + block.text.length, 0);
    if (!chars) return;
    last = Date.now();
    // Source, search results and edit payloads may be sensitive. Show counts only.
    const output = READ_TOOLS.has(name) || WRITE_TOOLS.has(name) ? undefined : liveText(blocks.at(-1)!.text);
    publish({ toolProgress: { name, chars, ...(output ? { output } : {}) } });
  };
  return {
    onUpdate(result: AgentToolResult) {
      if (!active || signal.aborted) return;
      pending = result;
      const delay = refreshMs - (Date.now() - last);
      if (delay <= 0) flush();
      else timer ??= setTimeout(flush, delay).unref();
    },
    finish() {
      flush();
      active = false;
    },
  };
}
