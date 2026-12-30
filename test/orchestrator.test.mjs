import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, on, once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { resolveStageStates } from "../src/workflow-state.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const scenarios = ["direct", "direct-image", "plan-error", "architecture", "read-loop", "grep-loop", "missing-file-clarify", "project-analysis", "long-task", "legacy-call-limit", "many-evidence-review", "inspected", "mixed", "success", "en-success", "auto-locale-en", "historical-image", "repair", "shell-mutation", "required-command", "transient-retry", "long-review", "profile-changed-before-delivery", "non-consecutive-corrections", "denied", "en-denied", "print", "windows", "oversize"];
const streamedScenarios = ["direct", "direct-image", "architecture", "project-analysis", "success", "repair", "denied",
  "profile-changed-before-delivery", "long-review", "required-command", "print"];
for (const [scenario, streaming] of [...scenarios.map(name => [name, false]), ...streamedScenarios.map(name => [name, true])]) {
  test("Pi: " + scenario + (streaming ? " · default delivery" : ""), t => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-"));
    t.after(() => rmSync(cwd, {recursive: true, force: true}));
    const args = ["-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session",
      "-e", root, "-e", join(root, "test/models.ts"), "--model", scenario === "print" ? "orchestrator/default" : "orchestrator",
      "--orchestrator-planner", "fixture-p/p", "--orchestrator-executor", "fixture-e/e"];
    // Keep exercising the single-request protocol, including its live preview snapshots.
    if (!streaming) args.push("--orchestrator-stream", "off");
    if (scenario === "grep-loop") args.push("--tools", "orchestrate_run,read,grep");
    if (scenario === "required-command") args.push("--tools", "orchestrate_run,ls,bash");
    if (scenario !== "print") args.push("--mode", "json");
    const direct = scenario === "direct" || scenario === "direct-image";
    if (scenario === "inspected") writeFileSync(join(cwd, "sample.txt"), "pending");
    const analysis = scenario === "architecture" || scenario === "read-loop" || scenario === "grep-loop";
    if (analysis) writeFileSync(join(cwd, "sample.txt"), "Entry point\nParser\nRenderer");
    if (scenario === "project-analysis") cpSync(join(root, "src"), join(cwd, "src"), {recursive: true});
    const longTask = scenario === "long-task" || scenario === "legacy-call-limit";
    if (longTask) writeFileSync(join(cwd, "checklist.txt"), Array.from({length: 18}, (_, i) => "Check " + (i + 1)).join("\n"));
    if (scenario === "profile-changed-before-delivery") mkdirSync(join(cwd, "config"));
    if (scenario === "many-evidence-review") {
      writeFileSync(join(cwd, "checklist.txt"), Array.from({length: 35}, (_, i) => `Check ${i + 1} ` + "detail-".repeat(36)).join("\n"));
    }
    if (scenario === "legacy-call-limit") {
      mkdirSync(join(cwd, "config"));
      writeFileSync(join(cwd, "config/orchestrator.json"), JSON.stringify({version: 1, maxModelCalls: 5}));
    }
    let prompt = "Update sample.txt to OK and verify the result.";
    if (direct) prompt = "Explain recursion in a sentence.";
    if (analysis) prompt = "Explain the architecture described in sample.txt.";
    if (scenario === "project-analysis") prompt = "你能帮我分析下这个项目的实现的架构吗";
    if (scenario === "required-command") prompt = "Run the exact shell check and verify that it passed.";
    const env = {...process.env, PI_CODING_AGENT_DIR: join(cwd, "config"),
      PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_ORCHESTRATOR_RETRY_MS: "10", ORCHESTRATOR_TEST: scenario};
    if (scenario === "auto-locale-en") {
      delete env.PI_ORCHESTRATOR_LANG;
      env.LANG = "zh_CN.UTF-8";
      env.LC_ALL = "zh_CN.UTF-8";
    } else if (scenario === "en-success" || scenario === "en-denied") {
      env.PI_ORCHESTRATOR_LANG = "en";
    } else {
      env.PI_ORCHESTRATOR_LANG = "zh";
    }
    const processResult = spawnSync("pi", [...args, "-p", prompt], {
      // Long streamed answers include thousands of JSON event envelopes.
      cwd, encoding: "utf8", timeout: 20000, maxBuffer: 8 * 1024 * 1024, env,
    });
    assert.ifError(processResult.error);
    assert.equal(processResult.status, 0, processResult.stderr + processResult.stdout.slice(-1000));
    if (scenario === "print") return assert.equal(processResult.stdout.trim(), "Reviewed fixture.");
    const events = processResult.stdout.trim().split("\n").map(line => JSON.parse(line));
    const end = events.filter(e => e.type === "message_end").map(e => e.message);
    const result = end.find(m => m.role === "toolResult" && m.toolName === "orchestrate_run");
    const updates = events.filter(e => e.type === "tool_execution_update" && e.toolName === "orchestrate_run").map(e => e.partialResult.details);
    assert.equal(updates[0]?.stage, "plan");
    assert.doesNotMatch(JSON.stringify(updates), /PRIVATE_PLAN|PRIVATE_REPORT/);
    if (scenario === "success" || scenario === "repair" || scenario === "en-success" || scenario === "auto-locale-en") {
      const transitions = updates.filter((u, i) => u.stage !== updates[i - 1]?.stage);
      assert.deepEqual(transitions.map(u => u.stage), scenario === "repair" ? ["plan", "execute", "review", "execute", "review"] : ["plan", "execute", "review"]);
      assert.deepEqual(transitions[1].timeline.at(-1).messages, ["Update sample.txt", "Check its contents"]);
      assert.deepEqual(transitions[2].timeline.at(-1).messages, ["Updated sample.txt."]);
      if (scenario === "en-success" || scenario === "auto-locale-en") {
        assert.deepEqual(
          transitions.map(u => u.timeline.at(-1).title),
          ["Orchestrator · Analyze request", "Orchestrator → Executor · Assign task", "Executor → Orchestrator · Submit for review"],
        );
      }
      if (scenario === "repair") {
        assert.match(transitions[3].timeline.at(-1).messages[0], /WRONG/);
        assert.equal(transitions[3].repairRound, 1);
        assert.deepEqual(result.details.timeline.map(n => n.stage), ["plan", "execute", "review", "execute", "review"]);
        assert.equal(result.details.stage, "review");
        assert.equal(result.details.repairRounds, 1);
      }
      if (scenario === "success") {
        assert.ok(updates.some(u => u.modelState?.phase === "waiting"));
        assert.ok(updates.some(u => u.modelState?.phase === "generating"));
      }
      assert.ok(updates.some(u => u.operation === "write sample.txt" && u.stage === "execute"));
      assert.deepEqual(result.details.timeline, transitions.at(-1).timeline);
    }
    const assistants = end.filter(m => m.role === "assistant");
    assert.deepEqual(assistants.map(m => m.stopReason), ["toolUse", "stop"], JSON.stringify(assistants).slice(-1600));
    assert.equal(end.filter(m => m.role === "user").length, 1);
    assert.equal(assistants[0].content[0].type, "toolCall");
    assert.equal(assistants[0].content.length, 1);
    assert.equal(assistants[1].content.length, 1);
    assert.equal(events.filter(e => e.type === "agent_settled").length, 1);
    const publicText = events.filter(e => e.type === "message_update" && e.assistantMessageEvent.type === "text_delta").map(e => e.assistantMessageEvent.delta).join("");
    assert.equal(publicText, assistants[1].content[0].text);
    if (streaming && ["answered", "accepted"].includes(result.details.status)) assertFinalStream(events, publicText);
    else assert.equal(result.details.delivery, undefined);
    assert.doesNotMatch(publicText, /PRIVATE_PLAN|PRIVATE_REPORT/);
    assert.equal(result.details.totals.planner.model, "fixture-p/p");
    assert.equal(result.details.totals.executor.model, "fixture-e/e");
    assert.equal(result.usage.totalTokens, Object.values(result.details.totals).reduce((n,t) => n+t.usage.totalTokens,0));
    assert.ok(result.usage.totalTokens > 0);
    if (scenario === "missing-file-clarify") {
      assert.equal(result.details.status, "answered", publicText);
      assert.equal(result.details.totals.executor.calls, 0);
      assert.match(publicText, /not found.*confirm the path/);
      assert.doesNotMatch(publicText, /PRIVATE_DRAFT/);
      return;
    }
    if (scenario === "project-analysis") {
      assert.equal(result.details.status, "answered", publicText);
      assert.match(publicText, /extension\.ts.*run\.ts/);
      assert.equal(result.details.totals.planner.calls, 3);
      assert.equal(result.details.totals.executor.calls, 0);
      assert.deepEqual(result.details.operations.map(op => op.target), ["src/extension.ts", "src/run.ts"]);
      assert.deepEqual(result.details.nodeOperationCounts, [2]);
      return;
    }
    if (analysis) {
      assert.equal(result.details.status, "answered", publicText);
      assert.equal(result.details.totals.planner.calls, 4);
      assert.equal(result.details.totals.executor.calls, 0);
      if (scenario === "grep-loop") {
        assert.deepEqual(result.details.operations.map(op => op.tool), ["grep", "grep", "grep"]);
      } else {
        assert.deepEqual(result.details.operations.map(op => op.tool), ["read", "read", "read"]);
        assert.match(publicText, scenario === "architecture" ? /Renderer/ : /Entry point/);
        if (!streaming && scenario === "architecture") assert.ok(updates.some(u => u.answerPreview && publicText.startsWith(u.answerPreview)));
      }
      return;
    }
    if (direct) {
      assert.ok(updates.every(u => u.stage === "plan"));
      assert.equal(publicText, "Direct fixture.");
      assert.deepEqual(updates.flatMap(u => u.streamingPreview ? [u.streamingPreview] : []), streaming ? [] : [publicText]);
      assert.equal(result.details.status, "answered");
      assert.equal(result.details.totals.planner.calls, 1);
      assert.equal(result.details.totals.executor.calls, 0);
      assert.equal(result.details.totals.executor.usage.totalTokens, 0);
      assert.deepEqual(result.details.operations, []);
      return;
    }
    if (scenario === "plan-error") {
      assert.equal(result.details.status, "partial");
      assert.equal(result.details.stage, "plan");
      assert.equal(result.details.timeline.length, 1);
      assert.equal(result.details.timeline[0].stage, "plan");
      assert.equal(result.details.totals.planner.calls, 1);
      assert.equal(result.details.totals.executor.calls, 0);
      assert.deepEqual(resolveStageStates(result.details), {plan: "warn", execute: "pending", review: "pending"});
      assert.match(publicText, /401 Unauthorized/);
      assert.match(publicText, /规划 · fixture-p\/p.*\/login/);
      assert.equal(existsSync(join(cwd, "sample.txt")), false);
      return;
    }
    if (scenario === "required-command") {
      assert.equal(result.details.status, "accepted", publicText);
      assert.equal(publicText, "Accepted exact command evidence.");
      assert.deepEqual(result.details.checks, [{criterion: "C1", evidence: ["E3"]}]);
      assert.deepEqual(result.details.operations.map(op => [op.tool, op.error]), [["ls", false], ["bash", false], ["bash", false]]);
      assert.equal(result.details.totals.planner.calls, 5);
      return;
    }
    if (scenario === "oversize") {
      assert.equal(result.details.status, "partial");
      assert.equal(result.details.totals.planner.calls, 1);
      assert.equal(result.details.totals.executor.calls, 0);
      assert.match(publicText, /fixture-e\/e.*32000/);
      assert.match(publicText, /输入上限.*预留.*\/orchestrator/);
      assert.equal(existsSync(join(cwd, "sample.txt")), false);
      return;
    }
    assert.ok(result.details.totals.planner.calls >= 2);
    assert.ok(result.details.totals.executor.calls >= 2);
    if (longTask) {
      assert.equal(result.details.totals.planner.calls, 3);
      assert.equal(result.details.totals.executor.calls, 20);
      assert.equal(result.details.operations.filter(op => op.target === "checklist.txt" && !op.error).length, 18);
      const planMetrics = result.details.callMetrics.filter(c => c.stage === "plan");
      const execMetrics = result.details.callMetrics.filter(c => c.stage === "execute");
      const reviewMetrics = result.details.callMetrics.filter(c => c.stage === "review");
      assert.equal(planMetrics[0].cacheRead, 0);
      assert.equal(execMetrics.length, 20);
      assert.equal(execMetrics[0].callIndex, 1);
      assert.equal(execMetrics[0].cacheRead, 0);
      assert.ok(execMetrics.slice(1).every(c => c.cacheRead > 0));
      assert.ok(reviewMetrics[0].cacheRead > 0);
      assert.ok(reviewMetrics[1].cacheRead > reviewMetrics[0].cacheRead);
      assert.ok(result.details.callMetrics.every(c => typeof c.durationMs === "number" && typeof c.firstEventMs === "number"));
    }
    if (scenario === "many-evidence-review") {
      assert.equal(result.details.status, "accepted", publicText);
      assert.equal(result.details.operations.filter(op => op.target === "checklist.txt" && !op.error).length, 35);
      assert.ok(updates.some(u => u.operationOffset > 0));
      for (const u of updates) {
        const offset = u.operationOffset ?? 0;
        assert.ok(u.operations.length <= 32);
        assert.equal(offset + u.operations.length, u.nodeOperationCounts.reduce((n, x) => n + x, 0));
        assert.deepEqual(u.operations, result.details.operations.slice(offset, offset + u.operations.length));
      }
      assert.equal(result.details.operationOffset, undefined);
      assert.equal(result.details.operations[0].id, "E1");
    }
    if (scenario === "mixed") assert.equal(result.details.operations[0].tool, "write");
    if (scenario === "inspected") assert.equal(result.details.operations[0].tool, "read");
    if (scenario === "windows" || scenario === "historical-image") {
      assert.ok(updates.some(u => u.stage === "execute" && u.currentBudget?.contextReduced));
      assert.ok(updates.filter(u => u.stage !== "execute").every(u => !u.currentBudget?.contextReduced));
      assert.equal(result.details.contextReduced, true);
    }
    if (scenario === "denied" || scenario === "en-denied") {
      assert.equal(existsSync(join(cwd, "sample.txt")), false);
      assert.match(publicText, scenario === "en-denied" ? /Not accepted\..*denied/ : /未通过验收.*denied/);
      assert.equal(result.details.status, "partial");
    } else if (scenario === "long-review") {
      assert.ok(publicText.length > 10000);
      assert.match(publicText, /^Reviewed fixture\./);
      const [transition, ...progress] = updates.filter(u => u.stage === "review");
      assert.deepEqual(transition.timeline, result.details.timeline);
      assert.equal(transition.handoffReduced, undefined);
      assert.equal(result.details.handoffReduced, undefined);
      assert.equal(result.details.contextReduced, undefined);
      assert.ok(result.details.timeline.at(-1).messages[0].length > 7000);
      assert.ok(progress.length > 1);
      for (const u of progress) {
        assert.equal(u.handoffReduced, true);
        assert.deepEqual(u.criteria, result.details.criteria);
        const report = u.timeline.at(-1).messages[0];
        assert.match(report, /^Updated\. .*….* Report end\.$/);
        assert.ok(report.isWellFormed() && report.length < 4096);
      }
      assert.equal(readFileSync(join(cwd, "sample.txt"), "utf8"), "OK");
      assert.equal(result.details.status, "accepted");
    } else {
      assert.equal(publicText, "Reviewed fixture.");
      assert.deepEqual(updates.flatMap(u => u.streamingPreview ? [u.streamingPreview] : []), streaming ? [] : [publicText]);
      assert.equal(readFileSync(join(cwd, "sample.txt"), "utf8"), "OK");
      assert.equal(result.details.status, "accepted");
      assert.equal(events.filter(e => e.type === "tool_execution_end" && e.toolName === "write" && e.parentToolCallId).length, scenario === "repair" || scenario === "shell-mutation" ? 2 : 1);
      if (scenario === "success") {
        const writeOp = result.details.operations.find(op => op.tool === "write");
        const readOp = result.details.operations.find(op => op.tool === "read");
        assert.equal(typeof writeOp?.fingerprintMs, "number");
        assert.equal(readOp?.fingerprintMs, undefined);
      }
      if (scenario === "transient-retry") assert.equal(result.details.totals.executor.calls, 3);
    }
  });
}

