import { createInitialSystemMessage, type Api, type Context, type Message, type Model, type Tool } from "@earendil-works/pi-ai";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { t } from "./i18n.ts";

function size(message: Message) {
  // Pi estimates text by character count. Allow for denser tokenization of multilingual text.
  const extraBytes = (s: string) => Buffer.byteLength(s, "utf8") - s.length;
  let extra = 0;
  if (typeof message.content === "string") extra += extraBytes(message.content);
  else for (const b of message.content) {
    if (b.type === "text") extra += extraBytes(b.text);
    if (b.type === "thinking") extra += extraBytes(b.thinking);
    if (b.type === "toolCall") extra += extraBytes(JSON.stringify(b.arguments));
  }
  if (message.role === "system" && message.toolsAdded) extra += extraBytes(JSON.stringify(message.toolsAdded));
  return estimateTokens(message) + Math.ceil(extra / 3) + 8;
}

// A group starts with an assistant response and includes every result for its tool calls.
// Trimming a private transcript must never leave a tool result without its matching call.
function exchanges(messages: Message[]) {
  const groups: Message[][] = [];
  for (const m of messages) {
    if (m.role === "toolResult" && groups.length) groups[groups.length - 1].push(m);
    else groups.push([m]);
  }
  return groups;
}

function sanitizeImagesForModel(message: Message, supportsImages: boolean): Message {
  if (supportsImages || !Array.isArray(message.content)) return message;
  if (!message.content.some(b => b.type === "image")) return message;
  return {
    ...message,
    content: message.content.map(b => b.type === "image"
      ? {type: "text" as const, text: "[Earlier image omitted: model accepts text only]"}
      : b),
  };
}

function shortenToolOutput(message: Message, excessTokens: number): Message {
  if (message.role !== "toolResult" || message.content[0]?.type !== "text") return message;
  const text = message.content[0].text;
  // Only compact our own output envelope. Keep tool identifiers, errors and image blocks intact.
  let record;
  try { record = JSON.parse(text); } catch { return message; }
  if (typeof record?.output !== "string" || record.output.length <= 192) return message;
  const keep = Math.max(96, record.output.length - (excessTokens + 32) * 4);
  const half = Math.floor(keep / 2);
  const output = record.output.slice(0, half) + "\n[… abbreviated to fit context …]\n" + record.output.slice(-half);
  return {...message, content: [{type: "text", text: JSON.stringify({...record, output})}, ...message.content.slice(1)]};
}

export function prepareRoleRequest(
  model: Model<Api>,
  systemPrompt: string,
  tools: Tool[],
  history: Message[],
  handoff: string,
  observations: string[],
  trail: Message[],
  window = model.contextWindow,
  evidenceIndex: string[] = [],
) {
  const usable = window - Math.max(32, Math.ceil(window * 0.05));
  const reserve = Math.min(model.maxTokens, Math.max(1, Math.floor(usable / 8)));
  const current = history.at(-1);
  if (current?.role !== "user") throw new Error(t().context.missingRequest);
  const packet: Message = {role: "user", content: handoff, timestamp: current.timestamp};
  const groups = exchanges(trail);
  const latest = groups.pop() ?? [];
  const system = createInitialSystemMessage(systemPrompt, tools)!;
  const notice = "\n[Earlier context was shortened for this model. Re-check any missing evidence.]";
  const noticeTokens = Math.ceil(notice.length / 4);
  let used = noticeTokens + size(system) + size(current) + size(packet) + latest.reduce((n, m) => n + size(m), 0);
  for (let i = 0; i < latest.length && used + reserve > usable; i++) {
    const small = shortenToolOutput(latest[i], used + reserve - usable);
    used += size(small) - size(latest[i]);
    latest[i] = small;
  }
  if (used + reserve > usable) {
    throw new Error(t().context.windowTooSmall(model.provider + "/" + model.id, model.contextWindow, used));
  }

  // Fit current-revision valid evidence index within remaining budget before observations.
  let validIndexLine = "";
  let droppedIndex = 0;
  if (evidenceIndex.length) {
    const keptIndex: string[] = [];
    const prefix = "[Current-revision valid evidence: ";
    const suffixReserve = 24;
    let indexTokens = size({role: "user", content: prefix + "]", timestamp: 0}) + Math.ceil(suffixReserve / 4);
    for (let i = evidenceIndex.length - 1; i >= 0; i--) {
      const entryCost = Math.ceil((evidenceIndex[i].length + 2) / 3);
      if (used + indexTokens + entryCost + reserve > usable) {
        droppedIndex = i + 1;
        break;
      }
      keptIndex.unshift(evidenceIndex[i]);
      indexTokens += entryCost;
    }
    if (keptIndex.length) {
      validIndexLine = prefix + (droppedIndex ? `(+${droppedIndex} more), ` : "") + keptIndex.join(", ") + "]";
      used += size({role: "user", content: validIndexLine, timestamp: 0});
    } else {
      droppedIndex = evidenceIndex.length;
    }
  }

  // Give the most recent/prioritized execution evidence and tool exchanges priority over older chat.
  const evidence: string[] = [];
  let droppedObservations = 0;
  for (let i = observations.length - 1; i >= 0; i--) {
    const cost = size({role: "user", content: observations[i], timestamp: 0});
    if (used + cost + reserve > usable) {
      droppedObservations = i + 1;
      break;
    }
    evidence.unshift(observations[i]);
    used += cost;
  }
  if (droppedObservations > 0) {
    const indexLines = observations
      .slice(0, droppedObservations)
      .map(obs => obs.split("\n", 1)[0].slice(0, 100));
    const summaryBlock = "[Earlier evidence index: " + indexLines.join(" | ") + "]";
    const summaryCost = size({role: "user", content: summaryBlock, timestamp: 0});
    if (used + summaryCost + reserve <= usable) {
      evidence.unshift(summaryBlock);
      used += summaryCost;
    }
  }
  const recent: Message[] = [];
  for (let i = groups.length - 1; i >= 0; i--) {
    let group = groups[i];
    let cost = group.reduce((n, m) => n + size(m), 0);
    if (used + cost + reserve > usable) {
      const compacted = group.map(m => m.role === "toolResult" ? shortenToolOutput(m, used + cost + reserve - usable) : m);
      const compactedCost = compacted.reduce((n, m) => n + size(m), 0);
      if (used + compactedCost + reserve > usable) break;
      group = compacted;
      cost = compactedCost;
    }
    recent.unshift(...group);
    used += cost;
  }
  const supportsImages = model.input.includes("image");
  const older: Message[] = [];
  for (let i = history.length - 2; i >= 0; i--) {
    const sanitized = sanitizeImagesForModel(history[i], supportsImages);
    const cost = size(sanitized);
    if (used + cost + reserve > usable) break;
    older.unshift(sanitized);
    used += cost;
  }
  if (older.length < history.length - 1 || recent.length + latest.length < trail.length || droppedObservations > 0 || droppedIndex > 0) {
    packet.content += notice;
  } else used -= noticeTokens;
  if (validIndexLine) packet.content += "\n" + validIndexLine;
  if (evidence.length) packet.content += "\n" + evidence.join("\n");
  const context: Context = {systemPrompt, tools, messages: [...older, current, packet, ...recent, ...latest]};
  return {context, maxTokens: Math.min(model.maxTokens, usable - used), estimatedInput: used};
}
