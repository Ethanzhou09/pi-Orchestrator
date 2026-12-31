import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { adaptive, answer, bash, blocked, call, delegate, outcome, read, report, stage } from "./adaptive-fixture.mjs";
import { toolUpdates } from "../src/live-stream.ts";
import { t as tuiLabels } from "../src/i18n.ts";
import { TaskProgress } from "../src/task-progress.ts";
import { visibleWorkers, logExcerpt } from "../src/task-presentation.ts";
import { usableReceipt } from "../src/receipt.ts";
import { workflowView, workflowCallView, contextLines, tuiWorkingMessage } from "../src/workflow.ts";

const theme = { fg: (_, s) => "\x1b[37m" + s + "\x1b[39m", bold: (s) => s };
function screen(details, width = 42, expanded = false) {
  const ctx = {
    isPartial: details.status === "running",
    state: {},
    outputPad: 1,
    expanded,
    keyHint: (_, s) => "Ctrl+O " + s,
    keyText: () => "Ctrl+O",
  };
  const title = workflowCallView(theme, ctx);
  const result = workflowView(details, ctx, theme, ctx);
  const lines = [...title.render(width), ...result.render(width)].map(stripTerminalSequences);
  assert.ok(
    lines.every((line) => visibleWidth(line) <= width && line.isWellFormed()),
    JSON.stringify(lines)
  );
  return lines;
}
const context = { mode: "tui" };
const changed = { id: "E1", tool: "edit", target: "src/retry.ts", error: false, workspaceEffect: "changed", node: 0 };
const command = { id: "E2", tool: "bash", target: "npm test", error: false, exitCode: 0, node: 0 };
const failed = { ...command, error: true, exitCode: 1 };
const activity = { status: "running", stage: "plan", timeline: [], operations: [], startedAt: 1, repairRound: 0 };
const completed = {
  status: "accepted",
  route: "direct",
  stage: "plan",
  timeline: [],
  operations: [changed, command],
  durationMs: 2000,
};

test("a conversation has no folded chrome, and one unannotated lookup has one neutral line", async (t) => {
  const f = adaptive(t, { planner: [answer()], context });
  const chat = await f.run();
  assert.equal(chat.details.status, "answered");
  assert.equal(f.requests.length, 1);
  const lookup = {
    ...completed,
    operations: [{ id: "E1", tool: "wiki_recall", target: "你好", node: 0, error: false, workspaceEffect: "unknown" }],
  };
  for (const width of [42, 80]) {
    assert.deepEqual(screen(chat.details, width), []);
    const details = screen(chat.details, width, true).join("\n");
    assert.match(details, /planner/);
    assert.doesNotMatch(details, /fixture\/executor|⟶|E:0/);
    const rows = screen(lookup, width);
    assert.equal(rows.length, 1);
    assert.match(rows[0], /wiki_recall/);
    assert.doesNotMatch(rows[0], /验收|通过|Accepted|1\/1|只读|read.only|P:/i);
  }
});

test("failure shows the actual failed command and prior writes even after unrelated reads", () => {
  const data = {
    ...completed,
    status: "partial",
    failureReason: "Check required commands",
    criteria: ["Fix retry"],
    commandChecks: [{ tool: "bash", criterion: "C1", state: "failed", preview: "npm test", evidenceId: "E2" }],
    operations: [
      changed,
      failed,
      ...Array.from({ length: 50 }, (_, i) => ({
        id: "E" + (i + 3),
        tool: "read",
        target: "index.ts",
        error: false,
        node: 0,
      })),
    ],
  };
  for (const width of [30, 42, 80]) {
    const rows = screen(data, width);
    assert.match(rows[0], /npm test.*(?:退出码|exit) 1/);
    assert.match(rows.join("\n"), /src\/retry\.ts/);
    assert.ok(rows.length <= 2);
  }
  const expanded = screen(data, 90, true).join("\n");
  assert.match(expanded, /Check required commands/);
  assert.match(expanded, /(?:写入的文件|Files written).*src\/retry\.ts/i);
  const repaired = screen({ ...completed, operations: [failed, changed, { ...command, id: "E3" }] }).join("\n");
  assert.doesNotMatch(repaired, /(?:exit|退出码) 1|×/);
  assert.match(repaired, /npm test/);
});