test("Pi terminal: select two roles, cancel edits and watch the workflow", t => {
  if (spawnSync("expect", ["-v"]).error?.code === "ENOENT") return t.skip("requires Expect for a pseudo-terminal");
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-terminal-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const config = join(cwd, "config");
  const run = spawnSync("expect", [join(root, "test/interactive.exp"), root], {cwd, encoding: "utf8", timeout: 30000,
    env: {...process.env, PI_CODING_AGENT_DIR: config, PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_ORCHESTRATOR_LANG: "zh", TERM: "xterm-256color", ORCHESTRATOR_TEST: "terminal"}});
  assert.equal(run.status, 0, run.stderr || run.error?.message);
  const roles = JSON.parse(readFileSync(join(config, "orchestrator.json"), "utf8"));
  assert.deepEqual(roles.planner, {provider: "fixture-p", id: "p", thinkingLevel: "minimal"});
  assert.deepEqual(roles.executor, {provider: "fixture-e", id: "e", thinkingLevel: "off"});
  assert.equal(readFileSync(join(cwd, "sample.txt"), "utf8"), "OK");
});

test("Pi terminal shows safe live work and the transition from review to the native answer", t => {
  if (spawnSync("expect", ["-v"]).error?.code === "ENOENT") return t.skip("requires Expect for a pseudo-terminal");
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-progress-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  // Keep the recorder outside the project so shell verification sees a stable workspace.
  const project = join(cwd, "project"), log = join(cwd, "progress.log");
  mkdirSync(project);
  const run = spawnSync("expect", [join(root, "test/interactive-progress.exp"), root, log], {
    cwd: project, encoding: "utf8", timeout: 30000,
    env: {...process.env, PI_CODING_AGENT_DIR: join(cwd, "config"), PI_OFFLINE: "1", PI_TELEMETRY: "0",
      PI_ORCHESTRATOR_LANG: "zh", TERM: "xterm-256color", ORCHESTRATOR_TEST: "public-progress"},
  });
  assert.equal(run.status, 0, run.stderr || run.error?.message);
  assert.doesNotMatch(readFileSync(log, "utf8"), /PRIVATE_|finish_review|submit_plan/);
  assert.equal(readFileSync(join(project, "sample.ts"), "utf8"), "// PRIVATE_SOURCE\n".repeat(24));
});

test("Pi terminal restores historical models and usage after switching the active pairing", t => {
  if (spawnSync("expect", ["-v"]).error?.code === "ENOENT") return t.skip("requires Expect for a pseudo-terminal");
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-history-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = spawnSync("expect", [join(root, "test/interactive-history.exp"), root], {
    cwd, encoding: "utf8", timeout: 30000,
    env: { ...process.env, PI_CODING_AGENT_DIR: join(cwd, "config"), PI_OFFLINE: "1", PI_TELEMETRY: "0",
      PI_ORCHESTRATOR_LANG: "en", TERM: "xterm-256color", ORCHESTRATOR_TEST: "success" },
  });
  assert.equal(run.status, 0, run.stderr || run.error?.message);
  assert.equal(readFileSync(join(cwd, "sample.txt"), "utf8"), "OK");
});

