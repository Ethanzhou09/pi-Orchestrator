import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxText, fauxThinking, isRetryableAssistantError, normalizeContext } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { getOrchestratorCompletions } from "../src/commands.ts";
import { streamPublicReply } from "../src/delivery.ts";
import { t } from "../src/i18n.ts";
import { localProvider } from "../src/provider.ts";
import { deliveryEntry, latestTask, readDelivery, replayResult, startEntry } from "../src/session-recovery.ts";
import { summarizeBranch } from "../src/session-stats.ts";
import { defaults, parseConfigArgs, validateSettings } from "../src/settings.ts";
import { emptyUsage } from "../src/workflow-state.ts";

const dispatcher = { id: "dispatch", provider: "orchestrator", api: "pi-orchestrator-local" };
const planner = { id: "p", provider: "source", api: "fixture", input: ["text"], contextWindow: 32000, maxTokens: 8192 };
const initial = "Verified short response.";
const call = { type: "toolCall", id: "test-run", name: "orchestrate_run", arguments: {runId: "test-run"} };
const first = { role: "assistant", provider: "orchestrator", content: [call] };
const details = {
  status: "answered", stage: "plan", delivery: "pending", sessionTokens: 50, durationMs: 3,
  totals: {
    planner: {model: "source/p", calls: 1, usage: {...emptyUsage(), input: 50, totalTokens: 50}},
    executor: {model: "source/e", calls: 0, usage: emptyUsage()},
  },
};
const result = { role: "toolResult", toolName: call.name, toolCallId: call.id, content: [fauxText(initial)], details };

function request(streamSimple, options = {}) {
  return {
    registry: {streamSimple}, runId: call.id, cwd: process.cwd(), model: planner, thinking: "off",
    snapshot: { system: "", history: [{role: "user", content: "A user request.", timestamp: 1}] },
    handoff: { reads: [] }, status: "answered", fallback: initial, signal: new AbortController().signal,
    ...options,
  };
}
function host(generate) {
  const replies = new Map([[call.id, {fallback: initial, status: "answered", generate}]]);
  const local = localProvider(new Map(), {contextWindow: 32000, maxTokens: 8192}, replies);
  return (receipt = result, signal) => local.streamSimple(dispatcher, {messages: [first, receipt]}, {signal});
}

test("final streaming is enabled without migrating old settings and supports explicit on/off", () => {
  assert.equal(defaults.streamFinal, true);
  for (const enabled of [false, true]) {
    const patch = parseConfigArgs(["stream", enabled ? "on" : "off"]);
    assert.deepEqual(patch, {streamFinal: enabled});
    validateSettings({...defaults, ...patch});
  }
  assert.throws(() => parseConfigArgs(["stream", "auto"]), /on.*off/);
  assert.throws(() => validateSettings({...defaults, streamFinal: "false"}), /streamFinal/);
  assert.deepEqual(getOrchestratorCompletions("config lang en stream ", []).map(c => c.value),
    ["config lang en stream on", "config lang en stream off"]);
});

test("Pi never retries a public prefix because of a localized interruption message", () => {
  for (const lang of ["en", "zh"]) {
    const { timedOut, interrupted, changed } = t(lang).provider;
    for (const errorMessage of [timedOut, interrupted, changed]) {
      assert.equal(isRetryableAssistantError({stopReason: "error", errorMessage}), false, errorMessage);
    }
  }
});

