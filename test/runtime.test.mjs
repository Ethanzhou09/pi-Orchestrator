import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { clampMaxTokensToContext, MIN_ANSWER_TOKENS } from "@earendil-works/pi-ai/api/simple-options";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { DEFAULT_COMPACTION_SETTINGS } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { appendStageExchange, createStageContextState, prepareRoleRequest } from "../src/context.ts";
import { liveText, modelUpdates, toolUpdates } from "../src/live-stream.ts";
import { PlannerThread } from "../src/planner-thread.ts";
import { runTask } from "../src/run.ts";
import { restoredPlannerHistory } from "../src/session-recovery.ts";
import { captureTaskSnapshot } from "../src/task-input.ts";
import { parseHostStreamSettings } from "../src/transport.ts";
import { workflowView, workingMessage } from "../src/workflow.ts";
import { t as labels } from "../src/i18n.ts";
import { emptyUsage, SteerAbortError } from "../src/workflow-state.ts";

const model = (id, contextWindow = 32000) => ({
  id, name: id, api: "openai-completions", provider: "fixture", reasoning: false,
  input: ["text"], contextWindow, maxTokens: 10000, baseUrl: "https://fixture.invalid/v1",
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
const user = (content, timestamp = Date.now()) => ({ role: "user", content, timestamp });
const tool = name => ({ name, description: name, parameters: { type: "object" } });
let seq = 0;
const call = (name, args) => ({ type: "toolCall", id: "tool-" + ++seq, name, arguments: args });
const plan = () => call("submit_plan", { kind: "work", steps: ["Update note"], criteria: ["Verify contents"] });
const report = summary => call("submit_work", { summary });
const accepted = (message, id) => call("finish_review", { verdict: "accept", message, checks: [{ criterion: "C1", evidence: [id] }] });
const answer = (answer, evidence = []) => call("answer_directly", { evidence, preview: true, answer });
const read = () => call("read", { path: "note.txt" });
const reply = (m, content, extra) => ({
  role: "assistant", api: m.api, provider: m.provider, model: m.id, timestamp: Date.now(),
  content: Array.isArray(content) ? content : [content], usage: emptyUsage(), stopReason: "toolUse", ...extra,
});
const result = (name, args, text, error = false) => ({
  isError: error, toolCall: call(name, args), durationMs: 1, result: {
    content: [{ type: "text", text }], ...(name === "bash" ? { structuredContent: { exit_code: 0 } } : {}),
  },
});
const usage = (input, output, cacheRead = 0) => ({
  ...emptyUsage(), input, output, cacheRead, totalTokens: input + output + cacheRead,
  cost: { ...emptyUsage().cost, input: 0.125, total: 0.125 },
});

function paired(messages) {
  const pending = new Set();
  for (const msg of messages) {
    if (msg.role === "toolResult") assert.ok(pending.delete(msg.toolCallId), "unpaired result");
    else {
      assert.equal(pending.size, 0, "unpaired call");
      if (msg.role === "assistant") for (const tc of msg.content) if (tc.type === "toolCall") pending.add(tc.id);
    }
  }
  assert.equal(pending.size, 0);
}

async function payloadLimit(m, context, maxTokens) {
  let limit;
  const response = await streamSimple(m, normalizeContext(context), {
    apiKey: "offline", maxRetries: 0, maxTokens,
    fetch: async () => assert.fail("no network allowed"),
    onPayload(payload) {
      limit = payload.max_tokens ?? payload.max_completion_tokens;
      throw new Error("captured before transport");
    },
  }).result();
  assert.ok(limit, response.errorMessage);
  return limit;
}

test("32K/10K: Pi's actual payload drops to one with stale usage and recovers after a real cut", async () => {
  const m = model("executor");
  const state = createStageContextState();
  const history = [user("Inspect project files.", 1)];
  const build = () => prepareRoleRequest({ model: m, systemPrompt: "SYS", tools: [tool("read")], history, handoff: "Plan", state });
  const originals = [];
  let request = build();
  for (const [i, length] of [35000, 35000, 37500].entries()) {
    const tc = call("read", { path: "file" + i });
    const assistant = reply(m, tc, { usage: usage([120, 9990, 19890][i], 40), timestamp: 2 + 2 * i });
    const envelope = { evidenceId: "E" + (i + 1), isError: false, output: "x".repeat(length) };
    const receipt = { role: "toolResult", toolName: "read", toolCallId: tc.id, isError: false,
      content: [{ type: "text", text: JSON.stringify(envelope) }], timestamp: 3 + 2 * i };
    originals.push(assistant);
    appendStageExchange(state, [assistant, receipt]);
    request = build();
    assert.equal(request.estimatedInput, estimateContextTokens(normalizeContext(request.context)).tokens);
    if (!i) {
      assert.equal(request.context.messages.at(-2).usage, assistant.usage);
      assert.equal(request.contextReduced, false);
    }
  }
  assert.ok(request.contextReduced);
  assert.equal(request.reduction, "threshold");
  paired(request.context.messages);
  const stale = structuredClone(request.context);
  stale.messages.at(-2).usage = originals.at(-1).usage;
  assert.equal(await payloadLimit(m, stale, 9120), 1);
  assert.equal(request.maxTokens, m.maxTokens);
  assert.equal(await payloadLimit(m, request.context, request.maxTokens), m.maxTokens);
  assert.equal(request.context.messages.at(-2).usage.totalTokens, 0);
  assert.deepEqual(originals.map(r => r.usage.totalTokens), [160, 10030, 19930]);
  assert.equal(originals.at(-1).usage.cost.total, 0.125);
  assert.deepEqual([...request.intactEvidenceIds], ["E3"]);
});

test("Pi model overrides, native clamp below the output ceiling and foreign history accounting", async () => {
  const m = model("executor");
  const settings = parseHostStreamSettings({
    compaction: { modelOverrides: { "fixture/executor": { reserveTokens: 4000, keepRecentTokens: 9000 } } },
    thinkingBudgets: { high: 9000 },
  });
  assert.deepEqual(settings.compactionFor(model("planner")), DEFAULT_COMPACTION_SETTINGS);
  assert.equal(settings.compactionFor(m).reserveTokens, 4000);
  assert.equal(settings.thinkingBudgets.high, 9000);
  const outer = reply(model("outer"), { type: "text", text: "earlier" }, { stopReason: "stop", usage: usage(31990, 9) });
  const history = [user("earlier"), outer, user("x".repeat(71000))];
  const request = prepareRoleRequest({
    model: m, systemPrompt: "system", tools: [tool("read")], history,
    handoff: "work", state: createStageContextState(), window: m.contextWindow, compaction: settings.compactionFor(m),
  });
  const native = normalizeContext(request.context);
  assert.equal(request.contextReduced, false);
  assert.equal(request.estimatedInput, estimateContextTokens(native).tokens);
  assert.equal(request.maxTokens, clampMaxTokensToContext(m, native, m.maxTokens));
  assert.ok(request.maxTokens > 1 && request.maxTokens < m.maxTokens);
  assert.equal(await payloadLimit(m, request.context, request.maxTokens), request.maxTokens);
  assert.equal(outer.usage.totalTokens, 31999);
  assert.equal(request.context.messages[1].usage.totalTokens, 0);
});

function fixture(t, stream, execute, more = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "orchestrator-runtime-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const models = { planner: model("planner", 192000), executor: model("executor") };
  const updates = [], dispatched = [], requests = [];
  const ctx = {
    mode: "json", cwd, tools: ["read", "write", "bash", "edit", "mcp_build"].map(tool),
    modelRegistry: {
      find: (_, id) => models[id],
      streamSimple(m, context, opts) {
        requests.push({ m, context, opts });
        paired(context.messages);
        const item = stream(m, context, opts);
        return item?.result ? item : { result: async () => item?.role ? item : reply(m, item) };
      },
    },
    async executeTool(name, args, opts) {
      dispatched.push({ name, args });
      return execute?.(name, args, opts, cwd) ?? result(name, args, "done");
    },
    ...more,
  };
  const controller = new AbortController();
  const run = (history = [user("Change and verify.")], options = {}) => runTask(ctx,
    { ...models, deadlineSeconds: 0, maxRepairRounds: 1 }, { system: "PRIVATE_SYSTEM", history },
    controller.signal, () => {}, event => updates.push(event), new Set(), options);
  return { ctx, models, controller, updates, requests, dispatched, run };
}

test("a read batch settles in one snapshot before the next model starts waiting on I/O", async t => {
  const steps = [[read(), call("read", {path: "other.txt"})], answer("Both files.", ["E1", "E2"])];
  let settled;
  const f = fixture(t, () => {
    if (steps.length === 1) settled = f.updates.filter(u => u.operations.length === 2);
    return steps.shift();
  });
  const {details} = await f.run();
  assert.equal(details.status, "answered");
  assert.equal(settled.length, 1);
  assert.equal(settled[0].modelState.phase, "waiting");
  assert.equal(settled[0].operation, undefined);
  assert.deepEqual(settled[0].operations.map(op => op.id), ["E1", "E2"]);
  assert.deepEqual(settled[0].operations, details.operations);
  assert.ok(f.updates.some(u => u.batchProgress?.total === 2));
});

test("length during a large write discards the entire response, preserves evidence and never replays actions", async t => {
  const write = call("write", { path: "note.txt", content: "once" });
  const shell = call("bash", { command: "make test" });
  const unknown = call("bash", { command: "durable job" });
  const text = "PRIVATE_TRUNCATED".repeat(5000);
  const steps = [
    plan(), write, shell, unknown,
    [call("bash", { command: "must-not-run" }), call("write", { path: "big", content: text })],
    [call("write", { content: "once", path: "note.txt" }), call("bash", { command: "make test", timeout: 1 }),
      call("bash", { command: "durable job" })],
    call("edit", { path: "note.txt", oldText: "once", newText: "done" }),
    read(), report("Incremental edit E4 and verification E5."), accepted("Done", "E5"),
  ];
  let count = 0;
  const f = fixture(t, m => {
    const content = steps[count++];
    return reply(m, content, {
      usage: usage(1024, count === 5 ? m.maxTokens : 64, 512),
      ...(count === 5 ? { stopReason: "length" } : {}),
    });
  }, (name, args) => {
    if (args.command === "durable job") throw Error("connection lost after dispatch");
    return result(name, args, "tool observed");
  });
  const res = await f.run(undefined, { previousTokens: 200 });
  assert.equal(res.details.status, "accepted", res.content[0].text);
  assert.deepEqual(f.dispatched.map(d => d.name), ["write", "bash", "bash", "edit", "read"]);
  assert.deepEqual(f.dispatched.map(d => d.args.command).filter(Boolean), ["make test", "durable job"]);
  assert.match(JSON.stringify(f.requests[5].context.messages), /Split large operations/);
  assert.match(JSON.stringify(f.requests[6].context.messages), /Already dispatched as E1.*Already dispatched as E2.*Already dispatched as E3/);
  assert.doesNotMatch(JSON.stringify([res, f.updates, f.requests]), /PRIVATE_TRUNCATED|must-not-run/);
  assert.equal(res.details.callMetrics[4].stopReason, "length");
  assert.equal(res.details.totals.executor.calls, 8);
  assert.equal(res.usage.cacheRead, 10 * 512);
  assert.equal(res.usage.totalTokens, 10 * 1536 + 9 * 64 + 10000);
  assert.equal(res.usage.cost.total, 10 * 0.125);
  assert.equal(res.details.sessionTokens, res.usage.totalTokens + 200);
  assert.equal(res.details.contexts.executor.request.input, 1536);
  assert.equal(res.details.contexts.planner.request.output, 64);
  assert.ok(f.updates.some(u => u.recovery === "length"));
});

test("malformed arguments block even a complete control call and its neighbouring writes", async t => {
  const bad = { ...call("write", { path: "broken" }), argumentsError: "missing content" };
  const brokenReport = { ...report("PRIVATE_REPORT"), argumentsError: "bad report" };
  const steps = [plan(), [call("bash", { command: "never" }), bad], brokenReport, read(), report("checked"), accepted("OK", "E1")];
  const f = fixture(t, () => steps.shift());
  const res = await f.run();
  assert.equal(res.details.status, "accepted", res.content[0].text);
  assert.deepEqual(f.dispatched.map(d => d.name), ["read"]);
  assert.doesNotMatch(JSON.stringify([res, f.updates]), /PRIVATE_REPORT/);
});

for (const [name, info] of [
  ["early length", { stopReason: "length", usage: usage(620, 42) }],
  ["reasoning ceiling", { stopReason: "length", usage: { ...usage(620, 10000), reasoning: 10000 } }],
  ["silent overflow", { stopReason: "stop", usage: usage(32005, 0) }],
  ["length with a full input", { stopReason: "length", usage: usage(31999, 0) }],
  ["explicit overflow", { stopReason: "error", errorMessage: "maximum context length exceeded", usage: usage(0, 0) }],
]) {
  test(name + " recovers before dispatch with a fixed physical window", async t => {
    const steps = [plan(), undefined, read(), report("E1"), accepted("ok", "E1")];
    const f = fixture(t, m => steps.shift() ?? reply(m, call("write", { path: "bad", content: "unusable" }), info));
    const res = await f.run();
    assert.equal(res.details.status, "accepted", res.content[0].text);
    assert.deepEqual(f.dispatched.map(d => d.name), ["read"]);
    assert.equal(res.details.totals.executor.calls, 3);
    const {executor} = res.details.metrics;
    const cut = Number(info.stopReason === "length");
    const overflow = Number(name.includes("overflow") || name.includes("full"));
    assert.deepEqual(executor, {requests: 3, truncated: cut, recovered: cut, overflows: overflow, overflowRecovered: overflow});
    const recovery = f.updates.find(u => u.recovery);
    assert.equal(recovery.recovery, name.includes("overflow") || name.includes("full") ? "overflow" : "length");
    assert.ok(f.updates.filter(u => u.stage === "execute" && u.currentBudget).every(u => u.currentBudget.contextWindow === 32000));
    assert.equal(res.details.callMetrics[1].output, info.usage.output);
    assert.equal(res.details.totals.executor.usage.output, info.usage.output);
  });
}

test("an exhausted length retry terminates and persists no truncated answer", async t => {
  const f = fixture(t, m => m.id === "planner" ? plan() :
    reply(m, report("PRIVATE_TRUNCATED"), { stopReason: "length", usage: usage(12, m.maxTokens) }));
  const res = await f.run();
  assert.equal(res.details.status, "partial");
  assert.equal(res.details.totals.executor.calls, 2);
  assert.equal(res.details.totals.executor.usage.output, 20000);
  assert.equal(res.details.metrics.executor.truncated, 2);
  assert.equal(res.details.metrics.executor.recovered, 0);
  assert.deepEqual(f.dispatched, []);
  assert.doesNotMatch(JSON.stringify([res, f.updates]), /PRIVATE_TRUNCATED/);
});

function liveReply(m, tc, pieces, beforeFinish, outcome) {
  const thinking = { type: "thinking", thinking: "PRIVATE_REASONING" };
  const partial = reply(m, [thinking, { ...tc, arguments: {} }]);
  const complete = reply(m, tc, outcome);
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial };
      yield { type: "thinking_start", partial, contentIndex: 0 };
      yield { type: "thinking_delta", delta: thinking.thinking, partial, contentIndex: 0 };
      yield { type: "thinking_end", content: thinking.thinking, partial, contentIndex: 0 };
      yield { type: "toolcall_start", partial, contentIndex: 1 };
      for (const delta of pieces) {
        yield { type: "toolcall_delta", partial, contentIndex: 1, delta };
        beforeFinish?.(delta);
      }
      if (outcome?.stopReason === "error") {
        yield { type: "error", reason: "error", error: complete };
      } else {
        yield { type: "toolcall_end", partial, contentIndex: 1, toolCall: tc };
        yield { type: "done", reason: complete.stopReason, message: complete };
      }
    },
    result: async () => complete,
  };
}