function startRpc(t, cwd, env, args, responders = {}) {
  const child = spawn("pi", [...args, "--mode", "rpc"], {cwd, env, stdio: ["pipe","pipe","pipe"]});
  t.after(() => { child.stdin.end(); child.kill(); });
  const picks = [];
  const inputs = [];
  const notifications = new EventEmitter();
  const events = [];
  const pending = new Map();
  let sequence = 0;
  const rl = createInterface({input: child.stdout});
  rl.on("line", line => {
    const event = JSON.parse(line);
    events.push(event);
    notifications.emit("event", event);
    if (event.type === "agent_settled") notifications.emit("settled");
    if (event.type === "extension_ui_request" && event.method === "select") {
      picks.push(event.options);
      const value = responders.select?.(event, picks) ?? ["fixture-p/p", "fixture-e/e"][picks.length - 1];
      child.stdin.write(JSON.stringify({type:"extension_ui_response", id:event.id, value}) + "\n");
    } else if (event.type === "extension_ui_request" && event.method === "input") {
      inputs.push({title: event.title, value: event.value ?? event.placeholder});
      const value = responders.input?.(event, inputs) ?? "";
      child.stdin.write(JSON.stringify({type:"extension_ui_response", id:event.id, value}) + "\n");
    } else if (event.type === "response") pending.get(event.id)?.(event);
  });
  function command(type, fields = {}) {
    const id = String(++sequence);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(Error("RPC timeout: " + type)); }, 8000);
      pending.set(id, event => {
        clearTimeout(timer);
        pending.delete(id);
        if (event.success) resolve(event.data);
        else reject(Error(event.error));
      });
      child.stdin.write(JSON.stringify({id, type, ...fields}) + "\n");
    });
  }
  async function promptAndSettle(message) {
    const start = events.length;
    await Promise.all([
      once(notifications, "settled", {signal: AbortSignal.timeout(8000)}),
      command("prompt", {message}),
    ]);
    return events.slice(start).filter(e => e.type === "message_end" && e.message.role === "assistant").map(e => e.message);
  }
  function respond(event, response) {
    child.stdin.write(JSON.stringify({type: "extension_ui_response", id: event.id, ...response}) + "\n");
  }
  return {command, picks, inputs, promptAndSettle, events, notifications, respond};
}

async function waitForRpcEvent(notifications, matches) {
  for await (const [event] of on(notifications, "event", {signal: AbortSignal.timeout(8000)})) {
    if (matches(event)) return event;
  }
}

for (const [deadlineSeconds, expected, forbidden] of [
  [1, /timed out/i, /Slow check finished/],
  [0, /Slow check finished/, /timed out/i],
]) {
  test(`Pi: deadlineSeconds ${deadlineSeconds} ${deadlineSeconds === 0 ? "runs without a task deadline" : "aborts a slow task"}`, t => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-deadline-"));
    t.after(() => rmSync(cwd, {recursive: true, force: true}));
    const configDir = join(cwd, "config");
    mkdirSync(configDir, {recursive: true});
    writeFileSync(join(configDir, "orchestrator.json"), JSON.stringify({version: 1, deadlineSeconds}));
    const args = ["-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session",
      "-e", root, "-e", join(root, "test/models.ts"), "--model", "orchestrator",
      "--orchestrator-planner", "fixture-p/p", "--orchestrator-executor", "fixture-e/e", "--mode", "json"];
    const run = spawnSync("pi", [...args, "-p", "Run the slow check and verify it."], {
      cwd, encoding: "utf8", timeout: 20000,
      env: {...process.env, PI_CODING_AGENT_DIR: configDir, PI_OFFLINE: "1", PI_TELEMETRY: "0",
        PI_ORCHESTRATOR_LANG: "en", ORCHESTRATOR_TEST: "deadline"},
    });
    assert.equal(run.status, 0, run.stderr + run.stdout.slice(-1000));
    const events = run.stdout.trim().split("\n").map(line => JSON.parse(line));
    const result = events.filter(e => e.type === "message_end").map(e => e.message)
      .find(m => m.role === "toolResult" && m.toolName === "orchestrate_run");
    assert.equal(result.details.status, "partial");
    const publicText = events.filter(e => e.type === "message_update" && e.assistantMessageEvent.type === "text_delta")
      .map(e => e.assistantMessageEvent.delta).join("");
    assert.doesNotMatch(publicText, forbidden);
    assert.match(publicText, expected);
  });
}

test("interactive config keeps a stored timeout for blank input and disables it only on explicit 0", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-config-input-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const configDir = join(cwd, "config");
  mkdirSync(configDir, {recursive: true});
  const profilePath = join(configDir, "orchestrator.json");
  writeFileSync(profilePath, JSON.stringify({
    version: 1,
    maxRepairRounds: 1,
    deadlineSeconds: 300,
    locale: "en",
  }));
  const answers = ["", "0"];
  const args = ["-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session",
    "-e", root, "-e", join(root, "test/models.ts")];
  const {command, inputs} = startRpc(t, cwd, {...process.env, PI_CODING_AGENT_DIR: configDir, PI_OFFLINE: "1",
    PI_TELEMETRY: "0", PI_ORCHESTRATOR_LANG: "en"}, [...args, "--model", "fixture-p/p"], {
    select: event => event.options.find(option => /timeout/i.test(option)),
    input: () => answers.shift() ?? "",
  });
  const stored = () => JSON.parse(readFileSync(profilePath, "utf8")).deadlineSeconds;

  await command("prompt", {message: "/orchestrator config"});
  assert.equal(inputs.length, 1, JSON.stringify(inputs));
  assert.equal(inputs[0].value, "300", "show the saved timeout before roles are selected");
  assert.equal(stored(), 300, "blank input must keep the existing 300s deadline");

  await command("prompt", {message: "/orchestrator config"});
  assert.equal(inputs.length, 2, JSON.stringify(inputs));
  assert.equal(stored(), 0, "an explicit 0 disables the deadline");
});

test("Pi model picker selects and persists both roles; switch back to a normal model", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-picker-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const configDir = join(cwd, "config");
  const env = {...process.env, PI_CODING_AGENT_DIR: configDir, PI_OFFLINE: "1", PI_TELEMETRY: "0"};
  const args = ["-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session",
    "-e", root, "-e", join(root, "test/models.ts")];
  const {command, picks, events} = startRpc(t, cwd, env, [...args, "--model", "fixture-p/p"]);
  await command("prompt", {message: "/orchestrator status"});
  const setup = events.findLast(e => e.type === "extension_ui_request" && e.method === "notify")?.message;
  assert.match(setup, /2 models available|2 个可用模型/);
  assert.match(setup, /\/orchestrator/);
  assert.equal(picks.length, 0);
  assert.equal(existsSync(join(configDir, "orchestrator.json")), false);
  const {models} = await command("get_available_models");
  assert.deepEqual(models.filter(m => m.provider === "orchestrator").map(m => m.id), ["orchestrator"]);
  await command("set_model", {provider:"orchestrator", modelId:"orchestrator"});
  const state = await command("get_state");
  assert.equal(state.model.id, "orchestrator");
  assert.equal(state.model.contextWindow, 32000);
  assert.equal(state.model.maxTokens, 10000);
  assert.equal(picks.length, 2);
  for (const options of picks) assert.deepEqual(options, ["fixture-e/e","fixture-p/p"]);
  const saved = JSON.parse(readFileSync(join(configDir, "orchestrator.json"), "utf8"));
  assert.equal(Object.hasOwn(saved, "maxModelCalls"), false);
  assert.equal(saved.maxRepairRounds, 3);
  assert.equal(saved.planner.provider + "/" + saved.planner.id, "fixture-p/p");
  assert.equal(saved.executor.provider + "/" + saved.executor.id, "fixture-e/e");
  await command("set_model", {provider:"fixture-e", modelId:"e"});
  assert.equal((await command("get_state")).model.provider, "fixture-e");
  await command("set_model", {provider:"orchestrator", modelId:"orchestrator"});
  assert.equal(picks.length, 2);
  const restarted = spawnSync("pi", [...args, "--model", "orchestrator", "-p", "Update sample.txt to OK."], {cwd, env, encoding:"utf8", timeout:12000});
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.equal(restarted.stdout.trim(), "Reviewed fixture.");
  const legacyProfile = {...saved, maxModelCalls: 16, deadlineSeconds: 240};
  writeFileSync(join(configDir, "orchestrator.json"), JSON.stringify(legacyProfile));
  await command("prompt", {message:"/orchestrator fixture-p/p fixture-p/p"});
  assert.equal((await command("get_state")).model.contextWindow, 96000);
  const updated = JSON.parse(readFileSync(join(configDir, "orchestrator.json"), "utf8"));
  assert.equal(Object.hasOwn(updated, "maxModelCalls"), false);
  assert.equal(updated.deadlineSeconds, 240);
  await command("prompt", {message: "/orchestrator config repair 2 timeout 300 lang en"});
  const configured = JSON.parse(readFileSync(join(configDir, "orchestrator.json"), "utf8"));
  assert.equal(configured.maxRepairRounds, 2);
  assert.equal(configured.deadlineSeconds, 300);
  assert.equal(configured.locale, "en");
  await command("prompt", {message: "/orchestrator config timeout 0"});
  assert.equal(JSON.parse(readFileSync(join(configDir, "orchestrator.json"), "utf8")).deadlineSeconds, 0);
  await command("prompt", {message: "/orchestrator config timeout 300"});
  assert.equal(JSON.parse(readFileSync(join(configDir, "orchestrator.json"), "utf8")).deadlineSeconds, 300);
  await command("prompt", {message: "/orchestrator config lang zh"});
  assert.equal(JSON.parse(readFileSync(join(configDir, "orchestrator.json"), "utf8")).locale, "zh");
  await command("prompt", {message: "/orchestrator config lang auto"});
  assert.equal(JSON.parse(readFileSync(join(configDir, "orchestrator.json"), "utf8")).locale, "auto");
  await command("prompt", {message: "/orchestrator fixture-p/p fixture-e/e"});
  await command("prompt", {message: "/orchestrator swap"});
  const swapped = JSON.parse(readFileSync(join(configDir, "orchestrator.json"), "utf8"));
  assert.equal(swapped.planner.provider + "/" + swapped.planner.id, "fixture-e/e");
  assert.equal(swapped.executor.provider + "/" + swapped.executor.id, "fixture-p/p");
  await command("prompt", {message: "/orchestrator status"});
});

