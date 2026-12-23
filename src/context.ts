import { createInitialSystemMessage, normalizeContext, type Api, type Context, type Message, type Model, type Tool, type ToolCall } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext, MIN_ANSWER_TOKENS } from "@earendil-works/pi-ai/api/simple-options";
import { estimateContextTokens, estimateMessageTokens as size, estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { DEFAULT_COMPACTION_SETTINGS, DEFAULT_MAX_BYTES, findCutPoint, shouldCompact, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { clipOneLine, sliceText } from "./format.ts";
import { t } from "./i18n.ts";
import { modelName } from "./profile.ts";
import { emptyUsage } from "./workflow-state.ts";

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
  /** Only user turns and validated control exchanges may enter cross-turn summarization. */
  historical?: boolean;
  /** New evidence ID → original intact read. Never keep a second copy of the output. */
  folded?: ReadonlyMap<string, string>;
};
export type ReductionReason = "threshold" | "capacity" | "overflow" | "length" | "images" | "output";
export type HistoryCut = { messages: Message[]; space: number };
export type RoleContextOptions = {
  onHistoryCut?: (cut: HistoryCut) => void;
  compaction?: typeof DEFAULT_COMPACTION_SETTINGS;
  review?: boolean;
  recover?: "overflow" | "length";
};

export type StageContextState = {
  /** Only retained exchanges. A packet is stage-specific, a request stays pinned through review. */
  groups: Exchange[];
  current?: Exchange;
  packet?: Exchange;
  planPacket?: Exchange | null;
  omissions?: Exchange;
  key?: string;
  droppedGroups: number;
  droppedEvidence: string[];
  reduction?: ReductionReason;
};

// An append-only index over the retained exchanges. Messages are references, never copies of payloads.
// Invalidate before replacing or removing any group so a compacted result cannot be resurrected.
type TrailIndex = { cost: number; messages: Message[]; intact: Set<string>; shortened: boolean; hasUsage: boolean };
const trails = new WeakMap<StageContextState, TrailIndex>();

function indexExchange(index: TrailIndex, group: Exchange) {
  index.cost += group.cost;
  index.shortened ||= group.shortened;
  for (const message of group.messages) {
    index.messages.push(message);
    if (hasUsage(message)) index.hasUsage = true;
  }
  for (const id of group.intactEvidenceIds) index.intact.add(id);
}

function buildTrail(state: StageContextState): TrailIndex {
  const trail: TrailIndex = { cost: 0, messages: [], intact: new Set(), shortened: false, hasUsage: false };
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
    ...groupFor(messages, folded),
    recheck: evidence.slice(-8).map(line => clipOneLine(line, 120)),
    ...(folded?.size ? { folded } : {}),
  };
  state.groups.push(group);
  const index = trails.get(state);
  if (index) indexExchange(index, group);
}

/** A later user request supersedes the previous pin, but does not evict its turn. */
export function appendStageUserTurn(state: StageContextState, current: Message, staleNotice?: string): void {
  appendStageExchange(state, staleNotice ? [current, { role: "user", content: staleNotice, timestamp: current.timestamp }] : [current]);
  state.current = state.groups.at(-1)!;
  state.current.historical = true;
}

export function appendControlExchange(
  state: StageContextState, response: Extract<Message, { role: "assistant" }>, call: ToolCall, result: string,
) {
  appendStageExchange(state, [response, {
    role: "toolResult", toolCallId: call.id, toolName: call.name,
    content: [{ type: "text", text: result }], isError: false, timestamp: Date.now(),
  }]);
  state.groups.at(-1)!.historical = true;
}

/** Only the current review needs the full evidence handoff. Its observations and verdict
 * remain paired in the shared thread. Return to the stable planning prompt for the next turn. */
export function finishReviewContext(state: StageContextState) {
  if (state.planPacket === undefined) return;
  state.groups = state.groups.filter(group => group !== state.packet);
  state.packet = state.planPacket && state.groups.includes(state.planPacket) ? state.planPacket : undefined;
  state.planPacket = undefined;
  state.key = undefined;
  invalidateUsage(state, 0);
}