for (const withRead of [true, false]) {
  test("genuine incremental public JSON previews before result() " + (withRead ? "with a read" : "without tools"), async t => {
    t.mock.timers.enable({ apis: ["Date"], now: 5000 });
    const first = "正在说明";
    const chunks = ['{"evidence":' + (withRead ? '["E1"]' : "[]") + ',"preview":true,"answer":"' + first,
      '\\nsecond \\uD83D', '\\uDE80 token=SECRET', ' line\\nfinal"}'];
    const tc = call("answer_directly", JSON.parse(chunks.join("")));
    const observed = [];
    let inspected = !withRead;
    const f = fixture(t, m => {
      if (!inspected) { inspected = true; return read(); }
      return liveReply(m, tc, chunks, () => {
        observed.push(f.updates.at(-1).answerPreview);
        t.mock.timers.tick(120);
      });
    });
    const res = await f.run();
    assert.equal(res.details.status, "answered", res.content[0].text);
    assert.equal(res.content[0].text, tc.arguments.answer);
    assert.equal(observed[0], first);
    assert.ok(observed[1].includes("\nsecond"));
    assert.ok(observed[2].includes("🚀 token=[redacted]"));
    assert.ok(observed.every(s => s.isWellFormed()));
    assert.ok(f.updates.some(u => u.modelState?.phase === "thinking" && u.modelState?.chars));
    assert.equal(f.updates.filter(u => u.streamingPreview).length, 1);
    assert.equal(f.updates.at(-1).answerPreview, undefined);
    assert.doesNotMatch(JSON.stringify(f.updates), /SECRET|PRIVATE_REASONING|PRIVATE_SYSTEM/);
    assert.doesNotMatch(JSON.stringify(res.details), /answerPreview|streamingPreview|PRIVATE_REASONING|PRIVATE_SYSTEM/);
  });
}

