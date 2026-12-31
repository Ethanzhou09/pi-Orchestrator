import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { getKeybindings, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { getOrchestratorCompletions } from "../src/commands.ts";
import { t } from "../src/i18n.ts";
import { canAsk, confirmPlan, planPreview } from "../src/plan-approval.ts";
import { defaults, parseConfigArgs, validateSettings } from "../src/settings.ts";
import { performanceLines, workflowView, workingMessage } from "../src/workflow.ts";
import { usableReceipt } from "../src/receipt.ts";

const profile = { ...defaults, executor: { provider: "example", id: "executor" } };

test("mode configuration rejects ambiguous values and supports inline completions", () => {
  assert.equal(defaults.executionMode, "auto");
  for (const value of ["", "invalid", "true", true, 0, null, {}]) {
    assert.throws(() => validateSettings({...defaults, executionMode: value}), /auto.*ask.*plan/);
  }
  for (const mode of ["auto", "plan", "ask", "reviewed"]) {
    const patch = parseConfigArgs(["timeout", "60", "mode", mode, "repair", "1"]);
    assert.deepEqual(patch, {deadlineSeconds: 60, executionMode: mode, maxRepairRounds: 1});
  }
  assert.throws(() => parseConfigArgs(["mode", "run"]), /auto.*ask.*plan/);
  const complete = prefix => getOrchestratorCompletions(prefix, []).map(c => c.value);
  assert.ok(!complete("config ").includes("config workers "));
  assert.equal(complete("config mo")[0], "config mode ");
  assert.deepEqual(complete("config lang zh mode "), ["config lang zh mode auto", "config lang zh mode ask", "config lang zh mode plan", "config lang zh mode reviewed"]);
  assert.deepEqual(complete("config mode pl"), ["config mode plan"]);
});

test("plan previews keep exact command boundaries without copying credentials, drafts or terminal controls", () => {
  const command = "printf 'a  b'\nprintf --token 'private value'";
  const plan = {
    kind: "work",
    steps: ["\x1b[31mInspect a file\x1b[0m", "https://user:password@localhost/path", "token=PRIVATE"],
    criteria: ["OK\u202e password=HIDDEN", "保留中文和 emoji 📚"],
    requiredCommands: [{criterion: "C2", tool: "bash", command}],
  };
  const preview = planPreview(plan, t("zh"));
  assert.match(preview.text, /计划步骤.*Inspect a file.*验收条件.*C2 · 保留中文和 emoji 📚.*必跑命令.*C2 · bash/s);
  assert.ok(preview.text.includes("printf 'a  b'\\nprintf --token [redacted]"));
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE|private|HIDDEN|user:password|\\u001b|\u202e/);
  assert.equal(plan.requiredCommands[0].command, command);
});

test("only an explicit RPC yes approves, and an unresponsive dialog cannot prevent cancellation", async () => {
  const ctrl = new AbortController();
  for (const mode of ["rpc", "tui", "json", "print"]) {
    assert.equal(canAsk({mode, hasUI: true}), ["rpc", "tui"].includes(mode));
    assert.equal(canAsk({mode, hasUI: false}), false);
  }
  for (const value of [true, false, "yes", "true", 1, undefined]) {
    const ctx = {mode: "rpc", hasUI: true, ui: {confirm: async () => value}};
    assert.equal(await confirmPlan(ctx, profile, "Plan", ctrl.signal), value === true);
  }
  const ctx = {mode: "rpc", hasUI: true, ui: {confirm: () => new Promise(() => {})}};
  const pending = confirmPlan(ctx, profile, "Plan", ctrl.signal);
  ctrl.abort();
  await assert.rejects(pending, {name: "AbortError"});
  assert.equal(getEventListeners(ctrl.signal, "abort").length, 0);
});

