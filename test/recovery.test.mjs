import assert from "node:assert/strict";
import { test } from "node:test";
import { t } from "../src/i18n.ts";
import { localProvider } from "../src/provider.ts";
import {
  applyRecovery, cancellationEntry, cancellationRecord, latestTask, recoveryLines, replayResult, startEntry,
} from "../src/session-recovery.ts";
import { lastResult, summarizeBranch } from "../src/session-stats.ts";
import { captureTaskSnapshot } from "../src/task-input.ts";
import { emptyUsage } from "../src/workflow-state.ts";

const marker = runId => ({ type: "custom", customType: startEntry, data: { runId, userEntryId: "user-" + runId } });
const cancelled = data => ({ type: "custom", customType: cancellationEntry, data });
const previous = (status, operations = []) => {
  const role = { calls: 1, model: "fixture", usage: emptyUsage() };
  return { type: "message", message: { role: "toolResult", toolName: "orchestrate_run", toolCallId: status,
    content: [{ type: "text", text: "PUBLIC" }], details: { status, operations, totals: { executor: role, planner: role } } } };
};

test("only the matching receipt after this user's start marker may be replayed", () => {
  const result = previous("accepted");
  const start = marker("accepted");
  const userId = start.data.userEntryId;
  const branch = [start, result, previous("answered")];
  assert.equal(replayResult(branch, "different-user"), undefined);
  assert.deepEqual(replayResult(branch, userId), { content: result.message.content, details: result.message.details });
  for (const incomplete of [
    [start], [result, start], [start, previous("answered")],
    [start, { ...result, message: {...result.message, isError: true} }],
    [start, { ...result, message: {...result.message, toolName: "read"} }],
    [{ ...start, data: {userEntryId: userId} }],
  ]) assert.throws(() => replayResult(incomplete, userId), { message: t().ext.interruptedPrevious });
  const corrupt = previous("accepted", [null]);
  assert.throws(() => replayResult([...branch, corrupt], userId), { message: t().provider.invalidResult });
});

test("dispatch withholds contradictory results, preserving paired replies when Pi omits details", async () => {
  const pending = new Map();
  const provider = localProvider(pending, {contextWindow: 8192, maxTokens: 128});
  const model = {id: "dispatch", provider: "orchestrator", api: "pi-orchestrator-local"};
  const call = {type: "toolCall", id: "accepted", name: "orchestrate_run", arguments: {runId: "accepted"}};
  const request = { role: "assistant", provider: "orchestrator", content: [call] };
  const result = previous("accepted", [{tool: "bash", id: "E1", exitCode: 7, error: true}]);
  const deliver = message => provider.streamSimple(model, { messages: [request, message] }).result();
  Object.assign(result.message.details, {
    criteria: ["Pass tests"], checks: [{criterion: "C1", evidence: ["E1"]}],
    commandChecks: [{criterion: "C1", tool: "bash", preview: "run tests", state: "passed", evidenceId: "E1"}],
  });
  const refused = await deliver(result.message);
  assert.equal(refused.stopReason, "error");
  assert.equal(refused.errorMessage, t().provider.invalidResult);
  assert.deepEqual(refused.content, []);
  assert.throws(() => replayResult([marker("accepted"), result], "user-accepted"), {message: t().provider.invalidResult});
  Object.assign(result.message.details.operations[0], {exitCode: 0, error: false});
  for (const details of [result.message.details, undefined, previous("answered").message.details]) {
    const answer = await deliver({...result.message, details});
    assert.equal(answer.stopReason, "stop");
    assert.deepEqual(answer.content, result.message.content);
  }
  assert.equal((await deliver({...result.message, toolCallId: "other"})).stopReason, "error");
  assert.equal(pending.size, 0);
});

