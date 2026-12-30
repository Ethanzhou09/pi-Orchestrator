// Offline workload. Measure serialized progress details, excluding the one complete final receipt.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { streamPublicReply } from "../src/delivery.ts";
import { localProvider } from "../src/provider.ts";
import { modelUpdates, toolUpdates } from "../src/live-stream.ts";
import { PlannerThread } from "../src/planner-thread.ts";
import { runTask } from "../src/run.ts";
import { emptyUsage } from "../src/workflow-state.ts";
import { workflowView } from "../src/workflow.ts";
import { WorkerProgress } from "../src/worker-progress.ts";
import { workspaceFingerprint } from "../src/workspace.ts";

const model = id => ({ id, provider: "fixture", api: "fixture", input: ["text"], contextWindow: 8192, maxTokens: 1024 });
const profile = { planner: model("planner"), executor: model("executor"), maxRepairRounds: 0, deadlineSeconds: 0 };
const snapshot = { system: "Fixture", history: [{ role: "user", content: "Inspect the files.", timestamp: 0 }] };
const call = (name, args, i) => ({ type: "toolCall", name, arguments: args, id: "tool-" + i });

async function measure(reads, longReport, plannerWindow, threaded = false, batchSize) {
  let count = 0, updates = 0, bytes = 0, peak = 0;
  let inFlight = 0, concurrent = 0;
  const size = batchSize ?? 1;
  const config = longReport ? {
    ...profile, maxRepairRounds: 3,
    planner: { ...profile.planner, contextWindow: 32000, maxTokens: 4096 },
    executor: { ...profile.executor, contextWindow: 32000, maxTokens: 4096 },
  } : plannerWindow ? { ...profile, planner: { ...profile.planner, contextWindow: plannerWindow } } : profile;
  let round = 0, turn = 0;
  function nextCall(current) {
    turn++;
    if (!longReport) {
      return count < reads
        ? call("read", { path: "src/feature-" + ++count + "/index.ts" }, turn)
        : call("answer_directly", { evidence: ["E" + count], answer: "Done." }, turn);
    }
    if (turn === 1) return call("submit_plan", { kind: "work", steps: ["Inspect the project."], criteria: ["Verify the result."] }, turn);
    if (current.id === "planner") {
      return round === 4
        ? call("finish_review", { verdict: "accept", checks: [{ criterion: "C1", evidence: ["E" + count] }], message: "Done." }, turn)
        : call("finish_review", { verdict: "revise", checks: [], message: "Check again. " + longReport }, turn);
    }
    if (count < (round + 1) * reads / 4) return call("read", { path: "src/file" + ++count + ".ts" }, turn);
    round++;
    return call("submit_work", { summary: longReport }, turn);
  }
  const ctx = {
    mode: "json",
    cwd: process.cwd(),
    tools: [{ name: "read", description: "Read", parameters: { type: "object" } }],
    modelRegistry: {
      find: (_provider, id) => config[id],
      streamSimple: (current, context) => ({
        result: async () => {
          if (plannerWindow) assert.equal(context.messages.length, 2 + count + Math.ceil(count / size));
          const content = batchSize && count < reads
            ? Array.from({ length: Math.min(size, reads - count) }, () => nextCall(current)) : [nextCall(current)];
          return { role: "assistant", api: current.api, provider: current.provider, model: current.id,
            content, stopReason: "toolUse", timestamp: 0, usage: emptyUsage() };
        },
      }),
    },
    executeTool: async (_name, { path }) => {
      if (batchSize) {
        concurrent = Math.max(concurrent, ++inFlight);
        await Promise.resolve();
        inFlight--;
      }
      return { isError: false, result: { content: [{ type: "text", text: "File " + path }] } };
    },
  };
  const start = performance.now();
  const result = await runTask(ctx, config, snapshot, new AbortController().signal, () => {}, activity => {
    const size = Buffer.byteLength(JSON.stringify(activity));
    updates++;
    bytes += size;
    peak = Math.max(peak, size);
  }, new Set(), threaded ? { plannerThread: new PlannerThread(), hostSessionId: "bench" } : {});
  const ms = performance.now() - start;
  assert.equal(result.details.status, longReport ? "accepted" : "answered", result.content[0].text);
  assert.equal(result.details.operations.length, reads);
  const plannerCalls = result.details.totals.planner.calls;
  assert.equal(plannerCalls, longReport ? 5 : Math.ceil(reads / size) + 1);
  assert.equal(result.details.totals.executor.calls, longReport ? reads + 4 : 0);
  if (longReport) assert.equal(result.details.timeline.at(-1).messages[0], longReport);
  if (reads === 1000 && plannerWindow === 192000) {
    assert.ok(bytes < 10000000, "duplicate progress snapshots: " + bytes + " bytes");
  }
  if (batchSize) {
    assert.equal(concurrent, Math.min(size, reads));
    assert.deepEqual(result.details.metrics.plannerReads, {calls: reads, groups: Math.ceil(reads / size), peak: concurrent});
    result.details.operations.forEach(({id, target}, i) => {
      assert.equal(id, "E" + (i + 1));
      assert.equal(target, "src/feature-" + (i + 1) + "/index.ts");
    });
    const estimatedInput = result.details.callMetrics.reduce((sum, call) => sum + call.estimatedInput, 0);
    assert.ok(estimatedInput > 0);
    return { reads, batchSize, concurrent, plannerCalls, estimatedInput, updates, bytes };
  }
  return { reads, plannerWindow, updates, bytes, peak, ms: Math.round(ms * 10) / 10 };
}