test("noisy trailing notices cannot replace test output or change the host exit code", () => {
  const log = toolUpdates("bash", new AbortController().signal, () => {});
  log.onUpdate({
    content: [{ type: "text", text: "Tests  24 passed (24)\n" + "npm notice upgrade to 12.0\n".repeat(10) }],
  });
  const output = log.finish();
  assert.match(output, /24 passed/);
  const live = {
    ...activity,
    operations: [changed, failed],
    recentOutput: { id: "E2", output },
    modelState: { phase: "waiting", startedAt: Date.now() },
  };
  const rows = screen(live);
  assert.ok(rows.length <= 5);
  assert.match(rows.join("\n"), /npm test.*(?:exit|退出码) 1/);
  assert.doesNotMatch(rows.join("\n"), /npm notice|✓.*npm test/);
});

for (const background of [false, true]) {
  test(
    "only the two remaining workers stay visible after 38/40 finish" + (background ? " in the background" : ""),
    async (t) => {
      const tasks = Array.from({ length: 40 }, (_, i) => "src/module-" + (i + 1) + ".ts");
      const jobs = tasks.map((task) => call("delegate", { task, mode: "read", background }));
      const gate = Promise.withResolvers();
      const waiting = new Set();
      let complete;
      const f = adaptive(t, {
        context,
        planner: [
          jobs,
          ...(background ? [call("collect_workers", {})] : []),
          (ctx) => {
            const results = ctx.messages
              .filter((m) => m.role === "toolResult")
              .map((m) => JSON.parse(m.content[0].text));
            return answer((background ? results.at(-1) : results).flatMap((w) => w.evidence));
          },
        ],
        worker: async (ctx) => {
          const path = ctx.messages.find((m) => m.role === "user").content;
          if (ctx.messages.some((m) => m.role === "toolResult")) return report("PRIVATE_REPORT");
          if (tasks.indexOf(path) >= 38) {
            waiting.add(path);
            await gate.promise;
          }
          return read(path);
        },
        execute: (name, args) => outcome(name, args, "PRIVATE_BODY"),
      });
      const running = f.run();
      try {
        const deadline = Date.now() + 5000;
        while (!complete && Date.now() < deadline) {
          await delay(5);
          complete = f.updates.findLast((u) => u.workers?.finished === 38 && u.workers?.active === 2);
        }
        assert.equal(waiting.size, 2);
        assert.ok(complete);
      } finally {
        gate.resolve();
      }
      const result = await running;
      assert.equal(result.details.status, "answered");
      for (const width of [42, 80]) {
        const rows = screen(complete, width);
        assert.equal(rows.length, 3);
        const text = rows.join("\n");
        assert.match(text, /38\/40/);
        assert.match(text, /W39.*module-39.ts/);
        assert.match(text, /W40.*module-40.ts/);
        assert.doesNotMatch(text, /\bW[12]\b|W38|PRIVATE_|P:\d/);
        assert.ok(screen(result.details, width).length <= 2);
        assert.match(screen(result.details, width, true).join("\n"), /W39/);
      }
      assert.equal(complete.workerBatch.rows.filter((r) => r.phase === "waiting").length, 2);
      const summarizing = f.updates.find(
        (u) => u.workers?.finished === 40 && !u.workerBatch && u.modelState?.phase === "waiting"
      );
      assert.ok(summarizing);
      assert.match(screen(summarizing).join("\n"), /40\/40/);
      assert.doesNotMatch(screen(summarizing).join("\n"), /read src|W38/);
      assert.doesNotMatch(JSON.stringify(result.details), /workerBatch|PRIVATE_BODY|PRIVATE_REPORT/);
      assert.equal(f.requests.length, background ? 83 : 82);
      assert.equal(result.details.workers.peak, 40);
    }
  );
}