test("only the latest matching cancellation can replace the previous branch outcome", () => {
  const success = previous("accepted");
  const data = { runId: "a", stage: "execute", actions: ["E1 bash curl --token abc"] };
  const interrupted = [success, marker("a"), cancelled(data), {type: "message", message: {
    role: "toolResult", toolName: "orchestrate_run", toolCallId: "a", isError: true,
  }}];
  const latest = latestTask(interrupted);
  assert.equal(latest.kind, "cancelled");
  assert.doesNotMatch(JSON.stringify(latest), /abc/);
  assert.equal(lastResult(interrupted), undefined);
  assert.equal(lastResult([success]).status, "accepted");
  assert.equal(summarizeBranch(interrupted).tasks, 1);
  assert.match(recoveryLines(latest, t("zh")).join("\n"), /已取消.*执行[\s\S]*E1 bash/);
  const after = [...interrupted, marker("b"), previous("answered")];
  assert.equal(lastResult(after).status, "answered");
  const snapshot = {history: [], system: ""};
  applyRecovery(snapshot, after);
  assert.equal(snapshot.recoveryNote, undefined);
  for (const bad of [null, {...data, runId: "other"}, {...data, stage: "wrong"}, {...data, actions: [3]},
    {...data, actions: Array(7).fill("overflow")}]) {
    const branch = [success, marker("a"), cancelled(bad), previous("partial", [null])];
    assert.equal(latestTask(branch).kind, "incomplete");
    applyRecovery(snapshot, branch);
    assert.match(snapshot.recoveryNote, /check current state/);
    assert.doesNotMatch(snapshot.recoveryNote, /abc|overflow/);
  }
});

test("cancellation keeps only bounded labels for possible changes, including completed writes", () => {
  const readOnlyTools = new Set(["preview", "bash", "write"]);
  const operations = Array.from({length: 9}, (_, i) => ({ id: "E" + (i + 1), tool: "write", target: "f" + i }));
  const record = cancellationRecord("a", "review", [
    ...operations, { id: "E10", tool: "bash", target: "echo --token secretValue\x1b[33m " + "y".repeat(200),
      state: "interrupted", interruptedCommand: "FULL_COMMAND", interruptedTarget: "FULL_TARGET" },
    { id: "E11", tool: "read", target: "READ_ONLY" }, { id: "E12", tool: "preview", target: "READ_ONLY" },
  ], readOnlyTools);
  assert.equal(record.actions.length, 6);
  assert.equal(record.actions[0], "E5 write f4");
  assert.equal(record.actions.at(-1).length, 160);
  assert.doesNotMatch(JSON.stringify(record), /READ_ONLY|secretValue|FULL_|u001b/);
  const planOnly = [marker("a"), cancelled(cancellationRecord("a", "plan", [], readOnlyTools))];
  assert.match(recoveryLines(latestTask(planOnly), t("en")).join("\n"), /No potentially mutating/);
  const snapshot = {history: [], system: ""};
  applyRecovery(snapshot, planOnly);
  assert.equal(snapshot.recoveryNote, undefined);
});

test("timeout recovery survives host compaction, validates interrupted records and clears after a new receipt", () => {
  const timeout = previous("partial", [
    {id: "E1", tool: "bash", state: "interrupted", interruptedCommand: "precise  command"},
    {id: "E2", tool: "write", state: "interrupted", interruptedTarget: "exact  file"},
    {id: "E3", tool: "bash", interruptedCommand: "NOT_INTERRUPTED"},
    {id: "E4\nINJECT", tool: "bash", state: "interrupted", interruptedCommand: "MALFORMED"},
  ]);
  const snapshot = captureTaskSnapshot([timeout.message]);
  assert.equal(snapshot.history.length, 0);
  assert.equal(snapshot.interruptedCommand.command, "precise  command");
  assert.equal(snapshot.interruptedTargets[0].target, "exact  file");
  const packed = captureTaskSnapshot([]);
  applyRecovery(packed, [timeout, {type: "compaction", summary: "compressed"}]);
  assert.deepEqual(packed, snapshot);
  applyRecovery(snapshot, [timeout]);
  assert.equal(snapshot.interruptedTargets.length, 1);
  const clean = captureTaskSnapshot([timeout.message, previous("planned").message]);
  assert.equal(clean.interruptedTargets, undefined);
  assert.equal(clean.interruptedCommand, undefined);
});
