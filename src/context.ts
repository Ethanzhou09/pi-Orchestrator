import { createInitialSystemMessage, type Api, type Context, type Message, type Model, type Tool } from "@earendil-works/pi-ai";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { clipOneLine, sliceText } from "./format.ts";
import { t } from "./i18n.ts";
import { modelName } from "./profile.ts";

function size(message: Message) {
  // Allow for denser multilingual tokenization and charge large image payloads too:
  // Pi's flat image token estimate alone doesn't bound retained base64 bytes.
  const extraBytes = (s: string) => Buffer.byteLength(s, "utf8") - s.length;
  let extra = 0;
  if (typeof message.content === "string") extra += extraBytes(message.content);
  else for (const b of message.content) {
    if (b.type === "text") extra += extraBytes(b.text);
    if (b.type === "thinking") extra += extraBytes(b.thinking);
    if (b.type === "toolCall") extra += extraBytes(JSON.stringify(b.arguments));
    if (b.type === "image") extra += 3 * Math.ceil(b.data.length / 256);
  }
  if (message.role === "system" && message.toolsAdded) extra += extraBytes(JSON.stringify(message.toolsAdded));
  return estimateTokens(message) + Math.ceil(extra / 3) + 8;
}

function sanitizeImagesForModel(message: Message, supportsImages: boolean): Message {
  if (supportsImages || (message.role !== "user" && message.role !== "toolResult")) return message;
  if (typeof message.content === "string" || !message.content.some(b => b.type === "image")) return message;
  return {
    ...message,
    content: message.content.map(b => b.type === "image"
      ? { type: "text" as const, text: "[Earlier image omitted: model accepts text only]" }
      : b),
  };
}

function outputEnvelope(message: Message): { evidenceId: string; output: string; isError?: boolean; outputReduced?: boolean } | undefined {
  if (message.role !== "toolResult" || message.content[0]?.type !== "text") return;
  try {
    const record = JSON.parse(message.content[0].text);
    if (typeof record?.evidenceId === "string" && typeof record.output === "string") return record;
  } catch { /* Completion corrections are not evidence envelopes. */ }
}

function fitExcerpt<T extends Message>(raw: string, original: number, target: number, wrap: (excerpt: string) => T): T {
  const shortened = (half: number) =>
    wrap(sliceText(raw, 0, half) + "\n[… abbreviated to fit context …]\n" + sliceText(raw, raw.length - half));
  // Measure the serialized envelope, including multibyte text and JSON escapes.
  // Start with a proportional estimate, then refine for mixed-density output.
  let low = 48;
  let high = Math.floor(raw.length / 2);
  let best = shortened(low);
  const minimum = size(best);
  if (target <= minimum) return best;
  let half = low + Math.floor((high - low) * (target - minimum) / (original - minimum + 16));
  while (high - low > 1) {
    half = Math.max(low + 1, half);
    const candidate = shortened(half);
    const cost = size(candidate);
    if (cost > target) high = half;
    else {
      best = candidate;
      low = half;
      if (target - cost <= 16) break;
    }
    half = Math.floor((low + high) / 2);
  }
  return best;
}

function shortenToolOutput(message: Message, excessTokens: number): Message {
  const record = outputEnvelope(message);
  if (!record || message.role !== "toolResult" || record.output.length <= 192) return message;
  const original = size(message);
  return fitExcerpt<Message>(record.output, original, original - excessTokens, output => {
    const text = JSON.stringify({ ...record, output, outputReduced: true });
    return { ...message, content: [{ type: "text", text }, ...message.content.slice(1)] };
  });
}

function omitToolImages(message: Message): Message {
  if (message.role !== "toolResult" || !message.content.some(b => b.type === "image")) return message;
  const record = outputEnvelope(message);
  if (!record) return message;
  const output = record.output + "\n[Tool images omitted to fit context.]";
  return { ...message, content: [{ type: "text", text: JSON.stringify({ ...record, output, outputReduced: true }) }] };
}

/** Only complete, successful outputs in the actual outgoing request can count as visible. */
function exchangeEvidence(messages: readonly Message[], folded?: ReadonlyMap<string, string>) {
  const evidenceIds = new Set<string>();
  const intactEvidenceIds = new Set<string>();
  let shortened = false;
  for (const msg of messages) {
    const record = outputEnvelope(msg);
    if (!record) continue;
    evidenceIds.add(record.evidenceId);
    // A duplicate still has an intact source. Only actual omissions warrant a notice.
    if (record.outputReduced && !folded?.has(record.evidenceId)) shortened = true;
    if (!record.isError && !record.outputReduced) intactEvidenceIds.add(record.evidenceId);
  }
  return { evidenceIds, intactEvidenceIds, shortened };
}

