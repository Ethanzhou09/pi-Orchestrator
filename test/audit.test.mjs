import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { getOrchestratorCompletions, registerOrchestratorCommand } from "../src/commands.ts";
import { t } from "../src/i18n.ts";
import { cancellationEntry, startEntry } from "../src/session-recovery.ts";
import { pairStatsText } from "../src/session-stats.ts";
import { taskAuditText } from "../src/task-audit.ts";
import { emptyUsage } from "../src/usage.ts";
import { usableReceipt } from "../src/receipt.ts";
import { workflowView } from "../src/workflow.ts";

const user = id => ({ type: "message", id, message: { role: "user", content: "PRIVATE_USER" } });
const role = { model: "fixture", calls: 1, usage: emptyUsage() };
const operation = { id: "E1", tool: "bash", target: "npm test", node: 0, exitCode: 0, error: false };
const check = { criterion: "C1", tool: "bash", preview: "npm test", state: "stale", evidenceId: "E1" };
const base = { status: "partial", stage: "review", totals: { planner: role, executor: role }, repairRounds: 1,
  durationMs: 200, operations: [operation], criteria: ["Check passes"], commandChecks: [check], failureReason: "Needs rerun." };
const receipt = details => ({ type: "message", message: { role: "toolResult", toolName: "orchestrate_run",
  content: [{type: "text", text: "PRIVATE_OUTPUT"}], details } });

test("terminal Enter submits complete arguments and partial arguments still complete", () => {
  let complete;
  registerOrchestratorCommand({registerCommand: (_, spec) => { complete = spec.getArgumentCompletions; }},
    {getCachedCandidates: () => ["fixture/p", "fixture/e"]});
  for (const query of ["stats", "stats pairs", "audit", "status", "help", "config", "swap", "config mode ask",
    "config lang zh", "fixture/p fixture/e"]) assert.equal(complete(query), null, query);
  for (const query of ["st", "stats p", "aud", "co", "config ", "config mode a", "fixture/p", "fixture/p fi"]) {
    assert.ok(complete(query)?.length, query);
  }
});

function pricedRole(model, cost) {
  const usage = emptyUsage();
  usage.input = usage.totalTokens = 100;
  if (cost !== undefined) {
    usage.cost.total = cost;
    usage.cost.totalFromProvider = true;
  }
  return {model, calls: 1, usage};
}

test("pair costs include failed work, divide by accepted tasks and omit non-delegated roles", () => {
  const totals = {planner: pricedRole("foo/same", 0.2), executor: pricedRole("bar/same", 0.1)};
  const pass = { status: "accepted", stage: "review", totals, repairRounds: 0, durationMs: 2000 };
  const blocked = {...pass, status: "partial", repairRounds: 1, durationMs: 5000, approval: {decision: "approved", waitMs: 3000}};
  const hidden = {planner: pricedRole("PRIVATE", 5), executor: {...role, calls: 0}};
  const others = ["steered", "answered", "partial", "planned"].map(status => ({status, stage: "plan", totals: hidden}));
  const branch = [pass, blocked, {...pass, repairRounds: 1}, ...others]
    .flatMap((details, i) => [user("u" + i), receipt(details), receipt(details)]);
  const en = pairStatsText(branch, t("en"));
  assert.match(en, /1 model pair · Planner & Reviewer → Executor\nfoo\/same → bar\/same/);
  assert.match(en, /Delegated 3 · First-pass accepts 1 · Not accepted 1 · Accepted after repair 1\/2 · Average 2.0s/);
  assert.match(en, /6 calls · 600 tok · \$0.900 · Per accepted task \$0.450/);
  assert.doesNotMatch(en, /PRIVATE|No calls/);
  assert.match(pairStatsText(branch, t("zh")), /1 组模型[\s\S]+每项通过任务分摊 \$0.450/);
  assert.equal(pairStatsText(branch.slice(9), t("zh")), t("zh").ext.emptyPairs);
  assert.doesNotMatch(pairStatsText([receipt(blocked)], t("en")), /Per accepted task|NaN|Infinity/);
});

test("pair summaries keep explicit zero prices distinct from unknown or partial prices", () => {
  const result = (planner, executor) => receipt({status: "accepted", stage: "review", repairRounds: 0,
    totals: {planner: pricedRole("foo/one", planner), executor: pricedRole("bar/two", executor)}});
  const free = result(0, 0);
  assert.match(pairStatsText([free], t("en")), /\$0 · Per accepted task \$0$/);
  assert.match(pairStatsText([result()], t("en")), /cost unknown$/);
  const partial = pairStatsText([user("a"), free, user("b"), result(0.4)], t("en"));
  assert.match(partial, /\$0.400 known \(some costs missing\)/);
  assert.doesNotMatch(partial, /Per accepted task/);
  const saved = result(1, 1);
  saved.message.details.totals.planner.model = "id\x1b[34m\nsecret=PRIVATE\u202e";
  assert.doesNotMatch(pairStatsText([saved], t("en")), /PRIVATE|\x1b|\u202e/);
});

