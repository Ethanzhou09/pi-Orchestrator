import { ToolCallArgumentsStream, type AssistantMessageEvent, type ToolCall } from "@earendil-works/pi-ai";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { answerTool, planTool, reportTool, reviewTool, stageFileTool } from "./contracts.ts";
import { displayText } from "./diagnostics.ts";
import { sliceText } from "./format.ts";
import { READ_TOOLS, WRITE_TOOLS } from "./host-tools.ts";
import { logExcerpt } from "./task-presentation.ts";
import { capStreamPreview, MAX_STREAM_PREVIEW_CHARS, type LiveActivity, type ModelPhase, type ModelState } from "./workflow-state.ts";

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

// Pi already parses partial arguments. Read only sizes and a finished filename;
// never copy an argument object, JSON fragment, plan step, check or file body.
function draftInfo(call: ToolCall, complete: boolean): ModelState["draft"] {
  const args = call.arguments;
  if (!args || call.argumentsError) return;
  if (call.name === planTool.name) {
    const steps = Array.isArray(args.steps) ? args.steps.length : 0;
    const criteria = Array.isArray(args.criteria) ? args.criteria.length : 0;
    if (steps || criteria) return { steps, criteria };
  }
  if (call.name === reviewTool.name && Array.isArray(args.checks)) {
    return { checks: args.checks.length, ...(typeof args.message === "string" ? { contentChars: args.message.length } : {}) };
  }
  if (call.name === reportTool.name && typeof args.summary === "string") return { contentChars: args.summary.length };
  if (call.name === answerTool.name && typeof args.answer === "string") return { contentChars: args.answer.length };
  if (!WRITE_TOOLS.has(call.name) && call.name !== stageFileTool.name) return;
  const draft: NonNullable<ModelState["draft"]> = {};
  if ((call.name === "write" || call.name === stageFileTool.name) && typeof args.content === "string") draft.contentChars = args.content.length;
  else if (call.name === "edit" && Array.isArray(args.edits)) draft.edits = args.edits.length;
  else return;
  // A path being streamed as the last property may still be incomplete.
  if (typeof args.path === "string" && args.path.length <= 1024 && !args.path.includes("://") &&
      (complete || Object.keys(args).at(-1) !== "path")) {
    const file = args.path.split(/[\\/]/).at(-1)!;
    if (/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,95}\.[\p{L}\p{N}]{1,12}$/u.test(file) && displayText(file) === file) {
      draft.file = file;
    }
  }
  return draft;
}

/** Plain model text and thinking are private in the control-tool protocol. Only an explicit
 * answer can preview text. Partial argument objects are mutable, so consume Pi's actual deltas. */
export function modelUpdates(
  startedAt: number, publish: Publish, tools: ReadonlySet<string>,
  allowAnswer?: (evidence: string[]) => boolean, signal?: AbortSignal,
) {
  let last = -Infinity;
  let phase: ModelPhase = "waiting";
  // Some providers interleave fragments of parallel calls. Only counters are
  // retained per open content block, never the other calls' arguments.
  type BlockProgress = { chars: number; toolIndex?: number };
  const blocks = new Map<number, BlockProgress>();
  let current: BlockProgress = { chars: 0 };
  let call: ToolCall | undefined;
  let complete = false;
  let answer: ToolCallArgumentsStream | undefined;
  let answerIndex: number | undefined;
  let preview: string | undefined;
  let visible: string | undefined;
  let toolCount = 0;
  let checkedRefs: unknown;
  let validRefs = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const emit = (force: boolean) => {
    if (signal?.aborted) return;
    const now = Date.now();
    const delay = refreshMs - (now - last);
    if (!force && delay > 0) {
      // Providers often pause between bursts. Paint the last delta even if no new one arrives.
      timer ??= setTimeout(() => emit(true), delay).unref();
      return;
    }
    finish();
    last = now;
    visible = preview && liveText(preview);
    // Extract from the latest Pi snapshot once per paint, not once per token.
    const tool = call && tools.has(call.name) ? call.name : undefined;
    const draft = call && tool ? draftInfo(call, complete) : undefined;
    const { chars, toolIndex } = current;
    publish({
      modelState: {
        phase, startedAt, ...(chars ? { chars } : {}), ...(tool ? { tool } : {}),
        ...(tool && toolIndex && toolCount > 1 ? { toolIndex } : {}), ...(draft ? { draft } : {}),
      },
      ...(visible ? { answerPreview: visible } : {}),
    });
  };
  const update = (event: AssistantMessageEvent) => {
    if (event.type === "start") return;
    if (event.type === "done" || event.type === "error") {
      finish();
      if (visible && (event.type === "error" || event.reason === "length")) publish({});
      return;
    }
    const previous = event.type.endsWith("_start") ? undefined : blocks.get(event.contentIndex);
    const closing = event.type.endsWith("_end");
    if (closing) {
      blocks.delete(event.contentIndex);
      // OpenAI-compatible streams may close all blocks in order at EOF.
      // Closing an older block must not rewind the latest visible activity.
      if (previous && previous !== current) return;
    }
    const next = event.type.startsWith("thinking_") ? "thinking" : "generating";
    const changed = phase !== next;
    phase = next;
    current = previous ?? { chars: 0 };
    if ("delta" in event) current.chars += event.delta.length;
    if (!closing && !previous) blocks.set(event.contentIndex, current);
    if (event.type === "toolcall_start" || event.type === "toolcall_delta" || event.type === "toolcall_end") {
      const block = event.type === "toolcall_end" ? event.toolCall : event.partial.content[event.contentIndex];
      call = block?.type === "toolCall" && tools.has(block.name) ? block : undefined;
      complete = event.type === "toolcall_end";
    } else call = undefined;
    if (event.type === "toolcall_start") {
      current.toolIndex = ++toolCount;
      if (allowAnswer && toolCount === 1 && call?.name === answerTool.name &&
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
      preview = undefined;
    }
    emit(changed || closing || (!!visible && !preview));
  };
  return Object.assign(update, { finish });
}

/** Multi-block MCP snapshots can put the useful output before an empty status block.
 * Collect a bounded suffix before masking, without joining an entire build log. */
function snapshotText(blocks: { text: string }[]): string {
  const tail: string[] = [];
  let remaining = MAX_STREAM_PREVIEW_CHARS * 2 + 2;
  for (let i = blocks.length - 1; i >= 0 && remaining > 0; i--) {
    const { text } = blocks[i];
    if (!text) continue;
    tail.push(text.length > remaining ? sliceText(text, text.length - remaining) : text);
    remaining -= text.length + 1;
  }
  return liveText(tail.reverse().join("\n")).trimEnd();
}

/** Pi supplies result snapshots. Keep only the latest, including across a burst of MCP updates. */
export function toolUpdates(name: string, signal: AbortSignal, publish: Publish) {
  let active = true;
  let last = -Infinity;
  let output: string | undefined;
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
    output = READ_TOOLS.has(name) || WRITE_TOOLS.has(name) ? undefined : snapshotText(blocks);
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
      // The next model request may start before Pi paints the final onUpdate.
      // Retain only a small, already masked excerpt, never the tool result.
      if (!output || signal.aborted) return;
      const lines = logExcerpt(output, 3);
      if (!lines.length) return;
      const limit = Math.floor((513 - lines.length) / lines.length);
      return lines.map(line => line.length <= limit ? line :
        sliceText(line, 0, limit - 41) + "…" + sliceText(line, line.length - 40)).join("\n");
    },
  };
}
