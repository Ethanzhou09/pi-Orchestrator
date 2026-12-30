import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { resolveStageStates } from "../src/workflow-state.ts";
import { confirmation, modeFixture, modeReceipt, notice, root, startRpc, waitForRpcEvent } from "./pi-fixture.mjs";

test("RPC stats pairs separates the two directions after a live role swap and runs locally", async t => {
  const {args, cwd, path, env, sample} = modeFixture(t, "pair-stats", undefined, {
    planner: {provider: "fixture-p", id: "p", thinkingLevel: "off"},
    executor: {provider: "fixture-e", id: "e", thinkingLevel: "off"},
  });
  writeFileSync(sample, "PRIVATE_SAMPLE");
  const {events, command, promptAndSettle} = startRpc(t, cwd, env, args.slice(0, args.indexOf("--orchestrator-planner")));
  const query = async sub => {
    const before = events.length;
    await command("prompt", {message: "/orchestrator " + sub});
    const recent = events.slice(before);
    assert.equal(recent.some(e => e.type === "agent_start" || e.type === "tool_execution_start"), false);
    return notice(recent);
  };
  assert.match(await query("stats pairs"), /No delegated results/);
  for (const sub of ["stats pair", "stats pairs extra"]) assert.match(await query(sub), /Usage/);
  await promptAndSettle("Read sample.txt.");
  assert.match(await query("stats pairs"), /1 model pair · Planner & Reviewer → Executor/);
  await query("swap");
  await promptAndSettle("Inspect sample.txt again.");
  assert.deepEqual(modeReceipt(events).map(item => item.status), ["accepted", "partial"]);
  const profile = readFileSync(path, "utf8");
  const pairs = await query("stats pairs");
  assert.match(pairs, /2 model pairs/);
  assert.match(pairs, /fixture-p\/p → fixture-e\/e\s+Delegated 1 · First-pass accepts 1 · Not accepted 0/);
  assert.match(pairs, /fixture-e\/e → fixture-p\/p\s+Delegated 1 · First-pass accepts 0 · Not accepted 1/);
  assert.doesNotMatch(pairs, /PRIVATE_SAMPLE|sample.txt|follow-up|First pair/);
  assert.match(await query("stats"), /Delegated 2 · First-pass accepts 1 · Not accepted 1/);
  assert.equal(readFileSync(path, "utf8"), profile);
});

for (const mode of ["plan", "ask"]) {
  test("Pi headless " + mode + " returns one validated plan with exact checks and no executor", t => {
    const {args, cwd, env, path} = modeFixture(t, "required-command", mode);
    const output = spawnSync("pi", [...args, "--mode", "json", "-p", "Run the exact command."], {cwd, env, encoding: "utf8", timeout: 15000});
    assert.equal(output.status, 0, output.stderr);
    const events = output.stdout.trim().split("\n").map(line => JSON.parse(line));
    const [details] = modeReceipt(events);
    assert.equal(details.status, "planned");
    assert.equal(details.executionMode, mode);
    assert.equal(details.approval?.decision, mode === "ask" ? "unavailable" : undefined);
    assert.equal(details.stage, "plan");
    assert.equal(details.totals.executor.calls, 0);
    assert.deepEqual(details.operations, []);
    assert.deepEqual(resolveStageStates(details), {plan: "done", execute: "pending", review: "pending"});
    const outputText = events.filter(e => e.type === "message_end" && e.message.role === "assistant" && e.message.stopReason === "stop");
    assert.equal(outputText.length, 1);
    const text = outputText[0].message.content[0].text;
    assert.match(text, /executor did not start/);
    assert.match(text, /C1 · Check succeeds/);
    assert.ok(text.includes("C1 · bash · " + JSON.stringify("printf '%s\\n' verified")));
    assert.doesNotMatch(text, /C2|PRIVATE/);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {version: 1});
  });
}