test("legacy, bad citations, private text, report and unaccepted review drafts cannot stream", async t => {
  const steps = [read(), call("answer_directly", { answer: "DRAFT_1" }), answer("DRAFT_2", ["E999"]), plan(),
    read(), report("worker result"), accepted("DRAFT_3", "E999"), accepted("reviewed", "E2")];
  const f = fixture(t, m => {
    const tc = steps.shift();
    const json = JSON.stringify(tc.arguments);
    const stream = liveReply(m, tc, [json.slice(0, -3), json.slice(-3)]);
    if (tc.name !== "submit_work") return stream;
    return {
      async *[Symbol.asyncIterator]() {
        const partial = reply(m, [{ type: "text", text: "PRIVATE_TEXT" }]);
        yield { type: "text_start", contentIndex: 0, partial };
        yield { type: "text_delta", contentIndex: 0, partial, delta: "PRIVATE_TEXT" };
        yield { type: "text_end", contentIndex: 0, partial, content: "PRIVATE_TEXT" };
        yield* stream;
      },
      result: stream.result,
    };
  });
  const res = await f.run();
  assert.equal(res.details.status, "accepted", res.content[0].text);
  assert.equal(res.content[0].text, "reviewed");
  assert.equal(f.updates.filter(u => u.answerPreview).length, 0);
  assert.doesNotMatch(JSON.stringify([res, f.updates]), /DRAFT_|PRIVATE_/);
});

for (const failure of ["error", "steer", "abort"]) {
  test("preview remains transient on " + failure, async t => {
    const thread = new PlannerThread();
    const f = fixture(t, m => liveReply(m, answer("unfinished"), ['{"evidence":[],"preview":true,"answer":"unfinished'], () => {
      if (failure === "steer") f.controller.abort(new SteerAbortError());
      else if (failure === "abort") f.controller.abort();
    }, { stopReason: "error", errorMessage: "connection closed" }));
    const pending = f.run(undefined, { plannerThread: thread });
    if (failure === "abort") await assert.rejects(pending, /abort/i);
    else {
      const res = await pending;
      assert.equal(res.details.status, failure === "steer" ? "steered" : "partial");
      assert.doesNotMatch(JSON.stringify(res), /unfinished|answerPreview/);
    }
    assert.ok(f.updates.some(u => u.answerPreview === "unfinished"));
    assert.ok(f.updates.every(u => !u.streamingPreview));
    assert.equal(thread.isActive, false);
  });
}