for (const [script, description] of [
  ["interactive-picker.exp", "fuzzy filter, Esc clears filter, Ctrl+X swaps roles"],
  ["interactive-compact.exp", "compact role tabs, Shift+Tab and bracketed paste"],
]) test("Pi terminal picker: " + description, t => {
  if (spawnSync("expect", ["-v"]).error?.code === "ENOENT") return t.skip("requires Expect for a pseudo-terminal");
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-picker-tui-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const config = join(cwd, "config");
  const run = spawnSync("expect", [join(root, "test", script), root], {cwd, encoding: "utf8", timeout: 30000,
    env: {...process.env, PI_CODING_AGENT_DIR: config, PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_ORCHESTRATOR_LANG: "zh", TERM: "xterm-256color", ORCHESTRATOR_TEST: "terminal"}});
  assert.equal(run.status, 0, run.stderr || run.error?.message);
  const roles = JSON.parse(readFileSync(join(config, "orchestrator.json"), "utf8"));
  assert.equal(roles.planner.provider + "/" + roles.planner.id, "fixture-p/p");
  assert.equal(roles.executor.provider + "/" + roles.executor.id, "fixture-e/e");
  if (script === "interactive-compact.exp") assert.equal(roles.planner.thinkingLevel, "medium");
});

test("Pi terminal picker: zero-match filter blocks Enter save until cleared", t => {
  if (spawnSync("expect", ["-v"]).error?.code === "ENOENT") return t.skip("requires Expect for a pseudo-terminal");
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-picker-empty-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const config = join(cwd, "config");
  const run = spawnSync("expect", [join(root, "test/interactive-picker-empty.exp"), root], {cwd, encoding: "utf8", timeout: 30000,
    env: {...process.env, PI_CODING_AGENT_DIR: config, PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_ORCHESTRATOR_LANG: "zh", TERM: "xterm-256color", ORCHESTRATOR_TEST: "terminal"}});
  assert.equal(run.status, 0, run.stderr || run.error?.message);
  const roles = JSON.parse(readFileSync(join(config, "orchestrator.json"), "utf8"));
  assert.equal(roles.planner.provider + "/" + roles.planner.id, "fixture-p/p");
  assert.equal(roles.executor.provider + "/" + roles.executor.id, "fixture-e/e");
});

test("Pi terminal picker: English UI and Ctrl+L live language toggle", t => {
  if (spawnSync("expect", ["-v"]).error?.code === "ENOENT") return t.skip("requires Expect for a pseudo-terminal");
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-picker-en-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const config = join(cwd, "config");
  const run = spawnSync("expect", [join(root, "test/interactive-en.exp"), root], {cwd, encoding: "utf8", timeout: 30000,
    env: {...process.env, PI_CODING_AGENT_DIR: config, PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_ORCHESTRATOR_LANG: "en", TERM: "xterm-256color", ORCHESTRATOR_TEST: "terminal"}});
  assert.equal(run.status, 0, run.stderr || run.error?.message);
  const roles = JSON.parse(readFileSync(join(config, "orchestrator.json"), "utf8"));
  assert.equal(roles.locale, "en");
});

test("RPC steering aborts active execution gracefully and replans with steered input", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-steer-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const configDir = join(cwd, "config");
  const env = {...process.env, PI_CODING_AGENT_DIR: configDir, PI_OFFLINE: "1", PI_TELEMETRY: "0", ORCHESTRATOR_TEST: "steer"};
  const args = ["-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session",
    "-e", root, "-e", join(root, "test/models.ts"), "--model", "orchestrator",
    "--orchestrator-planner", "fixture-p/p", "--orchestrator-executor", "fixture-e/e"];
  const child = spawn("pi", [...args, "--mode", "rpc"], {cwd, env, stdio: ["pipe", "pipe", "pipe"]});
  t.after(() => { child.stdin.end(); child.kill(); });
  const events = [];
  const notifications = new EventEmitter();
  const pending = new Map();
  let seq = 0;
  let steered = false;
  const sendCmd = (type, fields = {}) => {
    const id = String(++seq);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(Error("RPC timeout: " + type)); }, 8000);
      pending.set(id, ev => {
        clearTimeout(timer);
        pending.delete(id);
        if (ev.success) resolve(ev.data);
        else reject(Error(ev.error));
      });
      child.stdin.write(JSON.stringify({id, type, ...fields}) + "\n");
    });
  };
  createInterface({input: child.stdout}).on("line", line => {
    const ev = JSON.parse(line);
    events.push(ev);
    if (ev.type === "tool_execution_update" && ev.toolName === "orchestrate_run" && ev.partialResult?.details?.stage === "execute" && !steered) {
      steered = true;
      void sendCmd("steer", {message: "STEER_OVERRIDE"});
    }
    if (ev.type === "agent_settled") notifications.emit("settled");
    if (ev.type === "response") pending.get(ev.id)?.(ev);
  });
  await Promise.all([
    once(notifications, "settled", {signal: AbortSignal.timeout(8000)}),
    sendCmd("prompt", {message: "Run slow check"}),
  ]);
  const toolResults = events.filter(e => e.type === "message_end" && e.message.role === "toolResult" && e.message.toolName === "orchestrate_run").map(e => e.message);
  assert.ok(toolResults.some(r => r.details?.status === "steered"), JSON.stringify(toolResults));
  const assistants = events.filter(e => e.type === "message_end" && e.message.role === "assistant").map(e => e.message);
  assert.equal(assistants.at(-1)?.content?.[0]?.text, "Steered fixture OK.");
});

for (const custom of [false, true]) {
  const description = custom ? "hands off an exact long custom-write target" : "records a dispatched shell operation even when interrupted after it writes";
  test(`RPC steering ${description}`, async t => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-steer-write-"));
    t.after(() => rmSync(cwd, {recursive: true, force: true}));
    const tool = custom ? "fixture_write_then_wait" : "bash";
    const filename = "side-effect.txt";
    // The filename is beyond both the 60-character UI label and the 300-character recent-actions summary.
    const path = custom ? ["a".repeat(120), "b".repeat(120), "c".repeat(120), `two  spaces ${filename}`].join("/") : filename;
    const env = {...process.env, PI_CODING_AGENT_DIR: join(cwd, "config"), PI_OFFLINE: "1", PI_TELEMETRY: "0",
      PI_ORCHESTRATOR_LANG: "en", ORCHESTRATOR_TEST: custom ? "steer-after-custom-write" : "steer-after-write", ORCHESTRATOR_STEER_PATH: path};
    const {command, events, notifications} = startRpc(t, cwd, env, [
      "-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session", "-e", root, "-e", join(root, "test/models.ts"),
      "--model", "orchestrator", "--orchestrator-planner", "fixture-p/p", "--orchestrator-executor", "fixture-e/e",
    ]);
    // The tool only emits this update after writing the file and is still awaiting interruption.
    await Promise.all([
      waitForRpcEvent(notifications, event => event.type === "tool_execution_update" && event.toolName === tool &&
        event.partialResult?.content.some(block => block.type === "text" && block.text.includes("SIDE_EFFECT_READY"))),
      command("prompt", {message: "Run slow check"}),
    ]);
    assert.equal(readFileSync(join(cwd, path), "utf8"), "written");
    assert.equal(events.some(ev => ev.type === "tool_execution_end" && ev.toolName === tool), false);
    await Promise.all([
      once(notifications, "settled", {signal: AbortSignal.timeout(8000)}),
      command("steer", {message: "STEER_OVERRIDE"}),
    ]);
    const results = events.filter(ev => ev.type === "message_end" && ev.message.role === "toolResult" && ev.message.toolName === "orchestrate_run")
      .map(ev => ev.message);
    assert.deepEqual(results.map(result => result.details.status), ["steered", "answered"], JSON.stringify(results));
    const [op] = results[0].details.operations;
    assert.equal(results[0].details.operations.length, 1);
    assert.deepEqual(results[0].details.nodeOperationCounts, [0, 1]);
    assert.equal(op.tool, tool);
    assert.equal(op.state, "interrupted");
    assert.equal(op.error, true);
    if (custom) {
      assert.equal(op.interruptedTarget, path);
      assert.ok(op.target.length <= 60 && !op.target.includes(filename), "keep the display label short");
    } else {
      assert.match(op.target, /side-effect\.txt/);
    }
    assert.match(results[0].content[0].text, /Check their targets[\s\S]*outcome unknown/);
    assert.equal(results[1].content[0].text, "Steered fixture OK.");
    assert.deepEqual(results[1].details.operations, []);
    assert.equal(events.filter(ev => ev.type === "tool_execution_start" && ev.toolName === tool).length, 1);
    assert.equal(readFileSync(join(cwd, path), "utf8"), "written");
  });
}