test("Pi rejects an unknown execution mode before dispatch", t => {
  const {args, cwd, env, sample} = modeFixture(t, "success", "typo");
  const output = spawnSync("pi", [...args, "-p", "Update sample.txt."], {cwd, env, encoding: "utf8", timeout: 15000});
  assert.notEqual(output.status, 0);
  assert.match(output.stdout + output.stderr, /auto, ask, plan or reviewed/);
  assert.equal(existsSync(sample), false);
});

for (const mode of ["ask", "plan"]) {
  test("RPC " + mode + " answers questions without a dialog or an executor call", async t => {
    const {args, cwd, env} = modeFixture(t, "direct", mode);
    const {events, promptAndSettle} = startRpc(t, cwd, env, args);
    const replies = await promptAndSettle("Explain recursion.");
    assert.equal(replies.at(-1).content[0].text, "Direct fixture.");
    assert.equal(events.filter(confirmation).length, 0);
    assert.equal(modeReceipt(events)[0].totals.executor.calls, 0);
  });
}

for (const approved of [false, true]) {
  test("RPC approval " + (approved ? "covers the repair loop once" : "can keep the plan without a write"), async t => {
    const {args, cwd, env, sample} = modeFixture(t, "repair", undefined, {executionMode: "ask"});
    const {events, command, notifications, respond, promptAndSettle} = startRpc(t, cwd, env, args);
    // UI requests and progress travel through separate host channels. Either may arrive first.
    const waiting = Promise.all([
      waitForRpcEvent(notifications, confirmation),
      waitForRpcEvent(notifications, e => e.partialResult?.details?.approvalStartedAt !== undefined),
    ]);
    const replies = promptAndSettle("Update sample.txt.");
    const [dialog] = await waiting;
    assert.match(dialog.message, /fixture-e\/e.*3 repair rounds/);
    assert.match(dialog.message, /1\. Update sample\.txt[\s\S]*C1 · sample\.txt contains OK/);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE_PLAN|PRIVATE_REPORT/);
    assert.equal(existsSync(sample), false);
    await command("prompt", {message: "/orchestrator status"});
    assert.match(notice(events), /Current task.*Waiting for plan approval/);
    assert.match(notice(events), /Execution mode · ask/);
    respond(dialog, {confirmed: approved});
    const text = (await replies).at(-1).content[0].text;
    assert.equal(events.filter(confirmation).length, 1);
    const [details] = modeReceipt(events);
    assert.equal(details.approval.decision, approved ? "approved" : "declined");
    assert.ok(details.approval.waitMs >= 0 && details.approval.waitMs <= details.durationMs);
    if (approved) {
      assert.equal(text, "Reviewed fixture.");
      assert.equal(details.status, "accepted");
      assert.equal(details.repairRounds, 1);
      assert.equal(readFileSync(sample, "utf8"), "OK");
    } else {
      assert.match(text, /Plan kept.*executor did not start/);
      assert.equal(details.status, "planned");
      assert.equal(details.totals.executor.calls, 0);
      assert.equal(existsSync(sample), false);
      await command("prompt", {message: "/orchestrator stats"});
      assert.match(notice(events), /Accepted 0.*Not accepted 0.*Plan only 1/);
    }
    await command("prompt", {message: "/orchestrator status"});
    assert.match(notice(events), /Approval wait/);
  });
}

test("RPC a late approval after steering cannot start the original plan", async t => {
  const {args, cwd, env} = modeFixture(t, "steer", "ask");
  const {events, notifications, command, respond, promptAndSettle} = startRpc(t, cwd, env, args);
  const waiting = waitForRpcEvent(notifications, confirmation);
  const replies = promptAndSettle("Run slow check.");
  const dialog = await waiting;
  await command("steer", {message: "STEER_OVERRIDE"});
  respond(dialog, {confirmed: true});
  assert.equal((await replies).at(-1).content[0].text, "Steered fixture OK.");
  const receipts = modeReceipt(events);
  assert.deepEqual(receipts.map(r => r.status), ["steered", "answered"]);
  assert.equal(receipts[0].approval.decision, "interrupted");
  assert.ok(receipts.every(r => !r.totals.executor.calls && !r.operations.length));
});