test("shell/build/test and custom tool snapshots roll in real time, with safe display and late callbacks ignored", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 5000 });
  const steps = [plan(), call("write", { path: "note.txt", content: "PRIVATE_FILE" }),
    call("bash", { command: "npm run build && npm test" }), call("mcp_build", { secret: "PRIVATE_INPUT" }),
    read(), report("Build and tests completed."), accepted("done", "E4")];
  const late = [];
  const visibleBeforeReturn = [];
  const f = fixture(t, () => steps.shift(), (name, args, opts) => {
    const update = text => opts.onUpdate({ content: [{ type: "text", text }], details: { unsafe: "PRIVATE_METADATA" } });
    late.push(update);
    update(name === "read" || name === "write" ? "PRIVATE_FILE" :
      "\x1b[31mBuilding\x1b[0m --token PRIVATE_KEY\u202e");
    visibleBeforeReturn.push(f.updates.at(-1));
    for (let n = 0; n < 500; n++) update("compiling " + n);
    t.mock.timers.tick(150);
    update("PASS 42\nAuthorization: Bearer PRIVATE_KEY\n\x1b]0;PRIVATE_OSC\x07done");
    visibleBeforeReturn.push(f.updates.at(-1));
    return result(name, args, "done");
  });
  const res = await f.run();
  assert.equal(res.details.status, "accepted", res.content[0].text);
  const views = f.updates.filter(u => u.toolProgress);
  assert.equal(views.length, 8);
  assert.ok(visibleBeforeReturn.every(u => u.operation && u.toolProgress.chars > 0));
  for (const name of ["bash", "mcp_build"]) {
    const [first, second] = views.filter(u => u.toolProgress.name === name);
    assert.match(first.toolProgress.output, /Building --token \[redacted\]/);
    assert.match(second.toolProgress.output, /PASS 42.*done/s);
    const theme = { fg: (_color, text) => text, bold: text => text };
    const ctx = { state: {}, isError: false, keyHint: () => "" };
    for (const expanded of [true, false]) {
      for (const width of [12, 25, 80]) {
        const rows = workflowView(second, { expanded }, theme, ctx).render(width);
        assert.ok(rows.every(row => visibleWidth(row) <= width), rows.join("\n"));
        if (width >= 25) assert.match(rows.join("\n"), /PASS 42/);
      }
    }
  }
  assert.ok(views.filter(u => ["write", "read"].includes(u.toolProgress.name)).every(u => !u.toolProgress.output));
  const retained = f.updates.filter(u => u.recentOutput && u.modelState);
  assert.deepEqual(retained.map(u => u.recentOutput.id), ["E2", "E3"]);
  assert.ok(retained.every(u => !u.toolProgress && !u.operation && u.recentOutput.output.includes("PASS 42")));
  assert.ok(f.updates.filter(u => u.stage === "review").every(u => !u.recentOutput));
  assert.doesNotMatch(JSON.stringify(retained), /PRIVATE_|\\u001b|\u202e/);
  assert.doesNotMatch(JSON.stringify(res), /recentOutput/);
  assert.doesNotMatch(JSON.stringify(views), /PRIVATE_|\\u001b|\u202e/);
  assert.doesNotMatch(JSON.stringify(res.details), /toolProgress|PASS 42|PRIVATE_/);
  const n = f.updates.length;
  for (const update of late) update("LATE");
  assert.equal(f.updates.length, n);
});

test("live activity reads safe counters from Pi's partial tools and flushes a quiet burst without showing raw arguments", t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 5000});
  const changes = [];
  const tools = new Set(["submit_plan", "write", "edit", "bash", "finish_review", "submit_work"]);
  const send = (name, args) => {
    const update = modelUpdates(5000, event => changes.push(event), tools);
    const tc = call(name, {});
    const partial = reply(model("planner"), tc);
    update({type: "toolcall_start", contentIndex: 0, partial});
    const start = changes.length;
    tc.arguments = args;
    update({type: "toolcall_delta", contentIndex: 0, partial, delta: JSON.stringify(args)});
    assert.equal(changes.length, start);
    t.mock.timers.tick(105);
    assert.equal(changes.length, start + 1);
    const state = changes.at(-1).modelState;
    update({type: "toolcall_end", contentIndex: 0, partial, toolCall: tc});
    update({type: "done", reason: "toolUse", message: partial});
    return state;
  };
  const planned = send("submit_plan", {steps: ["PRIVATE_PLAN", "PRIVATE_NEXT"], criteria: ["PRIVATE_GOAL"]});
  assert.deepEqual(planned.draft, {steps: 2, criteria: 1});
  const planning = {stage: "plan", modelState: planned};
  assert.match(workingMessage(planning, labels("zh")), /拟定执行计划 · 2 个步骤 · 1 项验收条件/);
  assert.match(workingMessage(planning, labels("en")), /Drafting plan · 2 steps · 1 criterion/);
  const edits = [{oldText: "PRIVATE_OLD", newText: "PRIVATE_NEW"}];
  const editing = send("edit", {path: "PRIVATE_FOLDER/需求.ts", edits});
  edits.push({newText: "PRIVATE_LATER"});
  assert.deepEqual(editing.draft, {file: "需求.ts", edits: 1});
  const incomplete = send("write", {path: "PRIVATE_INCOMPLETE.ts"});
  assert.equal(incomplete.draft?.file, undefined);
  assert.doesNotMatch(workingMessage({stage: "execute", modelState: incomplete}, labels("en")), /chars/);
  assert.equal(send("write", {path: "sk-PRIVATE_SECRET.ts", content: "text"}).draft?.file, undefined);
  const writing = send("write", {path: "src/hello.ts", content: "PRIVATE_CODE"});
  assert.deepEqual(writing.draft, {file: "hello.ts", contentChars: 12});
  assert.match(workingMessage({stage: "execute", modelState: writing}, labels("en")), /Preparing to write hello.ts · 12 chars/);
  assert.equal(send("bash", {command: "echo PRIVATE_COMMAND"}).draft, undefined);
  assert.deepEqual(send("submit_work", {summary: "PRIVATE_SUMMARY"}).draft, {contentChars: "PRIVATE_SUMMARY".length});
  assert.equal(send("PRIVATE_TOOL", {path: "file"}).tool, undefined);
  const review = send("finish_review", {verdict: "accept", checks: [{criterion: "PRIVATE_C1"}], message: "PRIVATE_VERDICT"});
  assert.deepEqual(review.draft, {checks: 1, contentChars: "PRIVATE_VERDICT".length});
  assert.doesNotMatch(JSON.stringify(changes), /PRIVATE_|"accept"|answerPreview/);
});