// Change only how the scripted model groups the same calls, never the host concurrency policy.
let previousInput = Infinity;
for (const batch of [1, 5, 10, 20]) {
  const result = await measure(100, undefined, 192000, true, batch);
  assert.ok(result.estimatedInput < previousInput);
  previousInput = result.estimatedInput;
  console.log(JSON.stringify(result));
}

// The post-review prompt should cost the same after ten long turns as on a new branch.
async function approvedDelivery(turns) {
  const planner = {...model("planner"), contextWindow: 192000, maxTokens: 8192};
  const history = [];
  const message = text => ({ role: "assistant", api: planner.api, provider: planner.provider, model: planner.id,
    content: [{type: "text", text}], usage: emptyUsage(), stopReason: "stop", timestamp: 0 });
  for (let i = 0; i < turns; i++) {
    history.push({ role: "user", content: "Prior turn " + i, timestamp: 0 }, message("Old review. ".repeat(1000)));
  }
  const fallback = "Both checks passed. No files changed.";
  const registry = { streamSimple: () => ({ result: async () => message(fallback) }) };
  const {record, text} = await streamPublicReply({
    registry, runId: "bench", cwd: process.cwd(), model: planner, thinking: "off",
    snapshot: { ...snapshot, history: [...history, ...snapshot.history] },
    handoff: {reads: []}, fallback, status: "accepted", signal: new AbortController().signal,
  }, () => {});
  assert.equal(record.planner.calls, 1);
  assert.equal(record.status, "single");
  assert.equal(text, fallback);
  return record.metric.estimatedInput;
}
const fresh = await approvedDelivery(0), continued = await approvedDelivery(10);
assert.ok(fresh > 0);
assert.equal(continued, fresh);
console.log(JSON.stringify({ approvedDelivery: { fresh, continued } }));

await measure(100);
for (const reads of [250, 500, 1000]) {
  const runs = [];
  for (let i = 0; i < 5; i++) runs.push(await measure(reads));
  console.log(JSON.stringify(runs.sort((a, b) => a.ms - b.ms)[2]));
}

// Retain every exchange. Every request includes the unchanged prefix and all earlier read pairs.
for (const reads of [500, 1000, 2000]) {
  const runs = [];
  for (let i = 0; i < 5; i++) runs.push(await measure(reads, undefined, 192000));
  console.log(JSON.stringify(runs.sort((a, b) => a.ms - b.ms)[2]));
}

// The extension always provides a PlannerThread. This path includes version sampling and commit.
const threaded = [];
for (let i = 0; i < 5; i++) threaded.push(await measure(1000, undefined, 192000, true));
console.log(JSON.stringify({ threaded: true, ...threaded.sort((a, b) => a.ms - b.ms)[2] }));

const longReport = "开始。" + "测试结果已经写入 tests/results.json，文件导出通过，现有的 smoke test 还需要补充几项验证。\n".repeat(200) + "报告末尾。";
await measure(200, longReport);
const repaired = [];
for (let i = 0; i < 5; i++) repaired.push(await measure(200, longReport));
console.log(JSON.stringify({ repairs: 3, charsPerReport: longReport.length, ...repaired.sort((a, b) => a.ms - b.ms)[2] }));