export function collectIntactEvidenceIds(messages: readonly Message[]): Set<string> {
  return exchangeEvidence(messages).intactEvidenceIds;
}

export function collectStateIntactEvidenceIds(state: StageContextState): Set<string> {
  const ids = new Set<string>();
  for (const group of state.groups) {
    for (const id of group.intactEvidenceIds) ids.add(id);
  }
  return ids;
}

export function collectStateEvidenceIds(state: StageContextState): Set<string> {
  const ids = new Set<string>();
  for (const group of state.groups) {
    for (const id of group.evidenceIds) ids.add(id);
  }
  return ids;
}

type Exchange = {
  messages: Message[];
  cost: number;
  shortened: boolean;
  evidenceIds: Set<string>;
  intactEvidenceIds: Set<string>;
  recheck: string[];
  /** New evidence ID → original intact read. Never keep a second copy of the output. */
  folded?: ReadonlyMap<string, string>;
};
type PinnedPrefix = { key: string; older: Message[]; anchor: Message; packet: Message; used: number; minimumUsed: number; shortened: boolean };

export type StageContextState = {
  /** Only retained messages, never a parallel copy of the original transcript. */
  groups: Exchange[];
  droppedGroups: number;
  droppedEvidence: string[];
  pinned?: PinnedPrefix;
  /** Group index of the current turn's appended user message when continuing a multi-turn thread. */
  turnBoundary?: number;
  turnNotice?: string;
};

// An append-only index over the retained exchanges. Messages are references, never copies of payloads.
// Invalidate before replacing or removing any group so a compacted result cannot be resurrected.
type TrailIndex = { cost: number; messages: Message[]; intact: Set<string>; shortened: boolean };
const trails = new WeakMap<StageContextState, TrailIndex>();

function indexExchange(index: TrailIndex, group: Exchange) {
  index.cost += group.cost;
  index.shortened ||= group.shortened;
  for (const message of group.messages) index.messages.push(message);
  for (const id of group.intactEvidenceIds) index.intact.add(id);
}

function buildTrail(state: StageContextState): TrailIndex {
  const trail: TrailIndex = { cost: 0, messages: [], intact: new Set(), shortened: false };
  for (const group of state.groups) indexExchange(trail, group);
  trails.set(state, trail);
  return trail;
}

export function createStageContextState(): StageContextState {
  return { groups: [], droppedGroups: 0, droppedEvidence: [] };
}

/** Append one assistant response together with its tool results and any correction. */
export function appendStageExchange(
  state: StageContextState, messages: Message[], evidence: string[] = [], folded?: ReadonlyMap<string, string>,
): void {
  const group: Exchange = {
    messages,
    cost: messages.reduce((n, m) => n + size(m), 0),
    ...exchangeEvidence(messages, folded),
    recheck: evidence.slice(-8).map(line => clipOneLine(line, 120)),
    ...(folded?.size ? { folded } : {}),
  };
  state.groups.push(group);
  const index = trails.get(state);
  if (index) indexExchange(index, group);
}

/** Append a follow-up user turn (and optional workspace-update notes) and mark the roll-over boundary. */
export function appendStageUserTurn(state: StageContextState, current: Message, staleNotice?: string): void {
  state.turnNotice = staleNotice;
  state.turnBoundary = state.groups.length;
  appendStageExchange(state, staleNotice ? [current, { role: "user", content: staleNotice, timestamp: current.timestamp }] : [current]);
}

function discardEarlier(state: StageContextState, count: number): void {
  if (!count) return;
  state.droppedGroups += count;
  for (const { recheck } of state.groups.splice(0, count)) {
    state.droppedEvidence.push(...recheck);
    if (state.droppedEvidence.length > 8) state.droppedEvidence.splice(0, state.droppedEvidence.length - 8);
  }
}