test("interleaved tool deltas retain the correct call number and per-block size", t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 5000});
  const states = [];
  const update = modelUpdates(5000, change => states.push(change.modelState), new Set(["read", "grep"]));
  const partial = {content: [{type: "thinking", thinking: "PRIVATE_THOUGHT"}, call("read", {}), call("grep", {})]};
  update({type: "thinking_start", contentIndex: 0, partial});
  for (const [contentIndex, delta] of [[1], [1, "12345"], [2], [2, "XY"], [1, "67"], [2, "Z"]]) {
    update(delta ? {type: "toolcall_delta", contentIndex, delta, partial} : {type: "toolcall_start", contentIndex, partial});
    t.mock.timers.tick(101);
  }
  assert.deepEqual(states.slice(-3).map(s => [s.tool, s.toolIndex, s.chars]), [
    ["grep", 2, 2], ["read", 1, 7], ["grep", 2, 3],
  ]);
  assert.match(workingMessage({stage: "plan", modelState: states.at(-1)}, labels("zh")), /准备搜索内容 · 第 2 个调用 · 3 字符/);
  const count = states.length;
  update({type: "thinking_end", contentIndex: 0, partial, content: "PRIVATE_THOUGHT"});
  update({type: "toolcall_end", contentIndex: 1, partial, toolCall: partial.content[1]});
  assert.equal(states.length, count);
  update({type: "toolcall_end", contentIndex: 2, partial, toolCall: partial.content[2]});
  assert.equal(states.at(-1).tool, "grep");
  update.finish();
});

test("model activity timers cannot overwrite a newer request after a terminal event, exception or abort", t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 5000});
  for (const stop of ["done", "error", "throw", "abort"]) {
    const changes = [], controller = new AbortController();
    const update = modelUpdates(5000, change => changes.push(change), new Set(), undefined, controller.signal);
    update({type: "thinking_start"});
    update({type: "thinking_delta", delta: "PRIVATE_THINKING"});
    if (stop === "abort") controller.abort();
    else if (stop === "throw") update.finish();
    else update({type: stop, reason: stop === "done" ? "stop" : "error"});
    t.mock.timers.tick(200);
    assert.deepEqual(changes, [{modelState: {phase: "thinking", startedAt: 5000}}]);
  }
});

test("multi-block progress keeps the latest non-empty output with a small, sanitized tail", () => {
  const changes = [];
  const updates = toolUpdates("build", new AbortController().signal, change => changes.push(change));
  updates.onUpdate({content: [
    {type: "text", text: "source\n".repeat(1200) + "Compiling"},
    {type: "image", data: "PRIVATE_IMAGE"},
    {type: "text", text: "\x1b[31mPASS 42\x1b[0m\nAuthorization: Bearer PRIVATE_TOKEN\n\n"},
    {type: "text", text: ""},
  ]});
  const tail = updates.finish();
  assert.match(changes[0].toolProgress.output, /Compiling\nPASS 42/);
  assert.doesNotMatch(JSON.stringify(changes), /PRIVATE_|\\u001b/);
  assert.equal(tail, "Compiling\nPASS 42\nAuthorization: [redacted]");
  const activity = {
    status: "running", stage: "execute", timeline: [], operations: [{id: "E1", node: 0, tool: "bash", exitCode: 0}],
    recentOutput: {id: "E1", output: "PASS 42\n" + "verbose ".repeat(35) + "done"},
  };
  const theme = {fg: (_, text) => text, bold: text => text};
  const rows = workflowView(activity, {expanded: false}, theme, {keyHint: () => ""}).render(32);
  assert.match(rows.join("\n"), /PASS 42.*done/s);
  assert.ok(rows.every(row => visibleWidth(row) <= 32));
});

test("ten complete engineering turns retain the planner's chronological read, report, review and decision prefix", async t => {
  const thread = new PlannerThread();
  const history = [];
  let turn = 0;
  const path = "note.txt";
  const steps = [];
  const f = fixture(t, () => steps.shift(), (name, args, _, cwd) => {
    if (name === "write") writeFileSync(join(cwd, path), args.content);
    return result(name, args, name === "read" ? readFileSync(join(cwd, path), "utf8") : "written");
  });
  writeFileSync(join(f.ctx.cwd, path), "SOURCE_0");
  let previousPrefix = [];
  const options = { plannerThread: thread, hostSessionId: "active" };
  const reports = [], replies = [];
  for (turn = 1; turn <= 10; turn++) {
    const first = f.requests.length;
    const summary = "Report-" + turn + " " + "verification ".repeat(turn === 1 ? 1500 : 180) + "REPORT_TAIL_" + turn;
    const final = "Final-" + turn + " " + "verified answer ".repeat(200) + "ANSWER_TAIL_" + turn;
    const text = "SOURCE_" + turn;
    history.push(user("REQUEST_" + turn));
    steps.push(read(), plan(), call("write", { path, content: text }), report(summary), read(), accepted(final, "E" + turn * 3));
    const res = await f.run(history, options);
    assert.equal(res.details.status, "accepted", res.content[0].text);
    assert.equal(res.details.contextReduced, undefined);
    assert.equal(res.details.historyChange, undefined);
    assert.equal(res.details.metrics.plannerContinued, turn > 1);
    assert.deepEqual(res.details.metrics.plannerReads, {calls: 2, groups: 2, peak: 1});
    assert.equal(res.details.operations.length, 3);
    const [planning, delegated, worker, workDone, reviewing, decision] = f.requests.slice(first);
    assert.deepEqual(planning.context.messages.slice(0, previousPrefix.length), previousPrefix);
    assert.deepEqual(reviewing.context.messages.slice(0, delegated.context.messages.length), delegated.context.messages);
    const prefix = JSON.stringify(planning.context.messages);
    for (const msg of history.filter(m => m.role === "user")) {
      assert.equal(planning.context.messages.filter(m => m.role === "user" && m.content === msg.content).length, 1);
    }
    for (const [i, prior] of reports.entries()) {
      assert.equal(prefix.split(prior).length, 2, "report absent or duplicated");
      assert.equal(prefix.split(replies[i]).length, 2, "public answer absent or duplicated");
    }
    const reviewed = JSON.stringify(reviewing.context.messages);
    assert.ok(reviewed.includes(summary));
    assert.ok(reviewed.includes("SOURCE_" + (turn - 1)));
    assert.ok(reviewed.includes("Current workspace revision: 1"));
    assert.ok(reviewing.context.tools.some(t => t.name === "finish_review"));
    assert.ok(!reviewing.context.tools.some(t => ["write", "bash", "answer_directly", "submit_plan"].includes(t.name)));
    assert.ok(["write", "bash", "delegate"].every(name => planning.context.tools.some(t => t.name === name)));
    assert.ok(!planning.context.tools.some(t => t.name === "finish_review"));
    assert.ok(worker.context.tools.some(t => t.name === "write"));
    assert.doesNotMatch(JSON.stringify(workDone.context.messages), /submit_plan|finish_review|REPORT_TAIL_/);
    assert.ok(!decision.context.messages.some(msg => msg.role === "toolResult" && msg.toolName === "write"));
    assert.equal(decision.context.messages.at(-1).toolName, "read");
    assert.equal(planning.context.messages.filter(m => m.role === "toolResult" && m.toolName === "read").length, (turn - 1) * 2);
    previousPrefix = structuredClone(delegated.context.messages);
    reports.push(summary);
    replies.push(final);
    history.push(reply(f.models.planner, { type: "text", text: final }, { stopReason: "stop" }));
  }
  steps.push(answer("reuse latest", ["E30"]));
  history.push(user("Summarize the last verification."));
  const follow = await f.run(history, options);
  assert.equal(follow.details.status, "answered", follow.content[0].text);
  assert.equal(follow.details.operations.length, 0);
  const last = JSON.stringify(f.requests.at(-1).context.messages);
  assert.ok(last.includes(reports.at(-1)) && last.includes(replies.at(-1)));
  // Both the earlier read E28 and the now changed final revision E30 are stale.
  writeFileSync(join(f.ctx.cwd, path), "CHANGED!!");
  history.push(reply(f.models.planner, { type: "text", text: "reuse latest" }, { stopReason: "stop" }), user("Check again"));
  steps.push(answer("stale", ["E30"]), read(), answer("changed", ["E31"]));
  const changed = await f.run(history, options);
  assert.equal(changed.content[0].text, "changed");
  assert.match(JSON.stringify(f.requests.at(-3).context.messages), /Workspace update.*note\.txt/);
  assert.equal(f.requests.at(-2).context.messages.at(-1).isError, true);
});