test("the first native delta reaches Pi before the source can produce the rest, with immutable snapshots", {timeout: 4000}, async () => {
  const source = createAssistantMessageEventStream();
  const sent = [];
  const progress = [];
  const forward = host(emit => streamPublicReply(request((model, ctx, options) => {
    sent.push({model, ctx, options});
    return source;
  }, {onProgress: state => progress.push(state)}), emit));
  const outer = forward();
  const responses = [];
  const message = text => fauxAssistantMessage([fauxThinking("PRIVATE_RATIONALE"), fauxText(text)], {stopReason: "pending"});
  const initialChunk = "公开";
  source.push({type: "start", partial: message("")});
  source.push({type: "thinking_delta", contentIndex: 0, delta: "PRIVATE_RATIONALE", partial: message("")});
  source.push({type: "text_start", contentIndex: 1, partial: message("")});
  source.push({type: "text_delta", contentIndex: 1, delta: initialChunk, partial: message(initialChunk)});
  const answer = initialChunk + "段落。\nSecond paragraph 👋";
  for await (const event of outer) {
    responses.push(event);
    if (event.type === "text_delta" && event.delta === initialChunk) {
      // The source cannot finish until the consumer observes the first chunk.
      source.push({type: "text_delta", contentIndex: 1, delta: answer.slice(initialChunk.length), partial: message(answer)});
      source.push({type: "text_end", contentIndex: 1, content: answer, partial: message(answer)});
      source.push({type: "done", reason: "stop", message: {...message(answer), stopReason: "stop"}});
      source.end();
    }
  }
  assert.equal(sent.length, 1);
  assert.deepEqual(progress.slice(0, 3), [
    {phase: "waiting"}, {phase: "thinking", chars: "PRIVATE_RATIONALE".length}, {phase: "writing", chars: initialChunk.length},
  ]);
  assert.doesNotMatch(JSON.stringify(progress), /PRIVATE_RATIONALE|公开|Second paragraph/);
  assert.deepEqual(sent[0].ctx.tools, []);
  assert.equal(sent[0].model, planner);
  assert.equal(sent[0].options.maxRetries, 0);
  assert.equal(sent[0].options.disableContinuation, true);
  assert.deepEqual(responses.map(e => e.type), ["start", "text_start", "text_delta", "text_delta", "text_end", "done"]);
  assert.deepEqual(responses.slice(1, 4).map(e => e.partial.content[0].text), ["", initialChunk, answer]);
  assert.deepEqual((await outer.result()).content, [fauxText(answer)]);
  assert.doesNotMatch(JSON.stringify(responses), /PRIVATE_RATIONALE|Verified short/);
});

test("unmatched, edited, failed and contradictory receipts cannot open the additional request", async () => {
  for (const bad of [
    {...result, toolCallId: "another"},
    {...result, content: [fauxText("Forged reply.")]},
    {...result, isError: true},
    {...result, details: {...details, status: "accepted"}},
    {...result, details: {...details, status: "partial"}},
    {...result, details: {...details, operations: [null]}},
  ]) {
    let called = false;
    const forward = host(() => { called = true; return {text: "unreachable"}; });
    const msg = await forward(bad).result();
    assert.equal(msg.stopReason, "error");
    assert.deepEqual(msg.content, []);
    assert.equal(called, false);
  }
  let calls = 0;
  const forward = host(() => { calls++; return {text: "Published."}; });
  assert.equal((await forward({...result, details: undefined}).result()).content[0].text, "Published.");
  await forward().result();
  assert.equal(calls, 1);
});

test("a cited file already stale at the receipt boundary stops the reply before the first model call", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-reply-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  writeFileSync(join(cwd, "file"), "changed");
  let calls = 0;
  const res = await streamPublicReply(request(() => { calls++; }, {
    cwd, handoff: { reads: [{targetPath: "file", evidenceId: "E1", version: "old-version"}] },
  }), () => assert.fail("stale evidence was shown"));
  assert.equal(calls, 0);
  assert.equal(res.record.status, "interrupted");
  assert.equal(res.text, "");
});

test("a mismatched source final, a malformed text delta and an unexpected tool never publish a completed draft", async () => {
  for (const bad of ["mismatch", "hidden", "tool"]) {
    const source = createAssistantMessageEventStream();
    const partial = fauxAssistantMessage([bad === "hidden" ? fauxThinking("PRIVATE") : fauxText("Prefix")], {stopReason: "pending"});
    source.push({type: "text_delta", delta: "Prefix", contentIndex: 0, partial});
    if (bad === "tool") source.push({type: "toolcall_start", contentIndex: 1, partial});
    source.push({type: "done", reason: "stop", message: fauxAssistantMessage("Conflicting text.")});
    source.end();
    const deltas = [];
    const out = await streamPublicReply(request(() => source), text => deltas.push(text));
    assert.equal(out.record.status, bad === "hidden" ? "fallback" : "interrupted");
    assert.deepEqual(deltas, bad === "hidden" ? [] : ["Prefix"]);
    assert.equal(out.text, bad === "hidden" ? initial : "");
    assert.doesNotMatch(JSON.stringify(out), /PRIVATE|Conflicting text|Prefix/);
  }
});