for (const language of ["zh", "en"]) {
  test("terminal plan confirmation fits, scrolls and defaults to keep · " + language, async () => {
    const m = t(language);
    const tui = { terminal: { rows: 16 }, requestRender() {} };
    const theme = { fg: (_color, text) => text, bold: text => text };
    let view;
    const ctx = { mode: "tui", hasUI: true, ui: {
      custom: builder => new Promise(resolve => {
        view = builder(tui, theme, getKeybindings(), result => { view.dispose(); resolve(result); });
      }),
    }};
    const preview = "line\n".repeat(30) + "双语步骤 🧰 ".repeat(12) + "\nEND OF PLAN";
    const render = width => view.render(width).map(stripTerminalSequences);
    for (const action of ["enter", "escape", "abort", "approve"]) {
      const ctrl = new AbortController();
      const result = confirmPlan(ctx, profile, preview, ctrl.signal, m);
      for (const width of [3, 15, 22, 36, 52, 96]) {
        const lines = render(width);
        assert.ok(lines.length <= tui.terminal.rows);
        assert.ok(lines.every(line => visibleWidth(line) <= width), lines.join("\n"));
      }
      assert.ok(render(72).join("\n").includes("▸ " + m.mode.keep));
      view.handleInput("\x1b[F");
      assert.match(render(72).join("\n"), /END OF PLAN/);
      view.handleInput("\x1b[H");
      assert.match(render(72).join("\n"), /example\/executor/);
      view.handleMouse({type: "wheel", wheelDelta: 1});
      if (action !== "enter") view.handleInput("\x1b[C");
      if (action === "abort") ctrl.abort();
      else view.handleInput(action === "escape" ? "\x1b" : "\r");
      if (action === "abort") await assert.rejects(result, {name: "AbortError"});
      else assert.equal(await result, action === "approve");
      assert.equal(getEventListeners(ctrl.signal, "abort").length, 0);
    }
  });
}

test("terminal plan confirmation supports Tab toggle, j/k scroll, countdown, and two-step button click", async () => {
  const m = t("en");
  const tui = { terminal: { rows: 18 }, requestRender() {} };
  const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: text => text };
  let view;
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      custom: builder => new Promise(resolve => {
        view = builder(tui, theme, getKeybindings(), result => { view.dispose(); resolve(result); });
      }),
    },
  };
  const preview = "line\n".repeat(25) + "BOTTOM";
  const ctrl = new AbortController();
  const promise = confirmPlan(ctx, profile, preview, ctrl.signal, m, Date.now() + 30000);
  let lines = view.render(80).map(stripTerminalSequences);
  assert.match(lines.join("\n"), /\d+s left/);
  view.handleInput("\t"); // keep -> run
  lines = view.render(80).map(stripTerminalSequences);
  assert.ok(lines.join("\n").includes("▸ " + m.mode.run));
  view.handleInput("j");
  view.handleInput("k");
  // Click "Keep plan only" once selects it; second click confirms false.
  const choiceY = lines.findIndex(l => l.includes("▸ " + m.mode.run));
  view.handleMouse({ type: "click", button: "left", x: 2, y: choiceY });
  lines = view.render(80).map(stripTerminalSequences);
  assert.ok(lines.join("\n").includes("▸ " + m.mode.keep));
  view.handleMouse({ type: "click", button: "left", x: 2, y: choiceY });
  assert.equal(await promise, false);
});

test("the workflow separates human wait time from planning and handles damaged approval records", () => {
  const record = {
    status: "planned", stage: "plan", executionMode: "ask",
    approval: {decision: "declined", waitMs: 2100}, startedAt: 1000, durationMs: 3100,
    timeline: [{stage: "plan", title: "Plan", model: "test/p", startedAt: 1000, messages: ["Update file"]}],
    operations: [], criteria: ["File works"], repairRounds: 0,
  };
  assert.equal(usableReceipt(record), true);
  for (const approval of [null, {decision: "maybe", waitMs: 10}, {decision: "approved", waitMs: -1}]) {
    assert.equal(usableReceipt({...record, approval}), false);
  }
  assert.deepEqual(performanceLines(record, t("en")), ["Plan 1.0s · Approval wait 2.1s"]);
  assert.match(workingMessage({approvalStartedAt: Date.now() - 4000}, t("zh")), /^等待确认计划 · 4/);
  const view = workflowView(record, {expanded: true}, {fg: (_color, text) => text, bold: text => text}, {});
  const text = view.render(72).join("\n");
  assert.match(text, /○ C1 File works/);
  assert.doesNotMatch(text, /✓ C1/);
});