test("only accepted artifacts on the visible Pi branch rebuild after resume, tree switch or manual compaction", async t => {
  const steps = [plan(), read(), report("SAVED_REPORT"), accepted("PUBLIC_FINAL", "E1")];
  const f = fixture(t, () => steps.shift());
  const res = await f.run();
  const entry = (id, details) => ({ type: "message", id, message: {
    role: "toolResult", toolCallId: id, toolName: "orchestrate_run", content: res.content, timestamp: Date.now(), details,
  } });
  const keep = entry("visible", res.details);
  const other = entry("other", { ...res.details, timeline: [{ stage: "review", title: "", model: "fixture", messages: ["OTHER_BRANCH"] }] });
  const assistant = reply(f.models.planner, { type: "text", text: "PUBLIC_FINAL" }, { stopReason: "stop" });
  const snapshot = captureTaskSnapshot([user("earlier"), keep.message, assistant, user("follow up")]);
  const restoreHistory = () => restoredPlannerHistory(snapshot, [other, keep]);
  const thread = new PlannerThread();
  for (const change of ["restore", "branch", "manual", "model", "interrupted"]) {
    if (change !== "restore") thread.invalidate(change);
    steps.push(answer("old receipts are invalid", ["E1"]), answer("Recovered"));
    const follow = await f.run(snapshot.history, { plannerThread: thread, restoreHistory });
    assert.equal(follow.content[0].text, "Recovered");
    assert.equal(follow.details.historyChange, change);
    const actual = JSON.stringify(f.requests.at(-2).context.messages);
    assert.match(actual, /SAVED_REPORT/);
    assert.doesNotMatch(actual, /OTHER_BRANCH/);
    assert.equal(actual.split("PUBLIC_FINAL").length, 2);
    assert.equal(f.requests.at(-1).context.messages.at(-1).isError, true);
  }
  const compacted = captureTaskSnapshot([user("Pi compaction summary"), user("latest")]);
  assert.deepEqual(restoredPlannerHistory(compacted, [keep]), compacted.history);
});

for (const mode of ["success", "length", "overflow", "disabled"]) {
  test("native prior-turn summary " + mode + " preserves only a completed checkpoint and accounts for every call", async t => {
    const firstText = "IMPORTANT_DECISION " + "project details ".repeat(940);
    const thread = new PlannerThread();
    const options = { plannerThread: thread, hostSessionId: "s",
      hostStreamOptions: parseHostStreamSettings({ compaction: { enabled: mode !== "disabled",
        reserveTokens: 28000, keepRecentTokens: 1200 } }) };
    const f = fixture(t, (m, ctx) => {
      if (!ctx.tools?.length) return reply(m, { type: "text", text: mode !== "success" ? "BAD_SUMMARY" : "PI_SUMMARY" },
        { stopReason: mode === "length" ? "length" : "stop", usage: mode === "overflow" ? usage(32001, 0) : usage(4834, 115) });
      return answer(f.requests.length === 1 ? firstText : "next");
    });
    f.models.planner.contextWindow = 32000;
    const history = [user("First user request")];
    const one = await f.run(history, options);
    assert.equal(one.details.totals.planner.calls, 1);
    const two = await f.run([...history, reply(f.models.planner, { type: "text", text: firstText }, { stopReason: "stop" }),
      user("Follow up")], options);
    assert.equal(two.content[0].text, "next");
    assert.ok(JSON.stringify(f.requests.at(-1).context).includes("Follow up"));
    if (mode === "disabled") {
      assert.equal(two.details.contextReduced, undefined);
      assert.equal(two.details.totals.planner.calls, 1);
      assert.ok(JSON.stringify(f.requests.at(-1).context).includes("IMPORTANT_DECISION"));
      return;
    }
    assert.equal(two.details.contextReduced, true);
    assert.equal(two.details.totals.planner.calls, 2);
    assert.ok(f.updates.some(u => u.summarizing));
    assert.equal(two.details.callMetrics[0].summary, true);
    assert.equal(two.usage.totalTokens, mode === "overflow" ? 32001 : 4949);
    assert.equal(two.usage.cost.total, 0.125);
    const summary = f.requests[1];
    assert.equal(summary.opts.cacheRetention, "none");
    assert.notEqual(summary.opts.sessionId, f.requests[2].opts.sessionId);
    assert.match(JSON.stringify(summary.context.messages), /IMPORTANT_DECISION/);
    assert.doesNotMatch(JSON.stringify(summary.context.messages), /Follow up|PRIVATE_SYSTEM/);
    assert.equal(JSON.stringify(f.requests[2].context.messages).includes("PI_SUMMARY"), mode === "success");
    assert.doesNotMatch(JSON.stringify([two, f.requests[2], f.updates]), /BAD_SUMMARY/);
  });
}

test("large unabridged read output remains intact in a spacious planner and can be cited next turn", async t => {
  const large = "head" + "x".repeat(50000) + "CENTRE" + "y".repeat(50000) + "tail";
  const steps = [read(), answer("source", ["E1"]), answer("reuse", ["E1"])];
  const f = fixture(t, () => steps.shift(), (name, args) => result(name, args, large));
  writeFileSync(join(f.ctx.cwd, "note.txt"), large);
  const history = [user("read")];
  const opts = { plannerThread: new PlannerThread() };
  const first = await f.run(history, opts);
  assert.equal(first.details.contextReduced, undefined);
  const second = await f.run([...history, reply(f.models.planner, { type: "text", text: "source" }, { stopReason: "stop" }),
    user("follow")], opts);
  assert.equal(second.content[0].text, "reuse");
  assert.equal(second.details.operations.length, 0);
  assert.ok(JSON.stringify(f.requests.at(-1).context.messages).includes(large));
});

