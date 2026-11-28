import { createInitialSystemMessage, type Api, type Context, type Message, type Model, type Tool } from "@earendil-works/pi-ai";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { t } from "./i18n.ts";
import { modelName } from "./profile.ts";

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
      ? { type: "text" as const, text: "[Earlier image omitted: model accepts text only]" }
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
  return { ...message, content: [{ type: "text", text: JSON.stringify({ ...record, output }) }, ...message.content.slice(1)] };
}

function packValidEvidenceIndex(evidenceIndex: string[], used: number, reserve: number, usable: number) {
  if (!evidenceIndex.length) return { validIndexLine: "", droppedIndex: 0, used };
  const keptIndex: string[] = [];
  let droppedIndex = 0;
  const prefix = "[Current-revision valid evidence: ";
  const suffixReserve = 24;
  let indexTokens = size({ role: "user", content: prefix + "]", timestamp: 0 }) + Math.ceil(suffixReserve / 4);
  for (let i = evidenceIndex.length - 1; i >= 0; i--) {
    const entryCost = Math.ceil((evidenceIndex[i].length + 2) / 3);
    if (used + indexTokens + entryCost + reserve > usable) {
      droppedIndex = i + 1;
      break;
    }
    keptIndex.unshift(evidenceIndex[i]);
    indexTokens += entryCost;
  }
  if (!keptIndex.length) {
    return { validIndexLine: "", droppedIndex: evidenceIndex.length, used };
  }
  const validIndexLine = prefix + (droppedIndex ? `(+${droppedIndex} more), ` : "") + keptIndex.join(", ") + "]";
  return { validIndexLine, droppedIndex, used: used + size({ role: "user", content: validIndexLine, timestamp: 0 }) };
}

function packObservations(observations: string[], used: number, reserve: number, usable: number) {
  const evidence: string[] = [];
  let droppedObservations = 0;
  for (let i = observations.length - 1; i >= 0; i--) {
    const cost = size({ role: "user", content: observations[i], timestamp: 0 });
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
    const summaryCost = size({ role: "user", content: summaryBlock, timestamp: 0 });
    if (used + summaryCost + reserve <= usable) {
      evidence.unshift(summaryBlock);
      used += summaryCost;
    }
  }
  return { evidence, droppedObservations, used };
}

function packRecentExchanges(groups: Message[][], used: number, reserve: number, usable: number) {
  const recent: Message[] = [];
  let keptGroups = 0;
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
    keptGroups++;
  }
  return { recent, keptGroups, used };
}

function packOlderHistory(history: Message[], supportsImages: boolean, used: number, reserve: number, usable: number) {
  const older: Message[] = [];
  for (let i = history.length - 2; i >= 0; i--) {
    const sanitized = sanitizeImagesForModel(history[i], supportsImages);
    const cost = size(sanitized);
    if (used + cost + reserve > usable) break;
    older.unshift(sanitized);
    used += cost;
  }
  return { older, used };
}

/** Collect evidence IDs whose full non-error output remains intact in the outgoing context. */
export function collectIntactEvidenceIds(messages: readonly Message[]): Set<string> {
  const ids = new Set<string>();
  for (const msg of messages) {
    if (msg.role !== "toolResult" || msg.content[0]?.type !== "text") continue;
    let record: unknown;
    try { record = JSON.parse(msg.content[0].text); } catch { continue; }
    if (
      record &&
      typeof record === "object" &&
      typeof (record as { evidenceId?: unknown }).evidenceId === "string" &&
      typeof (record as { output?: unknown }).output === "string" &&
      !(record as { isError?: unknown }).isError
    ) {
      const output = (record as { output: string }).output;
      if (
        !output.includes("[… abbreviated to fit context …]") &&
        !output.startsWith("[Unchanged content already shown in ")
      ) {
        ids.add((record as { evidenceId: string }).evidenceId);
      }
    }
  }
  return ids;
}

type PinnedPrefix = {
  key: string;
  older: Message[];
  packet: Message;
  prefixUsed: number;
  trailStartIndex: number;
  compactedGroups: Map<number, Message[]>;
};

export type StageContextState = {
  pinned?: PinnedPrefix;
};

export function createStageContextState(): StageContextState {
  return {};
}

function fitLatestGroup(latest: Message[], prefixUsed: number, reserve: number, usable: number) {
  const out = [...latest];
  let latestUsed = out.reduce((n, m) => n + size(m), 0);
  for (let i = 0; i < out.length && prefixUsed + latestUsed + reserve > usable; i++) {
    const small = shortenToolOutput(out[i], prefixUsed + latestUsed + reserve - usable);
    latestUsed += size(small) - size(out[i]);
    out[i] = small;
  }
  return { latest: out, latestUsed };
}