test("audit selects the nth task on this branch including incomplete turns and counts replays once", () => {
  const branch = [
    user("u1"), receipt({...base, status: "answered", commandChecks: undefined}),
    user("u2"), {type: "custom", customType: startEntry, data: {userEntryId: "u2", runId: "r2"}},
    {type: "custom", customType: cancellationEntry, data: {runId: "r2", stage: "execute", actions: ["E1 write file"]}},
    user("u3"), {type: "custom", customType: startEntry, data: {userEntryId: "u3", runId: "r3"}},
    receipt(base), receipt(base), user("unrelated"),
  ];
  const text = n => taskAuditText(branch, n, t("en"));
  assert.match(text(1), /Needs rerun[\s\S]*Outdated after changes/);
  assert.match(text(2), /cancelled[\s\S]*write file/);
  assert.match(text(3), /Answered by planner/);
  assert.equal(text(4), t("en").audit.empty);
  assert.match(taskAuditText(branch, 1, t("zh")), /变更后未重跑.*退出码 0/);
  assert.equal(getOrchestratorCompletions("audit", [])[0].value, "audit");
  assert.equal(getOrchestratorCompletions("audit ", ["p/m"]), null);
});

test("audit sanitizes replayed text and never presents plans or reviewer suggestions as proof", () => {
  const raw = "\x1b[31msecret=PRIVATE\x1b[0m\u202E";
  const record = {
    ...base, failureReason: raw, criteria: ["probe " + raw], checks: [{criterion: "C1", evidence: ["E1", "E2", "PRIVATE"]}],
    operations: [{...operation, target: raw, interruptedCommand: "PRIVATE_COMMAND"}],
    commandChecks: [{...check, preview: raw}], timeline: [{title: "Review", model: "p", messages: ["PRIVATE_DRAFT"]}],
  };
  const text = taskAuditText([user("u1"), receipt(record)], 1, t("en"));
  assert.match(text, /! C1 probe .*redacted.*\[E1\]/);
  assert.doesNotMatch(text, /PRIVATE|\x1b|\u202E|E2|✓/);
  const plan = {...base, status: "planned", stage: "plan", operations: [], failureReason: undefined,
    commandChecks: [{...check, state: "missing", evidenceId: undefined}]};
  const preview = taskAuditText([receipt(plan)], 1, t("en"));
  assert.match(preview, /Planned, no execution[\s\S]*○ C1[\s\S]*Not run/);
  assert.doesNotMatch(preview, /✓|Failed|No matching run|Passed/);
});

test("audit shows the saved pairing, calls skipped and the actual approval decision", () => {
  const totals = { planner: {...role, model: "provider/plan"}, executor: {...role, model: "other/work", calls: 0} };
  const details = { ...base, status: "planned", stage: "plan", executionMode: "ask", totals, operations: [],
    commandChecks: [], failureReason: undefined, approval: {decision: "unavailable", waitMs: 0} };
  const en = taskAuditText([receipt(details)], 1, t("en"));
  assert.match(en, /Planner & Reviewer provider\/plan · Executor other\/work \(No calls\)/);
  assert.match(en, /Ask before execution · No confirmation UI/);
  assert.doesNotMatch(en, /Approval wait|Approved|Run automatically/);
  const other = {...base, executionMode: "ask", approval: {decision: "approved", waitMs: 3000},
    totals: { ...totals, executor: {...role, model: "work\n\x1b[31msecret=PRIVATE"} }};
  const zh = taskAuditText([receipt(other)], 1, t("zh"));
  assert.match(zh, /确认后执行 · 已同意 · 等待确认 3.0s/);
  assert.doesNotMatch(zh, /\x1b|PRIVATE|未调用/);
  assert.doesNotMatch(taskAuditText([receipt(base)], 1, t("en")), /Run automatically|Ask before execution|Plan only/);
});

test("inconsistent command receipts cannot mark failed or unrelated operations as accepted", async () => {
  const { summarizeBranch } = await import("../src/session-stats.ts");
  const accepted = {...base, status: "accepted", commandChecks: [{...check, state: "passed"}],
    checks: [{criterion: "C1", evidence: ["E1"]}]};
  assert.equal(usableReceipt(accepted), true);
  for (const fields of [
    {stage: {toString: null}}, {executionMode: "invalid"}, {commandChecks: [check]},
    {commandChecks: [{...check, state: "passed", criterion: "C2"}]}, {checks: [{criterion: "C1", evidence: ["E2"]}]},
    {operations: []}, {operations: [{...operation, tool: "powershell"}]}, {operations: [{...operation, exitCode: 9}]},
    {operations: [{...operation, exitCode: undefined}]}, {operations: [{...operation, error: true}]},
    {operations: [{...operation, state: "interrupted"}]}, {operations: [{...operation, state: "running"}]},
  ]) {
    const invalid = {...accepted, ...fields};
    const branch = [user("u1"), {type: "custom", customType: startEntry, data: {runId: "r", userEntryId: "u1"}}, receipt(invalid)];
    assert.equal(usableReceipt(invalid), false, JSON.stringify(fields));
    assert.equal(summarizeBranch(branch).tasks, 0);
    assert.doesNotMatch(taskAuditText(branch, 1, t("en")), /Accepted|Passed|✓/);
  }
});