function fitExchange(group: Exchange, budget: number): Exchange {
  if (group.cost <= budget) return group;
  let messages = [...group.messages];
  let cost = group.cost;
  function shortenText() {
    for (let i = 0; i < messages.length && cost > budget; i++) {
      const prior = messages[i];
      const small = shortenToolOutput(prior, cost - budget);
      if (small !== prior) {
        const savings = size(prior) - size(small);
        if (savings > 0) {
          cost -= savings;
          messages[i] = small;
        }
      }
    }
  }
  shortenText();
  if (cost > budget) {
    // If even the shortest captions cannot fit alongside the images, drop just
    // enough images, then refit the original text with the recovered space.
    const omitted = new Set<number>();
    for (let i = 0; i < messages.length && cost > budget; i++) {
      const small = omitToolImages(messages[i]);
      if (small === messages[i]) continue;
      const savings = size(messages[i]) - size(small);
      if (savings <= 0) continue;
      cost -= savings;
      omitted.add(i);
    }
    if (omitted.size) {
      messages = group.messages.map((message, i) => omitted.has(i) ? omitToolImages(message) : message);
      cost = messages.reduce((sum, m) => sum + size(m), 0);
      shortenText();
    }
  }
  return cost < group.cost ? { ...group, messages, cost, shortened: true, intactEvidenceIds: collectIntactEvidenceIds(messages) } : group;
}

function packValidEvidenceIndex(evidenceIndex: string[], used: number, reserve: number, usable: number) {
  if (!evidenceIndex.length) return { validIndexLine: "", droppedIndex: 0, used };
  const kept: string[] = [];
  const prefix = "[Current-revision valid evidence: ";
  let indexTokens = size({ role: "user", content: prefix + "]", timestamp: 0 }) + 6;
  for (let i = evidenceIndex.length - 1; i >= 0; i--) {
    const entryCost = Math.ceil((Buffer.byteLength(evidenceIndex[i], "utf8") + 2) / 2);
    if (used + indexTokens + entryCost + reserve > usable) break;
    kept.push(evidenceIndex[i]);
    indexTokens += entryCost;
  }
  const droppedIndex = evidenceIndex.length - kept.length;
  if (!kept.length) return { validIndexLine: "", droppedIndex, used };
  const validIndexLine = prefix + (droppedIndex ? `(+${droppedIndex} more), ` : "") + kept.reverse().join(", ") + "]";
  return { validIndexLine, droppedIndex, used: used + size({ role: "user", content: validIndexLine, timestamp: 0 }) };
}

/** Keep the ID, revision and outcome (or the worker-report label) outside the excerpt. */
function fitObservation(text: string, available: number) {
  const original = size({ role: "user", content: text, timestamp: 0 });
  if (original <= available) return { content: text, cost: original, shortened: false };
  const headerEnd = text.indexOf("\n") + 1;
  if (!headerEnd || text.length - headerEnd <= 192 || available < 64) return;
  const header = text.slice(0, headerEnd);
  const excerpt = fitExcerpt(text.slice(headerEnd), original, available, body =>
    ({ role: "user", content: header + body, timestamp: 0 } as const));
  const cost = size(excerpt);
  if (cost <= available) return { content: excerpt.content, cost, shortened: true };
}

function packObservations(observations: string[], used: number, reserve: number, usable: number) {
  const evidence: string[] = [];
  let abbreviated = false;
  for (let i = observations.length - 1; i >= 0; i--) {
    const entry = fitObservation(observations[i], usable - used - reserve);
    if (!entry) break;
    evidence.push(entry.content);
    used += entry.cost;
    if (entry.shortened) {
      abbreviated = true;
      break;
    }
  }
  const dropped = observations.length - evidence.length;
  if (dropped) {
    const lines = observations.slice(Math.max(0, dropped - 8), dropped).map(obs => clipOneLine(obs.split("\n", 1)[0], 100));
    const index = `[Earlier evidence index (${dropped} shortened): ${lines.join(" | ")}]`;
    const cost = size({ role: "user", content: index, timestamp: 0 });
    if (used + cost + reserve <= usable) {
      evidence.push(index);
      used += cost;
    }
  }
  return { evidence: evidence.reverse(), shortened: dropped > 0 || abbreviated, used };
}

function packOlderHistory(history: Message[], supportsImages: boolean, used: number, reserve: number, usable: number) {
  const older: Message[] = [];
  let omittedImages = false;
  for (let i = history.length - 2; i >= 0; i--) {
    const sanitized = sanitizeImagesForModel(history[i], supportsImages);
    const cost = size(sanitized);
    if (used + cost + reserve > usable) break;
    older.push(sanitized);
    if (sanitized !== history[i]) omittedImages = true;
    used += cost;
  }
  return { older: older.reverse(), used, omittedImages };
}