test("edits, queries, plans, interruptions and legacy receipts fit narrow screens", () => {
  const long = "📂/业务/👩‍💻/".repeat(14) + "index.ts";
  const samples = [
    completed,
    { ...completed, status: "planned" },
    { ...completed, status: "steered" },
    { status: "partial", operations: [], failureReason: "Timeout \x1b[2J --token SECRET" },
    { status: "answered", operations: [{ id: "E1", tool: "read", target: long, node: 0 }] },
    {
      ...activity,
      operation: "read " + long,
      operationStartedAt: 1,
      batchProgress: { total: 9, completed: 3, pending: [long, long, long] },
    },
    { ...activity, answerPreview: "line\n".repeat(30), modelState: { phase: "generating", startedAt: 1 } },
    { ...activity, operations: [changed, command], modelState: { phase: "thinking", startedAt: 1 } },
  ];
  for (const width of [1, 3, 5, 12, 20, 31, 42, 80, 120]) {
    for (const data of samples) {
      const rows = screen(data, width);
      assert.ok(rows.length <= (data.status === "running" ? 5 : 2));
      assert.doesNotMatch(rows.join("\n"), /SECRET|\x1b/);
    }
  }
});

test("a sibling finishing, retrying or recovering cannot overwrite a concurrent parent tool", (t) => {
  const f = adaptive(t);
  const updates = [];
  const events = new TaskProgress({ local: true, profile: f.profile, onActivity: (u) => updates.push(u) });
  const jobs = ["src/first.ts", "PRIVATE_ASSIGNMENT and secret instructions", "src/third.ts"].map((task, index) => ({
    id: "W" + (index + 1),
    assignment: { task, mode: "read", background: true },
  }));
  events.enter("plan", "Main");
  events.startBatch(jobs);
  const startedAt = Date.now() - 6000;
  events.publish({ operation: "read parent.ts", operationStartedAt: startedAt });
  events.publish({ workerId: "W1", modelState: { phase: "waiting", startedAt } });
  const first = updates.at(-1);
  events.publish({ workerId: "W2", retrying: { attempt: 1, maxAttempts: 2, reason: "PRIVATE_RETRY" } });
  const retry = updates.at(-1);
  events.publish({ workerId: "W3", recovery: "length" });
  events.workerSettled("W1", true);
  const latest = updates.at(-1);
  assert.equal(first.workerBatch.rows[0].phase, "waiting");
  assert.equal(first.workerBatch.rows[1].phase, "waiting");
  assert.equal(retry.workerBatch.rows[1].phase, "retry");
  assert.equal(latest.workerBatch.rows[2].phase, "recovery");
  assert.equal(latest.workerBatch.failed, 1);
  assert.equal(latest.operation, "read parent.ts");
  assert.equal(latest.operationStartedAt, startedAt);
  const lines = screen(latest);
  assert.match(lines[1], /W1.*(?:Failed|失败)/);
  assert.match(lines.join("\n"), /W2.*(?:Retry|重试)/);
  assert.match(lines.join("\n"), /W3.*(?:Recovery|Recovering|恢复)/);
  assert.match(lines.join("\n"), /parent.ts/);
  assert.doesNotMatch(JSON.stringify(updates), /PRIVATE_/);
  assert.doesNotMatch(tuiWorkingMessage(latest, tuiLabels()), /parent\.ts/);
  events.endBatch();
  events.publish({ modelState: { phase: "thinking", startedAt } });
  assert.equal(updates.at(-1).workerBatch, undefined);
});