test("RPC steering retrieves the middle of a long interrupted Bash script and checks the actual target without replay", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-steer-shell-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const path = `shell-mid-${randomUUID()}.txt`;
  const env = {...process.env, PI_CODING_AGENT_DIR: join(cwd, "config"), PI_OFFLINE: "1", PI_TELEMETRY: "0",
    PI_ORCHESTRATOR_LANG: "en", ORCHESTRATOR_TEST: "steer-after-long-shell-write", ORCHESTRATOR_STEER_PATH: path};
  const {command, events, notifications} = startRpc(t, cwd, env, [
    "-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session", "-e", root, "-e", join(root, "test/models.ts"),
    "--model", "orchestrator", "--orchestrator-planner", "fixture-p/p", "--orchestrator-executor", "fixture-e/e",
  ]);
  const [ready] = await Promise.all([
    waitForRpcEvent(notifications, event => event.type === "tool_execution_update" && event.toolName === "bash" && event.parentToolCallId &&
      event.partialResult?.content.some(block => block.type === "text" && block.text.includes("SIDE_EFFECT_READY"))),
    command("prompt", {message: "Run slow check"}),
  ]);
  assert.equal(JSON.stringify(ready.partialResult).includes(path), false);
  assert.equal(readFileSync(join(cwd, path), "utf8"), "written\n");
  assert.ok(!events.some(event => event.type === "tool_execution_end" && event.toolCallId === ready.toolCallId));
  await Promise.all([
    once(notifications, "settled", {signal: AbortSignal.timeout(8000)}),
    command("steer", {message: "STEER_OVERRIDE"}),
  ]);
  const results = events.filter(ev => ev.type === "message_end" && ev.message.role === "toolResult" && ev.message.toolName === "orchestrate_run")
    .map(ev => ev.message);
  assert.deepEqual(results.map(result => result.details.status), ["steered", "answered"], results.map(r => r.content[0].text).join("\n"));
  const dispatched = events.filter(ev => ev.type === "tool_execution_start" && ev.toolName === "bash");
  assert.equal(dispatched.length, 1);
  const script = dispatched[0].args.command;
  assert.ok(script.length > 8_000 * 4 && script.indexOf(path) > 2400 && script.lastIndexOf(path) < script.length - 2400);
  const [steered, verified] = results;
  assert.equal(steered.details.operations.length, 1);
  assert.deepEqual(steered.details.nodeOperationCounts, [0, 1]);
  const [op] = steered.details.operations;
  assert.equal(op.id, "E1");
  assert.equal(op.state, "interrupted");
  assert.equal(op.error, true);
  assert.equal(op.interruptedCommand, script);
  assert.ok(op.target.length <= 60 && !op.target.includes(path));
  assert.match(steered.content[0].text, /Check their targets[\s\S]*outcome unknown/);
  assert.equal(steered.content[0].text.includes(path), false);
  assert.equal(verified.content[0].text, "Verified interrupted shell output.");
  assert.deepEqual(verified.details.operations.map(op => [op.tool, op.target]), [["read", path]]);
  assert.ok(events.filter(ev => ev.type === "message_end" && ev.message.role === "user").every(ev => !JSON.stringify(ev.message.content).includes(path)));
  assert.equal(readFileSync(join(cwd, path), "utf8"), "written\n");
});

test("RPC model requests isolate sticky simulated SSE fallback when a role's configured model changes", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-transport-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const configDir = join(cwd, "config");
  const profilePath = join(configDir, "orchestrator.json");
  const log = join(cwd, "transport.jsonl");
  mkdirSync(configDir);
  writeFileSync(join(cwd, "note.txt"), "Fixture note");
  const role = id => ({provider: "fixture-p", id, thinkingLevel: "off"});
  const writeProfile = id => writeFileSync(profilePath, JSON.stringify({version: 1, planner: role(id), executor: role("p")}));
  writeProfile("p");
  const env = {...process.env, PI_CODING_AGENT_DIR: configDir, PI_OFFLINE: "1", PI_TELEMETRY: "0",
    ORCHESTRATOR_TEST: "transport-model-switch", ORCHESTRATOR_TRANSPORT_LOG: log};
  const {command, promptAndSettle, events} = startRpc(t, cwd, env, [
    "-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session", "-e", root, "-e", join(root, "test/models.ts"),
    "--model", "orchestrator",
  ]);
  const {sessionId: host} = await command("get_state");
  assert.ok(host);
  for (let turn = 0; turn < 4; turn++) {
    if (turn === 2) writeProfile("p-next");  // Same Pi process; bypass the plugin's own role picker.
    if (turn === 3) writeFileSync(join(configDir, "settings.json"), JSON.stringify({transport: "sse"}));
    const assistants = await promptAndSettle(`Verify the note (turn ${turn + 1})`);
    assert.deepEqual(assistants.map(m => m.stopReason), ["toolUse", "stop"]);
    assert.equal(assistants.at(-1).content[0].text, "Transport fixture OK.");
    assert.equal((await command("get_state")).sessionId, host);
  }
  const calls = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(calls.length, 16);
  const [a, aAgain, b, explicitSse] = [0, 4, 8, 12].map(start => calls.slice(start, start + 4));
  for (const turn of [a, aAgain, b, explicitSse]) {
    assert.deepEqual(turn.map(c => c.stage), ["plan", "execute", "execute", "review"]);
    assert.equal(turn[0].sessionId, turn[3].sessionId);
    assert.notEqual(turn[0].sessionId, turn[1].sessionId);
    assert.equal(turn[1].sessionId, a[1].sessionId);
    assert.equal(turn[2].sessionId, a[1].sessionId);
    assert.ok(turn.every(c => c.sessionId.length <= 64));
  }
  assert.equal(a[0].model, "p");
  assert.equal(a[1].model, "p", "roles must be isolated even with the same physical model");
  assert.deepEqual(a.map(c => [c.attemptedWebSocket, c.usedTransport]), [[true, "sse"], [true, "websocket"], [true, "websocket"], [false, "sse"]]);
  assert.equal(aAgain[0].sessionId, a[0].sessionId);
  assert.equal(aAgain[0].attemptedWebSocket, false);
  assert.equal(b[0].model, "p-next");
  assert.notEqual(b[0].sessionId, a[0].sessionId);
  assert.deepEqual(b.map(c => c.usedTransport), Array(4).fill("websocket"));
  assert.equal(explicitSse[0].sessionId, b[0].sessionId);
  assert.ok(explicitSse.every(c => c.transport === "sse" && !c.attemptedWebSocket && c.usedTransport === "sse"));
  const accepted = events.filter(ev => ev.type === "message_end" && ev.message.details?.status === "accepted");
  assert.equal(accepted.length, 4);
  assert.deepEqual(accepted.map(ev => ev.message.details.operations[0].id), ["E1", "E2", "E1", "E2"]);
});

test("first prompt after upgrading the legacy virtual model in a running Pi session", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-upgrade-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const bootstrap = join(cwd, "installed-extension.ts");
  const upgradeMarker = join(cwd, "upgraded");
  // Keep the same Pi process and ModelRuntime across the real extension reload.
  writeFileSync(bootstrap, `import { existsSync } from "node:fs";
    import { fauxProvider } from "@earendil-works/pi-ai";
    import current from ${JSON.stringify(join(root, "src/extension.ts"))};
    export default function(pi) {
      pi.registerCommand("fixture-reload", {handler: (_, ctx) => ctx.reload()});
      if (existsSync(${JSON.stringify(upgradeMarker)})) return current(pi);
      pi.registerProvider(fauxProvider({provider: "pi-orchestrator-local", models: [{id:"dispatch"}]}).provider);
      pi.registerVirtualModel({provider:"orchestrator", id:"default", name:"Legacy Orchestrator",
        route: (_,ctx) => ({model:ctx.modelRegistry.find("pi-orchestrator-local","dispatch"), thinkingLevel:"off"})});
      pi.registerVirtualModel({provider:"orchestrator", id:"orchestrator", name:"Orchestrator",
        route: (_,ctx) => ({model:ctx.modelRegistry.find("orchestrator","default"), thinkingLevel:"off"})});
    }`);
  const env = {...process.env, PI_CODING_AGENT_DIR:join(cwd, "config"), PI_OFFLINE:"1", PI_TELEMETRY:"0"};
  mkdirSync(env.PI_CODING_AGENT_DIR, {recursive:true});
  writeFileSync(join(env.PI_CODING_AGENT_DIR, "orchestrator.json"), JSON.stringify({version: 1,
    planner: {provider:"fixture-p", id:"p"}, executor: {provider:"fixture-e", id:"e"}}));
  const {command, promptAndSettle, picks} = startRpc(t, cwd, env, ["-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session",
    "-e", bootstrap, "-e", join(root, "test/models.ts"), "--model", "orchestrator/orchestrator"]);
  const oldCatalog = await command("get_available_models");
  assert.ok(oldCatalog.models.some(m => m.provider === "orchestrator" && m.id === "default" && m.api === "pi-virtual"));
  const failed = await promptAndSettle("你好");
  assert.match(failed.at(-1).errorMessage, /routed to orchestrator\/default, which is not a physical model/);
  writeFileSync(upgradeMarker, "");
  await command("prompt", {message:"/fixture-reload"});
  assert.equal((await command("get_state")).model.id, "orchestrator");
  const answers = await promptAndSettle("Update sample.txt to OK and verify the result.");
  assert.deepEqual(answers.map(m => m.stopReason), ["toolUse", "stop"], answers.at(-1)?.errorMessage);
  assert.equal(answers[0].model, "dispatch");
  assert.equal(picks.length, 0);
  assert.equal(answers[1].content[0].text, "Reviewed fixture.");
  assert.equal(readFileSync(join(cwd, "sample.txt"), "utf8"), "OK");
  const catalog = await command("get_available_models");
  assert.deepEqual(catalog.models.filter(m => m.provider.includes("orchestrator")).map(m => m.id), ["orchestrator"]);
});