function packFreshRequest(
  model: Model<Api>,
  system: Message,
  systemPrompt: string,
  tools: Tool[],
  history: Message[],
  current: Message,
  handoff: string,
  observations: string[],
  trail: Message[],
  evidenceIndex: string[],
  usable: number,
  reserve: number,
  key: string,
) {
  const packet: Message = { role: "user", content: handoff, timestamp: current.timestamp };
  const groups = exchanges(trail);
  const latest = groups.pop() ?? [];
  const notice = "\n[Earlier context was shortened for this model. Re-check any missing evidence.]";
  const noticeTokens = Math.ceil(notice.length / 4);
  let used = noticeTokens + size(system) + size(current) + size(packet) + latest.reduce((n, m) => n + size(m), 0);
  for (let i = 0; i < latest.length && used + reserve > usable; i++) {
    const small = shortenToolOutput(latest[i], used + reserve - usable);
    used += size(small) - size(latest[i]);
    latest[i] = small;
  }
  if (used + reserve > usable) {
    throw new Error(t().context.windowTooSmall(modelName(model), model.contextWindow, used));
  }

  const indexPack = packValidEvidenceIndex(evidenceIndex, used, reserve, usable);
  used = indexPack.used;

  const obsPack = packObservations(observations, used, reserve, usable);
  used = obsPack.used;

  const recentPack = packRecentExchanges(groups, used, reserve, usable);
  used = recentPack.used;

  const historyPack = packOlderHistory(history, model.input.includes("image"), used, reserve, usable);
  used = historyPack.used;

  const shortened =
    historyPack.older.length < history.length - 1 ||
    recentPack.recent.length + latest.length < trail.length ||
    obsPack.droppedObservations > 0 ||
    indexPack.droppedIndex > 0;
  if (shortened) packet.content += notice;
  else used -= noticeTokens;

  if (indexPack.validIndexLine) packet.content += "\n" + indexPack.validIndexLine;
  if (obsPack.evidence.length) packet.content += "\n" + obsPack.evidence.join("\n");

  const messages = [...historyPack.older, current, packet, ...recentPack.recent, ...latest];
  const latestUsed = latest.reduce((n, m) => n + size(m), 0);
  const recentUsed = recentPack.recent.reduce((n, m) => n + size(m), 0);
  const prefixUsed = used - latestUsed - recentUsed;
  const totalGroups = groups.length + (latest.length ? 1 : 0);
  const trailStartIndex = Math.max(0, totalGroups - recentPack.keptGroups - (latest.length ? 1 : 0));

  const pinned: PinnedPrefix = {
    key,
    older: historyPack.older,
    packet,
    prefixUsed,
    trailStartIndex,
    compactedGroups: new Map(),
  };
  return {
    context: { systemPrompt, tools, messages } as Context,
    maxTokens: Math.min(model.maxTokens, usable - used),
    estimatedInput: used,
    intactEvidenceIds: collectIntactEvidenceIds(messages),
    pinned,
  };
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
  state?: StageContextState,
) {
  const usable = window - Math.max(32, Math.ceil(window * 0.05));
  const reserve = Math.min(model.maxTokens, Math.max(1, Math.floor(usable / 8)));
  const current = history.at(-1);
  if (current?.role !== "user") throw new Error(t().context.missingRequest);

  const system = createInitialSystemMessage(systemPrompt, tools)!;
  const key = `${window}\0${tools.map(tool => tool.name).join(",")}\0${handoff}`;

  if (state?.pinned && state.pinned.key === key) {
    const pinned = state.pinned;
    const groups = exchanges(trail);
    const lastGroupIdx = groups.length - 1;
    if (lastGroupIdx >= 0) {
      const { latest, latestUsed } = fitLatestGroup(groups[lastGroupIdx], pinned.prefixUsed, reserve, usable);
      if (pinned.prefixUsed + latestUsed + reserve <= usable) {
        const startIdx = Math.min(pinned.trailStartIndex, lastGroupIdx);
        let totalUsed = pinned.prefixUsed + latestUsed;
        const retained = new Map<number, { group: Message[]; cost: number }>();
        for (let i = startIdx; i < lastGroupIdx; i++) {
          const group = pinned.compactedGroups.get(i) ?? groups[i];
          const cost = group.reduce((n, m) => n + size(m), 0);
          retained.set(i, { group, cost });
          totalUsed += cost;
        }

        if (totalUsed + reserve > usable) {
          const lowWater = Math.max(pinned.prefixUsed + latestUsed, Math.floor((usable - reserve) * 0.8));
          const nextCompacted = new Map(pinned.compactedGroups);
          let nextStartIdx = startIdx;

          for (let i = startIdx; i < lastGroupIdx && totalUsed > lowWater; i++) {
            const entry = retained.get(i)!;
            if (!nextCompacted.has(i) && entry.group.some(m => m.role === "toolResult")) {
              const excess = totalUsed - lowWater;
              const compacted = entry.group.map(m => m.role === "toolResult" ? shortenToolOutput(m, excess) : m);
              const compactedCost = compacted.reduce((n, m) => n + size(m), 0);
              if (compactedCost < entry.cost) {
                totalUsed -= (entry.cost - compactedCost);
                entry.group = compacted;
                entry.cost = compactedCost;
                nextCompacted.set(i, compacted);
              }
            }
          }
          for (let i = startIdx; i < lastGroupIdx && totalUsed > lowWater; i++) {
            const entry = retained.get(i)!;
            totalUsed -= entry.cost;
            retained.delete(i);
            nextCompacted.delete(i);
            nextStartIdx = i + 1;
          }
          pinned.trailStartIndex = nextStartIdx;
          pinned.compactedGroups = nextCompacted;
        }

        const trailMessages: Message[] = [];
        for (let i = pinned.trailStartIndex; i < lastGroupIdx; i++) {
          const entry = retained.get(i);
          if (entry) trailMessages.push(...entry.group);
        }
        trailMessages.push(...latest);
        const messages = [...pinned.older, current, pinned.packet, ...trailMessages];
        return {
          context: { systemPrompt, tools, messages } as Context,
          maxTokens: Math.min(model.maxTokens, usable - totalUsed),
          estimatedInput: totalUsed,
          intactEvidenceIds: collectIntactEvidenceIds(messages),
        };
      }
    }
  }

  const fresh = packFreshRequest(
    model, system, systemPrompt, tools, history, current, handoff, observations, trail, evidenceIndex, usable, reserve, key,
  );
  if (state) state.pinned = fresh.pinned;
  return {
    context: fresh.context,
    maxTokens: fresh.maxTokens,
    estimatedInput: fresh.estimatedInput,
    intactEvidenceIds: fresh.intactEvidenceIds,
  };
}
