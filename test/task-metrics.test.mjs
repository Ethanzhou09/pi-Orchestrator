import assert from "node:assert/strict";
import { test } from "node:test";
import { t } from "../src/i18n.ts";
import { usableReceipt } from "../src/receipt.ts";
import { deliveryEntry, includeDelivery, readDelivery } from "../src/session-recovery.ts";
import { branchStatsText, branchTokens, pairStatsText, summarizeBranch } from "../src/session-stats.ts";
import { taskAuditText } from "../src/task-audit.ts";
import { ProgressClock, validMetrics, validTiming } from "../src/task-metrics.ts";
import { TaskProgress } from "../src/task-progress.ts";
import { taskStatusLines } from "../src/task-status.ts";
import { emptyUsage } from "../src/usage.ts";

const requests = {requests: 3, truncated: 1, recovered: 1, overflows: 0, overflowRecovered: 0};
const reads = {calls: 12, groups: 3, peak: 6};
const timing = {firstProgressMs: 100, firstReplyMs: 500, longestSilenceMs: 300, elapsedMs: 700};
const metrics = {timing, plannerReads: reads, executor: requests, plannerContinued: false};
const role = model => ({model, calls: 3, usage: {...emptyUsage(), input: 80, cacheRead: 20, totalTokens: 100}});
const totals = {planner: role("fixture/p"), executor: role("fixture/e")};
const receipt = {status: "accepted", stage: "review", metrics, totals, durationMs: 700, repairRounds: 0};
function entries(id, details) {
  const result = {type: "message", message: {role: "toolResult", toolName: "orchestrate_run", toolCallId: id, details}};
  return [{type: "message", id, message: {role: "user", content: "PRIVATE"}}, result, result];
}

test("the progress clock includes both edge gaps, excludes approval and crosses the delivery boundary", () => {
  let now = 10;
  const clock = new ProgressClock(now, () => now);
  now = 110;
  clock.activity();
  now = 150;
  clock.pause();
  now += 60000;
  assert.deepEqual(clock.snapshot(), {firstProgressMs: 100, longestSilenceMs: 100, elapsedMs: 140});
  clock.resume();
  now += 360;
  clock.activity();
  now += 111;
  const tool = clock.snapshot();
  assert.deepEqual(tool, {firstProgressMs: 100, longestSilenceMs: 400, elapsedMs: 611});
  now += 300;
  clock.reply();
  now += 20;
  clock.reply();
  now += 500;
  assert.deepEqual(clock.snapshot(), {firstProgressMs: 100, firstReplyMs: 911, longestSilenceMs: 500, elapsedMs: 1431});
  assert.equal(tool.firstReplyMs, undefined);
});

test("a repeated waiting indicator and private reasoning counters never reset the silence clock", t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const progress = new TaskProgress({profile: {planner: {}, executor: {}}, local: true, receivedAt: 0, onActivity() {}});
  progress.enter("plan", "Planning");
  const event = (phase, chars) => ({modelState: {phase, startedAt: 0, chars}});
  now = 100;
  progress.publish(event("waiting"));
  now = 300;
  progress.publish(event("thinking", 1));
  now = 1300;
  progress.publish(event("thinking", 1000));
  now = 1900;
  progress.publish({operation: "read"});
  const saved = progress.finish("partial", "incomplete").details;
  assert.deepEqual(saved.metrics.timing, {firstProgressMs: 300, longestSilenceMs: 1600, elapsedMs: 1900});
  assert.ok(usableReceipt(saved));
});

test("stats use nearest-rank percentiles, distinct denominators and per-user deduplication", () => {
  const tasks = [];
  for (let i = 1; i <= 20; i++) {
    tasks.push(...entries("w" + i, {...receipt, metrics: {...metrics, plannerContinued: i > 1,
      timing: {...timing, firstProgressMs: i, firstReplyMs: i > 10 ? 500 : undefined}}}));
  }
  tasks.push(...entries("old", {...receipt, metrics: undefined}));
  tasks.push(...entries("pending", {...receipt, delivery: "pending", metrics: {...metrics, plannerContinued: true}}));
  tasks.push(...entries("answer", {status: "answered", stage: "plan", totals: {...totals, executor: {...role("fixture/e"), calls: 0, usage: emptyUsage()}},
    historyChange: "manual", metrics: {...metrics, executor: {requests: 0, truncated: 0, recovered: 0, overflows: 0, overflowRecovered: 0}}}));
  const result = summarizeBranch(tasks);
  const stats = result.metrics;
  assert.equal(result.tasks, 23);
  assert.equal(branchTokens(tasks), result.usage.totalTokens);
  assert.deepEqual(stats.work.firstProgressMs, {n: 20, p50: 10, p95: 19});
  assert.deepEqual(stats.work.firstReplyMs, {n: 10, p50: 500, p95: 500});
  assert.deepEqual(stats.answers.firstProgressMs, {n: 1, p50: 100, p95: 100});
  assert.deepEqual(stats.reads, {calls: 264, groups: 66, peak: 6});
  assert.equal(stats.initial, 1);
  assert.equal(stats.continued, 20);
  assert.equal(stats.rebuilds.get("manual"), 1);
  assert.equal(stats.executor.recovered, 21);
  assert.match(branchStatsText(tasks, t("en")), /First activity 10ms\/19ms \(n=20\)/);
  assert.match(branchStatsText(tasks, t("zh")), /执行者截断 21\/63（33.33%）· 恢复 21/);
  assert.doesNotMatch(branchStatsText(tasks, t("zh")), /PRIVATE|NaN|Infinity/);
  assert.match(taskAuditText(entries("a", receipt), 1, t("zh")), /首次反馈 100ms · 请求到首段 500ms · 最长静默 300ms/);
});