test("profile read, load, and save operations never mutate runtime locale", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-profile-purity-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const probePath = join(cwd, "probe-extension.ts");
  writeFileSync(probePath, `import assert from "node:assert/strict";
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { getLocaleSetting, setLocaleSetting } from ${JSON.stringify(join(root, "src/i18n.ts"))};
    import { loadProfile, readStoredLocale, saveProfile, saveSettings } from ${JSON.stringify(join(root, "src/profile.ts"))};
    export default function(pi) {
      pi.registerCommand("probe-purity", {
        async handler(arg, ctx) {
          setLocaleSetting("en");
          if (arg === "fail-write") {
            await assert.rejects(saveSettings({locale: "zh"}));
            assert.equal(getLocaleSetting(), "en");
            await assert.rejects(saveProfile(
              {planner: {provider: "fixture-p", id: "p", thinkingLevel: "high"}, executor: {provider: "fixture-e", id: "e", thinkingLevel: "low"}},
              {locale: "zh"},
            ));
            assert.equal(getLocaleSetting(), "en");
            ctx.ui.notify("PURITY_FAIL_WRITE_OK", "info");
            return;
          }
          const configDir = process.env.PI_CODING_AGENT_DIR;
          writeFileSync(join(configDir, "orchestrator.json"), JSON.stringify({
            version: 1,
            planner: {provider: "fixture-p", id: "p", thinkingLevel: "high"},
            executor: {provider: "fixture-e", id: "e", thinkingLevel: "low"},
            locale: "zh",
          }));
          assert.equal(await readStoredLocale(), "zh");
          assert.equal(getLocaleSetting(), "en");
          const loaded = await loadProfile(ctx);
          assert.equal(loaded.locale, "zh");
          assert.equal(loaded.deadlineSeconds, 0);
          assert.equal(getLocaleSetting(), "en");
          const savedSettings = await saveSettings({locale: "zh"});
          assert.equal(savedSettings.locale, "zh");
          assert.equal(getLocaleSetting(), "en");
          const savedProfile = await saveProfile(loaded, {locale: "auto"});
          assert.equal(savedProfile.locale, "auto");
          assert.equal(getLocaleSetting(), "en");
          writeFileSync(join(configDir, "orchestrator.json"), JSON.stringify({version: 99, locale: "zh"}));
          await assert.rejects(loadProfile(ctx));
          assert.equal(getLocaleSetting(), "en");
          const v2Raw = JSON.stringify({
            version: 2,
            planner: {provider: "fixture-p", id: "p", thinkingLevel: "high"},
            executor: {provider: "fixture-e", id: "e", thinkingLevel: "low"},
            futureField: "keep-me",
          }, null, 2);
          const { readFileSync } = await import("node:fs");
          writeFileSync(join(configDir, "orchestrator.json"), v2Raw);
          await assert.rejects(saveSettings({deadlineSeconds: 120}));
          assert.equal(readFileSync(join(configDir, "orchestrator.json"), "utf8"), v2Raw);
          await assert.rejects(saveProfile(loaded, {locale: "en"}));
          assert.equal(readFileSync(join(configDir, "orchestrator.json"), "utf8"), v2Raw);
          assert.equal(getLocaleSetting(), "en");
          ctx.ui.notify("PURITY_OK", "info");
        },
      });
    }`);

  const configDir = join(cwd, "config");
  mkdirSync(configDir, {recursive: true});
  const baseArgs = ["-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session",
    "-e", probePath, "-e", join(root, "test/models.ts"), "--model", "fixture-p/p"];
  const {command} = startRpc(t, cwd, {...process.env, PI_CODING_AGENT_DIR: configDir, PI_OFFLINE: "1", PI_TELEMETRY: "0"}, baseArgs);
  await command("prompt", {message: "/probe-purity ok"});

  const notADir = join(cwd, "not-a-dir");
  writeFileSync(notADir, "block-mkdir");
  const {command: failCmd} = startRpc(t, cwd, {...process.env, PI_CODING_AGENT_DIR: notADir, PI_OFFLINE: "1", PI_TELEMETRY: "0"}, baseArgs);
  await failCmd("prompt", {message: "/probe-purity fail-write"});
});

test("StageContextState keeps prefix immutable across turns and tracks intactEvidenceIds", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-ctx-prefix-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const probePath = join(cwd, "ctx-probe.ts");
  writeFileSync(probePath, `import assert from "node:assert/strict";
    import { appendStageExchange, createStageContextState, prepareRoleRequest } from ${JSON.stringify(join(root, "src/context.ts"))};
    export default function(pi) {
      pi.registerCommand("probe-context", {
        async handler(_, ctx) {
          const model = ctx.modelRegistry.find("fixture-e", "e");
          assert.ok(model);
          const state = createStageContextState();
          const history = [
            {role: "user", timestamp: 1, content: "Earlier turn"},
            {role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [{type: "text", text: "Earlier reply"}], stopReason: "stop", usage: {input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}, timestamp: 2},
            {role: "user", timestamp: 3, content: "Current request"},
          ];
          const req1 = prepareRoleRequest({
            model, systemPrompt: "SYS", tools: [], history,
            handoff: "HANDOFF", observations: ["[E0] obs"], state, window: 2200,
          });
          const prefix0 = structuredClone(req1.context.messages);

          const makeTurn = (id, text) => ([
            {role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [{type: "toolCall", id, name: "read", arguments: {path: id}}], stopReason: "toolUse", usage: {input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}, timestamp: 10},
            {role: "toolResult", toolCallId: id, toolName: "read", content: [{type: "text", text: JSON.stringify({evidenceId: id, isError: false, output: text})}], isError: false, timestamp: 11},
          ]);

          appendStageExchange(state, makeTurn("E1", "A".repeat(1200)));
          const req2 = prepareRoleRequest({
            model, systemPrompt: "SYS", tools: [], history,
            handoff: "HANDOFF", observations: ["[E0] obs"], state, window: 2200,
          });
          assert.deepEqual(req2.context.messages.slice(0, prefix0.length), prefix0);
          assert.equal(req2.intactEvidenceIds.has("E1"), true);

          appendStageExchange(state, makeTurn("E2", "B".repeat(1200)));
          const req3 = prepareRoleRequest({
            model, systemPrompt: "SYS", tools: [], history,
            handoff: "HANDOFF", observations: ["[E0] obs"], state, window: 2200,
          });
          assert.deepEqual(req3.context.messages.slice(0, prefix0.length), prefix0);
          assert.equal(req3.intactEvidenceIds.has("E1"), true);
          assert.equal(req3.intactEvidenceIds.has("E2"), true);

          // Exceed the 2200-token window under Pi AI’s native estimator while preserving prefix0.
          appendStageExchange(state, makeTurn("E3", "C".repeat(5600)));
          const req4 = prepareRoleRequest({
            model, systemPrompt: "SYS", tools: [], history,
            handoff: "HANDOFF", observations: ["[E0] obs"], state, window: 2200,
          });
          assert.deepEqual(req4.context.messages.slice(0, prefix0.length), prefix0);
          assert.equal(req4.intactEvidenceIds.has("E3"), true);
          assert.equal(req4.intactEvidenceIds.has("E1"), false);
          ctx.ui.notify("CTX_PREFIX_OK", "info");
        },
      });
    }`);
  const {command, notifications} = startRpc(t, cwd, {...process.env, PI_CODING_AGENT_DIR: join(cwd, "config"), PI_OFFLINE: "1", PI_TELEMETRY: "0"}, [
    "-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session",
    "-e", probePath, "-e", join(root, "test/models.ts"), "--model", "fixture-e/e",
  ]);
  await Promise.all([
    waitForRpcEvent(notifications, event => event.type === "extension_ui_request" && event.method === "notify" && event.message === "CTX_PREFIX_OK"),
    command("prompt", {message: "/probe-context"}),
  ]);
});