test("rank failed, retry and waiting workers first, preserving IDs across ties and phases", () => {
  const jobs = ["tool", "waiting", "retry", "waiting", "finished", "failed", "tool", "waiting"].map((phase, i) => ({
    id: "W" + (i + 1),
    phase,
    since: [1, 6, 4, 3, 5, 6, 2, 3][i],
  }));
  assert.deepEqual(
    visibleWorkers(jobs, 5).map((r) => r.id),
    ["W6", "W3", "W2", "W4", "W8"]
  );
  assert.deepEqual(
    visibleWorkers(jobs, 4).map((r) => r.id),
    ["W6", "W3", "W4", "W8"]
  );
  // A change in the phase or age of W39 should not swap the two remaining rows.
  for (const phase of ["waiting", "generating", "tool", "thinking"]) {
    const remaining = [{ id: "W39", phase, since: 100 }, { id: "W40", phase: "waiting", since: 1 }];
    assert.deepEqual(visibleWorkers(remaining).map((r) => r.id), ["W39", "W40"]);
  }
  assert.deepEqual(visibleWorkers(jobs, 0), []);
  const failures = Array.from({ length: 10 }, (_, i) => ({ id: "F" + i, phase: "failed", since: i }));
  assert.deepEqual(
    visibleWorkers([...failures, ...jobs], 3).map((r) => r.id),
    ["F0", "F1", "W3"]
  );
  assert.equal(jobs[0].id, "W1");
});

test("each worker keeps its own context sample and estimates never borrow sibling usage", (t) => {
  const f = adaptive(t);
  const updates = [];
  const events = new TaskProgress({ local: true, profile: f.profile, onActivity: (u) => updates.push(u) });
  events.enter("plan", "Main");
  events.workers = { total: 2, finished: 0, active: 2, peak: 2, failed: 0 };
  events.startBatch(["W1", "W2"].map((id) => ({ id, assignment: { task: id, mode: "read", background: true } })));
  const metric = {
    stage: "execute",
    role: "executor",
    input: 19,
    cacheRead: 3,
    cacheWrite: 4,
    output: 30,
    contextWindow: 128000,
    stopReason: "toolUse",
  };
  events.recordMetric({ ...metric, role: "planner", stage: "plan", contextWindow: 256000, totalTokens: 82000 });
  events.recordMetric({ ...metric, workerId: "W1", totalTokens: 56 });
  events.recordMetric({ ...metric, workerId: "W2", totalTokens: 86, input: 49 });
  events.setBudget(
    { estimatedInput: 74, contextWindow: 128000, model: "executor", contextReduced: true, reduction: "length" },
    "executor",
    "W1"
  );
  events.publish({ workerId: "W1", modelState: { phase: "waiting", startedAt: 1 } });
  const data = updates.at(-1);
  const [one, two] = data.workerBatch.rows;
  assert.equal(data.contexts.planner.tokens, 82000);
  assert.equal(one.context.request.input, 26);
  assert.equal(one.context.tokens, 74);
  assert.equal(two.context.request.input, 56);
  assert.equal(two.context.tokens, 86);
  assert.equal(data.contexts.executor.workerId, "W1");
  for (const lang of ["zh", "en"]) {
    const m = tuiLabels(lang),
      lines = contextLines(data, m);
    assert.match(lines[0], /82K\/256K.*32%/);
    assert.match(lines[1], /W1.*74\/128K.*<1%/);
    assert.ok(lines[1].includes(m.workflow.contextReasons.length));
    assert.ok(lines[1].includes(m.workflow.estimated));
  }
  assert.doesNotMatch(screen(data).join("\n"), /tok|128K|256K/);
  assert.equal(usableReceipt({ ...completed, contexts: data.contexts }), false);
});

