import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { modeFixture, modeReceipt, notice, root, startRpc, waitForRpcEvent } from "./pi-fixture.mjs";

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
  assert.equal(Object.hasOwn(saved, "maxWorkers"), false);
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
  const legacyProfile = {...saved, maxModelCalls: 16, maxWorkers: 1, deadlineSeconds: 240};
  writeFileSync(join(configDir, "orchestrator.json"), JSON.stringify(legacyProfile));
  await command("prompt", {message:"/orchestrator fixture-p/p fixture-p/p"});
  assert.equal((await command("get_state")).model.contextWindow, 96000);
  const updated = JSON.parse(readFileSync(join(configDir, "orchestrator.json"), "utf8"));
  assert.equal(Object.hasOwn(updated, "maxModelCalls"), false);
  assert.equal(Object.hasOwn(updated, "maxWorkers"), false);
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
  assert.equal(roles.locale, "auto");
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
    import { tuiWorkingMessage, workflowView } from ${JSON.stringify(join(root, "src/workflow.ts"))};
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
          assert.match(tuiWorkingMessage(runningThinking), /正在思考/);
          assert.deepEqual(workflowView(runningThinking, { expanded: false }, theme, ctx).render(100), []);
          setLocaleSetting("en");
          assert.match(tuiWorkingMessage(runningThinking), /Thinking/);
          assert.deepEqual(workflowView(runningThinking, { expanded: false }, theme, ctx).render(100), []);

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