test("workflowView shows input cache hit rate when expanded in zh and en, and omits it when collapsed", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-cache-ui-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const probePath = join(cwd, "cache-ui-probe.ts");
  writeFileSync(probePath, `import assert from "node:assert/strict";
    import { setLocaleSetting } from ${JSON.stringify(join(root, "src/i18n.ts"))};
    import { emptyUsage } from ${JSON.stringify(join(root, "src/workflow-state.ts"))};
    import { workflowView } from ${JSON.stringify(join(root, "src/workflow.ts"))};
    export default function(pi) {
      pi.registerCommand("probe-cache-ui", {
        async handler() {
          const theme = { fg: (_c, s) => s, bold: s => s };
          const ctx = { isError: false, keyHint: (_k, label) => label };
          const details = {
            status: "accepted",
            stage: "review",
            timeline: [
              { stage: "plan", title: "Plan", model: "p/p", messages: [] },
              { stage: "execute", title: "Execute", model: "e/e", messages: ["Step 1"] },
              { stage: "review", title: "Review", model: "p/p", messages: ["OK"] },
            ],
            operations: [],
            nodeOperationCounts: [0, 0, 0],
            startedAt: 0,
            durationMs: 1200,
            repairRounds: 0,
            totals: {
              planner: { model: "p/p", calls: 2, usage: { ...emptyUsage(), input: 1500, output: 300, cacheRead: 500, cacheWrite: 0 } },
              executor: { model: "e/e", calls: 4, usage: { ...emptyUsage(), input: 500, output: 700, cacheRead: 6700, cacheWrite: 800 } },
            },
          };

          setLocaleSetting("zh");
          const zhExpanded = workflowView(details, { expanded: true }, theme, ctx).render(100).join("\\n");
          assert.match(zhExpanded, /输入缓存命中率 72%（7\\.2K \\/ 10K tok）/);
          assert.match(zhExpanded, /缓存 84% \\(6\\.7K\\/8K\\)/);
          const zhCollapsed = workflowView(details, { expanded: false }, theme, ctx).render(100).join("\\n");
          assert.doesNotMatch(zhCollapsed, /输入缓存命中率/);

          setLocaleSetting("en");
          const enExpanded = workflowView(details, { expanded: true }, theme, ctx).render(100).join("\\n");
          assert.match(enExpanded, /Input cache hit rate 72% \\(7\\.2K \\/ 10K tok\\)/);
          assert.match(enExpanded, /cache 84% \\(6\\.7K\\/8K\\)/);
          assert.doesNotMatch(enExpanded, /Transport/);

          const withDiagnostics = {
            ...details,
            callMetrics: [
              {
                stage: "plan", callIndex: 1, role: "planner", model: "p/p",
                input: 1500, output: 300, cacheRead: 500, cacheWrite: 0,
                firstEventMs: 63171, durationMs: 67884, stopReason: "toolUse",
                diagnostics: [{ type: "provider_transport_failure", fallbackTransport: "sse", message: "WebSocket connect timeout" }],
              },
            ],
          };
          setLocaleSetting("zh");
          const zhDiagExpanded = workflowView(withDiagnostics, { expanded: true }, theme, ctx).render(120).join("\\n");
          assert.match(zhDiagExpanded, /传输回退 ×1 → sse · 最慢首包 1m3s · WebSocket connect timeout/);
          const zhDiagCollapsed = workflowView(withDiagnostics, { expanded: false }, theme, ctx).render(120).join("\\n");
          assert.doesNotMatch(zhDiagCollapsed, /传输回退/);

          setLocaleSetting("en");
          const enDiagExpanded = workflowView(withDiagnostics, { expanded: true }, theme, ctx).render(120).join("\\n");
          assert.match(enDiagExpanded, /Transport fallback ×1 → sse · slowest first event 1m3s · WebSocket connect timeout/);

          const runningThinking = {
            status: "running",
            stage: "plan",
            timeline: [{ stage: "plan", title: "Plan", model: "p/p", messages: [] }],
            operations: [],
            nodeOperationCounts: [0],
            startedAt: Date.now() - 4000,
            totals: details.totals,
            repairRound: 0,
            modelState: { phase: "thinking", startedAt: Date.now() - 4000 },
          };
          setLocaleSetting("zh");
          assert.match(workflowView(runningThinking, { expanded: false }, theme, ctx).render(100).join("\\n"), /正在思考/);
          setLocaleSetting("en");
          assert.match(workflowView(runningThinking, { expanded: false }, theme, ctx).render(100).join("\\n"), /Thinking/);

          const previewLines = Array.from({ length: 15 }, (_, i) => "Line " + (i + 1) + "\\x1b[31m!");
          const runningPreview = {
            ...runningThinking,
            modelState: { phase: "generating", startedAt: Date.now() - 4000 },
            streamingPreview: previewLines.join("\\n"),
          };
          setLocaleSetting("zh");
          const zhPreview = workflowView(runningPreview, { expanded: false }, theme, ctx).render(100).join("\\n");
          assert.match(zhPreview, /回复已就绪/);
          assert.match(zhPreview, /│ …/);
          assert.match(zhPreview, /│ Line 15!/);
          assert.doesNotMatch(zhPreview, /Line 1!/);
          assert.doesNotMatch(zhPreview, /\\x1b/);

          setLocaleSetting("en");
          const enPreviewExpanded = workflowView(runningPreview, { expanded: true }, theme, ctx).render(100).join("\\n");
          assert.match(enPreviewExpanded, /Reply ready/);
          assert.match(enPreviewExpanded, /│ Line 1!/);
          assert.match(enPreviewExpanded, /│ Line 15!/);
        },
      });
    }`);
  const env = {...process.env, PI_CODING_AGENT_DIR: join(cwd, "config"), PI_OFFLINE: "1", PI_TELEMETRY: "0"};
  delete env.PI_ORCHESTRATOR_LANG;
  const {command} = startRpc(t, cwd, env, [
    "-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session",
    "-e", probePath, "-e", join(root, "test/models.ts"), "--model", "fixture-e/e",
  ]);
  await command("prompt", {message: "/probe-cache-ui"});
});

test("RPC PlannerThread keeps prefix cache hit across turns and detects modified files", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-planner-thread-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const configDir = join(cwd, "config");
  mkdirSync(configDir);
  writeFileSync(join(configDir, "orchestrator.json"), JSON.stringify({
    version: 1,
    planner: {provider: "fixture-p", id: "p", thinkingLevel: "off"},
    executor: {provider: "fixture-e", id: "e", thinkingLevel: "off"},
  }));
  writeFileSync(join(cwd, "note.txt"), "v1");

  const env = {...process.env, PI_CODING_AGENT_DIR: configDir, PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_ORCHESTRATOR_LANG: "en", ORCHESTRATOR_TEST: "planner-thread"};
  const {command, promptAndSettle, events} = startRpc(t, cwd, env, [
    "-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session", "-e", root, "-e", join(root, "test/models.ts"),
    "--model", "orchestrator",
  ]);

  const stats = async () => {
    await command("prompt", {message: "/orchestrator stats"});
    return events.findLast(e => e.type === "extension_ui_request" && e.method === "notify")?.message;
  };
  assert.match(await stats(), /No completed orchestration records/);
  const a1 = await promptAndSettle("Inspect note.txt");
  assert.equal(a1.at(-1).content[0].text, "note.txt says v1");

  const a2 = await promptAndSettle("What did note.txt say?");
  assert.equal(a2.at(-1).content[0].text, "Still v1 (reused E1)");

  writeFileSync(join(cwd, "note.txt"), "v2");
  const a3 = await promptAndSettle("Re-check note.txt");
  assert.equal(a3.at(-1).content[0].text, "Now v2");

  const runResults = events
    .filter(ev => ev.type === "message_end" && ev.message.role === "toolResult" && ev.message.toolName === "orchestrate_run")
    .map(ev => ev.message.details);
  assert.equal(runResults.length, 3);
  assert.equal(runResults[0].operations.map(o => o.id).join(","), "E1");
  assert.equal(runResults[1].operations.length, 0);
  assert.equal(runResults[1].callMetrics[0].stage, "plan");
  assert.ok(runResults[1].callMetrics[0].cacheRead > 0, "Turn 2 plan#1 should hit prompt cache from Turn 1 prefix");
  assert.equal(runResults[2].operations.map(o => o.id).join(","), "E2");
  const summary = await stats();
  assert.match(summary, /Current branch · 3 tasks/);
  assert.match(summary, /Direct replies 3 · Accepted 0/);
  assert.match(summary, /2 tool calls · 0 repair rounds/);
  assert.match(summary, /Executor · No calls/);
  assert.match(summary, /Input cache hit rate/);
  writeFileSync(join(configDir, "orchestrator.json"), JSON.stringify({ version: 999 }));
  await command("prompt", {message: "/orchestrator status"});
  const status = events.findLast(e => e.type === "extension_ui_request" && e.method === "notify")?.message;
  assert.match(status, /Pairing unavailable/);
  assert.match(status, /Unrecognized profile version/);
  assert.match(status, /Last task: Answered/);
  assert.match(await stats(), /Current branch · 3 tasks/);
  assert.equal(events.filter(e => e.type === "agent_start").length, 3);
});

test("RPC swaps saved roles without persisting temporary overrides, and explains the effective language", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-overrides-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, "config");
  mkdirSync(dir);
  const path = join(dir, "orchestrator.json");
  const saved = {
    version: 1, locale: "zh", maxRepairRounds: 2, deadlineSeconds: 12,
    planner: { provider: "fixture-e", id: "e", thinkingLevel: "off" },
    executor: { provider: "fixture-p", id: "p", thinkingLevel: "off" },
  };
  const original = JSON.stringify(saved);
  writeFileSync(path, original);
  const env = { ...process.env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PI_TELEMETRY: "0",
    PI_ORCHESTRATOR_LANG: "en", ORCHESTRATOR_TEST: "direct" };
  const { command, events } = startRpc(t, cwd, env, [
    "-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session",
    "-e", root, "-e", join(root, "test/models.ts"), "--model", "orchestrator",
    "--orchestrator-planner", "fixture-p/p",
  ]);
  async function run(args) {
    await command("prompt", { message: "/orchestrator " + args });
    return events.findLast(e => e.type === "extension_ui_request" && e.method === "notify")?.message;
  }
  const swap = await run("swap");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { ...saved, planner: saved.executor, executor: saved.planner });
  assert.match(swap, /Effective pair · fixture-p\/p → fixture-e\/e/);
  const unchanged = "\uFEFF" + original;
  writeFileSync(path, unchanged);
  const status = await run("status");
  assert.match(status, /PI_ORCHESTRATOR_LANG=en/);
  assert.match(status, /Shared window: 96K/);
  assert.match(await run("swap extra"), /Usage/);
  const help = await run("help");
  for (const command of ["status", "stats", "stats pairs", "config", "swap"]) assert.ok(help.includes("/orchestrator " + command));
  assert.equal(readFileSync(path, "utf8"), unchanged);
  assert.match(await run("config lang zh"), /PI_ORCHESTRATOR_LANG=en/);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), saved);
  assert.equal(events.filter(e => e.type === "agent_start").length, 0);
});

test("RPC status shows ongoing work, then the completed stage timings without making another model call", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-status-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, PI_CODING_AGENT_DIR: join(cwd, "config"), PI_OFFLINE: "1", PI_TELEMETRY: "0",
    PI_ORCHESTRATOR_LANG: "en", ORCHESTRATOR_TEST: "deadline" };
  const {command, notifications, events} = startRpc(t, cwd, env, [
    "-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session",
    "-e", root, "-e", join(root, "test/models.ts"), "--model", "orchestrator",
    "--orchestrator-planner", "fixture-p/p", "--orchestrator-executor", "fixture-e/e",
  ]);
  const active = waitForRpcEvent(notifications, e =>
    e.type === "tool_execution_update" && e.partialResult?.details?.operation === "bash sleep 2");
  const settled = once(notifications, "settled", {signal: AbortSignal.timeout(8000)});
  const prompt = command("prompt", {message: "Run the check."});
  await active;
  const lastStatus = () => events.findLast(event => event.type === "extension_ui_request" && event.method === "notify")?.message;
  await command("prompt", {message: "/orchestrator status"});
  assert.match(lastStatus(), /Current task.*Executor is working.*bash sleep 2/);
  assert.match(lastStatus(), /ctx [0-9.]+K?\/32K/);
  assert.match(lastStatus(), /CLI flags override .*--orchestrator-planner --orchestrator-executor/);
  await Promise.all([settled, prompt]);
  await command("prompt", {message: "/orchestrator status"});
  assert.match(lastStatus(), /Last task: Not accepted/);
  assert.match(lastStatus(), /Plan .* · Execute .* · Review /);
  await command("prompt", {message: "/orchestrator fixture-e/e fixture-p/p"});
  assert.match(lastStatus(), /Saved pairing · fixture-e\/e → fixture-p\/p/);
  assert.match(lastStatus(), /Effective pair · fixture-p\/p → fixture-e\/e/);
  assert.equal(events.filter(e => e.type === "agent_start").length, 1);
});