/** Finalize a delegation already visible during review, without mutating any dispatched snapshot. */
export function settleDelegation(state: StageContextState, call: ToolCall, result: string): void {
  const current = state.groups.indexOf(state.current!);
  let index = state.groups.findLastIndex((group, i) => i > current && group.messages.some(message =>
    message.role === "toolResult" && message.toolName === call.name && message.toolCallId === call.id));
  // A capacity cut may have removed the delegation. Keep the outcome with the new verdict in that case.
  if (index < 0) index = state.groups.findLastIndex((group, i) => i > current && group.historical === true &&
    group.messages.some(message => message.role === "toolResult" && message.toolName === "finish_review"));
  if (index < 0) return;
  const group = state.groups[index];
  const messages = group.messages.map(message => message.role === "toolResult" ?
    { ...message, content: [{ type: "text" as const, text: result }] } : message);
  state.groups[index] = { ...group, messages, cost: messages.reduce((sum, m) => sum + size(m), 0) };
  invalidateUsage(state, index + 1);
}

// An assistant's usage describes everything through that response, including system/tools.
// Use copies for replay. Originals and per-attempt accounting always retain provider usage.
function hasUsage(message: Message): message is Extract<Message, { role: "assistant" }> {
  return message.role === "assistant" && !!(message.usage.totalTokens || message.usage.input ||
    message.usage.output || message.usage.cacheRead || message.usage.cacheWrite);
}

function replay(message: Message): Message {
  return hasUsage(message) ? { ...message, usage: emptyUsage() } : message;
}