test("checked private drafts do not count as workspace changes until Pi writes them", async (t) => {
  const f = adaptive(t, {
    context,
    planner: [[delegate("PRIVATE_TASK", "patch", ["a.ts"]), delegate("PRIVATE_OTHER", "patch", ["b.ts"])], blocked()],
    worker: (ctx) =>
      ctx.messages.some((m) => m.role === "toolResult")
        ? report("PRIVATE_REPORT")
        : stage(
            ctx.messages.find((m) => m.role === "user").content === "PRIVATE_TASK" ? "a.ts" : "b.ts",
            "PRIVATE_SOURCE"
          ),
    execute: (name, args) => (args.path === "b.ts" ? outcome(name, args, "denied", undefined, true) : undefined),
  });
  const res = await f.run();
  assert.equal(res.details.status, "partial");
  const staged = f.updates.find((u) => u.workerBatch?.rows.every((r) => r.phase === "staged"));
  assert.ok(staged);
  assert.equal(staged.operations.length, 0);
  const staging = screen(staged).join("\n");
  assert.match(staging, /Staged|待写入/);
  assert.doesNotMatch(staging, /✓|已修改|Updated|Wrote/);
  const publish = f.updates.find((u) => u.workerBatch?.rows[1].phase === "publishing");
  assert.ok(publish);
  assert.equal(publish.workerBatch.rows[0].phase, "finished");
  assert.match(screen(publish).join("\n"), /W2.*b\.ts/);
  const rows = screen(res.details);
  assert.match(rows[0], /×.*b\.ts/);
  assert.match(rows[1], /✓.*a\.ts/);
  assert.doesNotMatch(JSON.stringify([res.details, f.updates]), /PRIVATE_/);
});

test("a live work assignment shows masked, transient build output without displaying its handoff", async (t) => {
  const f = adaptive(t, {
    context,
    planner: [delegate("PRIVATE_TASK called here", "work"), answer(["E1"])],
    worker: [bash("npm test"), report()],
    execute: (name, args, opts) => {
      opts.onUpdate({ content: [{ type: "text", text: "PASS build\n--token SECRET" }] });
      return outcome(name, args, "PRIVATE_RESULT", 0);
    },
  });
  const res = await f.run();
  const update = f.updates.find((u) => u.workerBatch?.output);
  assert.ok(update);
  for (const expanded of [false, true]) {
    const text = screen(update, 80, expanded).join("\n");
    assert.match(text, /PASS build/);
    assert.doesNotMatch(text, /PRIVATE_|SECRET/);
  }
  assert.doesNotMatch(JSON.stringify(res.details), /workerBatch|PASS build|SECRET|PRIVATE_/);
});

test("required commands with no current result stay distinct from failed checks and verified writes", () => {
  for (const state of ["stale", "unverified", "missing", "interrupted"]) {
    const op =
      state === "interrupted" ? { ...command, state: "interrupted", error: true, exitCode: undefined } : command;
    const check = {
      criterion: "C1",
      tool: "bash",
      preview: "npm test",
      state,
      ...(state !== "missing" ? { evidenceId: "E2" } : {}),
    };
    const data = {
      ...completed,
      criteria: ["test"],
      status: "partial",
      operations: [changed, op],
      commandChecks: [check],
    };
    const text = screen(data, 80).join("\n");
    assert.match(text, /npm test/);
    assert.doesNotMatch(text, /✓ npm test|已验收|Accepted|exit 0|退出码 0/);
    assert.match(text, /src\/retry.ts/);
    if (state !== "interrupted") assert.ok(text.includes(tuiLabels().audit.states[state]));
    else assert.ok(text.includes(tuiLabels().workflow.unknownOutcome));
  }
  const uncertain = { ...completed, operations: [{ ...command, exitCode: undefined }], status: "answered" };
  assert.match(screen(uncertain, 80)[0], /^\s*\? /);
  assert.ok(screen({ ...completed, delivery: "interrupted" }, 80)[0].includes(tuiLabels().ext.delivery.interrupted));
});

test("JSON progress keeps individual worker events without any local batch, goals or file payloads", async (t) => {
  const f = adaptive(t, {
    planner: [delegate("PRIVATE_TASK to investigate"), answer(["E1"])],
    worker: [read("module.ts"), report("PRIVATE_REPORT")],
    execute: (name, args) => outcome(name, args, "PRIVATE_CONTENT"),
  });
  const result = await f.run();
  assert.equal(result.details.status, "answered");
  assert.ok(f.updates.some((u) => u.workerId === "W1" && u.operation));
  assert.doesNotMatch(JSON.stringify([f.updates, result.details]), /workerBatch|PRIVATE_/);
});