// Alternate cold digest computation and reuse over the same 16 MiB of files.
for (const workspace of ["plain", "git"]) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orch-bench-"));
  try {
    if (workspace === "git") execFileSync("git", ["init", "-q"], { cwd });
    for (let i = 0; i < 128; i++) writeFileSync(join(cwd, `file-${i}`), Buffer.alloc(128 * 1024, i));
    const cache = new Map();
    const reference = await workspaceFingerprint(cwd);
    assert.ok(reference);
    const times = { uncached: [], cached: [] };
    for (let i = 0; i < 16; i++) {
      for (const mode of i % 2 ? ["cached", "uncached"] : ["uncached", "cached"]) {
        const start = performance.now();
        const hash = await workspaceFingerprint(cwd, undefined, mode === "cached" ? cache : undefined);
        if (i >= 4) times[mode].push(performance.now() - start);
        assert.equal(hash, reference);
      }
    }
    const median = values => {
      values.sort((a, b) => a - b);
      return Number(((values[5] + values[6]) / 2).toFixed(2));
    };
    console.log(JSON.stringify({ workspace, cachedFiles: cache.size, uncachedMs: median(times.uncached), cachedMs: median(times.cached) }));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

// Simulate a TUI that redraws 50 times as a batch progresses, then 50 more times in scrollback.
const theme = { fg: (_, text) => "\x1b[37m" + text + "\x1b[39m", bold: text => text };
const operations = Array.from({ length: 1000 }, (_, index) => ({
  node: 0, id: "E" + (index + 1), tool: "read", target: "src/feature-" + index + "/index.ts", durationMs: 4, error: false,
}));
const base = {
  stage: "plan", repairRounds: 0, repairRound: 0, startedAt: 0,
  timeline: [{ stage: "plan", title: "Inspecting", model: "fixture/p", messages: [], startedAt: 0 }],
};
function measureDraw() {
  const ctx = { state: {}, isError: false, keyHint: (_, s) => s };
  const render = (details) => workflowView(details, { expanded: true, isPartial: details.status === "running" }, theme, ctx);
  let start = performance.now();
  for (let i = 20; i <= operations.length; i += 20) {
    const lines = render({ ...base, status: "running", operations: operations.slice(0, i) }).render(90);
    assert.ok(lines[i + 1].includes("E" + i + " "));
  }
  const liveMs = performance.now() - start;
  const completed = render({ ...base, status: "answered", operations, durationMs: 13000 });
  start = performance.now();
  for (let i = 0; i < 50; i++) assert.ok(completed.render(90)[1001].includes("E1000 "));
  return { liveMs, scrollbackMs: performance.now() - start };
}
const draws = Array.from({ length: 6 }, measureDraw).slice(1);
const mid = field => Number(draws.map(item => item[field]).sort((a,b) => a - b)[2].toFixed(2));
console.log(JSON.stringify({ operations: 1000, redraws: 50, liveMs: mid("liveMs"), scrollbackMs: mid("scrollbackMs") }));

// Advance one assignment per event, painting a fixed number of frames. The
// folded screen must still identify the two outstanding targets at any scale.
for (const count of [40, 1000]) {
  const jobs = Array.from({ length: count }, (_, i) => ({
    id: "W" + (i + 1), assignment: { mode: "read", task: "src/feature-" + (i + 1) + ".ts" },
  }));
  const workers = new WorkerProgress(jobs);
  const state = {};
  let maxRows = 0, previous = -1, frames = 0;
  const start = performance.now();
  for (let i = 0; i <= count - 2; i++) {
    if (i) workers.settle(jobs[i - 1].id, false);
    const workerBatch = workers.snapshot();
    const frame = Math.floor((i * 32) / (count - 2));
    if (frame === previous) continue;
    previous = frame;
    const view = workflowView({ ...base, status: "running", operations: [], workerBatch },
      { expanded: false, isPartial: true }, theme, { state, isError: false, keyHint: () => "" });
    for (const width of [42, 80]) {
      const rows = view.render(width);
      maxRows = Math.max(maxRows, rows.length);
      frames++;
      assert.ok(rows.some(row => row.includes("W" + (i + 1) + " ")));
      if (i === count - 2) assert.equal(rows.length, 3);
    }
  }
  assert.ok(maxRows <= 5);
  console.log(JSON.stringify({ workers: count, frames, maxRows, ms: Number((performance.now() - start).toFixed(2)) }));
}

// Four review rounds with unchanged multilingual reports while the reviewer reads more files.
const report = "该脚本把最近 48 个小时的事件写入文件。结合 src/services/timeline.ts 中核对过的记录完成了 12 处改动，证据 E47、E72、E93。\n".repeat(24);
const step = "检查启动流程，修复状态失效，将变更写入日志。";
const timeline = [...base.timeline];
for (let i = 0; i < 4; i++) {
  timeline.push({ stage: "execute", title: "执行", model: "fixture/e", messages: i ? [step.repeat(10)] : Array(4).fill(step) });
  timeline.push({ stage: "review", title: "验收", model: "fixture/p", messages: [report + "结尾 " + i] });
}
function measureReports() {
  const ctx = { state: {}, isError: false, keyHint: (_, s) => s };
  const added = [];
  const start = performance.now();
  for (let i = 1; i <= 50; i++) {
    added.push({ ...operations[i - 1], node: timeline.length - 1 });
    const details = { ...base, status: "running", stage: "review", repairRound: 3, timeline: [...timeline], operations: [...added] };
    const lines = workflowView(details, { expanded: true, isPartial: true }, theme, ctx).render(90);
    assert.ok(lines.some(line => line.includes("E" + i + " read ")));
    assert.ok(lines.some(line => line.includes("结尾 3")));
  }
  return performance.now() - start;
}
const times = Array.from({ length: 6 }, measureReports).slice(1).sort((a, b) => a - b);
console.log(JSON.stringify({ reports: 4, charsPerReport: report.length, redraws: 50, liveMs: Number(times[2].toFixed(2)) }));

// Include preparation and commit. Each follow-up must recognize the preceding public turn.
for (const images of [0, 6]) {
  const cwd = process.cwd();
  const thread = new PlannerThread();
  const signature = { cwd, hostSessionId: "host", plannerModel: "fixture/p", thinkingLevel: "off", systemHash: "s", toolsKey: "t" };
  const publicHistory = [];
  const data = "a".repeat(1024 * 1024);
  const answer = text => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 0 });
  for (let index = 0; index < 200; index++) {
    const content = index < images ? [{ type: "image", mimeType: "image/png", data }] : `第${index}轮，` + "继续检查文件。".repeat(14);
    publicHistory.push({ role: "user", content, timestamp: index }, answer("文件检查结果如下。".repeat(250)));
  }
  const durations = [];
  for (let index = 0; index < 19; index++) {
    publicHistory.push({ role: "user", content: "follow up " + index, timestamp: index });
    const completionCall = call("answer_directly", { answer: "ok" }, index);
    const response = { ...answer(""), model: "p", api: "fixture", provider: "fixture", content: [completionCall], stopReason: "toolUse" };
    const start = performance.now();
    const turn = await thread.prepareTurn({ signature, cwd, publicHistory });
    thread.commitTurn({
      signature, cwd, publicHistory, historyHashes: turn.historyHashes, contextState: turn.contextState, finalText: "ok",
      completionResult: "{}", completionCall, response, nextEvidenceId: 1, planReads: [],
    });
    if (index >= 4) durations.push(performance.now() - start);
    assert.equal(turn.continued, index > 0);
    publicHistory.push(answer("ok"));
  }
  const followUpMs = Number(durations.sort((a, b) => a - b)[7].toFixed(2));
  console.log(JSON.stringify({ previousTurns: 200, images, followUpMs }));
}