function invalidateUsage(state: StageContextState, from: number): void {
  trails.delete(state);
  for (let i = from; i < state.groups.length; i++) {
    const group = state.groups[i];
    if (group.messages.some(message => message.role === "assistant")) group.messages = group.messages.map(replay);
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

function groupFor(messages: Message[], folded?: ReadonlyMap<string, string>): Exchange {
  return {
    messages, cost: messages.reduce((sum, message) => sum + size(message), 0),
    ...exchangeEvidence(messages, folded), recheck: [],
  };
}

function initialize(state: StageContextState, history: Message[], images: boolean): void {
  const current = history.at(-1);
  if (current?.role !== "user") throw new Error(t().context.missingRequest);
  const older: Exchange[] = [];
  // A public assistant message belongs to the outer dispatcher. Its usage never describes this role.
  for (const message of history.slice(0, -1)) {
    const safe = sanitizeImagesForModel(message, images);
    if (safe !== message) state.reduction = "images";
    if (safe.role === "assistant" && older.length) {
      const prior = older.pop()!;
      older.push(groupFor([...prior.messages, replay(safe)]));
    } else older.push(groupFor([replay(safe)]));
  }
  state.current = groupFor([current]);
  state.current.historical = true;
  state.groups.unshift(...older, state.current);
  invalidateUsage(state, 0);
}

const notice = "[Earlier context was shortened for this model. Re-check any missing evidence.]";

/** Keep mandatory handoff text, successful IDs and newest observations ahead of unverified prose. */
function handoffPacket(
  handoff: string, observations: string[], evidenceIndex: string[], workerReport: string | undefined,
  timestamp: number, available: number,
): Exchange {
  const packet = (content: string) => groupFor([{ role: "user", content, timestamp }]);
  const formatIndex = (entries: string[]) => entries.length ? "[Current-revision valid evidence: " + entries.join(", ") + "]" : "";
  const report = workerReport && "Worker report (unverified):\n" + workerReport;
  if (!workerReport && !observations.length && !evidenceIndex.length) return packet(handoff);
  // The minimum packet is queried before fitting each fresh exchange. Avoid rebuilding
  // the entire evidence buffer for that query or for a known-oversized handoff.
  if (available === Infinity) {
    return packet([handoff, report, formatIndex(evidenceIndex), ...observations].filter(Boolean).join("\n"));
  }
  const lines = [handoff, notice];
  let left = available - estimateTextTokens(lines.join("\n"));
  const ids: string[] = [];
  const label = formatIndex([""]);
  let idCost = estimateTextTokens("\n" + label);
  for (let i = evidenceIndex.length - 1; i >= 0; i--) {
    idCost += estimateTextTokens(evidenceIndex[i] + ", ");
    if (idCost > left) break;
    ids.push(evidenceIndex[i]);
  }
  if (ids.length) {
    const index = formatIndex(ids.reverse());
    left -= estimateTextTokens("\n" + index);
    lines.push(index);
  }
  const kept: string[] = [];
  for (let i = observations.length - 1; i >= 0; i--) {
    const item = fitObservation(observations[i], left - 1);
    if (!item) break;
    kept.push(item.content);
    left -= item.cost + 1;
    if (item.shortened) break;
  }
  const claim = report && fitObservation(report, left - 1);
  if (claim) lines.push(claim.content);
  const result = packet([...lines, ...kept.reverse()].join("\n"));
  result.shortened = true;
  return result;
}

/** The host compacts its own session. For private role messages use Pi's public cut point,
 * snapping to a whole exchange so corrections, tools and receipts cannot be separated. */
function recentBoundary(groups: Exchange[], keepRecentTokens: number) {
  const entries: SessionEntry[] = [];
  const owners: number[] = [];
  for (const [i, group] of groups.entries()) {
    for (const message of group.messages) {
      const n = entries.length;
      entries.push({ type: "message", id: String(n), parentId: n ? String(n - 1) : null, timestamp: "", message });
      owners.push(i);
    }
  }
  const cut = findCutPoint(entries, 0, entries.length, keepRecentTokens);
  return owners[cut.firstKeptEntryIndex] ?? 0;
}

function recordOmission(state: StageContextState, group: Exchange) {
  state.droppedGroups++;
  state.droppedEvidence.push(...group.recheck);
  if (state.droppedEvidence.length > 8) state.droppedEvidence.splice(0, state.droppedEvidence.length - 8);
}

function compactRole(
  state: StageContextState, available: number, keepRecentTokens: number, reason: ReductionReason,
  packetFor: (space: number) => Exchange,
  onHistoryCut?: RoleContextOptions["onHistoryCut"],
) {
  if (state.omissions) {
    state.groups = state.groups.filter(group => group !== state.omissions);
    state.omissions = undefined;
    invalidateUsage(state, 0);
  }
  const groups = state.groups;
  const current = state.current!;
  const packet = state.packet!;
  const latest = groups.at(-1);
  const fresh = latest && latest !== current && latest !== packet ? latest : undefined;
  // Keep the most recent tool response intact where possible, before adding optional observations.
  const minimum = packetFor(0);
  let space = available - current.cost;
  let last = fresh && fitExchange(fresh, space - minimum.cost);
  if (last && last.messages.some(message => message.role === "toolResult" &&
    message.content.some(block => block.type === "image" && block.data.length > DEFAULT_MAX_BYTES))) {
    // Under pressure, release large image payloads before evicting more text. Pi prices each image equally.
    last = groupFor(last.messages.map(omitToolImages));
  }
  const replacement = packetFor(space - (last?.cost ?? 0));
  space -= replacement.cost;
  if (last && last.cost > space && last.messages[0].role === "assistant" && last.recheck.length) {
    // Large write arguments can exceed the next request on their own. The host receipt is sufficient.
    last = groupFor([{ role: "user", timestamp: last.messages[0].timestamp,
      content: "Recorded tool outcomes (arguments omitted). Do not repeat actions:\n" + last.recheck.join("\n") }]);
  }
  space -= last?.cost ?? 0;
  const boundary = keepRecentTokens < available ? recentBoundary(groups, keepRecentTokens) : 0;
  const kept: Exchange[] = [];
  const historical: Exchange[] = [];
  const turnStart = groups.indexOf(current);
  let changedAt = groups.length;
  let gap = false;
  const firstOptional = reason === "overflow" || reason === "length" ? groups.findIndex(g => g !== current && g !== packet) : -1;
  for (let i = groups.length - 1; i >= 0; i--) {
    const group = groups[i];
    if (group === current) {
      kept.push(group);
      // The public history before the request is independent of this turn's tool trail.
      gap = false;
    } else if (group === packet) {
      kept.push(replacement);
      if (replacement.messages[0].content !== packet.messages[0].content) changedAt = i + 1;
    } else if (group === fresh && last) {
      kept.push(last);
      if (last !== group) changedAt = i + (last.messages[0] === group.messages[0] ? 1 : 0);
    } else {
      const old = i < boundary || i === firstOptional;
      if (!gap && !old && group.cost <= space) {
        kept.push(group);
        space -= group.cost;
      } else {
        if (onHistoryCut && reason === "threshold" && i < turnStart && group.historical) historical.push(group);
        recordOmission(state, group);
        gap = true;
        changedAt = i;
      }
    }
  }
  state.groups = kept.reverse();
  state.packet = replacement;
  if (changedAt < groups.length || replacement.shortened || last !== fresh) state.reduction = reason;
  // Earlier omissions shift later indices. A changed trailing tool result alone leaves its assistant valid.
  invalidateUsage(state, Math.min(changedAt, state.groups.length));
  if (!state.droppedGroups) return;
  for (let n = state.droppedEvidence.length; n >= 0; n--) {
    const hint = n ? " Re-check if needed: " + state.droppedEvidence.slice(-n).join(" | ") : "";
    const summary = groupFor([{ role: "user", timestamp: current.messages[0].timestamp,
      content: `[${state.droppedGroups} earlier exchanges omitted.${hint}]` }]);
    if (summary.cost > space) continue;
    const at = state.groups.indexOf(replacement) + (replacement === state.groups.at(-1) ? 0 : 1);
    space -= summary.cost;
    state.omissions = summary;
    state.groups.splice(at, 0, summary);
    invalidateUsage(state, at + 1);
    break;
  }
  if (onHistoryCut && historical.length && space > estimateTextTokens(summaryHeader)) {
    const messages = historical.reverse().flatMap(group => group.messages.map(message => message.role === "assistant"
      ? { ...message, content: message.content.filter(block => block.type === "toolCall") } : message));
    if (messages.some(message => message.role === "assistant")) onHistoryCut({ messages, space });
  }
}

const summaryHeader = "[Earlier planner decisions summarized by Pi. Re-check current state and evidence.]\n";

export function insertPlannerSummary(state: StageContextState, summary: string, space: number) {
  const entry = fitObservation(summaryHeader + summary, space);
  if (!entry) return;
  const group = groupFor([{ role: "user", content: entry.content, timestamp: Date.now() }]);
  group.historical = true;
  state.groups.unshift(group);
  invalidateUsage(state, 0);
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
  options: RoleContextOptions = {},
) {
  const current = history.at(-1);
  if (current?.role !== "user") throw new Error(t().context.missingRequest);
  const before = state.groups.at(-1)?.folded ? state.groups.slice(0, -1) : undefined;
  const settings = options.compaction ?? DEFAULT_COMPACTION_SETTINGS;
  const system = createInitialSystemMessage(systemPrompt, tools);
  const systemCost = system ? size(system) : 0;
  const key = JSON.stringify([model.provider, model.id, model.api, window, systemPrompt, tools, handoff, workerReport]);
  // Construct the full handoff once. A later capacity cut may still be able to reuse it.
  const packetFor = (space: number) => {
    const existing = state.packet;
    if (existing && !workerReport && !observations.length && !evidenceIndex.length &&
        existing.messages[0].content === handoff) return existing;
    if (existing && state.key === key && !existing.shortened && existing.cost <= space) return existing;
    return handoffPacket(handoff, observations, evidenceIndex, workerReport, current.timestamp, space);
  };
  if (!state.current) initialize(state, history, model.input.includes("image"));
  if (!state.packet || state.key !== key) {
    if (options.review && state.planPacket === undefined) {
      state.planPacket = state.packet ?? null;
      state.packet = undefined;
    }
    const previous = state.packet && state.groups.indexOf(state.packet);
    if (previous !== undefined && previous >= 0) state.groups.splice(previous, 1);
    const next = packetFor(Infinity);
    const slot = options.review ? state.groups.length : previous ?? state.groups.indexOf(state.current!) + 1;
    state.groups.splice(slot, 0, next);
    state.packet = next;
    state.key = key;
    invalidateUsage(state, 0);
  }

  // Pi's configured reserve can be larger than a small local model's entire context.
  // For those models only pack on actual capacity pressure, using their declared output ceiling.
  const effectiveModel = window === model.contextWindow ? model : { ...model, contextWindow: window };
  const nativeRoom = clampMaxTokensToContext(effectiveModel, normalizeContext({ messages: [] }), window);
  const tiny = nativeRoom <= 1;
  const capacity = tiny ? window : nativeRoom;
  const compactAt = settings.enabled && settings.reserveTokens < window ? window - settings.reserveTokens : undefined;
  // Pi exposes an answer floor for shared thinking/output budgets. Use that floor
  // for pressure detection only. The actual request is capped by the provider SDK.
  const answerRoom = tiny ? model.maxTokens : Math.min(MIN_ANSWER_TOKENS, model.maxTokens);
  const available = capacity > answerRoom ? capacity - answerRoom : capacity - 1;
  const inputLimit = Math.min(compactAt ?? available, available);
  const tooLarge = (used: number) => new Error(t().context.windowTooSmall({
    model: modelName(model), window, modelWindow: model.contextWindow, used, inputLimit, reserve: window - inputLimit,
  }));
  const existing = trails.get(state);
  let trail = existing ?? buildTrail(state);
  // Without a usage anchor, Pi sums estimateMessageTokens over the normalized transcript.
  // Cache that exact sum on append. With an anchor, leave selection and timestamps to Pi.
  const estimate = () => trail.hasUsage
    ? estimateContextTokens(normalizeContext({ systemPrompt, tools, messages: trail.messages })).tokens
    : systemCost + trail.cost;
  let estimatedInput = estimate();
  const threshold = compactAt !== undefined && shouldCompact(estimatedInput, window, settings);
  const pressure = estimatedInput > available;
  if (threshold || pressure || options.recover) {
    const reason = options.recover ?? (threshold ? "threshold" : "capacity");
    let target = inputLimit;
    if (options.recover) {
      // With a confirmed mismatch the provider counted more than the SDK. Make room for
      // the continuation and omit older optional data even when the local estimate fits.
      const latest = state.groups.at(-1);
      const required = systemCost + state.current!.cost + packetFor(0).cost + (latest?.cost ?? 0);
      const beforeHint = systemCost + trail.cost - (latest?.cost ?? 0);
      target = Math.min(target, Math.max(required, Math.min(beforeHint - 1, settings.keepRecentTokens)));
    }
    if (tiny) {
      const last = state.groups.at(-1);
      if (last && last !== state.current && last !== state.packet) {
        const needed = systemCost + state.current!.cost + packetFor(0).cost + last.cost;
        if (needed < window) target = Math.max(target, needed);
      }
    }
    compactRole(state, target - systemCost, settings.keepRecentTokens, reason, packetFor, options.onHistoryCut);
    trail = buildTrail(state);
    estimatedInput = estimate();
    if (tiny && systemCost + trail.cost > target) throw tooLarge(estimatedInput);
  }
  if (before && restoreFoldedReads(state, before, trail.intact)) {
    return prepareRoleRequest(model, systemPrompt, tools, history, handoff, observations, state, window,
      evidenceIndex, workerReport, { ...options, recover: undefined });
  }
  const context: Context = { systemPrompt, tools, messages: trail.messages.slice() };
  // The SDK estimates again on the actual normalized transcript. Its safety margin can
  // vary with the input size even when the declared maximum fits the nominal window.
  const maxTokens = tiny ? Math.min(model.maxTokens, window - estimatedInput)
    : model.maxTokens <= answerRoom && estimatedInput <= available ? model.maxTokens
    : clampMaxTokensToContext(effectiveModel, normalizeContext(context), model.maxTokens);
  if (maxTokens <= 1) throw tooLarge(estimatedInput);
  return {
    context, maxTokens, estimatedInput,
    contextReduced: !!state.reduction || trail.shortened,
    reduction: state.reduction ?? (trail.shortened ? "output" as const : undefined),
    intactEvidenceIds: new Set(trail.intact),
    evidenceRepacked: !existing || existing !== trail,
  };
}
