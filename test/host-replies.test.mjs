import assert from "node:assert/strict";
import { test } from "node:test";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { HostReplies } from "../src/host-replies.ts";
import { t } from "../src/i18n.ts";
import { localProvider } from "../src/provider.ts";
import { deliveryEntry } from "../src/session-recovery.ts";
import { emptyUsage } from "../src/usage.ts";

const planner = { id: "p", provider: "fixture", api: "fixture", input: ["text"], contextWindow: 32000, maxTokens: 4096 };
const approved = "Both passed.";
const runId = "r";
const messages = [
  { role: "assistant", provider: "orchestrator", content: [
    { type: "toolCall", name: "orchestrate_run", id: runId, arguments: {runId} },
  ] },
  { role: "toolResult", toolName: "orchestrate_run", toolCallId: runId, content: [fauxText(approved)] },
];

function fixture({separate = true, ownsRun = () => true, mode = "rpc"} = {}) {
  const entries = [], bills = [], remembered = [], invalidations = [], statuses = [];
  const source = createAssistantMessageEventStream();
  const started = Promise.withResolvers();
  const pi = { appendEntry: (type, data) => entries.push({type, data}) };
  if (separate) pi.appendUsage = function (item) {
    assert.equal(this, pi);
    bills.push(item);
  };
  const replies = new HostReplies(pi, {invalidate: reason => invalidations.push(reason)}, () => statuses.push("idle"));
  const ctx = {
    mode, cwd: process.cwd(), ui: {
      setStatus: (_key, state) => { assert.equal(mode, "rpc"); statuses.push(state); },
      setWorkingMessage: state => { assert.equal(mode, "tui"); statuses.push(state); },
    },
    modelRegistry: {streamSimple() { started.resolve(); return source; }},
  };
  replies.enqueue(ctx, {
    runId, model: planner, thinking: "off", status: "accepted", fallback: approved, ownsRun, deadlineSeconds: 0,
    snapshot: {system: "fixture", history: []}, signal: new AbortController().signal,
    handoff: {reads: [], remember: text => remembered.push(text)},
  });
  const provider = localProvider(new Map(), planner, replies.pending);
  const start = () => provider.streamSimple({...planner, provider: "orchestrator"}, {messages});
  return {entries, bills, remembered, statuses, replies, start, invalidations, source, started: started.promise};
}

test("Pi receives both native deltas while only RPC reports a character counter", async () => {
  const m = t();
  for (const mode of ["tui", "rpc"]) {
    const f = fixture({mode});
    const chunks = ["Both ", "passed."];
    let body = "";
    for (const delta of chunks) {
      body += delta;
      f.source.push({type: "text_delta", contentIndex: 0, delta, partial: fauxAssistantMessage(body)});
    }
    f.source.push({type: "done", message: fauxAssistantMessage(body), reason: "stop"});
    f.source.end();
    const delivered = [];
    for await (const event of f.start()) if (event.type === "text_delta") delivered.push(event.delta);
    assert.deepEqual(delivered, chunks);
    const writing = f.statuses.filter(status => status?.startsWith(m.ext.writing));
    if (mode === "tui") assert.deepEqual(writing, [m.ext.writing]);
    else assert.ok(writing[0]?.includes(m.workflow.streamed(chunks[0].length)));
    assert.equal(f.entries[0].data.metric.textDeltas, chunks.length);
  }
});

for (const separate of [true, false]) {
  test("Pi charges exactly once using " + (separate ? "host usage" : "assistant usage"), async () => {
    const f = fixture({separate});
    const usage = {...emptyUsage(), input: 12, output: 5, totalTokens: 17};
    f.source.push({type: "done", message: {...fauxAssistantMessage(approved), usage}, reason: "stop"});
    f.source.end();
    const message = await f.start().result();
    assert.equal(message.stopReason, "stop", message.errorMessage);
    assert.equal(f.entries[0].type, deliveryEntry);
    assert.equal(f.entries[0].data.planner.usage.totalTokens, 17);
    assert.equal(message.usage.totalTokens, separate ? 0 : 17);
    assert.equal(f.bills.length, Number(separate));
    if (separate) assert.equal(f.bills[0].usage.totalTokens, 17);
    assert.equal(f.replies.pending.size, 0);
    assert.equal(f.statuses.at(-1), "idle");
    assert.deepEqual((await f.start().result()).content, messages[1].content);
    assert.equal(f.entries.length, 1);
    assert.deepEqual(f.remembered, [approved]);
  });
}

test("an abandoned handoff invalidates the planner once and starts no provider request", () => {
  const f = fixture();
  f.replies.discardUndelivered();
  f.replies.discardUndelivered();
  assert.equal(f.replies.pending.size, 0);
  assert.deepEqual(f.invalidations, ["interrupted"]);
  assert.deepEqual([f.entries, f.bills, f.remembered, f.statuses], [[], [], [], []]);
});

test("steering between the tool receipt and the provider turn cannot deliver the queued answer", async () => {
  const f = fixture();
  f.source.push({type: "done", message: fauxAssistantMessage(approved), reason: "stop"});
  f.source.end();
  f.replies.abort();
  const message = await f.start().result();
  assert.equal(message.stopReason, "error");
  assert.deepEqual(message.content, []);
  assert.deepEqual([f.bills, f.remembered], [[], []]);
  assert.equal(f.entries[0].data.status, "interrupted");
  assert.equal(f.entries[0].data.planner.calls, 0);
});

for (const reason of ["branch change", "shutdown", "steering"]) {
  test(reason + " stops a stalled reply without committing the draft", {timeout: 4000}, async () => {
    let owns = true;
    const f = fixture({ownsRun: () => owns});
    const result = f.start().result();
    await f.started;
    assert.ok(f.replies.status);
    if (reason === "branch change") owns = false;
    if (reason === "shutdown") f.replies.shutdown();
    else f.replies.abort();
    const message = await result;
    assert.equal(message.stopReason, "error");
    assert.equal(f.replies.status, undefined);
    assert.deepEqual(f.remembered, []);
    if (reason === "steering") {
      assert.equal(f.entries[0].data.status, "interrupted");
      assert.deepEqual(f.invalidations, ["interrupted"]);
    } else {
      assert.deepEqual([f.entries, f.bills], [[], []]);
    }
  });
}