test("log highlights only choose output lines and do not promote tool text to evidence", () => {
  const lines = "Tests 24 passed (24)\nnoise\nnoise\nnoise\nnpm notice new";
  assert.deepEqual(logExcerpt(lines, 2, command), ["Tests 24 passed (24)"]);
  assert.deepEqual(logExcerpt("PASS a\nFAIL src/test.ts · timeout\nnpm notice", 2, failed), [
    "FAIL src/test.ts · timeout",
  ]);
  assert.deepEqual(logExcerpt("npm notice ignored", 2, command), []);
  const noisy = "FAIL retry.ts\nPASS other.ts\nPASS third.ts\nTests: 1 failed\ntrailing noise";
  assert.deepEqual(logExcerpt(noisy, 2), ["FAIL retry.ts", "Tests: 1 failed"]);
  const log = toolUpdates("bash", new AbortController().signal, () => {});
  log.onUpdate({ content: [{ type: "text", text: noisy }] });
  assert.deepEqual(logExcerpt(log.finish(), 2, failed), ["FAIL retry.ts"]);
});

test("workers show draft metadata without claiming that an edit has landed", (t) => {
  const updates = [];
  const { profile } = adaptive(t);
  const events = new TaskProgress({ local: true, profile, onActivity: (u) => updates.push(u) });
  events.enter("execute", "Workers");
  events.startBatch([
    { id: "W1", assignment: { task: "private draft instructions", mode: "patch", paths: ["src/a.ts"] } },
  ]);
  events.publish({
    workerId: "W1",
    modelState: {
      phase: "generating",
      tool: "stage_file",
      startedAt: Date.now(),
      draft: { file: "a.ts", contentChars: 512 },
    },
  });
  const live = updates.at(-1);
  const text = screen(live, 80).join("\n");
  assert.match(text, /W1.*a\.ts.*512/);
  assert.doesNotMatch(text, /✓|private draft|已修改|Updated|Wrote/);
  assert.equal(live.operations.length, 0);
});

test("compact view reserves space for Ctrl+O on long paths and expanded view orders outcomes before verdict", () => {
  const styledTheme = { fg: (color, text) => `<${color}>${text}</${color}>`, bold: text => text };
  const ctx = {
    isPartial: false,
    state: {},
    outputPad: 0,
    expanded: false,
    keyHint: () => "Ctrl+O expand",
    keyText: () => "Ctrl+O",
  };
  const longOp = {
    id: "E1",
    tool: "edit",
    target: "src/very/deeply/nested/feature/implementation/module-with-long-name.ts",
    error: false,
    workspaceEffect: "changed",
    node: 0,
  };
  const compact = workflowView({ ...completed, operations: [longOp] }, ctx, styledTheme, ctx).render(50);
  const plainCompact = stripTerminalSequences(compact[0]);
  assert.match(plainCompact, /Ctrl\+O/);
  // Dot-colored icon: only ✓ is wrapped in <success>, not the entire path.
  assert.match(compact[0], /<success>✓ <\/success><text>/);

  const expandedData = {
    ...completed,
    status: "accepted",
    criteria: ["Fix bug"],
    checks: [{ criterion: "C1", evidence: ["E2"] }],
    totals: {
      planner: { model: "p/p", calls: 1, usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
      executor: { model: "e/e", calls: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
    },
  };
  const expanded = workflowView(expandedData, { expanded: true }, styledTheme, { ...ctx, expanded: true })
    .render(90)
    .map(l => l.replace(/<[^>]+>/g, ""))
    .join("\n");
  const filesIdx = expanded.indexOf(tuiLabels().workflow.files);
  const usageIdx = expanded.indexOf(tuiLabels().workflow.usageHeader);
  const verdictIdx = expanded.lastIndexOf(tuiLabels().workflow.statusLabels.accepted);
  assert.ok(filesIdx >= 0 && usageIdx > filesIdx && verdictIdx > usageIdx, expanded);
});