function packFreshPrefix(params: {
  model: Model<Api>; system: Message; history: Message[]; current: Message; handoff: string;
  observations: string[]; evidenceIndex: string[]; window: number; usable: number; reserve: number; key: string;
  state: StageContextState; workerReport?: string;
}): PinnedPrefix {
  const { model, system, history, current, handoff, observations, evidenceIndex, usable, reserve, key, state } = params;
  const { groups } = state;
  if (state.turnBoundary !== undefined) {
    // Drop prior turns' raw exchanges and the duplicate current-turn user message; current-turn exchanges stay.
    groups.splice(0, state.turnBoundary + 1);
    state.turnBoundary = undefined;
    state.droppedGroups = 0;
    state.droppedEvidence = [];
  }
  const packet: Message = { role: "user", content: state.turnNotice ? handoff + "\n" + state.turnNotice : handoff, timestamp: current.timestamp };
  const notice = "\n[Earlier context was shortened for this model. Re-check any missing evidence.]";
  const hasOptionalContent = history.length > 1 || groups.length > 1 || state.droppedGroups ||
    observations.length || evidenceIndex.length || params.workerReport;
  const noticeTokens = hasOptionalContent ? Math.ceil(notice.length / 4) : 0;
  const base = noticeTokens + size(system) + size(current) + size(packet);
  const latestIndex = groups.length - 1;
  const latest = latestIndex >= 0 ? fitExchange(groups[latestIndex], usable - reserve - base) : undefined;
  let trailUsed = latest?.cost ?? 0;
  let used = base + trailUsed;
  if (used + reserve > usable) throw new Error(t().context.windowTooSmall({
    model: modelName(model), window: params.window, modelWindow: model.contextWindow, used, inputLimit: usable - reserve, reserve,
  }));
  if (latest) groups[latestIndex] = latest;

  // A prior worker report is a claim. Preserve the request, instructions and
  // exact repair requirements first, then leave room for observed tool data.
  let reportShortened = false;
  if (params.workerReport) {
    const free = usable - used - reserve;
    const allowance = observations.length ? Math.floor(free / 3) : free;
    const report = fitObservation("Worker report (unverified):\n" + params.workerReport, allowance);
    if (report) {
      packet.content += "\n" + report.content;
      used += report.cost;
    }
    reportShortened = !report || report.shortened;
  }
  const index = packValidEvidenceIndex(evidenceIndex, used, reserve, usable);
  const obs = packObservations(observations, index.used, reserve, usable);
  used = obs.used;
  let first = Math.max(0, latestIndex);
  for (let i = latestIndex - 1; i >= 0; i--) {
    const group = fitExchange(groups[i], usable - reserve - used);
    if (used + group.cost + reserve > usable) break;
    groups[i] = group;
    used += group.cost;
    trailUsed += group.cost;
    first = i;
  }
  discardEarlier(state, first);
  const older = packOlderHistory(history, model.input.includes("image"), used, reserve, usable);
  used = older.used;
  const shortened = older.older.length < history.length - 1 || state.droppedGroups > 0 || obs.shortened || index.droppedIndex > 0 || reportShortened;
  if (shortened) packet.content += notice;
  else used -= noticeTokens;
  if (index.validIndexLine) packet.content += "\n" + index.validIndexLine;
  if (obs.evidence.length) packet.content += "\n" + obs.evidence.join("\n");
  return { key, older: older.older, anchor: current, packet, used: used - trailUsed, minimumUsed: base,
    shortened: shortened || older.omittedImages };
}

function reusePrefix(state: StageContextState, prefix: PinnedPrefix, usable: number, reserve: number): boolean {
  const { groups } = state;
  const last = groups.length - 1;
  if (last < 0) return true;
  const available = usable - reserve - prefix.used;
  const trail = trails.get(state);
  if (trail && trail.cost <= available) return true;
  trails.delete(state);
  const newest = groups[last];
  // Don't abbreviate a fresh result just to retain optional public history or observations.
  if (newest.cost > available && prefix.used > prefix.minimumUsed) return false;
  const latest = fitExchange(newest, available);
  const minimum = prefix.used + latest.cost;
  if (minimum + reserve > usable) return false; // Repack the prefix rather than dropping the latest exchange.
  groups[last] = latest;
  let used = prefix.used + groups.reduce((n, group) => n + group.cost, 0);
  if (used + reserve <= usable) return true;
  if (state.turnBoundary !== undefined) return false;

  const lowWater = Math.max(minimum, Math.floor((usable - reserve) * 0.8));
  for (let i = 0; i < last && used > lowWater; i++) {
    const before = groups[i];
    const compact = fitExchange(before, before.cost - (used - lowWater));
    groups[i] = compact;
    used -= before.cost - compact.cost;
  }
  let first = 0;
  while (first < last && used > lowWater) used -= groups[first++].cost;
  discardEarlier(state, first);
  return true;
}