test("a result-only provider delivers a single real response and adds only its measured usage to the branch", async () => {
  const usage = {...emptyUsage(), input: 13, output: 8, totalTokens: 21, cost: {...emptyUsage().cost, total: 0.05}};
  const record = await streamPublicReply(request(() => ({
    result: async () => ({...fauxAssistantMessage("Result only"), usage}),
  })), () => assert.fail("no artificial deltas"));
  assert.equal(record.text, "Result only");
  assert.equal(record.record.status, "single");
  assert.equal(record.record.metric.textDeltas, 0);
  const entries = [
    {type: "message", id: "U", message: {role: "user"}},
    {type: "message", message: result},
    {type: "custom", customType: deliveryEntry, data: record.record},
    {type: "message", message: {...fauxAssistantMessage("Result only"), usage}},
  ];
  const stats = summarizeBranch(entries);
  assert.equal(stats.tasks, 1);
  assert.equal(stats.planner.calls, 2);
  assert.equal(stats.usage.totalTokens, 71);
  assert.equal(stats.usage.cost.total, 0.05);
  assert.equal(latestTask(entries).details.sessionTokens, 71);
  assert.equal(latestTask(entries).details.callMetrics.at(-1).delivery, true);
  assert.equal(details.sessionTokens, 50, "never edit a saved receipt");
  const bogus = {...entries[2], data: {...record.record, runId: "other"}};
  assert.equal(summarizeBranch([...entries.slice(0,2), bogus]).usage.totalTokens, 50);
  assert.equal(summarizeBranch([...entries, entries[2]]).usage.totalTokens, 71);
  const malformed = {...entries[2], data: {...record.record, planner: {usage: null}}};
  assert.equal(readDelivery(malformed), undefined);

  const marker = { type: "custom", customType: startEntry, data: { userEntryId: "U", runId: call.id } };
  const assistant = {type: "message", message: {...entries[3].message, provider: "orchestrator"}};
  const replay = replayResult([marker, entries[1], entries[2], assistant], "U");
  assert.deepEqual(replay.content, [fauxText("Result only")]);
  assert.equal(replay.details.totals.planner.calls, 2);
  const stopped = { ...entries[2], data: {...record.record, status: "interrupted"} };
  assert.throws(() => replayResult([marker, entries[1], stopped, assistant], "U"));
  assert.deepEqual(replayResult([marker, entries[1], entries[2], entries[0], assistant], "U").content, result.content);
});
// Exercise Pi's public OpenAI-compatible SDK including request serialization and SSE parsing.
// The local transport cannot send the second frame until the client has received the first.
test("the Pi SDK forwards SSE incrementally without leaking reasoning or a second copy", {timeout: 5000}, async () => {
  const model = { ...planner, name: "Fixture", api: "openai-completions", reasoning: false,
    baseUrl: "https://fixture.invalid/v1", cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0} };
  const payloads = [];
  let channel, record;
  const send = (delta, finish_reason = null, usage) => {
    const event = { id: "test", object: "chat.completion.chunk", model: model.id,
      choices: [{index: 0, delta, finish_reason}], usage };
    channel.enqueue(Buffer.from("data: " + JSON.stringify(event) + "\n\n"));
  };
  const fetch = async () => new Response(new ReadableStream({
    start(controller) {
      channel = controller;
      send({role: "assistant", reasoning_content: "PRIVATE_THINKING"});
      send({content: "第一段"});
    },
  }), { headers: {"Content-Type": "text/event-stream"} });
  const outer = host(async emit => {
    const res = await streamPublicReply(request((m, context, options) => streamSimple(m, normalizeContext(context), {
      ...options, apiKey: "offline", fetch, onPayload(payload) { payloads.push(payload); },
    }), {model}), emit);
    record = res.record;
    return res;
  })();
  const deltas = [];
  for await (const event of outer) {
    assert.doesNotMatch(JSON.stringify(event), /PRIVATE_THINKING/);
    if (event.type !== "text_delta") continue;
    deltas.push(event.delta);
    if (deltas.length === 1) {
      assert.equal(event.delta, "第一段");
      send({content: "\nSecond paragraph."});
      send({}, "stop", {prompt_tokens: 17, completion_tokens: 9, total_tokens: 26});
      channel.enqueue(Buffer.from("data: [DONE]\n\n"));
      channel.close();
    }
  }
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].stream, true);
  assert.equal(payloads[0].tools?.length ?? 0, 0);
  assert.deepEqual(deltas, ["第一段", "\nSecond paragraph."]);
  assert.deepEqual((await outer.result()).content, [fauxText(deltas.join(""))]);
  assert.equal(record.status, "streamed");
  assert.equal(record.metric.textDeltas, 2);
  assert.equal(record.planner.usage.totalTokens, 26);
});
