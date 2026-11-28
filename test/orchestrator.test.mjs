import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
for (const scenario of ["direct", "direct-image", "architecture", "read-loop", "grep-loop", "missing-file-clarify", "project-analysis", "long-task", "legacy-call-limit", "many-evidence-review", "inspected", "mixed", "success", "en-success", "auto-locale-en", "historical-image", "repair", "shell-mutation", "transient-retry", "long-review", "non-consecutive-corrections", "denied", "en-denied", "print", "windows", "oversize"]) {
  test("Pi: " + scenario, t => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-"));
    t.after(() => rmSync(cwd, {recursive: true, force: true}));
    const args = ["-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session",
      "-e", root, "-e", join(root, "test/models.ts"), "--model", scenario === "print" ? "orchestrator/default" : "orchestrator",
      "--orchestrator-planner", "fixture-p/p", "--orchestrator-executor", "fixture-e/e"];
    if (scenario === "grep-loop") args.push("--tools", "orchestrate_run,read,grep");
    if (scenario !== "print") args.push("--mode", "json");
    const direct = scenario === "direct" || scenario === "direct-image";
    if (scenario === "inspected") writeFileSync(join(cwd, "sample.txt"), "pending");
    const analysis = scenario === "architecture" || scenario === "read-loop" || scenario === "grep-loop";
    if (analysis) writeFileSync(join(cwd, "sample.txt"), "Entry point\nParser\nRenderer");
    if (scenario === "project-analysis") cpSync(join(root, "src"), join(cwd, "src"), {recursive: true});
    const longTask = scenario === "long-task" || scenario === "legacy-call-limit";
    if (longTask) writeFileSync(join(cwd, "checklist.txt"), Array.from({length: 18}, (_, i) => "Check " + (i + 1)).join("\n"));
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
      cwd, encoding: "utf8", timeout: 20000, env,
    });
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
      if (scenario === "repair") assert.match(transitions[3].timeline.at(-1).messages[0], /WRONG/);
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
      }
      return;
    }
    if (direct) {
      assert.ok(updates.every(u => u.stage === "plan"));
      assert.equal(publicText, "Direct fixture.");
      assert.equal(result.details.status, "answered");
      assert.equal(result.details.totals.planner.calls, 1);
      assert.equal(result.details.totals.executor.calls, 0);
      assert.equal(result.details.totals.executor.usage.totalTokens, 0);
      assert.deepEqual(result.details.operations, []);
      return;
    }
    if (scenario === "oversize") {
      assert.equal(result.details.status, "partial");
      assert.equal(result.details.totals.planner.calls, 1);
      assert.equal(result.details.totals.executor.calls, 0);
      assert.match(publicText, /fixture-e\/e.*32000/);
      assert.equal(existsSync(join(cwd, "sample.txt")), false);
      return;
    }
    assert.ok(result.details.totals.planner.calls >= 2);
    assert.ok(result.details.totals.executor.calls >= 2);
    if (longTask) {
      assert.equal(result.details.totals.planner.calls, 3);
      assert.equal(result.details.totals.executor.calls, 20);
      assert.equal(result.details.operations.filter(op => op.target === "checklist.txt" && !op.error).length, 18);
    }
    if (scenario === "many-evidence-review") {
      assert.equal(result.details.status, "accepted", publicText);
      assert.equal(result.details.operations.filter(op => op.target === "checklist.txt" && !op.error).length, 35);
    }
    if (scenario === "mixed") assert.equal(result.details.operations[0].tool, "write");
    if (scenario === "inspected") assert.equal(result.details.operations[0].tool, "read");
    if (scenario === "denied" || scenario === "en-denied") {
      assert.equal(existsSync(join(cwd, "sample.txt")), false);
      assert.match(publicText, scenario === "en-denied" ? /Not accepted\..*denied/ : /未通过验收.*denied/);
      assert.equal(result.details.status, "partial");
    } else if (scenario === "long-review") {
      assert.ok(publicText.length > 10000);
      assert.match(publicText, /^Reviewed fixture\./);
      assert.equal(readFileSync(join(cwd, "sample.txt"), "utf8"), "OK");
      assert.equal(result.details.status, "accepted");
    } else {
      assert.equal(publicText, "Reviewed fixture.");
      assert.equal(readFileSync(join(cwd, "sample.txt"), "utf8"), "OK");
      assert.equal(result.details.status, "accepted");
      assert.equal(events.filter(e => e.type === "tool_execution_end" && e.toolName === "write" && e.parentToolCallId).length, scenario === "repair" || scenario === "shell-mutation" ? 2 : 1);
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

function startRpc(t, cwd, env, args) {
  const child = spawn("pi", [...args, "--mode", "rpc"], {cwd, env, stdio: ["pipe","pipe","pipe"]});
  t.after(() => { child.stdin.end(); child.kill(); });
  const picks = [];
  const notifications = new EventEmitter();
  const events = [];
  const pending = new Map();
  let sequence = 0;
  const rl = createInterface({input: child.stdout});
  rl.on("line", line => {
    const event = JSON.parse(line);
    events.push(event);
    if (event.type === "agent_settled") notifications.emit("settled");
    if (event.type === "extension_ui_request" && event.method === "select") {
      picks.push(event.options);
      const value = ["fixture-p/p", "fixture-e/e"][picks.length - 1];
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
  return {command, picks, promptAndSettle};
}

test("Pi model picker selects and persists both roles; switch back to a normal model", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-picker-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const configDir = join(cwd, "config");
  const env = {...process.env, PI_CODING_AGENT_DIR: configDir, PI_OFFLINE: "1", PI_TELEMETRY: "0"};
  const args = ["-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session",
    "-e", root, "-e", join(root, "test/models.ts")];
  const {command, picks} = startRpc(t, cwd, env, [...args, "--model", "fixture-p/p"]);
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

test("Pi terminal picker: fuzzy filter, Esc clears filter, Ctrl+X swaps roles", t => {
  if (spawnSync("expect", ["-v"]).error?.code === "ENOENT") return t.skip("requires Expect for a pseudo-terminal");
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-picker-tui-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const config = join(cwd, "config");
  const run = spawnSync("expect", [join(root, "test/interactive-picker.exp"), root], {cwd, encoding: "utf8", timeout: 30000,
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