/** When a fresh reference loses its source during packing, restore the batch
 * together so restoring one result cannot silently evict another one's source. */
function restoreFoldedReads(state: StageContextState, before: Exchange[], visible: ReadonlySet<string>) {
  const latest = state.groups.at(-1);
  const folded = latest?.folded;
  if (!latest || !folded) return false;
  const sources = new Set(folded.values());
  if ([...sources].every(id => visible.has(id))) return false;
  const originals = new Map<string, string>();
  for (const group of before) {
    if (![...group.intactEvidenceIds].some(id => sources.has(id))) continue;
    for (const message of group.messages) {
      const record = outputEnvelope(message);
      if (record && sources.has(record.evidenceId)) originals.set(record.evidenceId, record.output);
    }
  }
  const messages = latest.messages.map(message => {
    if (message.role !== "toolResult") return message;
    const record = outputEnvelope(message);
    const source = record && folded.get(record.evidenceId);
    if (!record || !source) return message;
    const output = originals.get(source);
    if (output === undefined) return message;
    const text = JSON.stringify({ evidenceId: record.evidenceId, isError: false, output });
    return { ...message, content: [{ type: "text" as const, text }] };
  });
  trails.delete(state);
  state.groups.pop();
  appendStageExchange(state, messages, latest.recheck);
  return true;
}

export function prepareRoleRequest(
  model: Model<Api>,
  systemPrompt: string,
  tools: Tool[],
  history: Message[],
  handoff: string,
  observations: string[],
  state: StageContextState,
  window = model.contextWindow,
  evidenceIndex: string[] = [],
  workerReport?: string,
) {
  const usable = window - Math.max(32, Math.ceil(window * 0.05));
  const reserve = Math.min(model.maxTokens, Math.max(1, Math.floor(usable / 8)));
  const current = history.at(-1);
  if (current?.role !== "user") throw new Error(t().context.missingRequest);
  // Compaction replaces whole exchanges. Hold references only during this pack.
  const before = state.groups.at(-1)?.folded ? state.groups.slice(0, -1) : undefined;
  const key = `${window}\0${tools.map(tool => tool.name).join(",")}\0${handoff}\0${workerReport ?? ""}`;
  let prefix = state.pinned;
  if (!prefix || prefix.key !== key || !reusePrefix(state, prefix, usable, reserve)) {
    trails.delete(state);
    const system = createInitialSystemMessage(systemPrompt, tools)!;
    prefix = state.pinned = packFreshPrefix({ model, system, history, current, handoff, observations, evidenceIndex, window, usable, reserve, key, state, workerReport });
  }

  const existing = trails.get(state);
  const trail = existing ?? buildTrail(state);
  let used = prefix.used + trail.cost;
  const messages = [...prefix.older, prefix.anchor, prefix.packet];
  if (state.droppedGroups) {
    for (let n = state.droppedEvidence.length; n >= 0; n--) {
      const hint = n ? " Re-check if needed: " + state.droppedEvidence.slice(-n).join(" | ") : "";
      const index: Message = { role: "user", timestamp: current.timestamp, content: `[${state.droppedGroups} earlier exchanges omitted.${hint}]` };
      const cost = size(index);
      if (used + cost + reserve <= usable) {
        messages.push(index);
        used += cost;
        break;
      }
    }
  }
  if (before && restoreFoldedReads(state, before, trail.intact)) {
    // The replacement has no folded references, so this repacks at most once.
    return prepareRoleRequest(model, systemPrompt, tools, history, handoff, observations, state, window, evidenceIndex, workerReport);
  }
  return {
    context: { systemPrompt, tools, messages: messages.concat(trail.messages) } as Context,
    maxTokens: Math.min(model.maxTokens, usable - used),
    estimatedInput: used,
    contextReduced: prefix.shortened || state.droppedGroups > 0 || trail.shortened,
    // Each request owns its collections, even when the next exchange just appends to the index.
    intactEvidenceIds: new Set(trail.intact),
    evidenceRepacked: !existing,
  };
}