test("branch metrics separate approval decisions from task outcomes and count waiting once", async () => {
  const {branchStatsText, summarizeBranch} = await import("../src/session-stats.ts");
  const {emptyUsage} = await import("../src/workflow-state.ts");
  const role = {model: "demo/role", calls: 1, usage: emptyUsage()};
  const records = [
    ["accepted", "approved"], ["partial", "approved"], ["planned", "declined"], ["planned", "unavailable"],
    ["steered", "interrupted"], ["planned"], ["answered"],
  ].flatMap(([status, decision], id) => {
    const details = {status, totals: { planner: role, executor: role }, durationMs: 3000, operations: [],
      ...(decision && {approval: {decision, waitMs: decision === "unavailable" ? 0 : 500}})};
    const receipt = {type: "message", message: {role: "toolResult", toolName: "orchestrate_run", details}};
    return [{type: "message", id: String(id), message: {role: "user"}}, receipt, receipt];
  });
  const stats = summarizeBranch(records);
  assert.equal(stats.tasks, 7);
  assert.equal(stats.planned, 3);
  assert.equal(stats.durationMs, 21000);
  assert.deepEqual(stats.approval, {approved: 2, declined: 1, unavailable: 1, interrupted: 1, waitMs: 2000});
  assert.match(branchStatsText(records, t("zh")), /同意 2 · 保留计划 1 · 无法确认 1 · 中断 1 · 等待 2.0s/);
  assert.doesNotMatch(branchStatsText(records.slice(-6), t("en")), /Plan approval/);
});

test("commands keep control operators and later commands visible across approval, progress and audit", async () => {
  const { commandLabel, diagnosticText, maskCommand } = await import("../src/diagnostics.ts");
  const { describeToolCall } = await import("../src/host-tools.ts");
  const { commandCheckLines } = await import("../src/task-audit.ts");
  for (const [tool, command, expected] of [
    ["bash", "probe --token HIDDEN;echo next", "probe --token [redacted];echo next"],
    ["bash", "probe --token HIDDEN,HIDDEN|tee next", "probe --token [redacted]|tee next"],
    ["bash", "probe --api-key 'HIDDEN;HIDDEN'>out", "probe --api-key [redacted]>out"],
    ["bash", "probe --token HIDDEN\\;HIDDEN;echo OK", "probe --token [redacted];echo OK"],
    ["bash", "probe --token HIDDEN\\ HIDDEN&&echo OK", "probe --token [redacted]&&echo OK"],
    ["bash", "OPENAI_API_KEY=HIDDEN;echo OK", "OPENAI_API_KEY=[redacted];echo OK"],
    ["bash", "GITHUB_TOKEN=HIDDEN\necho NEXT", "GITHUB_TOKEN=[redacted]\necho NEXT"],
    ["bash", "probe --to\u202eken \x1b[33mHIDDEN\x1b[0m;echo OK", "probe --token [redacted];echo OK"],
    ["powershell", "$env:API_TOKEN=HIDDEN;Get-Item file", "$env:API_TOKEN=[redacted];Get-Item file"],
    ["powershell", "probe --token HIDDEN\x60 HIDDEN|Next", "probe --token [redacted]|Next"],
    ["bash", "echo Bearer HIDDEN;echo OK", "echo Bearer [redacted];echo OK"],
  ]) {
    const binding = {criterion: "C1", tool, command};
    const preview = planPreview({kind: "work", steps: ["Run"], criteria: ["Pass"], requiredCommands: [binding]});
    assert.equal(maskCommand(command, tool), expected);
    assert.ok(preview.text.endsWith(JSON.stringify(expected)), preview.text);
    assert.equal(binding.command, command);
    const label = expected.replaceAll("\n", " ↵ ");
    const target = describeToolCall(tool, {command}).target;
    assert.equal(target, label);
    assert.equal(commandLabel(target, tool, 60), label);
    assert.equal(diagnosticText(target, 100), label);
    const [line] = commandCheckLines({commandChecks: [{criterion: "C1", tool, preview: target, state: "missing"}]});
    assert.ok(line.endsWith(label), line);
  }
});