test("RPC the task deadline includes approval wait and ignores late approval", async t => {
  const {args, cwd, env, sample} = modeFixture(t, "success", "ask", {deadlineSeconds: 1});
  const {events, notifications, respond, command, promptAndSettle} = startRpc(t, cwd, env, args);
  const waiting = waitForRpcEvent(notifications, confirmation);
  const replies = promptAndSettle("Update sample.txt.");
  const dialog = await waiting;
  assert.match((await replies).at(-1).content[0].text, /timed out/i);
  respond(dialog, {confirmed: true});
  await command("prompt", {message: "/orchestrator status"});
  const [details] = modeReceipt(events);
  assert.equal(details.approval.decision, "interrupted");
  assert.equal(details.status, "partial");
  assert.equal(details.totals.executor.calls, 0);
  assert.equal(existsSync(sample), false);
  assert.match(notice(events), /Approval wait/);
});

test("RPC mode changes use saved settings, report process overrides and preserve unknown fields", async t => {
  const {args, cwd, env, path, sample} = modeFixture(t, "success", "plan", {future: 1});
  const {events, command, promptAndSettle} = startRpc(t, cwd, env, args, {
    select: event => event.options.find(option => /Execution mode|^ask ·/.test(option)),
  });
  const saved = () => JSON.parse(readFileSync(path, "utf8"));
  const send = async value => {
    await command("prompt", {message: "/orchestrator " + value});
    return notice(events);
  };
  assert.match(await send("config"), /ask .*--orchestrator-mode plan/s);
  assert.equal(saved().executionMode, "ask");
  assert.match(await send("config mode maybe"), /auto, ask, plan or reviewed/);
  assert.equal(saved().executionMode, "ask");
  assert.match(await send("config mode auto timeout 30"), /--orchestrator-mode plan/);
  assert.equal(saved().executionMode, "auto");
  assert.equal(saved().deadlineSeconds, 30);
  assert.equal(saved().future, 1);
  assert.match(await send("status"), /Execution mode · plan/);
  assert.match(await send("help"), /mode <auto\|ask\|plan\|reviewed>/);
  assert.equal(events.filter(e => e.type === "agent_start").length, 0);
  await promptAndSettle("Update sample.txt.");
  assert.equal(modeReceipt(events)[0].status, "planned");
  assert.equal(existsSync(sample), false);
});