// A single command can produce far more snapshots than the terminal can draw.
// Include serialization of each published snapshot, never retain a log of the burst.
function measureBurst() {
  const toolSnapshots = 100000;
  const prefix = "build output line\n".repeat(4096);
  let peak = 0, redraws = 0, first, last;
  const updates = toolUpdates("bash", new AbortController().signal, event => {
    const bytes = Buffer.byteLength(JSON.stringify(event));
    peak = Math.max(peak, bytes);
    redraws++;
    first ??= event.toolProgress.output;
    last = event.toolProgress.output;
  });
  const before = process.memoryUsage().heapUsed;
  let maxHeap = before;
  const start = performance.now();
  for (let i = 0; i < toolSnapshots; i++) {
    updates.onUpdate({ content: [{type: "text", text: prefix + "token=PRIVATE\ncheck " + i}] });
    if (i % 1000 === 0) maxHeap = Math.max(maxHeap, process.memoryUsage().heapUsed);
  }
  updates.finish();
  const ms = performance.now() - start;
  assert.ok(first.endsWith("check 0") && last.endsWith("check 99999"));
  assert.doesNotMatch(first + last, /PRIVATE/);
  assert.ok(redraws <= 2 + Math.ceil(ms / 100), "rapid updates should be coalesced");
  assert.ok(peak < 8192);
  return { toolSnapshots, redraws, peak, sampledHeapGrowthMiB: Number(((maxHeap - before) / 2 ** 20).toFixed(2)), ms: Number(ms.toFixed(2)) };
}
const bursts = Array.from({length: 6}, measureBurst).slice(1).sort((a, b) => a.ms - b.ms);
console.log(JSON.stringify(bursts[2]));