function modeFixture(t, scenario, mode, profile = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-mode-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const config = join(cwd, "config");
  mkdirSync(config);
  const path = join(config, "orchestrator.json");
  writeFileSync(path, JSON.stringify({version: 1, ...profile}));
  const env = { ...process.env, PI_CODING_AGENT_DIR: config, PI_OFFLINE: "1", PI_TELEMETRY: "0",
    PI_ORCHESTRATOR_LANG: "en", ORCHESTRATOR_TEST: scenario };
  const args = ["-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session",
    "-e", root, "-e", join(root, "test/models.ts"), "--model", "orchestrator",
    "--orchestrator-planner", "fixture-p/p", "--orchestrator-executor", "fixture-e/e"];
  if (mode) args.push("--orchestrator-mode", mode);
  return { cwd, path, env, args, sample: join(cwd, "sample.txt") };
}

const modeReceipt = events => events.filter(e => e.type === "message_end" && e.message.toolName === "orchestrate_run")
  .map(e => e.message.details);
const confirmation = event => event.type === "extension_ui_request" && event.method === "confirm";
const notice = events => events.findLast(e => e.type === "extension_ui_request" && e.method === "notify")?.message;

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
  assert.match(output.stdout + output.stderr, /auto, ask or plan/);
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
  assert.match(await send("config mode maybe"), /auto, ask or plan/);
  assert.equal(saved().executionMode, "ask");
  assert.match(await send("config mode auto timeout 30"), /--orchestrator-mode plan/);
  assert.equal(saved().executionMode, "auto");
  assert.equal(saved().deadlineSeconds, 30);
  assert.equal(saved().future, 1);
  assert.match(await send("status"), /Execution mode · plan/);
  assert.match(await send("help"), /mode <auto\|ask\|plan>/);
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

for (const mode of ["cancel", "timeout"]) {
  test("Pi restores " + mode + " recovery on reopening the branch without repeating the dispatch", async t => {
    const {args, cwd, env} = modeFixture(t, mode + "-recovery", "auto", {deadlineSeconds: mode === "timeout" ? 1 : 15});
    const session = join(cwd, "recovery.jsonl");
    args.splice(args.indexOf("--no-session"), 1, "--session", session);
    const first = startRpc(t, cwd, env, args);
    const earlier = await first.promptAndSettle("Earlier request.");
    assert.equal(earlier.at(-1).content[0].text, "Earlier reply.");
    if (mode === "cancel") {
      await Promise.all([
        waitForRpcEvent(first.notifications, e => e.type === "tool_execution_update" && e.toolName === "bash" &&
          e.partialResult?.content.some(block => block.type === "text" && block.text.includes("SIDE_EFFECT_READY"))),
        first.command("prompt", {message: "Append once."}),
      ]);
      await Promise.all([
        once(first.notifications, "settled", {signal: AbortSignal.timeout(8000)}),
        first.command("abort"),
      ]);
    } else {
      const replies = await first.promptAndSettle("Append once.");
      assert.match(replies.at(-1).content[0].text, /timed out/i);
    }
    assert.equal(readFileSync(join(cwd, "done.txt"), "utf8"), "written");
    const second = startRpc(t, cwd, {...env, ORCHESTRATOR_REOPEN: "1"}, args);
    for (const rpc of [first, second]) {
      await rpc.command("prompt", {message: "/orchestrator status"});
      const status = notice(rpc.events);
      assert.match(status, mode === "cancel" ? /Last task cancelled · Execute/ : /Last task: Not accepted/);
      assert.match(status, /Check their targets[\s\S]*E1 bash[\s\S]*done.txt/);
      assert.doesNotMatch(status, /Answered by planner|HIDDEN123/);
    }
    if (mode === "cancel") {
      const entries = readFileSync(session, "utf8").trim().split("\n").map(JSON.parse);
      // Pi can separately persist nested tool arguments. Check the extension's cancellation data.
      const records = entries.filter(e => e.customType === "pi-orchestrator.cancelled");
      assert.equal(records.length, 1);
      assert.match(records[0].data.actions[0], /\[redacted\].*done.txt/);
      assert.doesNotMatch(JSON.stringify(records), /HIDDEN123|SIDE_EFFECT_READY/);
    }
    const verify = await second.promptAndSettle("Check the previous operation.");
    assert.equal(verify.at(-1).content[0].text, "Confirmed once.");
    assert.deepEqual(modeReceipt(second.events)[0].operations.map(op => op.tool), ["read"]);
    await second.command("prompt", {message: "/orchestrator status"});
    assert.match(notice(second.events), /Answered by planner/);
    assert.doesNotMatch(notice(second.events), /cancelled|Check their targets/);
    const next = await second.promptAndSettle("A new question.");
    assert.equal(next.at(-1).content[0].text, "New task.");
    assert.equal(readFileSync(join(cwd, "done.txt"), "utf8"), "written");
    assert.equal(second.events.some(e => e.type === "tool_execution_start" && e.toolName === "bash"), false);
  });
}

for (const scenario of ["audit-blocked", "audit-repair"]) {
  test("Pi audit uses the latest exact command after failure and repair · " + scenario, async t => {
    const repair = scenario === "audit-repair";
    const {args, cwd, env} = modeFixture(t, scenario, "auto");
    mkdirSync(join(cwd, ".cache"));
    const {events, command, promptAndSettle} = startRpc(t, cwd, env, args);
    const query = async sub => {
      const size = events.length;
      await command("prompt", {message: "/orchestrator " + sub});
      assert.equal(events.slice(size).some(e => e.type === "agent_start" || e.type === "tool_execution_start"), false);
      return notice(events.slice(size));
    };
    assert.match(await query("audit"), /No matching task/);
    for (const sub of ["audit 0", "audit 1abc", "audit -1", "audit 1 2"]) assert.match(await query(sub), /Usage .*audit/);
    const replies = await promptAndSettle("Probe twice.");
    const text = replies.at(-1).content[0].text;
    const [details] = modeReceipt(events);
    assert.equal(details.status, repair ? "accepted" : "partial", text);
    assert.doesNotMatch(text, /INCORRECT_PASS|HIDDEN123/);
    assert.equal(details.commandChecks.length, 1);
    assert.equal(details.commandChecks[0].state, repair ? "passed" : "failed");
    assert.equal(details.commandChecks[0].evidenceId, repair ? "E3" : "E2");
    assert.doesNotMatch(JSON.stringify(details.commandChecks), /HIDDEN123/);
    assert.equal(details.repairRounds, repair ? 1 : 0);
    const output = await query("audit");
    assert.doesNotMatch(output, /HIDDEN123|INCORRECT_PASS|Check E1 and E2/);
    assert.match(output, /\[redacted\]/);
    assert.match(output, repair ? /✓ C1 Probe succeeds \[E3\]/ : /! C1 Probe succeeds/);
    assert.match(output, repair ? /C1 · Passed · E3 · exit 0/ : /C1 · Failed · E2/);
    if (repair) {
      assert.equal(text, "Verified after repair.");
      assert.match(output, /1 repair round/);
    } else {
      assert.match(text, /second probe failed[\s\S]*1 required command[\s\S]*orchestrator audit/);
      assert.match(output, /Not accepted[\s\S]*second probe failed/);
      assert.match(await query("status"), /orchestrator audit/);
    }
    await promptAndSettle("Another request.");
    assert.match(await query("audit"), /Answered by planner/);
    assert.equal(await query("audit 2"), output.replace("Last task", "Task #2 (newest first)"));
    assert.match(await query("audit 3"), /No matching task/);
    const stats = await query("stats");
    assert.match(stats, repair ? /Delegated 1.*First-pass accepts 0.*Accepted after repair 1\/1/ : /Delegated 1.*Not accepted 1/);
    assert.match(stats, repair ? /Required commands 1 · Passed 1/ : /Required commands 1 · Failed 1/);
    assert.doesNotMatch(stats, /HIDDEN123|counter|Probe succeeds/);
    assert.equal(readFileSync(join(cwd, ".cache/counter"), "utf8"), repair ? "xxx" : "xx");
    assert.equal(modeReceipt(events).length, 2);
  });
}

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
const isPublicDelta = event => event.type === "message_update" && event.assistantMessageEvent.type === "text_delta";
const publicText = events => events.filter(isPublicDelta).map(event => event.assistantMessageEvent.delta).join("");

function assertFinalStream(events, text) {
  const receipt = events.findIndex(e => e.type === "message_end" && e.message.toolName === "orchestrate_run");
  const first = events.findIndex(isPublicDelta);
  const end = events.filter(e => e.type === "message_end" && e.message.role === "assistant" && e.message.content.some(b => b.type === "text"));
  assert.ok(receipt >= 0 && first > receipt);
  assert.equal(events[receipt].message.details.delivery, "pending");
  assert.equal(end.length, 1);
  assert.equal(end[0].message.stopReason, "stop");
  assert.equal(events.filter(isPublicDelta).length > 1, true);
  assert.equal(publicText(events), text);
  assert.deepEqual(end[0].message.content, [{type: "text", text}]);
  assert.equal(events.filter(e => e.assistantMessageEvent?.type === "text_start").length, 1);
  assert.equal(events.filter(e => e.assistantMessageEvent?.type === "text_end").length, 1);
  assert.doesNotMatch(JSON.stringify(events), /"answerPreview"|"streamingPreview"|PRIVATE_NOTE|PRIVATE_THINKING|UNVERIFIED/);
}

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