for (const approved of [true, false]) {
  test("Pi terminal approval " + (approved ? "runs with an explicit selection" : "keeps the plan by default"), t => {
    if (spawnSync("expect", ["-v"]).error?.code === "ENOENT") return t.skip("requires Expect for a pseudo-terminal");
    const {cwd, env, sample} = modeFixture(t, "success", undefined, {executionMode: "ask"});
    const result = spawnSync("expect", [join(root, "test/interactive-approval.exp"), root, approved ? "run" : "keep"], {
      cwd, env: {...env, TERM: "xterm-256color"}, encoding: "utf8", timeout: 20000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    if (approved) assert.equal(readFileSync(sample, "utf8"), "OK");
    else assert.equal(existsSync(sample), false);
  });
}

test("RPC approval rechecks planner reads, drops old listings and retains the audit trail", async t => {
  const {args, cwd, env, sample} = modeFixture(t, "approval-freshness", "ask");
  writeFileSync(sample, "BEFORE_EDIT");
  writeFileSync(join(cwd, "stable.txt"), "SAME_FILE");
  args.push("--tools", "orchestrate_run,read,ls");
  const {events, notifications, respond, promptAndSettle} = startRpc(t, cwd, env, args);
  const waiting = waitForRpcEvent(notifications, confirmation);
  const replies = promptAndSettle("Verify both files.");
  const dialog = await waiting;
  writeFileSync(sample, "AFTER_EDIT");
  respond(dialog, {confirmed: true});
  assert.equal((await replies).at(-1).content[0].text, "Verified current contents.");
  const [details] = modeReceipt(events);
  assert.equal(details.status, "accepted");
  assert.deepEqual(details.operations.map(op => [op.id, op.tool]), [["E1", "read"], ["E2", "read"], ["E3", "ls"], ["E4", "read"]]);
  assert.deepEqual(details.checks, [{criterion: "C1", evidence: ["E4"]}]);
  assert.equal(readFileSync(sample, "utf8"), "AFTER_EDIT");
});

for (const mode of ["plan", "ask", "auto"]) {
  test("RPC session compaction respects " + mode + " mode before delegation", async t => {
    const {args, cwd, env} = modeFixture(t, "mode-compaction", mode);
    writeFileSync(join(env.PI_CODING_AGENT_DIR, "settings.json"), JSON.stringify({compaction: {keepRecentTokens: 10}}));
    const {events, command, promptAndSettle} = startRpc(t, cwd, env, args);
    for (let step = 1; step <= 2; step++) {
      const replies = await promptAndSettle("Summarize this observation " + step + ". " + "text ".repeat(240));
      assert.equal(replies.at(-1).content[0].text, "Read-only reply.");
    }
    const result = await command("compact");
    assert.match(result.summary, mode === "auto" ? /Executor summarized/ : /Planner summarized/);
    assert.equal(events.filter(confirmation).length, 0);
    assert.equal(modeReceipt(events).length, 2);
    const next = await promptAndSettle("Continue after compacting.");
    assert.equal(next.at(-1).content[0].text, "After compaction.");
    assert.equal(modeReceipt(events).at(-1).historyChange, "manual");
    await command("prompt", {message: "/orchestrator status"});
    assert.match(notice(events), /manual compaction/i);
  });
}

test("RPC an invalid stored mode prompts a settings fix without replacing the model pair", async t => {
  const {args, cwd, env, sample, path} = modeFixture(t, "success", undefined, {executionMode: "typo"});
  args[args.indexOf("--model") + 1] = "fixture-p/p";
  const {command, picks, events, promptAndSettle} = startRpc(t, cwd, env, args);
  await command("set_model", {provider: "orchestrator", modelId: "orchestrator"});
  assert.equal(picks.length, 0);
  assert.match(notice(events), /Execution mode must be/);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {version: 1, executionMode: "typo"});
  await command("prompt", {message: "/orchestrator config mode plan"});
  assert.match(notice(events), /Plan only/);
  const replies = await promptAndSettle("Update sample.txt.");
  assert.match(replies.at(-1).content[0].text, /executor did not start/);
  assert.equal(existsSync(sample), false);
  assert.equal(picks.length, 0);
});

test("RPC previous approval cannot authorize a later turn and the planner remembers a declined plan", async t => {
  const {args, cwd, env, sample} = modeFixture(t, "approval-turns", "ask");
  writeFileSync(sample, "original");
  const {events, notifications, respond, promptAndSettle} = startRpc(t, cwd, env, args);
  const first = waitForRpcEvent(notifications, confirmation);
  const verify = promptAndSettle("Verify the file.");
  const oldDialog = await first;
  respond(oldDialog, {confirmed: true});
  assert.equal((await verify).at(-1).content[0].text, "Verified the file.");
  const second = waitForRpcEvent(notifications, confirmation);
  const replace = promptAndSettle("Replace the file.");
  const newDialog = await second;
  assert.notEqual(oldDialog.id, newDialog.id);
  respond(oldDialog, {confirmed: true});
  respond(newDialog, {cancelled: true});
  assert.match((await replace).at(-1).content[0].text, /executor did not start/);
  const followup = await promptAndSettle("What happened to the second task?");
  assert.equal(followup.at(-1).content[0].text, "The second task stopped after planning.");
  assert.deepEqual(modeReceipt(events).map(r => r.status), ["accepted", "planned", "answered"]);
  assert.equal(events.filter(confirmation).length, 2);
  assert.equal(readFileSync(sample, "utf8"), "original");
});