test("expanded receipts wrap command checks, preserve legacy records and reject malformed new fields", () => {
  const theme = { fg: (_, text) => text, bold: s => s };
  const render = data => workflowView(data, {expanded: true}, theme, {isError: false, state: {}}).render(30);
  const lines = render(base);
  assert.ok(lines.every(line => visibleWidth(line) <= 30));
  assert.ok(lines.join(" ").includes("Needs rerun."));
  assert.match(lines.join(" "), /Outdated after changes|变更后未重跑/);
  assert.ok(usableReceipt({...base, commandChecks: undefined, failureReason: undefined}));
  for (const fields of [{failureReason: 12}, {commandChecks: [null]}, {commandChecks: [{...check, state: "unknown"}]},
    {commandChecks: [{...check, criterion: "C1\nunsafe"}]}, {commandChecks: [{...check, evidenceId: 1}]},
    {commandChecks: [{...check, preview: 0}]}, {operations: [{...operation, exitCode: "0"}]}]) {
    const details = {...base, ...fields};
    assert.equal(usableReceipt(details), false);
    assert.equal(render(details).join("").replaceAll(" ", ""), t().workflow.invalidReceipt.replaceAll(" ", ""));
  }
});

test("branch execution metrics isolate first-pass acceptance, recovery and final command outcomes", async () => {
  const { branchStatsText, summarizeBranch } = await import("../src/session-stats.ts");
  const planned = { ...base, status: "planned", stage: "plan", durationMs: 90000, operations: [], commandChecks: [] };
  const passed = { ...base, status: "accepted", checks: [{criterion: "C1", evidence: ["E1"]}],
    commandChecks: [{...check, state: "passed"}] };
  const examples = [
    {...passed, repairRounds: 0, durationMs: 4000, approval: {decision: "approved", waitMs: 2000}},
    {...passed, repairRounds: 3, durationMs: 3000},
    {...base, status: "partial", repairRounds: 1, durationMs: 1000,
      operations: [operation, {...operation, id: "E2", target: "npm run build", exitCode: 1, error: true}],
      commandChecks: [{...check, state: "failed", evidenceId: "E2", preview: "npm run build"}, check]},
    planned, {...planned, status: "answered"}, {...planned, status: "steered", stage: "execute"},
    {...planned, status: "partial", totals: { planner: role, executor: { ...role, calls: 0 } }},
  ];
  const entries = examples.flatMap((details, index) => [user(String(index)), receipt(details), receipt(details)]);
  const { execution } = summarizeBranch(entries);
  assert.deepEqual(execution, {
    tasks: 3, firstPass: 1, afterRepair: 1, withRepairs: 2, notAccepted: 1, unknownRounds: 0,
    elapsedMs: 6000, timed: 3, commands: 4,
    checks: {passed: 2, failed: 1, missing: 0, stale: 1, interrupted: 0, unverified: 0},
  });
  const en = branchStatsText(entries, t("en"));
  assert.match(en, /Delegated 3 · First-pass accepts 1 · Not accepted 1 · Accepted after repair 1\/2 · Average 2.0s excluding approval/);
  assert.match(en, /Required commands 4 · Passed 2 · Outdated after changes 1 · Failed 1/);
  assert.match(branchStatsText(entries, t("zh")), /进入执行 3.*首轮通过 1.*返工后通过 1\/2.*扣除确认等待/);
  assert.doesNotMatch(en, /PRIVATE|npm test|Needs rerun/);
  assert.doesNotMatch(branchStatsText(entries.slice(9), t("en")), /Delegated|Required commands/);
  const historical = [user("historical"), receipt({...base, status: "accepted", commandChecks: undefined,
    repairRounds: undefined, durationMs: undefined})];
  assert.match(branchStatsText(historical, t("en")), /First-pass accepts 0.*unknown round 1/);
  assert.doesNotMatch(branchStatsText(historical, t("en")), /Average|NaN/);
});

test("audit keeps earlier writes and failed changes visible after a long series of reads", () => {
  const operations = [
    {id: "E1", tool: "write", target: "start.txt", workspaceEffect: "write", error: false},
    {id: "E2", tool: "bash", target: "update", workspaceEffect: "changed", error: true, exitCode: 7},
    {id: "E3", tool: "custom", target: "verify", workspaceEffect: "unknown", error: true},
    ...Array.from({length: 20}, (_, i) => ({id: "E" + (i + 4), tool: "read", target: "file" + i, error: false})),
  ];
  const details = {...base, commandChecks: [], operations};
  const text = taskAuditText([receipt(details)], 1, t("en"));
  assert.match(text, /E1 write start.txt · Write completed/);
  assert.match(text, /E2 bash update \(failed\) · exit 7 · Workspace change detected/);
  assert.match(text, /E3 custom verify.*Workspace impact unknown/);
  assert.match(text, /E23 read file19/);
  assert.equal(text.match(/  E\d+ /g).length, 6);
  assert.doesNotMatch(text, /E4 read file0/);
  assert.equal(usableReceipt({...details, operations: [{...operation, workspaceEffect: "invented"}]}), false);
});