test("review rechecks cited executor files after external edits during the model call", async t => {
  const steps = [plan(), read(), report("Read E1"), accepted("STALE", "E1"), read(), accepted("fresh", "E2")];
  const f = fixture(t, () => {
    if (steps.length === 3) writeFileSync(join(f.ctx.cwd, "note.txt"), "beta!");
    return steps.shift();
  }, (name, args, _, cwd) => result(name, args, readFileSync(join(cwd, "note.txt"), "utf8")));
  writeFileSync(join(f.ctx.cwd, "note.txt"), "alpha");
  const res = await f.run();
  assert.equal(res.details.status, "accepted", res.content[0].text);
  assert.equal(res.content[0].text, "fresh");
  assert.doesNotMatch(JSON.stringify([res, f.updates]), /STALE/);
  assert.match(f.requests.at(-2).context.messages.at(-1).content[0].text, /Files changed since E1/);
  assert.deepEqual(f.dispatched.map(d => d.name), ["read", "read"]);
});

test("the visible output ceiling follows the real SDK margin on a large reasoning window", async () => {
  const m = { ...model("large", 128000), maxTokens: 64000, reasoning: true };
  const history = [user("a".repeat(210000))];
  const request = prepareRoleRequest({ model: m, systemPrompt: "system", tools: [], history, handoff: "work", state: createStageContextState() });
  assert.ok(request.maxTokens < m.maxTokens);
  assert.equal(request.maxTokens, clampMaxTokensToContext(m, normalizeContext(request.context), m.maxTokens));
  assert.equal(await payloadLimit(m, request.context, request.maxTokens), request.maxTokens);
});

function smallPlannerRequest() {
  const m = { ...model("planner", 8000), maxTokens: 2048 };
  const state = createStageContextState();
  const tools = [{ ...tool("read"), description: "schema ".repeat(1600) }, tool("write")];
  const build = () => prepareRoleRequest({
    model: m, systemPrompt: "Inspect", tools, history: [user("Verify the file", 0)], handoff: "Check the target", state,
  });
  // Required instructions and tools alone cross the packing target, but Pi can still answer.
  const initial = build();
  assert.ok(initial.maxTokens > 1 && initial.maxTokens < MIN_ANSWER_TOKENS);
  function record(tc, evidenceId, output, { extra = [], reported = emptyUsage() } = {}) {
    const text = JSON.stringify({ evidenceId, isError: false, output });
    appendStageExchange(state, [reply(m, tc, { usage: reported }), {
      role: "toolResult", toolName: tc.name, toolCallId: tc.id, isError: false, timestamp: Date.now(),
      content: [{ type: "text", text }, ...extra],
    }], [`[${evidenceId}] ${tc.name} note.txt (rev 1, ok)`]);
    const request = build();
    paired(request.context.messages);
    assert.equal(request.estimatedInput, estimateContextTokens(normalizeContext(request.context)).tokens);
    assert.equal(request.maxTokens, clampMaxTokensToContext(m, normalizeContext(request.context), m.maxTokens));
    return request;
  }
  return { m, initial, record };
}

test("8K: keep a fresh read with or without deadline metadata, but omit oversized write arguments", async () => {
  const { m, record } = smallPlannerRequest();
  const write = record(call("write", { path: "note.txt", content: "big".repeat(4000) }), "E1", "ok");
  assert.match(write.context.messages.at(-1).content, /Do not repeat actions.*\[E1\] write/s);
  assert.equal(write.intactEvidenceIds.size, 0);
  const checked = record(read(), "E2", "written\n");
  const last = checked.context.messages.at(-1);
  assert.equal(last.role, "toolResult");
  assert.equal(JSON.parse(last.content[0].text).output, "written\n");
  assert.deepEqual([...checked.intactEvidenceIds], ["E2"]);
  assert.equal(await payloadLimit(m, checked.context, checked.maxTokens), checked.maxTokens);
  const timed = record(read(), "E3", "written\n", { extra: [
    { type: "text", text: "[Host: elapsed 1500 ms, remaining 118500 ms, reported usage 89000 tokens]" },
  ] });
  assert.equal(timed.context.messages.at(-1).role, "toolResult");
  assert.deepEqual([...timed.intactEvidenceIds], ["E3"]);
  assert.ok(timed.maxTokens > 1 && timed.maxTokens < checked.maxTokens);
  assert.equal(await payloadLimit(m, timed.context, timed.maxTokens), timed.maxTokens);
  // This exchange fits the physical input window but would consume most of the reply space.
  const large = record(call("write", { path: "note.txt", content: "big".repeat(500) }), "E4", "ok");
  assert.match(large.context.messages.at(-1).content, /Do not repeat actions.*\[E4\] write/s);
  assert.equal(large.intactEvidenceIds.size, 0);
  assert.equal(large.maxTokens, write.maxTokens);
});

test("8K: respect reported usage until a cut removes the prefix it measured", async () => {
  const { m, initial, record } = smallPlannerRequest();
  const capacity = initial.estimatedInput + initial.maxTokens;
  const reported = usage(capacity - 12, 12);
  const full = record(read(), "E1", "written\n", { reported });
  assert.match(full.context.messages.at(-1).content, /\[E1\] read/);
  assert.equal(full.intactEvidenceIds.size, 0);
  assert.ok(full.maxTokens > 1);
  assert.equal(await payloadLimit(m, full.context, full.maxTokens), full.maxTokens);
  const repacked = record(read(), "E2", "written\n", { reported });
  assert.deepEqual([...repacked.intactEvidenceIds], ["E2"]);
  assert.equal(repacked.context.messages.at(-2).usage.totalTokens, 0);
  assert.equal(reported.totalTokens, capacity);
});

test("a tiny custom window may work, but Pi's actual one-token payload never reaches HTTP", async t => {
  let sent = false;
  const f = fixture(t, (m, ctx, opts) => streamSimple(m, normalizeContext(ctx), {
    ...opts, apiKey: "offline", fetch: async () => { sent = true; throw Error("unexpected HTTP"); },
  }));
  Object.assign(f.models.planner, { contextWindow: 4096, maxTokens: 512 });
  const res = await f.run();
  assert.equal(sent, false);
  assert.equal(res.details.status, "partial");
  assert.match(res.content[0].text, /1 token|1 个 token/);
  assert.equal(res.details.totals.planner.calls, 1);
});

test("same-named tools with a changed schema invalidate the old usage on replay only", () => {
  const m = model("planner"), state = createStageContextState(), history = [user("inspect")];
  const request = (description = "read") => prepareRoleRequest({
    model: m, systemPrompt: "SYS", tools: [{ ...tool("read"), description }], history,
    handoff: "plan", state,
  });
  request();
  const prior = reply(m, { type: "text", text: "not a receipt" }, { stopReason: "stop", usage: usage(3000, 3) });
  appendStageExchange(state, [prior]);
  const before = request(), after = request("read one page of the changed file");
  assert.equal(before.estimatedInput, 3003);
  assert.equal(before.context.messages.at(-1).usage.totalTokens, 3003);
  assert.equal(after.context.messages.at(-1).usage.totalTokens, 0);
  assert.equal(after.estimatedInput, estimateContextTokens(normalizeContext(after.context)).tokens);
  assert.equal(after.contextReduced, false);
});

