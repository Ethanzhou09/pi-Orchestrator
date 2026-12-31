import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveStageStates } from "../src/workflow-state.ts";
import { assertFinalStream, root } from "./pi-fixture.mjs";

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
      if (scenario === "en-success") {
        assert.deepEqual(
          transitions.map(u => u.timeline.at(-1).title),
          ["Orchestrator · Analyze request", "Orchestrator → Executor · Assign task", "Executor → Orchestrator · Submit for review"],
        );
      }
      if (scenario === "auto-locale-en") {
        assert.deepEqual(
          transitions.map(u => u.timeline.at(-1).title),
          ["主控 · 分析请求", "主控 → 执行者 · 指派任务", "执行者 → 主控 · 提交验收"],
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
