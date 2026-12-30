import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertFinalStream, isPublicDelta, modeFixture, modeReceipt, notice, publicText, root, startRpc, waitForRpcEvent } from "./pi-fixture.mjs";

test("RPC streams genuine public answer snapshots and live Bash output through the outer tool", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-live-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, PI_CODING_AGENT_DIR: join(cwd, "config"), PI_OFFLINE: "1", PI_TELEMETRY: "0",
    PI_ORCHESTRATOR_LANG: "en", ORCHESTRATOR_TEST: "live-run" };
  const { promptAndSettle, events, command } = startRpc(t, cwd, env, [
    "--orchestrator-stream", "off",
    "-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session", "-e", root, "-e", join(root, "test/models.ts"),
    "--model", "orchestrator", "--orchestrator-planner", "fixture-p/p", "--orchestrator-executor", "fixture-e/e",
  ]);
  const snapshots = () => events.filter(e => e.type === "tool_execution_update" && e.toolName === "orchestrate_run")
    .map(e => e.partialResult);
  const [start, answer] = await promptAndSettle("Explain recursion.");
  assert.equal(start.stopReason, "toolUse");
  const full = answer.content[0].text;
  assert.match(full, /first paragraph.*base case/);
  const preview = snapshots().filter(p => p.details.answerPreview);
  assert.ok(new Set(preview.map(p => p.details.answerPreview)).size > 1);
  assert.ok(preview.every(p => full.startsWith(p.details.answerPreview) && p.content[0].text.includes(p.details.answerPreview)));
  assert.ok(preview[0].details.answerPreview.length < full.length);
  assert.equal(events.filter(e => e.type === "message_update" && e.assistantMessageEvent.type === "text_delta")
    .map(e => e.assistantMessageEvent.delta).join(""), full);
  const [, reviewed] = await promptAndSettle("Run the build check.");
  assert.equal(reviewed.content[0].text, "Build checked.");
  const logs = snapshots().filter(p => p.details.toolProgress?.name === "bash");
  assert.ok(logs.length >= 2, JSON.stringify(logs.map(p => p.details.toolProgress)));
  assert.match(logs[0].content[0].text, /Building now/);
  assert.doesNotMatch(logs[0].details.toolProgress.output, /PASS 42/);
  assert.match(logs.at(-1).details.toolProgress.output, /PASS 42/);
  const bashEnd = events.findIndex(e => e.type === "tool_execution_end" && e.toolName === "bash");
  assert.ok(events.findIndex(e => e.partialResult === logs[0]) < bashEnd);
  for (const stage of ["execute", "review"]) {
    const next = events.slice(bashEnd + 1).map(e => e.partialResult?.details)
      .find(d => d?.stage === stage && d.modelState?.phase === "waiting");
    assert.equal(next.recentOutput.id, "E1");
    assert.match(next.recentOutput.output, /Building now\nPASS 42/);
    assert.equal(next.toolProgress, undefined);
  }
  assert.deepEqual([...new Set(snapshots().map(p => p.details.stage))], ["plan", "execute", "review"]);
  const { messages } = await command("get_messages");
  assert.doesNotMatch(JSON.stringify(messages), /answerPreview|toolProgress|streamingPreview|recentOutput/);
  assert.deepEqual(messages.filter(m => m.role === "assistant" && m.stopReason === "stop").map(m => m.content[0].text),
    [full, "Build checked."]);
});