test("a write then read in one response records the post-write version and refuses mixed revisions", async t => {
  const steps = [
    plan(), read(), [call("write", {path: "note.txt", content: "after"}), read()], report("E3"),
    call("finish_review", {verdict: "accept", message: "mixed", checks: [{criterion: "C1", evidence: ["E1", "E3"]}]}),
    accepted("verified", "E3"),
  ];
  const f = fixture(t, () => steps.shift(), (name, args, _, cwd) => {
    if (name === "write") writeFileSync(join(cwd, args.path), args.content);
    return result(name, args, name === "write" ? "written" : readFileSync(join(cwd, args.path), "utf8"));
  });
  writeFileSync(join(f.ctx.cwd, "note.txt"), "prior");
  const res = await f.run();
  assert.equal(res.details.status, "accepted", res.content[0].text);
  assert.equal(res.content[0].text, "verified");
  assert.match(f.requests.at(-1).context.messages.at(-1).content[0].text, /Missing valid evidence/);
  assert.deepEqual(f.dispatched.map(d => d.name), ["read", "write", "read"]);
});

test("throttled tool bursts flush the last pending snapshot during a quiet interval and never after abort", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 4000 });
  const controller = new AbortController();
  const seen = [];
  const updates = toolUpdates("bash", controller.signal, e => seen.push(e.toolProgress.output));
  const update = text => updates.onUpdate({ content: [{ type: "text", text }] });
  update("starting");
  update("building");
  update("testing");
  assert.deepEqual(seen, ["starting"]);
  t.mock.timers.tick(105);
  assert.deepEqual(seen, ["starting", "testing"]);
  update("late");
  controller.abort();
  t.mock.timers.tick(200);
  updates.finish();
  assert.deepEqual(seen, ["starting", "testing"]);
});

test("one-shot tool JSON and ordinary text stay private until validation", () => {
  const tc = answer("PRIVATE_ANSWER");
  const partial = reply(model("planner"), tc), changes = [];
  const update = modelUpdates(Date.now(), change => changes.push(change), new Set([tc.name]), () => true);
  update({ type: "toolcall_start", contentIndex: 0, partial });
  update({ type: "toolcall_delta", contentIndex: 0, partial, delta: JSON.stringify(tc.arguments) });
  update({ type: "toolcall_end", contentIndex: 0, partial, toolCall: tc });
  update({ type: "done", reason: "toolUse", message: partial });
  assert.doesNotMatch(JSON.stringify(changes), /PRIVATE_ANSWER|answerPreview/);
});

test("uncached totals, provider totals and input cache hits stay distinct from estimates", async t => {
  const f = fixture(t, m => reply(m, answer("reported"), {usage: {
    ...usage(300, 80, 10), totalTokens: 0, cacheWrite: 40, reasoning: 20,
  }}));
  const res = await f.run();
  assert.equal(res.usage.totalTokens, 430);
  assert.equal(res.usage.reasoning, 20);
  assert.equal(res.details.contexts.planner.tokens, 430);
  assert.equal(res.details.contexts.planner.estimated, undefined);
  assert.deepEqual(res.details.contexts.planner.request, { input: 350, cacheRead: 10, output: 80 });
  assert.ok(f.updates.some(u => u.contexts?.planner?.estimated));
  const other = fixture(t, m => reply(m, answer("reported"), {usage: { ...usage(100, 20), totalTokens: 125 }}));
  const provider = await other.run();
  assert.equal(provider.details.contexts.planner.tokens, 125);
  assert.equal(provider.usage.totalTokens, 125);
});

test("incomplete terminal sequences and credentials never enter a public snapshot or receipt timeline", async t => {
  for (const secret of ["\x1b]0;PRIVATE_NAME", "\x1b]8;;https://PRIVATE", "sk-PRIVATE", "ghp_PRIVATE", "github_pat_PRIVATE"]) {
    const view = liveText("ok " + secret);
    assert.match(view, /^ok/);
    assert.doesNotMatch(view, /PRIVATE|\x1b/);
  }
  const work = call("submit_plan", { kind: "work", steps: ["--token PRIVATE"], criteria: ["api_key=PRIVATE"] });
  const steps = [work, read(), report("Check E1 token=PRIVATE"), accepted("verified", "E1")];
  const f = fixture(t, () => steps.shift());
  const res = await f.run();
  assert.equal(res.details.status, "accepted", res.content[0].text);
  assert.doesNotMatch(JSON.stringify([f.updates, res.details]), /PRIVATE/);
  assert.match(JSON.stringify(f.requests[1].context.messages), /--token PRIVATE/);
  assert.match(JSON.stringify(f.requests.at(-1).context.messages), /Check E1 token=PRIVATE/);
});

test("Pi and role budgets stay aligned over 360 actual packs with receipts, usage, multilingual text and overflow", () => {
  for (const window of [8192, 32000, 128000]) {
    const m = { ...model("worker", window), maxTokens: window === 8192 ? 1024 : window === 32000 ? 10000 : 64000 };
    const state = createStageContextState(), history = [user("Inspect the tree", 0)];
    const tools = [tool("read")];
    const build = recover => prepareRoleRequest({
      model: m, systemPrompt: "Project rules", tools, history,
      handoff: "Verify current contents", state, window, recover,
    });
    let request = build();
    let trimmed = false;
    for (let i = 1; i <= 120; i++) {
      const tc = call("read", {path: "path-" + i});
      const actual = reply(m, tc, { timestamp: i * 2, usage: usage(request.estimatedInput, 12) });
      const envelope = { evidenceId: "E" + i, isError: false, output: '中文🐱"\\\n'.repeat(i * 23 % 1700) };
      const result = { role: "toolResult", toolCallId: tc.id, toolName: tc.name, isError: false,
        content: [{type: "text", text: JSON.stringify(envelope)}], timestamp: i * 2 + 1 };
      appendStageExchange(state, [actual, result]);
      const priorSize = request.context.messages.length;
      request = build(i % 37 === 0 ? "overflow" : undefined);
      const native = normalizeContext(request.context);
      assert.equal(request.estimatedInput, estimateContextTokens(native).tokens);
      assert.equal(request.maxTokens, clampMaxTokensToContext(m, native, m.maxTokens));
      assert.ok(request.maxTokens > 1);
      assert.ok(request.context.messages.includes(history[0]));
      paired(request.context.messages);
      assert.ok(actual.usage.totalTokens > 0);
      if (request.context.messages.length < priorSize + 2) {
        assert.ok(request.contextReduced);
        trimmed = true;
      }
    }
    assert.ok(trimmed);
  }
});