test("tokens per accepted task include failed attempts even without prices", () => {
  const tasks = [...entries("a", receipt), ...entries("b", {...receipt, status: "partial"})];
  assert.match(pairStatsText(tasks, t("en")), /Tokens per accepted task 400/);
  assert.match(pairStatsText(tasks, t("zh")), /每项通过任务分摊 400 tok/);
  assert.doesNotMatch(pairStatsText(tasks.slice(3), t("en")), /Tokens per accepted|NaN|Infinity/);
});

test("the same pair can have different physical Executor windows without misattributing old calls", () => {
  const attempt = (contextWindow, stopReason = "toolUse") => ({role: "executor", contextWindow, stopReason});
  const small = entries("small", {...receipt, callMetrics: [
    attempt(32000, "length"), attempt(32000), attempt(32000),
    {...attempt(777, "length"), role: "planner"}, {...attempt(777), summary: true},
  ]});
  const large = entries("large", {...receipt, metrics: {...metrics, executor: {...requests, truncated: 0, recovered: 0}},
    callMetrics: [attempt(192000), attempt(192000), attempt(192000)]});
  const old = entries("old", {...receipt, metrics: undefined, callMetrics: [attempt(777)]});
  const tasks = [...large, ...old, ...small];
  assert.deepEqual(summarizeBranch(tasks).metrics.windows, [
    {size: 32000, requests: 3, truncated: 1}, {size: 192000, requests: 3, truncated: 0},
  ]);
  assert.match(pairStatsText(tasks, t("en")), /Window 32000 · 1\/3 \(33.33%\)[\s\S]+Window 192000 · 0\/3 \(0%\)/);
  assert.match(pairStatsText(small, t("zh")), /执行者截断 1\/3.*窗口 32000/);
  assert.doesNotMatch(pairStatsText(tasks, t("en")), /Window 777/);
});

test("status keeps saved model usage and only reports end-to-end timing once delivery settles", () => {
  const pending = taskStatusLines({...receipt, delivery: "pending"}, "Awaiting public text", t("en")).join("\n");
  assert.match(pending, /Awaiting public text/);
  assert.doesNotMatch(pending, /First activity|Request to first text|Last task: .*700ms/);
  const sent = taskStatusLines({...receipt, delivery: "streamed"}, "Stale working message", t("en")).join("\n");
  assert.match(sent, /Request to first text 500ms/);
  assert.match(sent, /fixture\/p[\s\S]*fixture\/e/);
  assert.doesNotMatch(sent, /Stale working message/);
  const legacy = taskStatusLines({...receipt, metrics: undefined}, undefined, t("zh")).join("\n");
  assert.doesNotMatch(legacy, /首次反馈|请求到首段|NaN/);
});

test("a valid matching delivery replaces tool timing without mutating the receipt or double billing", () => {
  const tool = {...receipt, delivery: "pending", metrics: {...metrics, timing: {elapsedMs: 250, firstProgressMs: 100, longestSilenceMs: 150}}};
  const data = {runId: "A", status: "fallback", approvedText: true, timing, durationMs: 450,
    planner: {...totals.planner, calls: 0, usage: emptyUsage()}};
  const entry = {type: "custom", customType: deliveryEntry, data};
  assert.equal(readDelivery(entry), data);
  assert.deepEqual(includeDelivery(tool, data).metrics.timing, timing);
  assert.deepEqual(includeDelivery(tool, {...data, timing: {...timing, firstProgressMs: 99}}).metrics.timing, tool.metrics.timing);
  assert.equal(tool.metrics.timing.firstReplyMs, undefined);
  const list = entries("A", tool).slice(0, 2);
  const result = summarizeBranch([...list, entry, entry]);
  assert.equal(result.metrics.fallbacks, 1);
  assert.equal(result.metrics.work.firstReplyMs.p95, 500);
  assert.equal(result.usage.totalTokens, branchTokens([...list, entry, entry]));
  assert.equal(readDelivery({...entry, data: {...data, timing: {elapsedMs: -1}}}), undefined);
});

test("malformed timings and counter combinations cannot contaminate reports", () => {
  for (const bad of [null, {}, {...timing, longestSilenceMs: -1}, {...timing, elapsedMs: NaN},
    {...timing, firstProgressMs: Infinity}, {...timing, firstReplyMs: 1}, {...timing, firstReplyMs: 800}]) {
    assert.equal(validTiming(bad), false);
    assert.equal(usableReceipt({...receipt, metrics: {...metrics, timing: bad}}), false);
  }
  for (const bad of [null, {}, {...metrics, plannerReads: {...reads, peak: 1}},
    {...metrics, plannerReads: {calls: 5, groups: 4, peak: 5}},
    {...metrics, executor: {...requests, recovered: 2}}, {...metrics, plannerContinued: "yes"}]) {
    assert.equal(validMetrics(bad), false);
    assert.equal(usableReceipt({...receipt, metrics: bad}), false);
  }
  assert.ok(usableReceipt({...receipt, metrics: undefined}));
});
