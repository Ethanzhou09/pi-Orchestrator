import assert from "node:assert/strict";
import { test } from "node:test";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { streamPublicReply } from "../src/delivery.ts";
import { localProvider } from "../src/provider.ts";
import { deliveryEntry, readDelivery, replayResult, startEntry } from "../src/session-recovery.ts";
import { emptyUsage } from "../src/workflow-state.ts";

const approved = "✅ 两条命令通过。\nexit_code=0\n未修改文件。";
const id = "r1";
const model = { id: "p", provider: "fixture", api: "fixture", input: ["text"], contextWindow: 32000, maxTokens: 8192 };
const planner = {model: "fixture/p", calls: 1, usage: emptyUsage()};
const executor = {model: "fixture/e", calls: 1, usage: emptyUsage()};
const tool = {
  role: "toolResult", toolName: "orchestrate_run", toolCallId: id, content: [fauxText(approved)],
  details: {status: "accepted", stage: "review", delivery: "pending", totals: {planner, executor}},
};
const call = {role: "assistant", provider: "orchestrator", content: [
  {type: "toolCall", id, name: tool.toolName, arguments: {runId: id}},
]};

function fixture(source, {signal = new AbortController().signal, expected = approved} = {}) {
  const requests = [];
  const deliveries = [];
  const generate = async emit => {
    const result = await streamPublicReply({
      runId: id, cwd: process.cwd(), model, thinking: "off", signal,
      registry: {streamSimple(_model, context) { requests.push(context); return source; }},
      snapshot: {system: "Retain this policy.", history: [{role: "user", content: "OLDER_TURN".repeat(500), timestamp: 1}]},
      handoff: {reads: []}, status: "accepted", fallback: expected,
    }, emit);
    deliveries.push(result.record);
    return result;
  };
  const replies = new Map([[id, {status: "accepted", fallback: expected, generate}]]);
  const adapter = localProvider(new Map(), model, replies);
  const receipt = {...tool, content: [fauxText(expected)]};
  const events = adapter.streamSimple({...model, provider: "orchestrator"}, {messages: [call, receipt]}, {signal});
  return {events, requests, deliveries};
}

function delta(source, prefix, text) {
  source.push({type: "text_delta", contentIndex: 0, delta: text,
    partial: fauxAssistantMessage(prefix + text, {stopReason: "pending"})});
}
function done(source, text) {
  source.push({type: "done", reason: "stop", message: fauxAssistantMessage(text)});
  source.end();
}

for (const [label, chunks] of [
  ["changed count", ["3 tests passed. Changed README.md."]],
  ["changed exit status", ["✅ 两条命令通过。\nexit_code=", "1\n未修改文件。"]],
  ["missing limitation", ["✅ ", "两条命令通过。"]],
  ["extra file", [approved, "Changed README.md"]],
  ["changed middle", ["✅ ", "两条命令通过。\nexit_code=0\n修改文件。"]],
  ["result only", []],
]) {
  test("accepted reply guards every public event and replay against " + label, async () => {
    const source = createAssistantMessageEventStream();
    let raw = "";
    for (const chunk of chunks) {
      delta(source, raw, chunk);
      raw += chunk;
    }
    done(source, raw);
    const {events, requests, deliveries} = fixture(chunks.length ? source : {result: async () => fauxAssistantMessage("Unapproved")});
    let seen = "";
    for await (const event of events) {
      if (event.type !== "text_delta") continue;
      seen += event.delta;
      assert.ok(approved.startsWith(seen), seen);
      assert.equal(event.partial.content[0].text, seen);
    }
    assert.equal(seen, approved);
    const reply = await events.result();
    assert.equal(reply.stopReason, "stop");
    assert.deepEqual(reply.content, tool.content);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].tools.length, 0);
    assert.doesNotMatch(JSON.stringify(requests[0]), /OLDER_TURN/);
    assert.match(requests[0].systemPrompt, /Retain this policy/);
    assert.equal(deliveries.length, 1);
    const [record] = deliveries;
    assert.equal(record.status, "fallback");
    assert.equal(record.planner.calls, 1);
    const entry = {type: "custom", customType: deliveryEntry, data: record};
    assert.equal(readDelivery(entry), record);
    assert.doesNotMatch(JSON.stringify(record), /README|Unapproved|exit_code/);
    const replay = replayResult([
      {type: "custom", customType: startEntry, data: {runId: id, userEntryId: "user"}},
      {type: "message", message: tool}, entry,
      {type: "message", message: {...reply, content: [fauxText("tampered")]}},
    ], "user");
    assert.deepEqual(replay.content, tool.content);
    assert.equal(replay.details.totals.planner.calls, 2);
  });
}

test("approved deltas arrive before the next source token and keep their native boundaries", {timeout: 4000}, async () => {
  const chunks = ["✅ ", "两条", "命令通过。\nexit_code=0\n未修改文件。"];
  const source = createAssistantMessageEventStream();
  const {events, deliveries} = fixture(source);
  delta(source, "", chunks[0]);
  const received = [];
  for await (const event of events) {
    if (event.type !== "text_delta") continue;
    received.push(event.delta);
    if (received.length < chunks.length) delta(source, received.join(""), chunks[received.length]);
    else done(source, approved);
  }
  assert.deepEqual(received, chunks);
  assert.equal(deliveries[0].status, "streamed");
  assert.equal(deliveries[0].metric.textDeltas, 3);
});

test("only approved prefixes cross Pi at every UTF-16 edit position and four native chunk sizes", async () => {
  const expected = "✅ 变更概览\r\n🚀 tests=2, exit=0\n保留 e\u0301 及原始制表符\t和末行。";
  for (let at = 0; at <= expected.length; at++) {
    const before = expected.slice(0, at), after = expected.slice(at + 1);
    for (const text of [expected, before + "#" + after, before + after, before + "BAD" + expected.slice(at)]) {
      for (const size of [1, 2, 7, 37]) {
        const source = createAssistantMessageEventStream();
        for (let i = 0; i < text.length; i += size) delta(source, text.slice(0, i), text.slice(i, i + size));
        done(source, text);
        const {events, deliveries} = fixture(source, {expected});
        let seen = "";
        for await (const event of events) {
          if (event.type !== "text_delta") continue;
          seen += event.delta;
          assert.ok(expected.startsWith(seen), JSON.stringify({at, size, seen}));
        }
        assert.equal(seen, expected);
        assert.deepEqual((await events.result()).content, [fauxText(expected)]);
        assert.equal(deliveries[0].status, text === expected ? "streamed" : "fallback");
        assert.ok(readDelivery({type: "custom", customType: deliveryEntry, data: deliveries[0]}));
      }
    }
  }
});

test("after a matching prefix even a rejected suffix cannot mask a malformed stream or an abort", async () => {
  for (const cancel of [false, true]) {
    const source = createAssistantMessageEventStream();
    const controller = new AbortController();
    const {events} = fixture(source, {signal: controller.signal});
    delta(source, "", "✅ ");
    let received = "";
    for await (const event of events) {
      if (event.type !== "text_delta") continue;
      received += event.delta;
      if (cancel) controller.abort();
      else {
        delta(source, "✅ ", "wrong");
        done(source, "different final body");
      }
    }
    const result = await events.result();
    assert.equal(received, "✅ ");
    assert.equal(result.stopReason, cancel ? "aborted" : "error");
    assert.deepEqual(result.content, []);
  }
});