// A long write grows one native fragment at a time. Never serialize the growing file.
function measureWrite() {
  const writeDeltas = 100000;
  let redraws = 0, peak = 0, last;
  const update = modelUpdates(Date.now(), ({ modelState }) => {
    const serialized = JSON.stringify(modelState);
    assert.doesNotMatch(serialized, /PRIVATE/);
    peak = Math.max(peak, Buffer.byteLength(serialized));
    redraws++;
    last = modelState;
  }, new Set(["write"]));
  const toolCall = call("write", { path: "src/main.ts", content: "" }, 1);
  const partial = { content: [toolCall] };
  const start = performance.now();
  update({type: "toolcall_start", contentIndex: 0, partial});
  for (let i = 0; i < writeDeltas; i++) {
    toolCall.arguments.content += "PRIVATE";
    update({type: "toolcall_delta", contentIndex: 0, partial, delta: "PRIVATE"});
  }
  update({type: "toolcall_end", contentIndex: 0, partial, toolCall});
  update({type: "done", reason: "toolUse", message: partial});
  const ms = performance.now() - start;
  assert.deepEqual(last.draft, {file: "main.ts", contentChars: writeDeltas * 7});
  assert.ok(peak < 256 && redraws <= 2 + Math.ceil(ms / 100));
  return {writeDeltas, redraws, peak, ms: +ms.toFixed(2)};
}
const writes = Array.from({length: 6}, measureWrite).slice(1).sort((a, b) => a.ms - b.ms);
console.log(JSON.stringify(writes[2]));

// In-memory model -> delivery -> Pi's assistant stream. No network, token delay, UI or JSON transport.
async function measureReply(count) {
  const planner = { ...model("planner"), contextWindow: 96000, maxTokens: 32000 };
  const runId = "reply-benchmark", fallback = "Verified.";
  const provider = "orchestrator";
  const messages = [
    {role: "assistant", provider, content: [{type: "toolCall", id: runId, name: "orchestrate_run", arguments: {runId}}]},
    {role: "toolResult", toolCallId: runId, toolName: "orchestrate_run", content: [{type: "text", text: fallback}]},
  ];
  let generated = "", received = "", first, emitted = 0, done = false, record, statusUpdates = 0;
  const partial = () => ({role: "assistant", provider: planner.provider, model: planner.id, api: planner.api,
    stopReason: "pending", content: [{type: "text", text: generated}], timestamp: 0, usage: emptyUsage()});
  const registry = {streamSimple: async function* () {
    for (let i = 0; i < count; i++) {
      const delta = i + " ";
      generated += delta;
      yield {type: "text_delta", delta, contentIndex: 0, partial: partial()};
    }
    done = true;
    yield {type: "done", reason: "stop", message: {...partial(), stopReason: "stop"}};
  }};
  const generate = async emit => {
    const reply = await streamPublicReply({registry, runId, cwd: process.cwd(), model: planner, thinking: "off",
      snapshot, handoff: {reads: []}, fallback, status: "answered", signal: new AbortController().signal,
      onProgress() { statusUpdates++; }}, emit);
    record = reply.record;
    return reply;
  };
  const { contextWindow, maxTokens } = planner;
  const local = localProvider(new Map(), { contextWindow, maxTokens }, new Map([[runId, {status: "answered", fallback, generate}]]));
  const start = performance.now();
  const out = local.streamSimple({provider, api: "pi-orchestrator-local", id: "dispatch"}, {messages});
  for await (const event of out) {
    if (event.type !== "text_delta") continue;
    if (!emitted) {
      first = performance.now() - start;
      assert.equal(done, false);
    }
    received += event.delta;
    emitted++;
  }
  const ms = performance.now() - start;
  assert.equal(record.status, "streamed");
  assert.equal(record.metric.textDeltas, count);
  assert.equal(emitted, count);
  assert.equal(received, generated);
  assert.deepEqual((await out.result()).content, [{type: "text", text: received}]);
  assert.ok(statusUpdates >= 2 && statusUpdates <= 2 + Math.ceil(ms / 200));
  return {replyDeltas: emitted, statusUpdates, chars: received.length, firstMs: +first.toFixed(3), ms: +ms.toFixed(2)};
}
await measureReply(500);
for (const count of [1000, 10000]) {
  const runs = [];
  for (let i = 0; i < 5; i++) runs.push(await measureReply(count));
  console.log(JSON.stringify(runs.sort((a, b) => a.ms - b.ms)[2]));
}