test("RPC continues an accepted engineering turn after reopen and isolates the forked branch", async t => {
  const { args, cwd, env, sample } = modeFixture(t, "accepted-resume", "auto");
  writeFileSync(sample, "EXECUTOR_SOURCE");
  args.splice(args.indexOf("--no-session"), 1, "--session", join(cwd, "project.jsonl"));
  const first = startRpc(t, cwd, env, args);
  const complete = await first.promptAndSettle("Inspect sample.");
  assert.equal(complete.at(-1).content[0].text, "SAVED_ANSWER");
  const accepted = modeReceipt(first.events)[0];
  assert.equal(accepted.status, "accepted");
  const recorded = readFileSync(join(cwd, "project.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const delivery = recorded.find(e => e.customType === "pi-orchestrator.delivery").data;
  assert.equal(delivery.status, "streamed");
  assert.equal(delivery.runId, first.events.find(e => e.message?.role === "toolResult").message.toolCallId);
  const billed = recorded.reduce((total, e) => total + (e.type === "usage" ? e.usage.totalTokens :
    e.message?.role === "assistant" ? e.message.usage.totalTokens : 0), 0);
  assert.ok(billed > 0);
  assert.equal(billed, delivery.planner.usage.totalTokens);
  const next = startRpc(t, cwd, { ...env, ORCHESTRATOR_REOPEN: "1" }, args);
  const restored = await next.promptAndSettle("PREVIOUS_BRANCH follow-up");
  assert.equal(restored.at(-1).content[0].text, "PREVIOUS_BRANCH restored.");
  const receipt = modeReceipt(next.events).at(-1);
  assert.equal(receipt.historyChange, "restore");
  assert.equal(receipt.totals.planner.calls, 2);
  assert.equal(receipt.sessionTokens, accepted.sessionTokens + billed + receipt.totals.planner.usage.totalTokens);
  const { messages } = await next.command("get_fork_messages");
  const fork = await next.command("fork", { entryId: messages.find(m => m.text.includes("PREVIOUS_BRANCH")).entryId });
  assert.equal(fork.cancelled, false);
  const branch = await next.promptAndSettle("NEW_BRANCH follow-up");
  assert.equal(branch.at(-1).content[0].text, "Branch restored.");
  const forked = modeReceipt(next.events).at(-1);
  assert.equal(forked.historyChange, "branch");
  assert.equal(forked.sessionTokens, accepted.sessionTokens + billed + forked.totals.planner.usage.totalTokens);
});
test("Pi verifies both commands on a 2,001-path worktree and stores only the approved reply after drift", t => {
  const {args, cwd, env} = modeFixture(t, "public-guarded");
  const repo = join(cwd, "repo");
  mkdirSync(repo);
  assert.equal(spawnSync("git", ["init", "-q"], {cwd: repo}).status, 0);
  for (let i = 0; i < 2001; i++) writeFileSync(join(repo, "file-" + i), "x");
  const file = join(cwd, "session.jsonl");
  args.splice(args.indexOf("--no-session"), 1, "--session", file);
  const run = spawnSync("pi", [...args, "--mode", "json", "-p", "Run both checks."], {
    cwd: repo, env, encoding: "utf8", timeout: 20000,
  });
  assert.equal(run.status, 0, run.stderr);
  const events = run.stdout.trim().split("\n").map(JSON.parse);
  const [receipt] = modeReceipt(events);
  assert.equal(receipt.status, "accepted");
  assert.deepEqual(receipt.operations.map(op => [op.tool, op.exitCode]), [["bash", 0], ["bash", 0]]);
  assert.deepEqual(receipt.commandChecks.map(check => check.state), ["passed", "passed"]);
  assertFinalStream(events, "Checks: 2 passed. No files changed.");
  const session = readFileSync(file, "utf8");
  assert.doesNotMatch(session, /3 passed|Modified README/);
  const saved = session.trim().split("\n").map(JSON.parse);
  const delivery = saved.find(e => e.customType === "pi-orchestrator.delivery").data;
  assert.equal(delivery.status, "fallback");
  assert.equal(delivery.approvedText, true);
  assert.ok(delivery.metric.textDeltas > 0);
  assert.equal(delivery.planner.calls, 1);
});

test("JSON streams an actual post-receipt reply by default and bills it once", t => {
  const {args, cwd, env} = modeFixture(t, "public-direct");
  const file = join(cwd, "session.jsonl");
  args.splice(args.indexOf("--no-session"), 1, "--session", file);
  const result = spawnSync("pi", [...args, "--mode", "json", "-p", "Explain recursion."], {
    cwd, env, encoding: "utf8", timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr);
  const events = result.stdout.trim().split("\n").map(JSON.parse);
  const detailed = "Recursion means a function calls itself.\nThe base case stops the recursion. 递归需要终止条件。";
  assertFinalStream(events, detailed);
  const entries = readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
  const bill = entries.filter(e => e.customType === "pi-orchestrator.delivery").map(e => e.data);
  assert.equal(bill.length, 1);
  assert.equal(bill[0].status, "streamed");
  assert.equal(bill[0].metric.textDeltas, events.filter(isPublicDelta).length);
  assert.ok(Number.isFinite(bill[0].metric.firstTextMs));
  assert.ok(bill[0].timing.firstReplyMs >= bill[0].metric.firstTextMs);
  assert.ok(bill[0].timing.firstProgressMs <= bill[0].timing.firstReplyMs);
  assert.equal(bill[0].planner.calls, 1);
  assert.ok(bill[0].planner.usage.totalTokens > 0);
  const message = entries.findLast(e => e.message?.role === "assistant").message;
  const added = entries.filter(e => e.type === "usage").reduce((total, e) => total + e.usage.totalTokens, 0);
  assert.equal(message.usage.totalTokens + added, bill[0].planner.usage.totalTokens);
  assert.equal(entries.filter(e => e.message?.content?.[0]?.text === detailed).length, 1);
  assert.doesNotMatch(JSON.stringify(entries), /PRIVATE_THINKING/);
});

test("RPC streams only validated replies across direct, read-only, repair and blocked turns", async t => {
  const {args, cwd, env, sample} = modeFixture(t, "public-success");
  writeFileSync(sample, "TOOL_SECRET");
  const {events, promptAndSettle, notifications, command} = startRpc(t, cwd, env, args);
  const ask = async (question, expected) => {
    const begin = events.length;
    const first = waitForRpcEvent(notifications, isPublicDelta);
    const turn = promptAndSettle(question);
    const chunk = await first;
    assert.ok(chunk.assistantMessageEvent.delta.length < expected.length);
    assert.ok(!events.slice(begin).some(e => e.type === "agent_settled"));
    await turn;
    const trace = events.slice(begin);
    assertFinalStream(trace, expected);
    const status = trace.filter(e => e.method === "setStatus").map(e => e.statusText ?? "");
    assert.ok(status.some(line => line.includes("Waiting for the Planner")));
    assert.ok(status.some(line => line.includes("Planner is preparing")));
    assert.ok(status.some(line => line.includes("Planner is writing")));
    assert.doesNotMatch(status.at(-1), /Planner is|Checking cited files/);
    if (question === "Read sample.txt.") assert.ok(status.includes("Checking cited files"));
    return modeReceipt(trace)[0];
  };
  const direct = await ask("Explain recursion.", "Recursion means a function calls itself.\nThe base case stops the recursion. 递归需要终止条件。");
  assert.equal(direct.totals.executor.calls, 0);
  await command("prompt", {message: "/orchestrator stats"});
  assert.match(notice(events), /Planner.*2 calls/);
  assert.match(notice(events), /Direct replies · P50\/P95[\s\S]*Request to first text .*\(n=1\)/);
  await command("prompt", {message: "/orchestrator status"});
  assert.match(notice(events), /Reply streamed.*First text.*[0-9]+ text deltas/);
  await command("prompt", {message: "/orchestrator audit"});
  assert.match(notice(events), /Reply streamed.*First text.*[0-9]+ text deltas/);
  const analysis = await ask("Read sample.txt.", "The entry point in sample.txt is main. It invokes the parser.");
  assert.equal(analysis.historyChange, undefined);
  assert.equal(analysis.totals.executor.calls, 0);
  assert.ok(analysis.sessionTokens > direct.sessionTokens + analysis.totals.planner.usage.totalTokens);
  const work = await ask("Delegate another inspection.", "Verified the entry point in sample.txt after a second check.");
  assert.equal(work.status, "accepted");
  assert.equal(work.repairRounds, 1);
  assert.deepEqual(work.checks[0].evidence, ["E3"]);
  const before = events.length;
  const [,blocked] = await promptAndSettle("Delegate a blocked check.");
  assert.match(blocked.content[0].text, /Not accepted.*Missing permission/);
  assert.equal(events.slice(before).filter(isPublicDelta).length, 1);
  assert.equal(modeReceipt(events).at(-1).delivery, undefined);
  await ask("New question.", "This is a new question after the blocker.");
});

for (const reason of ["error", "tool", "length", "broken"]) {
  test("RPC handles public reply " + reason + " without disclosing arguments, repeating text or replaying work", async t => {
    const {args, cwd, env} = modeFixture(t, "public-" + reason);
    const {events, promptAndSettle, command} = startRpc(t, cwd, env, args);
    const [,answer] = await promptAndSettle("Explain recursion.");
    if (reason === "error" || reason === "tool") {
      assert.equal(answer.stopReason, "stop");
      assert.equal(publicText(events), "A function may call itself.");
    } else {
      assert.equal(answer.stopReason, "error");
      assert.deepEqual(answer.content, []);
      assert.equal(publicText(events), "Unfinished body.");
      assert.ok(!events.some(e => e.assistantMessageEvent?.type === "text_end"));
    }
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE_ERROR|PRIVATE_ARGUMENT|unexpected.txt/);
    assert.equal(existsSync(join(cwd, "unexpected.txt")), false);
    assert.equal(modeReceipt(events).length, 1);
    assert.doesNotMatch(JSON.stringify(await command("get_messages")), /Unfinished body/);
    const [,next] = await promptAndSettle("Follow up.");
    assert.equal(next.content[0].text, "Follow-up received exactly once.");
  });
}

for (const reason of ["cancel", "steer", "stale", "timeout"]) {
  test("RPC discards a streamed draft on " + reason + " and never persists it", async t => {
    const {args, cwd, env, sample} = modeFixture(t, "public-" + reason, undefined, reason === "timeout" ? {deadlineSeconds: 1} : {});
    const file = join(cwd, "session.jsonl");
    args.splice(args.indexOf("--no-session"), 1, "--session", file);
    writeFileSync(sample, "Original file.");
    const {events, promptAndSettle, command, notifications} = startRpc(t, cwd, env, args);
    const first = waitForRpcEvent(notifications, isPublicDelta);
    const turn = promptAndSettle("Explain recursion.");
    await first;
    if (reason === "cancel") await command("abort");
    else if (reason === "steer") await command("steer", {message: "Follow up."});
    else if (reason === "stale") writeFileSync(sample, "File changed during delivery.");
    const answers = await turn;
    assert.deepEqual(answers[1].content, []);
    if (reason === "stale") assert.match(answers[1].errorMessage, /file changed/);
    if (reason === "cancel") assert.equal(answers[1].stopReason, "aborted");
    if (reason === "timeout") assert.match(answers[1].errorMessage, /deadline expired during delivery/);
    if (reason === "steer") assert.equal(answers.at(-1).content[0]?.text, "Follow-up received exactly once.");
    assert.doesNotMatch(readFileSync(file, "utf8"), /Unfinished body|Partial about file/);
    assert.doesNotMatch(JSON.stringify(await command("get_messages")), /Unfinished body|Partial about file/);
    assert.equal(events.filter(e => e.type === "auto_retry_start").length, 0);
  });
}

test("RPC retains reviewed work after mid-reply failure without repeating the write", async t => {
  const {args, cwd, env, sample} = modeFixture(t, "public-work-broken");
  const {events, promptAndSettle, command} = startRpc(t, cwd, env, args);
  const [,first] = await promptAndSettle("Write OK to sample.txt and verify it.");
  assert.equal(modeReceipt(events)[0].status, "accepted");
  assert.equal(first.stopReason, "error");
  assert.deepEqual(first.content, []);
  assert.equal(readFileSync(sample, "utf8"), "OK");
  assert.equal(publicText(events), "Verified the change");
  await command("prompt", {message: "/orchestrator audit"});
  assert.match(notice(events), /Accepted.*Draft discarded.*sample.txt/s);
  assert.doesNotMatch(JSON.stringify(await command("get_messages")), /"Verified the change"|PRIVATE_ERROR/);
  const [,next] = await promptAndSettle("Did the change go through?");
  assert.equal(next.content[0].text, "The previous change was verified once.");
  assert.equal(modeReceipt(events).flatMap(d => d.operations).filter(op => op.tool === "write").length, 1);
  assert.equal(modeReceipt(events).at(-1).totals.executor.calls, 0);
  assert.ok(!events.some(e => e.type === "auto_retry_start"));
});

test("RPC changes the persistent streaming preference and honors process overrides", async t => {
  const {args, cwd, env, path} = modeFixture(t, "public-off");
  const {command, events, promptAndSettle} = startRpc(t, cwd, env, args);
  const set = async value => {
    await command("prompt", {message: "/orchestrator config stream " + value});
    return JSON.parse(readFileSync(path, "utf8")).streamFinal;
  };
  assert.equal(await set("off"), false);
  const [,one] = await promptAndSettle("First.");
  assert.equal(one.content[0].text, "A function may call itself.");
  assert.equal(modeReceipt(events)[0].delivery, undefined);
  assert.equal(await set("on"), true);
  const start = events.length;
  const [,second] = await promptAndSettle("Second.");
  assert.match(second.content[0].text, /base case/);
  assertFinalStream(events.slice(start), second.content[0].text);
  const other = startRpc(t, cwd, env, [...args, "--orchestrator-stream", "off"]);
  await other.promptAndSettle("First.");
  assert.equal(modeReceipt(other.events)[0].delivery, undefined);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).streamFinal, true);
});
test("Pi terminal paints the beginning of an assistant reply and discards the draft on Escape", t => {
  if (spawnSync("expect", ["-v"]).error?.code === "ENOENT") return t.skip("requires Expect for a pseudo-terminal");
  const {cwd, env} = modeFixture(t, "public-cancel");
  const run = spawnSync("expect", [join(root, "test/interactive-stream.exp"), root], {
    cwd, encoding: "utf8", timeout: 22000, env: {...env, TERM: "xterm-256color"},
  });
  assert.equal(run.status, 0, run.stderr || run.error?.message);
  const saved = readFileSync(join(cwd, "stream.jsonl"), "utf8");
  assert.doesNotMatch(saved, /Unfinished body/);
  assert.equal(saved.trim().split("\n").map(JSON.parse).find(e => e.customType === "pi-orchestrator.delivery").data.status, "interrupted");
});
test("plain print mode consumes the complete control answer without a hidden extra request", t => {
  const {args, cwd, env} = modeFixture(t, "public-direct");
  const file = join(cwd, "print.jsonl");
  args.splice(args.indexOf("--no-session"), 1, "--session", file);
  const run = spawnSync("pi", [...args, "-p", "Question."], {cwd, env, encoding: "utf8", timeout: 12000});
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "A function may call itself.");
  const session = readFileSync(file, "utf8");
  assert.doesNotMatch(session, /pi-orchestrator\.delivery|orchestrator-reply/);
});
