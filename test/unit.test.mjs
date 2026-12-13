import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseConfigArgs, parseInteractiveNumber } from "../src/settings.ts";
import { resolveCriterionDisplay } from "../src/criteria.ts";
import { appendStageExchange, appendStageUserTurn, createStageContextState, prepareRoleRequest } from "../src/context.ts";
import { deadlineSignal, taskSignal } from "../src/deadline.ts";
import { diagnosticText, modelFailure } from "../src/diagnostics.ts";
import {
  checkReview, DEDUP_READ_MIN_CHARS, EvidenceLedger, findCriterionCheck, prioritizeReviewEvidence,
  ReadLoopTracker, validateDirectAnswerEvidence,
} from "../src/evidence.ts";
import { clip, clipOneLine, formatCost, formatDuration, formatTokens, shortModelId } from "../src/format.ts";
import { describeToolCall } from "../src/host-tools.ts";
import { t } from "../src/i18n.ts";
import {
  hashPublicAssistantText, hashPublicMessage, hashText, hashTools, MAX_TRACKED_FILES, PlannerThread,
} from "../src/planner-thread.ts";
import { callModelWithRetry, isTransientStreamError } from "../src/retry.ts";
import { defaults, UNLIMITED_DEADLINE, validateSettings } from "../src/settings.ts";
import {
  DEFAULT_HTTP_IDLE_TIMEOUT_MS, DEFAULT_MAX_RETRY_DELAY_MS, DISABLED_TIMEOUT_MS,
  formatRoleSessionId, loadHostStreamOptions, MAX_SESSION_ID_LENGTH,
  parseHostStreamSettings, parseTimeoutSettingMs, RoleSessionPool,
} from "../src/transport.ts";
import {
  capStreamPreview, emptyUsage, LIVE_HANDOFF_CHARS, MAX_STREAM_PREVIEW_CHARS, previewHandoff, resolveStageStates,
  resolveStoppedStage, summarizeCallDiagnostics, summarizeDiagnostics,
  summarizeInputCacheHit, summarizeTotalsCacheHit, usageCostText,
} from "../src/workflow-state.ts";
import { parsePorcelainV2Paths, readFileVersion, targetFileFingerprint, workspaceFingerprint } from "../src/workspace.ts";
import { liveUsage, workflowCallView, workflowView } from "../src/workflow.ts";

function totals() {
  return {
    planner: { model: "p/p", calls: 1, usage: emptyUsage() },
    executor: { model: "e/e", calls: 1, usage: emptyUsage() },
  };
}

test("workflowView renders Pi's empty error details in collapsed and expanded views", () => {
  const theme = { fg: (_color, text) => text };
  for (const expanded of [false, true]) {
    const view = workflowView({}, { expanded, isPartial: false }, theme, { isError: true });
    assert.deepEqual(view.render(80), [t().workflow.aborted]);
    const incomplete = workflowView({ status: "accepted", operations: {} }, { expanded, isPartial: false }, theme, { isError: false });
    assert.deepEqual(incomplete.render(80), [t().workflow.invalidReceipt]);
    const waiting = workflowView({}, { expanded, isPartial: true }, theme, { isError: false });
    assert.deepEqual(waiting.render(80), [t().workflow.waiting]);
  }
});

test("historical tool titles follow the recorded models after a switch and stay isolated by row", () => {
  const theme = { fg: (_, text) => text, bold: text => text };
  const current = { planner: "fresh/now", executor: "fresh/new" };
  const state = {};
  const call = workflowCallView(theme, { isPartial: false, durationMs: 123, state }, current);
  const roles = totals();
  roles.planner.model = "old/\x1b[31myesterday\x1b[0m";
  roles.executor.model = "old/worker";
  workflowView({ status: "answered", totals: roles, operations: [] }, { expanded: false }, theme, { state });
  assert.deepEqual(call.render(90), ["Orchestrator · yesterday ⟶ worker"]);
  assert.deepEqual(workflowCallView(theme, { state: {}, isPartial: false }, current).render(90), ["Orchestrator"]);
  assert.match(workflowCallView(theme, { state: {}, isPartial: true }, current).render(90)[0], /now ⟶ new/);
  const sameId = { planner: "local/model-1", executor: "cloud/\x1b[33mmodel-1\x1b[0m" };
  assert.deepEqual(workflowCallView(theme, { isPartial: true }, sameId).render(90),
    ["Orchestrator · local/model-1 ⟶ cloud/model-1"]);
});

test("cost labels distinguish billed zero, partial pricing, unpriced roles, and unused models", () => {
  const { planner, executor } = totals();
  const m = t("en");
  assert.equal(usageCostText([planner], m), m.ext.statusUnknownCost);
  planner.usage.cost.totalFromProvider = true;
  assert.equal(usageCostText([planner], m), "$0");
  planner.usage.cost.total = 0.123;
  assert.equal(usageCostText([planner, executor], m), m.ext.knownCost("$0.123"));
  executor.calls = 0;
  assert.equal(usageCostText([planner, executor], m), "$0.123");
  planner.unknownCost = true;
  assert.equal(usageCostText([planner], m), m.ext.knownCost("$0.123"));
});

test("handoff previews share one text budget while preserving short items, order and complete original reports", () => {
  const long = "BEGIN " + "🧩说明".repeat(1700) + " END";
  const plan = { stage: "execute", model: "f/e", title: "Tasks", messages: ["Keep me", ...Array(23).fill(long)] };
  const criteria = ["Check me", ...Array(23).fill(long)];
  const timeline = [plan, ...Array.from({ length: 11 }, () => ({ ...plan, messages: [long] }))];
  const preview = previewHandoff(timeline, criteria);
  assert.equal(preview.timeline.length, timeline.length);
  assert.equal(preview.criteria.length, criteria.length);
  assert.equal(preview.timeline[0].messages[0], "Keep me");
  assert.equal(preview.criteria[0], "Check me");
  const entries = [...preview.timeline.flatMap(n => n.messages), ...preview.criteria];
  assert.equal(entries.length, 59);
  assert.ok(entries.every(text => text.isWellFormed()));
  assert.ok(entries.join("").length <= LIVE_HANDOFF_CHARS);
  assert.ok(entries.filter(text => text.includes("…")).every(text => /^BEGIN .+….+ END$/.test(text)));
  assert.equal(timeline.at(-1).messages[0], long);
  assert.equal(criteria.at(-1), long);
  assert.equal(previewHandoff(preview.timeline, preview.criteria), undefined);
});

test("live usage reflects returned costs while a second role is still waiting", () => {
  const activity = { totals: totals(), currentBudget: { estimatedInput: 3500, contextWindow: 8000 } };
  const { planner, executor } = activity.totals;
  const summary = () => liveUsage(activity, t("en")).join(" · ");
  assert.equal(summary(), "2 calls · ctx 3.5K/8K");
  planner.usage.totalTokens = 512;
  planner.usage.cost.total = 0.03;
  assert.match(summary(), /512 tok · \$0.030 so far/);
  executor.usage.totalTokens = 222;
  assert.match(summary(), /734 tok · \$0.030 known \(some costs missing\)/);
  assert.match(liveUsage(activity, t("zh")).join(" "), /部分缺失/);
  executor.usage.cost.totalFromProvider = true;
  assert.match(summary(), /\$0.030 so far/);
  planner.usage.cost.total = 0;
  assert.doesNotMatch(summary(), /\$/);
  planner.usage.cost.totalFromProvider = true;
  assert.match(summary(), /\$0 so far/);
  activity.currentBudget.contextReduced = true;
  assert.match(summary(), /Context trimmed/);
  assert.match(liveUsage(activity, t("zh")).join(" "), /已裁剪上下文/);
});

test("narrow tool rows retain paths, ranges, unknown dispatches and shell exit codes", async () => {
  const { visibleWidth, stripTerminalSequences } = await import("@earendil-works/pi-tui");
  const theme = { fg: (_, text) => "\x1b[37m" + text + "\x1b[39m", bold: text => text };
  const ctx = { state: {}, isError: false, keyHint: () => "" };
  const target = "/Users/fixture/项目/src/server/lib/名字👩‍💻/core.ts";
  const operations = [
    { id: "E11", tool: "read", target, detail: "L10-20" },
    { id: "E12", tool: "bash", target: "npm test -w @app/feature --silent", error: true, exitCode: 17 },
    { id: "E13", tool: "edit", target, state: "interrupted" },
    { id: "E14", tool: "grep", target, detail: "long pattern ".repeat(3) },
  ].map(op => ({ ...op, node: 0, durationMs: 357, fingerprintMs: 7 }));
  const activity = {
    status: "running", stage: "execute", operations, repairRound: 0, startedAt: 0,
    timeline: [{ stage: "execute", title: "Work", model: "f/e", messages: [] }],
    operation: "read " + target, operationDetail: "L11-24", operationStartedAt: Date.now() - 4600,
  };
  const view = workflowView(activity, { expanded: true }, theme, ctx);
  for (const width of [31, 44, 60, 95]) {
    const lines = view.render(width).map(stripTerminalSequences);
    const text = lines.join("\n");
    assert.ok(lines.every(line => visibleWidth(line) <= width && line.isWellFormed()), text);
    assert.match(text, /E11 read .*core\.ts L10-20/);
    assert.match(text, /E12 bash .*(?:exit|退出码) 17/);
    assert.match(text, /\? E13 edit .*core\.ts .*(?:unknown|结果未知)/);
    assert.match(text, /E14 grep .*core\.ts/);
    assert.match(text, /→ read .*core\.ts L11-24 · \d/);
  }
});

test("workflow redraws reuse immutable operation lines and refresh on settlement, resize, theme, language or invalidation", () => {
  let count = 0;
  const theme = { fg: (_, text) => { if (text.includes("unique.ts")) count++; return text; }, bold: text => text };
  const ctx = { state: {}, keyHint: (_, label) => label };
  const view = (operations, status = "running", style = theme) => workflowView({
    status, stage: "plan", timeline: [{ stage: "plan", title: "Inspect", model: "f/p", messages: [] }],
    operations, repairRound: 0, repairRounds: 0, startedAt: 0,
  }, { expanded: true }, style, ctx);
  const pending = { node: 0, id: "E1", tool: "read", target: "unique.ts", state: "running" };
  const ok = { ...pending, state: undefined, durationMs: 7 };
  assert.match(view([pending]).render(80).join("\n"), /… E1 read unique\.ts/);
  view([pending]).render(80);
  assert.equal(count, 1);
  assert.match(view([ok]).render(80).join("\n"), /✓ E1 read unique\.ts.*7ms/);
  assert.equal(count, 2);
  view([ok]).render(70);
  view([ok], "running", { ...theme }).render(70);
  assert.equal(count, 4);
  const completed = view([ok], "answered");
  const first = completed.render(80);
  assert.deepEqual(completed.render(80), first);
  assert.equal(count, 5);
  completed.invalidate();
  completed.render(80);
  assert.equal(count, 6);
  const initialLang = process.env.PI_ORCHESTRATOR_LANG;
  try {
    process.env.PI_ORCHESTRATOR_LANG = "zh";
    assert.match(completed.render(80).join("\n"), /规划者已回复/);
    process.env.PI_ORCHESTRATOR_LANG = "en";
    assert.match(completed.render(80).join("\n"), /Answered by planner/);
  } finally {
    if (initialLang === undefined) delete process.env.PI_ORCHESTRATOR_LANG;
    else process.env.PI_ORCHESTRATOR_LANG = initialLang;
  }
});

test("live handoffs wrap once per layout while counts, stage changes and new reports stay current", () => {
  const theme = { fg: (_, text) => text, bold: text => text };
  const ctx = { state: {}, keyHint: (_, label) => label };
  let reads = 0;
  const messages = ["报告内容\n下一步", "second", "third", "fourth"];
  const observed = new Proxy(messages, {
    get(target, key) {
      if (key === "0") reads++;
      return Reflect.get(target, key);
    },
  });
  const node = { stage: "review", title: "Review", model: "f/p", messages: observed };
  const view = (count, expanded, nodes = [node]) => workflowView({
    status: "running", stage: nodes.at(-1).stage, timeline: nodes,
    operations: [], nodeOperationCounts: [count], repairRound: 0, startedAt: 0,
  }, { expanded }, theme, ctx);
  assert.match(view(1, true).render(80).join("\n"), /下一步/);
  const update = view(2, true, [node, { ...node, stage: "execute", title: "Repair", messages: ["new work"] }]);
  const changed = update.render(80).join("\n");
  assert.ok(changed.includes(t().workflow.toolCallsCount(2)));
  assert.match(changed, /✓ Review[^]*● Repair[^]*new work/);
  assert.equal(reads, 1);
  assert.doesNotMatch(view(3, false).render(80).join("\n"), /fourth/);
  assert.equal(reads, 2);
  const reopened = view(3, true);
  assert.match(reopened.render(80).join("\n"), /fourth/);
  reopened.render(60);
  reopened.invalidate();
  reopened.render(60);
  assert.equal(reads, 5);
});

test("resolveStageStates handles running, terminal, repair, and legacy states", () => {
  const base = { totals: totals(), operations: [], startedAt: 0, durationMs: 10, repairRounds: 0 };

  assert.deepEqual(
    resolveStageStates({ status: "running", stage: "plan", timeline: [{ stage: "plan", title: "P", model: "p/p", messages: [] }], operations: [], startedAt: 0, totals: totals(), repairRound: 0 }),
    { plan: "active", execute: "pending", review: "pending" },
  );
  assert.deepEqual(
    resolveStageStates({ status: "running", stage: "execute", timeline: [], operations: [], startedAt: 0, totals: totals(), repairRound: 0 }),
    { plan: "done", execute: "active", review: "pending" },
  );
  assert.deepEqual(
    resolveStageStates({ status: "running", stage: "review", timeline: [], operations: [], startedAt: 0, totals: totals(), repairRound: 0 }),
    { plan: "done", execute: "done", review: "active" },
  );
  // Active repair round has 4 timeline nodes (plan, execute, review, execute) and stage === "execute"
  assert.deepEqual(
    resolveStageStates({
      status: "running",
      stage: "execute",
      timeline: [
        { stage: "plan", title: "P", model: "p/p", messages: [] },
        { stage: "execute", title: "E1", model: "e/e", messages: [] },
        { stage: "review", title: "R1", model: "p/p", messages: [] },
        { stage: "execute", title: "Repair", model: "e/e", messages: [] },
      ],
      operations: [],
      startedAt: 0,
      totals: totals(),
      repairRound: 1,
    }),
    { plan: "done", execute: "active", review: "pending" },
  );

  assert.deepEqual(resolveStageStates({ ...base, status: "answered", stage: "plan", timeline: [] }), { plan: "done", execute: "pending", review: "pending" });
  assert.deepEqual(resolveStageStates({ ...base, status: "accepted", stage: "review", timeline: [] }), { plan: "done", execute: "done", review: "done" });
  assert.deepEqual(resolveStageStates({ ...base, status: "partial", stage: "plan", timeline: [{ stage: "plan", title: "P", model: "p/p", messages: [] }] }), { plan: "warn", execute: "pending", review: "pending" });
  assert.deepEqual(resolveStageStates({ ...base, status: "steered", stage: "plan", timeline: [{ stage: "plan", title: "P", model: "p/p", messages: [] }] }), { plan: "steer", execute: "pending", review: "pending" });
  assert.deepEqual(resolveStageStates({ ...base, status: "partial", stage: "execute", timeline: [] }), { plan: "done", execute: "warn", review: "pending" });
  assert.deepEqual(resolveStageStates({
    ...base,
    status: "partial",
    stage: "execute",
    repairRounds: 1,
    timeline: [
      { stage: "plan", title: "P", model: "p/p", messages: [] },
      { stage: "execute", title: "E1", model: "e/e", messages: [] },
      { stage: "review", title: "R1", model: "p/p", messages: [] },
      { stage: "execute", title: "Repair", model: "e/e", messages: [] },
    ],
  }), { plan: "done", execute: "warn", review: "pending" });
  assert.deepEqual(resolveStageStates({ ...base, status: "steered", stage: "execute", timeline: [] }), { plan: "done", execute: "steer", review: "pending" });
  assert.deepEqual(resolveStageStates({ ...base, status: "partial", stage: "review", timeline: [] }), { plan: "done", execute: "done", review: "warn" });
  assert.deepEqual(resolveStageStates({ ...base, status: "steered", stage: "review", timeline: [] }), { plan: "done", execute: "done", review: "steer" });

  // Legacy persisted records without `stage` fall back to timeline length / status
  const legacyPartial = { ...base, status: "partial", timeline: [{ title: "P", model: "p/p", messages: [] }, { title: "E", model: "e/e", messages: [] }] };
  assert.equal(resolveStoppedStage(legacyPartial), "execute");
  assert.deepEqual(resolveStageStates(legacyPartial), { plan: "done", execute: "warn", review: "pending" });
});

test("findCriterionCheck and checkReview share matching rules and enforce revision evidence", () => {
  const checks = [
    { criterion: " c 1: details ", evidence: ["E2"] },
    { criterion: "  Second criterion text  ", evidence: ["E3"] },
  ];
  assert.equal(findCriterionCheck(checks, 0, "First criterion")?.evidence[0], "E2");
  assert.equal(findCriterionCheck(checks, 1, "Second criterion text")?.evidence[0], "E3");
  assert.equal(findCriterionCheck(checks, 2, "Missing"), undefined);

  const plan = { kind: "work", steps: ["Edit", "Test"], criteria: ["First criterion", "Second criterion text"] };
  const evidence = [
    { id: "E1", tool: "write", target: "a.ts", args: "{}", result: "ok", error: false, revision: 1, mutated: true },
    { id: "E2", tool: "read", target: "a.ts", args: "{}", result: "ok", error: false, revision: 1, mutated: false },
    { id: "E3", tool: "bash", target: "npm test", args: "{}", result: "pass", error: false, revision: 1, mutated: false },
  ];

  // Valid acceptance
  assert.doesNotThrow(() => checkReview({ verdict: "accept", checks, message: "Done" }, plan, evidence, 1));
  // Missing verification after mutation (rev 1 only has mutated evidence)
  assert.throws(() => checkReview({ verdict: "accept", checks, message: "Done" }, plan, [evidence[0]], 1), /Re-read or test/);
  // Stale revision check rejected when rev 2 has fresh verification E4, while C1 still cites rev-1 E2
  const withRev2 = [...evidence, { id: "E4", tool: "read", target: "b.ts", args: "{}", result: "ok", error: false, revision: 2, mutated: false }];
  assert.throws(() => checkReview({ verdict: "accept", checks, message: "Done" }, plan, withRev2, 2), /Missing valid evidence for C1/);
  // Non-accept verdicts do not require checks
  assert.doesNotThrow(() => checkReview({ verdict: "revise", checks: [], message: "Fix C1" }, plan, evidence, 1));
  assert.doesNotThrow(() => checkReview({ verdict: "blocked", checks: [], message: "Blocked" }, plan, evidence, 1));

  // Direct answer evidence validation
  assert.doesNotThrow(() => validateDirectAnswerEvidence(evidence, ["E2"], t => t === "read"));
  assert.throws(() => validateDirectAnswerEvidence(evidence, [], t => t === "read"), /Cite successful read-only/);

  // Prioritization places current-revision evidence last and exposes validIndex
  const prioritized = prioritizeReviewEvidence(
    [
      { id: "E1", tool: "read", target: "old.ts", args: "{}", result: "old", error: false, revision: 0, mutated: false },
      { id: "E2", tool: "read", target: "first.ts", args: "{}", result: "criterion", error: false, revision: 1, mutated: false },
    ],
    ["criterion in first.ts"],
    1,
  );
  assert.match(prioritized.observations.at(-1), /^\[E2\]/);
  assert.deepEqual(prioritized.validIndex, ["E2 (read first.ts)"]);
});

test("resolveCriterionDisplay separates accepted pass state from optional evidence display", () => {
  const answerPlan = { kind: "answer", steps: ["Draft reply"], criteria: ["Reply is concise"] };
  const answerChecks = [{ criterion: "C1", evidence: [] }];
  assert.doesNotThrow(() => checkReview({ verdict: "accept", checks: answerChecks, message: "Here is the reply." }, answerPlan, [], 0));
  assert.deepEqual(
    resolveCriterionDisplay(answerChecks, "accepted", 0, "Reply is concise"),
    { id: "C1", passed: true, evidence: [] },
  );
  assert.deepEqual(
    resolveCriterionDisplay([{ criterion: "C1", evidence: ["E2"] }], "accepted", 0, "Edit file"),
    { id: "C1", passed: true, evidence: ["E2"] },
  );
  assert.deepEqual(
    resolveCriterionDisplay(answerChecks, "partial", 0, "Reply is concise"),
    { id: "C1", passed: false, evidence: [] },
  );
  assert.deepEqual(
    resolveCriterionDisplay(answerChecks, "steered", 0, "Reply is concise"),
    { id: "C1", passed: false, evidence: [] },
  );
});

test("EvidenceLedger records failed operations and bumps revision when throwing tools mutate workspace", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orch-throw-ledger-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "a.txt"), "initial");

  const ledger = new EvidenceLedger();
  const tracker = new ReadLoopTracker();
  const isRead = name => name === "read";

  // 1. Seed a valid read at rev 0
  await ledger.executeAndRecordTool({
    ctx: {
      cwd,
      executeTool: async () => ({ isError: false, result: { content: [{ type: "text", text: "initial" }], details: {} } }),
    },
    toolCall: { type: "toolCall", id: "r1", name: "read", arguments: { path: "a.txt" } },
    nodeIndex: 0,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal: new AbortController().signal,
    onStart: () => {},
  });
  assert.equal(ledger.revision, 0);

  // 2. Read throws -> clears read tracker, records failed entry & operation, keeps revision 0
  const readError = await ledger.executeAndRecordTool({
    ctx: { cwd, executeTool: async () => { throw new Error("READ_BOOM"); } },
    toolCall: { type: "toolCall", id: "r2", name: "read", arguments: { path: "a.txt" } },
    nodeIndex: 0,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal: new AbortController().signal,
    onStart: () => {},
  });
  assert.deepEqual(JSON.parse(readError.content[0].text), { evidenceId: "E2", isError: true, output: "READ_BOOM" });
  assert.equal(ledger.revision, 0);
  assert.equal(ledger.entries.at(-1)?.error, true);
  assert.equal(ledger.operations.at(-1)?.error, true);

  // Next successful read is not flagged as repeated because the thrown read cleared the tracker
  const r3 = await ledger.executeAndRecordTool({
    ctx: {
      cwd,
      executeTool: async () => ({ isError: false, result: { content: [{ type: "text", text: "initial" }], details: {} } }),
    },
    toolCall: { type: "toolCall", id: "r3", name: "read", arguments: { path: "a.txt" } },
    nodeIndex: 0,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal: new AbortController().signal,
    onStart: () => {},
  });
  assert.equal(r3.repeated, false);

  // 3. Mutating tool throws WITHOUT modifying disk -> records error, revision stays 0
  const noopError = await ledger.executeAndRecordTool({
    ctx: { cwd, executeTool: async () => { throw new Error("NOOP_BOOM"); } },
    toolCall: { type: "toolCall", id: "b1", name: "bash", arguments: { command: "false" } },
    nodeIndex: 1,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal: new AbortController().signal,
    onStart: () => {},
  });
  assert.equal(noopError.isError, true);
  assert.equal(noopError.error?.message, "NOOP_BOOM");
  assert.equal(ledger.revision, 0);
  assert.equal(ledger.entries.at(-1)?.mutated, false);
  assert.equal(ledger.operations.at(-1)?.error, true);

  // 4. Mutating tool modifies disk AND THEN throws -> bumps revision to 1 and invalidates E1/E3
  const writeError = await ledger.executeAndRecordTool({
    ctx: {
      cwd,
      executeTool: async () => {
        writeFileSync(join(cwd, "a.txt"), "corrupted-halfway");
        throw new Error("PARTIAL_WRITE_BOOM");
      },
    },
    toolCall: { type: "toolCall", id: "b2", name: "bash", arguments: { command: "write && fail" } },
    nodeIndex: 1,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal: new AbortController().signal,
    onStart: () => {},
  });
  assert.equal(writeError.isError, true);
  assert.equal(writeError.error?.message, "PARTIAL_WRITE_BOOM");
  assert.equal(writeError.workspaceChanged, true);
  assert.equal(ledger.revision, 1);
  assert.equal(ledger.entries.at(-1)?.error, true);
  assert.equal(ledger.entries.at(-1)?.mutated, true);
  assert.equal(ledger.entries.at(-1)?.revision, 1);
  assert.equal(ledger.operations.at(-1)?.error, true);
  assert.throws(
    () => ledger.validateReview(
      { verdict: "accept", checks: [{ criterion: "C1", evidence: ["E1"] }], message: "Accept stale" },
      { kind: "work", steps: ["Do"], criteria: ["Done"] },
    ),
    /Re-read or test/,
  );
});

test("EvidenceLedger atomically tracks mutations, revisions, and ReadLoopTracker", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orch-ledger-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "a.txt"), "one");

  const ledger = new EvidenceLedger();
  const tracker = new ReadLoopTracker();
  const isRead = name => name === "read";
  const makeCtx = () => ({
    cwd,
    executeTool: async (name, args) => {
      if (name === "write") writeFileSync(join(cwd, args.path), args.content);
      if (name === "bash") writeFileSync(join(cwd, "a.txt"), "three");
      const text = name === "read" ? "content-a" : "ok";
      return { isError: false, result: { content: [{ type: "text", text }], details: {} } };
    },
  });

  const ctx = makeCtx();
  const r1 = await ledger.executeAndRecordTool({
    ctx,
    toolCall: { type: "toolCall", id: "1", name: "read", arguments: { path: "a.txt" } },
    nodeIndex: 0,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal: new AbortController().signal,
    onStart: () => {},
  });
  assert.equal(r1.repeated, false);
  assert.equal(ledger.revision, 0);

  const r2 = await ledger.executeAndRecordTool({
    ctx,
    toolCall: { type: "toolCall", id: "2", name: "read", arguments: { path: "a.txt" } },
    nodeIndex: 0,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal: new AbortController().signal,
    onStart: () => {},
  });
  assert.equal(r2.repeated, true);

  const w1 = await ledger.executeAndRecordTool({
    ctx,
    toolCall: { type: "toolCall", id: "3", name: "write", arguments: { path: "a.txt", content: "two" } },
    nodeIndex: 1,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal: new AbortController().signal,
    onStart: () => {},
  });
  assert.equal(w1.record.mutated, true);
  assert.equal(ledger.operations.at(-1).workspaceEffect, "write");
  assert.equal(ledger.revision, 1);

  // Mutation via bash also bumps revision via workspaceFingerprint and clears read tracker
  const b1 = await ledger.executeAndRecordTool({
    ctx,
    toolCall: { type: "toolCall", id: "4", name: "bash", arguments: { command: "echo three > a.txt" } },
    nodeIndex: 1,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal: new AbortController().signal,
    onStart: () => {},
  });
  assert.equal(b1.record.mutated, true);
  assert.equal(ledger.operations.at(-1).workspaceEffect, "changed");
  assert.equal(ledger.revision, 2);

  const r3 = await ledger.executeAndRecordTool({
    ctx,
    toolCall: { type: "toolCall", id: "5", name: "read", arguments: { path: "a.txt" } },
    nodeIndex: 2,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal: new AbortController().signal,
    onStart: () => {},
  });
  assert.equal(r3.repeated, false);
  assert.equal(ledger.operations.length, 5);
  assert.match(ledger.modifiedSummary(), /write a\.txt.*bash echo three/);
});

test("callModelWithRetry retries transient stream errors and exceptions, skips non-transient errors, and honors abort", async () => {
  assert.equal(isTransientStreamError("429 Rate limit exceeded"), true);
  assert.equal(isTransientStreamError("ECONNRESET"), true);
  assert.equal(isTransientStreamError("401 Unauthorized"), false);
  assert.equal(isTransientStreamError("context length exceeded"), false);

  // Retries both stopReason: "error" and thrown transient error
  let step = 0;
  let calls = 0;
  const retries = [];
  let retryDoneCount = 0;
  const ok = await callModelWithRetry({
    signal: new AbortController().signal,
    delayMs: () => 1,
    invoke: async () => {
      step++;
      if (step === 1) return { stopReason: "error", errorMessage: "429 Rate limit", usage: emptyUsage() };
      if (step === 2) throw new Error("503 Service unavailable");
      return { stopReason: "stop", usage: emptyUsage() };
    },
    isOverflow: () => false,
    onCall: () => { calls++; },
    onUsage: () => {},
    onRetry: info => retries.push(info),
    onRetryDone: () => { retryDoneCount++; },
  });
  assert.equal(ok.stopReason, "stop");
  assert.equal(calls, 3);
  assert.equal(retries.length, 2);
  assert.equal(retryDoneCount, 2);

  // Does not retry non-transient 401
  let nonTransientCalls = 0;
  const errResp = await callModelWithRetry({
    signal: new AbortController().signal,
    delayMs: () => 1,
    invoke: async () => ({ stopReason: "error", errorMessage: "401 Unauthorized", usage: emptyUsage() }),
    isOverflow: () => false,
    onCall: () => { nonTransientCalls++; },
    onUsage: () => {},
    onRetry: () => { throw new Error("should not retry 401"); },
    onRetryDone: () => {},
  });
  assert.equal(nonTransientCalls, 1);
  assert.equal(errResp.stopReason, "error");

  // Aborts cleanly during retry sleep without calling onRetryDone
  const ac = new AbortController();
  let abortedRetryDone = 0;
  await assert.rejects(
    callModelWithRetry({
      signal: ac.signal,
      delayMs: () => 50,
      invoke: async () => { throw new Error("502 Bad gateway"); },
      isOverflow: () => false,
      onCall: () => {},
      onUsage: () => {},
      onRetry: () => setTimeout(() => ac.abort(new Error("USER_ABORT")), 5),
      onRetryDone: () => { abortedRetryDone++; },
    }),
    /USER_ABORT/,
  );
  assert.equal(abortedRetryDone, 0);
});

test("workspaceFingerprint detects changes in non-git and git directories", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-orch-fp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "file.txt"), "v1");
  const fp1 = await workspaceFingerprint(dir);
  writeFileSync(join(dir, "file.txt"), "v2");
  const fp2 = await workspaceFingerprint(dir);
  assert.ok(fp1 && fp2 && fp1 !== fp2);

  const gitInit = spawnSync("git", ["init"], { cwd: dir, encoding: "utf8" });
  if (gitInit.status === 0) {
    const fpGit1 = await workspaceFingerprint(dir);
    writeFileSync(join(dir, "file.txt"), "v3");
    const fpGit2 = await workspaceFingerprint(dir);
    assert.ok(fpGit1 && fpGit2 && fpGit1 !== fpGit2);
  }
});

test("parsePorcelainV2Paths and targetFileFingerprint handle paths, spaces, renames, and mutations without Git", async t => {
  const sample = [
    "# branch.oid abc123",
    "# branch.head main",
    "1 .M N... 100644 100644 100644 h1 h2 src/file with spaces.ts",
    "2 R. N... 100644 100644 100644 h1 h2 R100 src/new name.ts",
    "src/old name.ts",
    "? untracked file.txt",
    "u UU N... 100644 100644 100644 100644 h1 h2 h3 conflict.ts",
    "",
  ].join("\0");
  assert.deepEqual(
    parsePorcelainV2Paths(sample),
    ["src/file with spaces.ts", "src/new name.ts", "untracked file.txt", "conflict.ts"],
  );

  const dir = mkdtempSync(join(tmpdir(), "pi-orch-target-fp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fpMissing = await targetFileFingerprint(dir, "target.txt");
  writeFileSync(join(dir, "target.txt"), "hello");
  const fpOne = await targetFileFingerprint(dir, "target.txt");
  writeFileSync(join(dir, "target.txt"), "world");
  const fpTwo = await targetFileFingerprint(dir, "target.txt");
  assert.notEqual(fpMissing, fpOne);
  assert.notEqual(fpOne, fpTwo);
});

test("EvidenceLedger records fingerprintMs and folds large repeated reads only when previous evidence is visible", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orch-dedup-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const largeText = "LINE_DATA_".repeat(150);
  assert.ok(largeText.length >= DEDUP_READ_MIN_CHARS);
  writeFileSync(join(cwd, "big.txt"), largeText);
  writeFileSync(join(cwd, "tiny.txt"), "short");

  const ledger = new EvidenceLedger();
  const tracker = new ReadLoopTracker();
  const isRead = name => name === "read";
  const signal = new AbortController().signal;

  // 1. Write succeeds -> revision bumps and fingerprintMs is recorded
  const wOk = await ledger.executeAndRecordTool({
    ctx: {
      cwd,
      executeTool: async () => {
        writeFileSync(join(cwd, "out.txt"), "v1");
        return { isError: false, result: { content: [{ type: "text", text: "ok" }], details: {} } };
      },
    },
    toolCall: { type: "toolCall", id: "w1", name: "write", arguments: { path: "out.txt", content: "v1" } },
    nodeIndex: 1,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal,
    onStart: () => {},
  });
  assert.equal(ledger.revision, 1);
  assert.equal(typeof ledger.operations.at(-1)?.fingerprintMs, "number");
  assert.equal(wOk.record.mutated, true);

  // 2. Write throws after mutating target file -> targetFileFingerprint catches it and bumps revision to 2
  const editError = await ledger.executeAndRecordTool({
    ctx: {
      cwd,
      executeTool: async () => {
        writeFileSync(join(cwd, "out.txt"), "v2-corrupt");
        throw new Error("WRITE_HALF_FAILED");
      },
    },
    toolCall: { type: "toolCall", id: "w2", name: "edit", arguments: { path: "out.txt" } },
    nodeIndex: 1,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal,
    onStart: () => {},
  });
  assert.equal(editError.isError, true);
  assert.equal(editError.error?.message, "WRITE_HALF_FAILED");
  assert.equal(ledger.revision, 2);

  // 3. Large read first time (E3) -> full text
  const visible = new Set();
  const r1 = await ledger.executeAndRecordTool({
    ctx: { cwd, executeTool: async () => ({ isError: false, result: { content: [{ type: "text", text: largeText }], details: {} } }) },
    toolCall: { type: "toolCall", id: "r1", name: "read", arguments: { path: "big.txt" } },
    nodeIndex: 1,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal,
    onStart: () => {},
    visibleEvidenceIds: visible,
  });
  assert.equal(r1.folded, false);
  assert.equal(ledger.operations.at(-1)?.fingerprintMs, undefined);
  visible.add(r1.record.id);

  // 4. Large read repeated while E3 is visible -> folded placeholder
  const r2 = await ledger.executeAndRecordTool({
    ctx: { cwd, executeTool: async () => ({ isError: false, result: { content: [{ type: "text", text: largeText }], details: {} } }) },
    toolCall: { type: "toolCall", id: "r2", name: "read", arguments: { path: "big.txt" } },
    nodeIndex: 1,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal,
    onStart: () => {},
    visibleEvidenceIds: visible,
  });
  assert.equal(r2.repeated, true);
  assert.equal(r2.folded, true);
  assert.equal(JSON.parse(r2.content[0].text).output, `[Unchanged content already shown in ${r1.record.id}]`);

  // 5. E3 evicted from visible set -> next repeat sends full content again under new ID (E5)
  visible.clear();
  const r3 = await ledger.executeAndRecordTool({
    ctx: { cwd, executeTool: async () => ({ isError: false, result: { content: [{ type: "text", text: largeText }], details: {} } }) },
    toolCall: { type: "toolCall", id: "r3", name: "read", arguments: { path: "big.txt" } },
    nodeIndex: 1,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal,
    onStart: () => {},
    visibleEvidenceIds: visible,
  });
  assert.equal(r3.repeated, true);
  assert.equal(r3.folded, false);
  assert.equal(JSON.parse(r3.content[0].text).output, largeText);
  visible.add(r3.record.id);

  // 6. Subsequent repeat folds to the newly visible E5
  const r4 = await ledger.executeAndRecordTool({
    ctx: { cwd, executeTool: async () => ({ isError: false, result: { content: [{ type: "text", text: largeText }], details: {} } }) },
    toolCall: { type: "toolCall", id: "r4", name: "read", arguments: { path: "big.txt" } },
    nodeIndex: 1,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal,
    onStart: () => {},
    visibleEvidenceIds: visible,
  });
  assert.equal(r4.folded, true);
  assert.equal(JSON.parse(r4.content[0].text).output, `[Unchanged content already shown in ${r3.record.id}]`);

  // 7. Short read never folds
  const s1 = await ledger.executeAndRecordTool({
    ctx: { cwd, executeTool: async () => ({ isError: false, result: { content: [{ type: "text", text: "short" }], details: {} } }) },
    toolCall: { type: "toolCall", id: "s1", name: "read", arguments: { path: "tiny.txt" } },
    nodeIndex: 1,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal,
    onStart: () => {},
    visibleEvidenceIds: visible,
  });
  visible.add(s1.record.id);
  const s2 = await ledger.executeAndRecordTool({
    ctx: { cwd, executeTool: async () => ({ isError: false, result: { content: [{ type: "text", text: "short" }], details: {} } }) },
    toolCall: { type: "toolCall", id: "s2", name: "read", arguments: { path: "tiny.txt" } },
    nodeIndex: 1,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal,
    onStart: () => {},
    visibleEvidenceIds: visible,
  });
  assert.equal(s2.repeated, true);
  assert.equal(s2.folded, false);
  assert.equal(JSON.parse(s2.content[0].text).output, "short");
});

test("workspaceFingerprint honors AbortSignal without fallback and caps git content hashing at 500 files", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-orch-fp-abort-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "a.txt"), "one");

  const aborted = new AbortController();
  aborted.abort(new Error("STOP_SCAN"));
  await assert.rejects(workspaceFingerprint(dir, aborted.signal), /STOP_SCAN/);
  await assert.rejects(targetFileFingerprint(dir, "a.txt", aborted.signal), /STOP_SCAN/);

  const gitInit = spawnSync("git", ["init"], { cwd: dir, encoding: "utf8" });
  if (gitInit.status === 0) {
    spawnSync("git", ["config", "user.email", "test@test.com"], { cwd: dir });
    spawnSync("git", ["config", "user.name", "test"], { cwd: dir });
    writeFileSync(join(dir, "tracked.txt"), "AAAA");
    spawnSync("git", ["add", "tracked.txt"], { cwd: dir });
    spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
    writeFileSync(join(dir, "tracked.txt"), "BBBB"); // Dirty tracked file

    for (let i = 0; i < 510; i++) {
      writeFileSync(join(dir, `f-${String(i).padStart(3, "0")}.txt`), `v1-${i}`);
    }
    const fp1 = await workspaceFingerprint(dir);

    // Equal-length rewrite preserving mtime on dirty tracked file must change fingerprint
    const trackedStat = statSync(join(dir, "tracked.txt"));
    writeFileSync(join(dir, "tracked.txt"), "CCCC");
    utimesSync(join(dir, "tracked.txt"), trackedStat.atime, trackedStat.mtime);
    const fp2 = await workspaceFingerprint(dir);
    assert.ok(fp1 && fp2 && fp1 !== fp2);

    // Equal-length rewrite preserving mtime on untracked file above 500 threshold must also change fingerprint (ctimeMs/ino)
    const uPath = join(dir, "f-509.txt");
    const uStat = statSync(uPath);
    writeFileSync(uPath, "v2-509");
    utimesSync(uPath, uStat.atime, uStat.mtime);
    const fp3 = await workspaceFingerprint(dir);
    assert.ok(fp3 && fp3 !== fp2);

    // Circuit-breaker returns null above 2000 paths
    for (let i = 510; i < 2050; i++) {
      writeFileSync(join(dir, `f-${String(i).padStart(4, "0")}.txt`), "x");
    }
    assert.equal(await workspaceFingerprint(dir), null);
  }
});

test("workspaceFingerprint resolves Git porcelain paths from repo root when called from a subdirectory", async t => {
  const repoDir = mkdtempSync(join(tmpdir(), "pi-orch-subdir-fp-"));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  const init = spawnSync("git", ["init"], { cwd: repoDir, encoding: "utf8" });
  if (init.status !== 0) return;

  spawnSync("git", ["config", "user.email", "test@test.com"], { cwd: repoDir });
  spawnSync("git", ["config", "user.name", "test"], { cwd: repoDir });
  const subDir = join(repoDir, "packages/app");
  mkdirSync(subDir, { recursive: true });
  const filePath = join(subDir, "a.ts");
  writeFileSync(filePath, "export const v = 1;\n");
  spawnSync("git", ["add", "packages/app/a.ts"], { cwd: repoDir });
  spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

  // Dirty the file so git status text stays `1 .M ... packages/app/a.ts` across subsequent equal-length edits
  writeFileSync(filePath, "export const v = 2;\n");
  const fp1 = await workspaceFingerprint(subDir);
  const st = statSync(filePath);
  writeFileSync(filePath, "export const v = 3;\n");
  utimesSync(filePath, st.atime, st.mtime);
  const fp2 = await workspaceFingerprint(subDir);
  assert.ok(fp1 && fp2 && fp1 !== fp2);
});

test("EvidenceLedger advances revision and invalidates prior reads on failed or throwing tools when fingerprint is null", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orch-null-fp-chain-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "target.txt"), "before");
  // Exceed MAX_TRACKED_PATHS (2000) in non-git dir so workspaceFingerprint(cwd) returns null
  for (let i = 0; i < 2050; i++) {
    writeFileSync(join(cwd, `bulk-${i}.txt`), "x");
  }
  assert.equal(await workspaceFingerprint(cwd), null);

  const ledger = new EvidenceLedger();
  const tracker = new ReadLoopTracker();
  const isRead = name => name === "read";
  const signal = new AbortController().signal;
  const plan = { kind: "work", steps: ["Run check"], criteria: ["target.txt updated"] };

  // 1. Seed a valid read E1 at revision 0
  const r1 = await ledger.executeAndRecordTool({
    ctx: { cwd, executeTool: async () => ({ isError: false, result: { content: [{ type: "text", text: "before" }], details: {} } }) },
    toolCall: { type: "toolCall", id: "r1", name: "read", arguments: { path: "target.txt" } },
    nodeIndex: 1,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal,
    onStart: () => {},
  });
  assert.equal(r1.record.id, "E1");
  assert.equal(ledger.revision, 0);

  // 2. Mutating bash modifies target.txt and returns isError: true while fingerprint is null
  const bFail = await ledger.executeAndRecordTool({
    ctx: {
      cwd,
      executeTool: async () => {
        writeFileSync(join(cwd, "target.txt"), "after-error");
        return { isError: true, result: { content: [{ type: "text", text: "test failed" }], details: {} } };
      },
    },
    toolCall: { type: "toolCall", id: "b1", name: "bash", arguments: { command: "echo after-error > target.txt && exit 1" } },
    nodeIndex: 1,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal,
    onStart: () => {},
  });
  assert.equal(bFail.record.mutated, true);
  assert.equal(ledger.operations.at(-1).workspaceEffect, "unknown");
  assert.equal(ledger.revision, 1);
  assert.throws(
    () => ledger.validateReview({ verdict: "accept", checks: [{ criterion: "C1", evidence: ["E1"] }], message: "Accept old" }, plan),
    /Re-read or test/,
  );

  // 3. Seed a valid read E3 at revision 1
  const r2 = await ledger.executeAndRecordTool({
    ctx: { cwd, executeTool: async () => ({ isError: false, result: { content: [{ type: "text", text: "after-error" }], details: {} } }) },
    toolCall: { type: "toolCall", id: "r2", name: "read", arguments: { path: "target.txt" } },
    nodeIndex: 1,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal,
    onStart: () => {},
  });
  assert.equal(r2.record.id, "E3");
  assert.equal(ledger.revision, 1);

  // 4. Mutating bash modifies target.txt and THROWS while fingerprint is null
  const bError = await ledger.executeAndRecordTool({
    ctx: {
      cwd,
      executeTool: async () => {
        writeFileSync(join(cwd, "target.txt"), "after-throw");
        throw new Error("HALF_FAIL");
      },
    },
    toolCall: { type: "toolCall", id: "b2", name: "bash", arguments: { command: "echo after-throw > target.txt" } },
    nodeIndex: 1,
    isReadAllowed: isRead,
    acceptsImages: false,
    readTracker: tracker,
    signal,
    onStart: () => {},
  });
  assert.equal(bError.isError, true);
  assert.equal(bError.error?.message, "HALF_FAIL");
  assert.equal(bError.workspaceChanged, false);
  assert.equal(ledger.revision, 2);
  assert.equal(ledger.entries.at(-1)?.mutated, true);
  assert.throws(
    () => ledger.validateReview({ verdict: "accept", checks: [{ criterion: "C1", evidence: ["E3"] }], message: "Accept old" }, plan),
    /Re-read or test/,
  );
});

test("EvidenceLedger.executeReadBatch runs with bounded concurrency, commits in order, and caches snapshots", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orch-read-batch-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const ledger = new EvidenceLedger();
  const tracker = new ReadLoopTracker();
  const signal = new AbortController().signal;
  const visible = new Set();
  const large = "BATCH_LINE_".repeat(120);

  let inFlight = 0;
  let peakInFlight = 0;
  const ctx = {
    cwd,
    executeTool: async (_name, args) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        // Reverse sleep delays so faster calls finish out of order
        const delay = args.path === "a.txt" ? 30 : args.path === "b.txt" ? 5 : 15;
        await new Promise(r => setTimeout(r, delay));
        if (args.path === "err.txt") throw new Error("READ_ERR");
        const text = args.path === "dup.txt" ? large : `content:${args.path}`;
        return { isError: false, result: { content: [{ type: "text", text }], details: {} } };
      } finally {
        inFlight--;
      }
    },
  };

  const snap0 = ledger.operationsSnapshot();
  assert.equal(snap0, ledger.operationsSnapshot());

  const results = await ledger.executeReadBatch({
    ctx,
    toolCalls: [
      { type: "toolCall", id: "1", name: "read", arguments: { path: "dup.txt" } },
      { type: "toolCall", id: "2", name: "read", arguments: { path: "dup.txt" } },
      { type: "toolCall", id: "3", name: "read", arguments: { path: "err.txt" } },
      { type: "toolCall", id: "4", name: "read", arguments: { path: "a.txt" } },
    ],
    nodeIndex: 0,
    acceptsImages: false,
    readTracker: tracker,
    signal,
    visibleEvidenceIds: visible,
    concurrency: 2,
    onStart: () => {},
  });

  assert.equal(peakInFlight, 2);
  assert.deepEqual(results.map(r => r.record?.id), ["E1", "E2", "E3", "E4"]);
  assert.equal(results[0].folded, false);
  assert.equal(results[1].repeated, true);
  assert.equal(results[1].alreadyVisible, false); // E1 had not yet been sent to the model.
  assert.equal(results[1].folded, false);
  assert.equal(JSON.parse(results[1].content[0].text).output, large);
  assert.equal(visible.size, 0);
  assert.equal(results[2].isError, true);
  assert.ok(results[2].error);
  assert.equal(results[3].isError, false);
  assert.deepEqual(ledger.operations.map(o => o.target), ["dup.txt", "dup.txt", "err.txt", "a.txt"]);

  const snap1 = ledger.operationsSnapshot();
  assert.notEqual(snap1, snap0);
  assert.equal(snap1, ledger.operationsSnapshot());
  assert.deepEqual(ledger.nodeOperationCountsSnapshot(), [4]);

  // Node 0 had 0 ops and node 1 gets ops -> snapshot must be dense [0, 2], never sparse [empty, 2]
  const sparseLedger = new EvidenceLedger();
  await sparseLedger.executeReadBatch({
    ctx,
    toolCalls: [
      { type: "toolCall", id: "s1", name: "read", arguments: { path: "a.txt" } },
      { type: "toolCall", id: "s2", name: "read", arguments: { path: "b.txt" } },
    ],
    nodeIndex: 1,
    acceptsImages: false,
    readTracker: new ReadLoopTracker(),
    signal,
    onStart: () => {},
  });
  assert.deepEqual(sparseLedger.nodeOperationCountsSnapshot(), [0, 2]);
  assert.equal(JSON.stringify(sparseLedger.nodeOperationCountsSnapshot()), "[0,2]");
});

test("format helpers format numbers, costs, durations, and clipped strings", () => {
  assert.equal(formatTokens(999), "999");
  assert.equal(formatTokens(1500), "1.5K");
  assert.equal(formatTokens(12500), "13K");
  assert.equal(formatTokens(2_500_000), "2.5M");
  assert.equal(formatCost(0), "");
  assert.equal(formatCost(0.00005), "<$0.0001");
  assert.equal(formatCost(0.0025), "$0.0025");
  assert.equal(formatCost(0.5), "$0.500");
  assert.equal(formatCost(1.25), "$1.25");
  assert.equal(formatDuration(500), "500ms");
  assert.equal(formatDuration(2500), "2.5s");
  assert.equal(formatDuration(125000), "2m 5s");
  assert.equal(formatDuration(7384000), "2h 3m 4s");
  assert.equal(shortModelId("anthropic/claude-sonnet"), "claude-sonnet");
  assert.equal(clip("abcdefghij", 6), "abc\n[… truncated …]\nhij");
  assert.equal(clipOneLine("  hello\n   world  ", 20), "hello world");
  assert.equal(clipOneLine("abcdefghij", 5), "abcd…");
});

test("summarizeInputCacheHit and summarizeTotalsCacheHit compute ratio over non-overlapping input tokens", () => {
  // 7200 / (2000 + 7200 + 800) = 72% (output tokens excluded)
  const hit = summarizeInputCacheHit({ input: 2000, cacheRead: 7200, cacheWrite: 800, output: 5000 });
  assert.deepEqual(hit, { cacheRead: 7200, totalInput: 10000, ratio: 0.72, percent: 72 });

  const cold = summarizeInputCacheHit({ input: 4000, cacheRead: 0, cacheWrite: 1000 });
  assert.deepEqual(cold, { cacheRead: 0, totalInput: 5000, ratio: 0, percent: 0 });

  assert.equal(summarizeInputCacheHit({ input: 0, cacheRead: 0, cacheWrite: 0 }), undefined);

  const planner = { model: "p/p", calls: 1, usage: { ...emptyUsage(), input: 1000, cacheRead: 0, cacheWrite: 1000 } };
  const executor = { model: "e/e", calls: 3, usage: { ...emptyUsage(), input: 1000, cacheRead: 7200, cacheWrite: 0, output: 900 } };
  const combined = summarizeTotalsCacheHit({ planner, executor });
  // Combined: 7200 / (1000 + 1000 + 7200 + 1000) = 7200 / 10200 = 70.588% -> 71%
  assert.deepEqual(combined, {
    cacheRead: 7200,
    totalInput: 10200,
    ratio: 7200 / 10200,
    percent: 71,
  });
  assert.equal(summarizeTotalsCacheHit(undefined), undefined);
});

test("deadline settings default to unlimited and accept 0 or 1-3600", () => {
  assert.equal(defaults.deadlineSeconds, 0);
  assert.equal(UNLIMITED_DEADLINE, 0);
  validateSettings({ maxRepairRounds: 1, deadlineSeconds: 0 });
  validateSettings({ maxRepairRounds: 1, deadlineSeconds: 1 });
  validateSettings({ maxRepairRounds: 1, deadlineSeconds: 3600 });
  for (const invalid of [-1, 3601, 1.5, Number.NaN]) {
    assert.throws(() => validateSettings({ maxRepairRounds: 1, deadlineSeconds: invalid }), /deadlineSeconds/);
  }
  assert.deepEqual(parseConfigArgs(["timeout", "0"]), { deadlineSeconds: 0 });
  assert.deepEqual(parseConfigArgs(["timeout", "300"]), { deadlineSeconds: 300 });
  assert.deepEqual(parseConfigArgs(["repair", "2", "timeout", "0"]), { maxRepairRounds: 2, deadlineSeconds: 0 });
});

test("parseInteractiveNumber keeps current settings for blank input", () => {
  assert.equal(parseInteractiveNumber(""), undefined);
  assert.equal(parseInteractiveNumber("   "), undefined);
  assert.equal(parseInteractiveNumber("300"), 300);
  assert.equal(parseInteractiveNumber(" 0 "), 0);
  assert.equal(parseInteractiveNumber("1.5"), undefined);
  assert.equal(parseInteractiveNumber("abc"), undefined);
  // The old implementation coerced blank input to 0, which silently disabled the deadline.
  assert.notEqual(Number(" ".trim()), parseInteractiveNumber(" "));
});

test("deadlineSignal starts a timer only for positive seconds and taskSignal still honors interrupts", async () => {
  assert.equal(deadlineSignal(0), undefined);
  assert.equal(deadlineSignal(-5), undefined);
  assert.equal(deadlineSignal(Number.NaN), undefined);
  assert.equal(deadlineSignal(Number.POSITIVE_INFINITY), undefined);

  const timer = deadlineSignal(0.03);
  assert.ok(timer);
  assert.equal(timer.aborted, false);
  // AbortSignal.timeout uses an unreferenced timer, so keep this test alive until it fires.
  await new Promise((resolve, reject) => {
    const guard = setTimeout(() => reject(Error("deadline did not fire")), 2000);
    timer.addEventListener("abort", () => { clearTimeout(guard); resolve(); }, { once: true });
  });
  assert.equal(timer.reason?.name, "TimeoutError");

  const interrupt = new AbortController();
  const unlimited = taskSignal(interrupt.signal, 0);
  assert.equal(unlimited.aborted, false);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(unlimited.aborted, false, "deadline 0 must not abort the task");
  interrupt.abort(new Error("manual cancel"));
  assert.equal(unlimited.aborted, true);
  assert.equal(unlimited.reason.message, "manual cancel");

  const host = new AbortController();
  const withHost = taskSignal(new AbortController().signal, 0, host.signal);
  host.abort(new Error("host stop"));
  assert.equal(withHost.aborted, true);
  assert.equal(withHost.reason.message, "host stop");
});

test("status and config labels report unlimited instead of 0s", async () => {
  const { t } = await import("../src/i18n.ts");
  for (const lang of ["en", "zh"]) {
    const m = t(lang);
    assert.match(m.ext.timeoutLabel(0), lang === "en" ? /unlimited/ : /不限时/);
    assert.doesNotMatch(m.ext.timeoutLabel(0), /0s/);
    assert.match(m.ext.timeoutLabel(300), /300s/);
    assert.match(m.ext.configTimeoutOption(0), lang === "en" ? /unlimited/ : /不限时/);
    assert.match(m.ext.statusShared("32k", 1, 0, lang, lang), lang === "en" ? /timeout unlimited/ : /超时 不限时/);
  }
});

test("parseTimeoutSettingMs, parseHostStreamSettings, and loadHostStreamOptions honor Pi settings and project trust", async t => {
  assert.equal(parseTimeoutSettingMs(undefined), undefined);
  assert.equal(parseTimeoutSettingMs(""), undefined);
  assert.equal(parseTimeoutSettingMs("disabled"), 0);
  assert.equal(parseTimeoutSettingMs(" DISABLED "), 0);
  assert.equal(parseTimeoutSettingMs("12000.9"), 12000);
  assert.equal(parseTimeoutSettingMs(-1), undefined);
  assert.equal(parseTimeoutSettingMs(Number.NaN), undefined);

  const fallback = parseHostStreamSettings({});
  assert.equal(fallback.transport, "auto");
  assert.equal(fallback.timeoutMs, DEFAULT_HTTP_IDLE_TIMEOUT_MS);
  assert.equal(fallback.websocketConnectTimeoutMs, undefined);
  assert.equal(fallback.maxRetryDelayMs, DEFAULT_MAX_RETRY_DELAY_MS);
  assert.equal(fallback.identity.userAgent, "detailed");
  assert.ok(fallback.identity.attribution?.name);

  const disabled = parseHostStreamSettings({
    transport: "sse",
    httpIdleTimeoutMs: "disabled",
    websocketConnectTimeoutMs: 0,
    retry: { provider: { maxRetryDelayMs: 9000 } },
  });
  assert.equal(disabled.transport, "sse");
  assert.equal(disabled.timeoutMs, DISABLED_TIMEOUT_MS);
  assert.equal(disabled.websocketConnectTimeoutMs, 0);
  assert.equal(disabled.maxRetryDelayMs, 9000);

  const invalid = parseHostStreamSettings({
    transport: "unknown",
    httpIdleTimeoutMs: -50,
    retry: { provider: { timeoutMs: "bad", maxRetryDelayMs: -1 } },
  });
  assert.equal(invalid.transport, "auto");
  assert.equal(invalid.timeoutMs, DEFAULT_HTTP_IDLE_TIMEOUT_MS);
  assert.equal(invalid.maxRetryDelayMs, DEFAULT_MAX_RETRY_DELAY_MS);

  const rootDir = mkdtempSync(join(tmpdir(), "pi-orch-transport-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const agentDir = join(rootDir, "agent");
  const cwd = join(rootDir, "repo");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(cwd, ".pi"), { recursive: true });

  writeFileSync(
    join(agentDir, "settings.json"),
    "\uFEFF" + JSON.stringify({
      transport: "websocket-cached",
      httpIdleTimeoutMs: 45_000,
      websocketConnectTimeoutMs: 5_000,
      retry: { provider: { timeoutMs: 25_000, maxRetryDelayMs: 12_000 } },
    }),
  );
  writeFileSync(
    join(cwd, ".pi", "settings.json"),
    JSON.stringify({
      transport: "sse",
      retry: { provider: { timeoutMs: 15_000 } },
    }),
  );

  const untrusted = await loadHostStreamOptions({ cwd, agentDir, projectTrusted: false });
  assert.equal(untrusted.transport, "websocket-cached");
  assert.equal(untrusted.timeoutMs, 25_000);
  assert.equal(untrusted.websocketConnectTimeoutMs, 5_000);
  assert.equal(untrusted.maxRetryDelayMs, 12_000);

  const trusted = await loadHostStreamOptions({ cwd, agentDir, projectTrusted: true });
  assert.equal(trusted.transport, "sse");
  assert.equal(trusted.timeoutMs, 15_000);
  assert.equal(trusted.websocketConnectTimeoutMs, 5_000);
  assert.equal(trusted.maxRetryDelayMs, 12_000);

  writeFileSync(join(agentDir, "settings.json"), "{not-valid-json");
  const broken = await loadHostStreamOptions({ cwd, agentDir, projectTrusted: false });
  assert.equal(broken.transport, "auto");
  assert.equal(broken.timeoutMs, DEFAULT_HTTP_IDLE_TIMEOUT_MS);
});

test("role sessions are scoped to a host and physical model, bounded, and cleaned up independently", () => {
  const a = {provider: "p", id: "model"};
  const b = {...a, id: "next"};
  const longHostId = "session-" + "x".repeat(120);
  const plannerLong = formatRoleSessionId(longHostId, "planner", a);
  const executorLong = formatRoleSessionId(longHostId, "executor", a);
  assert.ok(plannerLong.length <= MAX_SESSION_ID_LENGTH);
  assert.ok(executorLong.length <= MAX_SESSION_ID_LENGTH);
  assert.notEqual(plannerLong, executorLong);
  assert.equal(plannerLong, formatRoleSessionId(` ${longHostId} `, "planner", {...a}));
  assert.notEqual(plannerLong, formatRoleSessionId(longHostId, "planner", b));
  assert.notEqual(plannerLong, formatRoleSessionId(longHostId, "planner", {...a, provider: "other"}));

  const cleaned = [];
  const cleanupFn = id => {
    cleaned.push(id);
    if (id.includes(":p:")) throw new Error("ignore cleanup failure");
  };

  const pool = new RoleSessionPool();
  const p1 = pool.sessionIdFor("planner", a, "sess-1", cleanupFn);
  const e1 = pool.sessionIdFor("executor", a, "sess-1", cleanupFn);
  assert.deepEqual(p1, { sessionId: formatRoleSessionId("sess-1", "planner", a), ephemeral: false });
  assert.deepEqual(pool.sessionIdFor("planner", {...a}, "sess-1", cleanupFn), p1);
  assert.deepEqual(e1, { sessionId: formatRoleSessionId("sess-1", "executor", a), ephemeral: false });
  assert.deepEqual(new Set(pool.activeSessionIds()), new Set([p1.sessionId, e1.sessionId]));
  assert.deepEqual(cleaned, []);

  // A model change releases only the switched role, even when cleanup throws.
  const p2 = pool.sessionIdFor("planner", b, "sess-1", cleanupFn);
  assert.notEqual(p2.sessionId, p1.sessionId);
  assert.deepEqual(cleaned, [p1.sessionId]);
  assert.deepEqual(pool.sessionIdFor("executor", a, "sess-1", cleanupFn), e1);
  assert.deepEqual(new Set(pool.activeSessionIds()), new Set([p2.sessionId, e1.sessionId]));

  // Switching host sessions releases both remaining pooled roles.
  const pNext = pool.sessionIdFor("planner", b, "sess-2", cleanupFn);
  assert.notEqual(pNext.sessionId, p2.sessionId);
  assert.deepEqual(new Set(cleaned), new Set([p1.sessionId, p2.sessionId, e1.sessionId]));
  assert.deepEqual(pool.activeSessionIds(), [pNext.sessionId]);

  pool.cleanup(cleanupFn);
  assert.deepEqual(pool.activeSessionIds(), []);
  assert.equal(cleaned.at(-1), pNext.sessionId);
  const eph1 = pool.sessionIdFor("planner", a, "   ", cleanupFn);
  const eph2 = pool.sessionIdFor("planner", a, undefined, cleanupFn);
  assert.equal(eph1.ephemeral, true);
  assert.equal(eph2.ephemeral, true);
  assert.ok(eph1.sessionId.length <= MAX_SESSION_ID_LENGTH);
  assert.notEqual(eph1.sessionId, eph2.sessionId);
  assert.deepEqual(pool.activeSessionIds(), []);
});

test("provider messages are single-line, bounded, localized, and scrub common credentials in old and new records", () => {
  const raw = "\x1b[31m401\x1b[0m\nBearer HIDDEN1 https://user:HIDDEN2@example.org?key=HIDDEN3&x=4 " +
    '{"api_key":"HIDDEN4"} x-api-key: HIDDEN5 sk-HIDDEN6ABCDEFGH';
  const clean = diagnosticText(raw, 500);
  assert.match(clean, /401 Bearer \[redacted\]/);
  assert.match(clean, /example\.org\?key=\[redacted\]&x=4/);
  assert.doesNotMatch(clean, /HIDDEN|\n|\x1b/);
  assert.ok(diagnosticText(raw, 50).length <= 50);
  const stored = summarizeDiagnostics([{ type: "provider_error", error: { message: raw, code: "API_KEY=HIDDEN" } }]);
  assert.doesNotMatch(JSON.stringify(stored), /HIDDEN/);
  const older = summarizeCallDiagnostics([{ diagnostics: [{ type: "provider_error", message: raw }] }]);
  assert.doesNotMatch(older.latestMessage, /HIDDEN/);
  assert.match(modelFailure("m", "execute", "error", raw, 401, t("zh")).message, /执行 · m · 401.*\/login/);
  assert.match(modelFailure("m", "review", "error", "rate limit", 429, t("en")).message, /Review · m · HTTP 429.*Try again/);
  assert.match(modelFailure("m", "review", "error", "insufficient_quota", 429, t("zh")).message, /可用额度/);
  assert.match(modelFailure("m", "plan", "error", "", 403, t("en")).message, /HTTP 403.*access/);
});

test("diagnostics and old tool labels mask quoted, incomplete, header, query and CLI credentials before truncation", () => {
  const raw = JSON.stringify({ client_secret: "a HIDDEN1", password: 'quote", HIDDEN2', apiKey: "demo, HIDDEN3", refreshToken: "HIDDEN4" })
    + " https://example.invalid?token=HIDDEN5&limit=1 Authorization: Token HIDDEN6 --api-key 'abc HIDDEN7' "
    + 'access_token="before HIDDEN8' + "z".repeat(9000);
  const masked = diagnosticText(raw, 500);
  assert.doesNotMatch(masked, /HIDDEN|quote|zzz/);
  assert.equal(masked.match(/\[redacted\]/g).length, 8);
  assert.match(masked, /&limit=1/);
  assert.equal(diagnosticText(masked, 500), masked);
  assert.equal(diagnosticText("missing key in config, token counts unavailable", 100), "missing key in config, token counts unavailable");
  const command = "check --api-key HIDDEN9 --mode test";
  assert.equal(describeToolCall("bash", { command }).target, "check --api-key [redacted] --mode test");
  assert.doesNotMatch(describeToolCall("fetch", { url: "https://example.org?token=HIDDEN" }).target, /HIDDEN/);
  const theme = { fg: (_, text) => text, bold: text => text };
  const legacy = { status: "answered", operations: [{ id: "E1", tool: "bash", target: command }] };
  const text = workflowView(legacy, { expanded: true }, theme, { state: {}, keyHint: () => "" }).render(90).join("\n");
  assert.doesNotMatch(text, /HIDDEN/);
  assert.match(text, /check --api-key \[redacted\]/);
  assert.equal(legacy.operations[0].target, command);
});

test("malformed provider diagnostics leave usable diagnostic messages intact", () => {
  assert.equal(summarizeDiagnostics([null, false]), undefined);
  assert.equal(summarizeDiagnostics("old"), undefined);
  assert.deepEqual(summarizeDiagnostics([null, { type: "error", error: { message: 42 } }]), [{ type: "error" }]);
  assert.deepEqual(summarizeCallDiagnostics([null, { diagnostics: "old" }, { diagnostics: [null], firstEventMs: 3000 },
    { diagnostics: [null, { message: "retry", fallbackTransport: true }], firstEventMs: 50 }]),
  { count: 1, fallbacks: 0, latestMessage: "retry", slowestFirstEventMs: 50 });
});

test("summarizeDiagnostics and summarizeCallDiagnostics compact transport diagnostics without stacks", () => {
  assert.equal(summarizeDiagnostics(undefined), undefined);
  assert.equal(summarizeDiagnostics([]), undefined);

  const many = Array.from({ length: 6 }, (_, i) => ({
    type: i === 0 ? "provider_transport_failure" : `diag_${i}`,
    timestamp: i,
    error: { message: `err-${i}: ` + "z".repeat(220), stack: "SECRET_STACK", code: i === 0 ? "ECONNRESET" : undefined },
    details: i === 0 ? { configuredTransport: "auto", fallbackTransport: "sse", phase: "before_message_stream_start" } : undefined,
  }));
  const compact = summarizeDiagnostics(many);
  assert.equal(compact.length, 4);
  assert.equal("stack" in compact[0], false);
  assert.equal(compact[0].type, "provider_transport_failure");
  assert.equal(compact[0].code, "ECONNRESET");
  assert.equal(compact[0].fallbackTransport, "sse");
  assert.ok(compact[0].message.length <= 160);

  assert.equal(summarizeCallDiagnostics([]), undefined);
  assert.equal(summarizeCallDiagnostics([{ stage: "plan", callIndex: 1, role: "planner", model: "m", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, durationMs: 100, stopReason: "stop" }]), undefined);

  const summary = summarizeCallDiagnostics([
    {
      stage: "plan", callIndex: 1, role: "planner", model: "p/p",
      input: 10, output: 10, cacheRead: 0, cacheWrite: 0,
      firstEventMs: 63171, durationMs: 67884, stopReason: "toolUse",
      diagnostics: [compact[0]],
    },
    {
      stage: "review", callIndex: 1, role: "planner", model: "p/p",
      input: 10, output: 10, cacheRead: 10, cacheWrite: 0,
      firstEventMs: 1500, durationMs: 2500, stopReason: "toolUse",
    },
  ]);
  assert.deepEqual(summary, {
    count: 1,
    fallbacks: 1,
    fallbackTransport: "sse",
    latestMessage: compact[0].message,
    slowestFirstEventMs: 63171,
  });
});

test("validated reply previews keep short replies and cap long replies at the tail", () => {
  assert.equal(capStreamPreview("Complete reply."), "Complete reply.");
  const longText = "OLD_HEAD\n" + "line-body\n".repeat(500) + "LATEST_TAIL";
  assert.ok(longText.length > MAX_STREAM_PREVIEW_CHARS);
  const capped = capStreamPreview(longText);
  assert.ok(capped.length <= MAX_STREAM_PREVIEW_CHARS + "…\n".length);
  assert.ok(capped.startsWith("…\n"));
  assert.ok(capped.endsWith("LATEST_TAIL"));
  assert.doesNotMatch(capped, /OLD_HEAD/);
});

test("PlannerThread matches continuity signatures and auto-invalidates on session, model, tool, or history divergence", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orch-planner-sig-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "a.txt"), "AAA");

  const model = { id: "p", api: "fixture", provider: "fixture", input: ["text"], contextWindow: 32000, maxTokens: 4000 };
  const tools = [{ name: "read", description: "read", parameters: { type: "object" } }];
  const baseSig = {
    hostSessionId: "host-1",
    cwd,
    plannerModel: "fixture/p",
    thinkingLevel: "off",
    systemHash: hashText("SYS"),
    toolsKey: hashTools(tools),
  };
  const u1 = { role: "user", content: "Read a.txt", timestamp: 1 };
  const assistantTurn1 = {
    role: "assistant", api: model.api, provider: model.provider, model: model.id,
    content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.txt" } }],
    stopReason: "toolUse", usage: emptyUsage(), timestamp: 2,
  };
  const readEnv = (id, text) => ({
    role: "toolResult", toolCallId: "c1", toolName: "read",
    content: [{ type: "text", text: JSON.stringify({ evidenceId: id, isError: false, output: text }) }],
    isError: false, timestamp: 3,
  });

  const thread = new PlannerThread();
  const prep1 = await thread.prepareTurn({ signature: baseSig, publicHistory: [u1], cwd });
  assert.equal(prep1.continued, false);
  assert.equal(prep1.startEvidenceId, 1);

  prepareRoleRequest(model, "SYS", tools, [u1], "HANDOFF", [], prep1.contextState);
  appendStageExchange(prep1.contextState, [assistantTurn1, readEnv("E1", "AAA")]);
  const doneAssistant = {
    role: "assistant", api: model.api, provider: model.provider, model: model.id,
    content: [{ type: "toolCall", id: "c2", name: "answer_directly", arguments: { answer: "  Answer 1  ", evidence: ["E1"] } }],
    stopReason: "toolUse", usage: emptyUsage(), timestamp: 4,
  };
  const fpA = await readFileVersion(join(cwd, "a.txt"));
  thread.commitTurn({
    signature: baseSig,
    publicHistory: [u1],
    finalText: "  Answer 1  ",
    contextState: prep1.contextState,
    nextEvidenceId: 2,
    response: doneAssistant,
    completionCall: doneAssistant.content[0],
    completionResult: JSON.stringify({ status: "delivered" }),
    planReads: [{ targetPath: "a.txt", evidenceId: "E1", version: fpA }],
    cwd,
  });
  assert.equal(thread.isActive, true);

  // Hash parity on whitespace-trimmed assistant messages
  const pubAssistant = {
    role: "assistant", api: model.api, provider: model.provider, model: model.id,
    content: [{ type: "text", text: "Answer 1" }], stopReason: "stop", usage: emptyUsage(), timestamp: 5,
  };
  assert.equal(hashPublicMessage(pubAssistant), hashPublicAssistantText("  Answer 1  "));

  // Every mismatch dimension invalidates continuity cleanly
  const u2 = { role: "user", content: "Follow up", timestamp: 6 };
  const mismatchVariants = [
    { name: "hostSessionId", sig: { ...baseSig, hostSessionId: "host-2" }, hist: [u1, pubAssistant, u2] },
    { name: "plannerModel", sig: { ...baseSig, plannerModel: "fixture/p2" }, hist: [u1, pubAssistant, u2] },
    { name: "thinkingLevel", sig: { ...baseSig, thinkingLevel: "high" }, hist: [u1, pubAssistant, u2] },
    { name: "systemHash", sig: { ...baseSig, systemHash: hashText("SYS2") }, hist: [u1, pubAssistant, u2] },
    { name: "toolsKey", sig: { ...baseSig, toolsKey: hashText("OTHER_TOOLS") }, hist: [u1, pubAssistant, u2] },
    { name: "publicHistory (/tree)", sig: baseSig, hist: [u1, { ...pubAssistant, content: [{ type: "text", text: "Branched reply" }] }, u2] },
    { name: "publicHistory (/compact / length)", sig: baseSig, hist: [u2] },
  ];
  for (const variant of mismatchVariants) {
    // Re-seed using prepCheck -> commit wasn't needed when testing fresh invalidation, so seed via fresh thread
    const t2 = new PlannerThread();
    const p1 = await t2.prepareTurn({ signature: baseSig, publicHistory: [u1], cwd });
    prepareRoleRequest(model, "SYS", tools, [u1], "HANDOFF", [], p1.contextState);
    appendStageExchange(p1.contextState, [assistantTurn1, readEnv("E1", "AAA")]);
    t2.commitTurn({
      signature: baseSig, publicHistory: [u1], finalText: "Answer 1", contextState: p1.contextState,
      nextEvidenceId: 2, response: doneAssistant, completionCall: doneAssistant.content[0],
      completionResult: "{}", planReads: [], cwd,
    });
    const res = await t2.prepareTurn({ signature: variant.sig, publicHistory: variant.hist, cwd });
    assert.equal(res.continued, false, `expected invalidation on ${variant.name}`);
    assert.equal(res.startEvidenceId, 1);
    assert.equal(t2.isActive, false);
  }

  // Matching continuation succeeds and retains E1
  const prep2 = await thread.prepareTurn({ signature: baseSig, publicHistory: [u1, pubAssistant, u2], cwd });
  assert.equal(prep2.continued, true);
  assert.equal(prep2.startEvidenceId, 2);
  assert.equal(prep2.staleNotice, undefined);
  assert.equal(prep2.priorValidReadIds.has("E1"), true);
});

test("PlannerThread detects equal-length file mutations, evicts stale IDs, and caps tracked files at LRU 64", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orch-planner-stale-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "a.txt"), "AAA");
  for (let i = 0; i < MAX_TRACKED_FILES + 5; i++) {
    writeFileSync(join(cwd, `f-${i}.txt`), `v-${i}`);
  }

  const model = { id: "p", api: "fixture", provider: "fixture", input: ["text"], contextWindow: 32000, maxTokens: 4000 };
  const sig = {
    hostSessionId: "s1", cwd, plannerModel: "fixture/p", thinkingLevel: "off",
    systemHash: hashText("SYS"), toolsKey: hashTools([]),
  };
  const thread = new PlannerThread();
  const u1 = { role: "user", content: "Turn 1", timestamp: 1 };
  const p1 = await thread.prepareTurn({ signature: sig, publicHistory: [u1], cwd });
  prepareRoleRequest(model, "SYS", [], [u1], "H", [], p1.contextState);

  const reads = [];
  const exchanges = [];
  let evNum = 1;
  const addRead = async (path, toolName = "read") => {
    const id = `E${evNum++}`;
    const call = { type: "toolCall", id: `c-${id}`, name: toolName, arguments: path ? { path } : {} };
    const assistant = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content: [call], stopReason: "toolUse", usage: emptyUsage(), timestamp: 2,
    };
    const tr = {
      role: "toolResult", toolCallId: call.id, toolName,
      content: [{ type: "text", text: JSON.stringify({ evidenceId: id, isError: false, output: "ok" }) }],
      isError: false, timestamp: 3,
    };
    appendStageExchange(p1.contextState, [assistant, tr]);
    exchanges.push(id);
    if (toolName === "read") reads.push({ targetPath: path, evidenceId: id, version: await readFileVersion(join(cwd, path)) });
    return id;
  };

  // Seed f-0..f-68 (> 64 files), then read a.txt and grep so f-0..f-5 get LRU-evicted while f-68 and a.txt remain tracked
  const firstFileId = await addRead("f-0.txt");
  let recentFileId = "";
  for (let i = 1; i < MAX_TRACKED_FILES + 5; i++) {
    recentFileId = await addRead(`f-${i}.txt`);
  }
  const aId = await addRead("a.txt");
  const grepId = await addRead(undefined, "grep");

  const doneCall = { type: "toolCall", id: "done1", name: "answer_directly", arguments: { answer: "OK1" } };
  const doneResp = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [doneCall], stopReason: "toolUse", usage: emptyUsage(), timestamp: 4 };
  thread.commitTurn({
    signature: sig, publicHistory: [u1], finalText: "OK1", contextState: p1.contextState,
    nextEvidenceId: evNum, response: doneResp, completionCall: doneCall, completionResult: "{}",
    planReads: reads, cwd,
  });

  // f-0.txt was evicted by LRU (64 cap) even before a.txt changed!
  const a1 = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [{ type: "text", text: "OK1" }], stopReason: "stop", usage: emptyUsage(), timestamp: 5 };
  const u2 = { role: "user", content: "Turn 2", timestamp: 6 };
  // Overwrite a.txt with same byte length ("AAA" -> "BBB")
  writeFileSync(join(cwd, "a.txt"), "BBB");

  const p2 = await thread.prepareTurn({ signature: sig, publicHistory: [u1, a1, u2], cwd });
  assert.equal(p2.continued, true);
  assert.match(p2.staleNotice ?? "", /Workspace update:.*a\.txt/);
  assert.equal(p2.priorValidReadIds.has(aId), false, "modified file evidence must be evicted");
  assert.equal(p2.priorValidReadIds.has(grepId), false, "general read evidence must be cleared on workspace file change");
  assert.equal(p2.priorValidReadIds.has(firstFileId), false, "oldest file above LRU 64 must be evicted");
  assert.equal(p2.priorValidReadIds.has(recentFileId), true, "recent unmodified file remains valid");
});

test("EvidenceLedger(startId) and StageContextState preserve multi-turn prefix and clean overflow roll-over", () => {
  const ledger = new EvidenceLedger(5);
  assert.equal(ledger.nextEvidenceId, 5);
  const isRead = name => name === "read";
  const prior = new Set(["E2"]);
  assert.doesNotThrow(() => validateDirectAnswerEvidence([], [], isRead, prior));
  assert.doesNotThrow(() => validateDirectAnswerEvidence([], ["E2"], isRead, prior));
  assert.throws(() => validateDirectAnswerEvidence([], ["E99"], isRead, prior), /Cite successful read-only/);

  // Multi-turn pinned anchor & overflow rollover without duplicating current user message
  const model = { id: "p", api: "fixture", provider: "fixture", input: ["text"], contextWindow: 1200, maxTokens: 200 };
  const state = createStageContextState();
  const u1 = { role: "user", content: "Turn 1 user prompt", timestamp: 1 };
  const r1 = prepareRoleRequest(model, "SYS", [], [u1], "H", [], state, 1200);
  const t1Prefix = structuredClone(r1.context.messages);

  const a1 = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "x" } }], stopReason: "toolUse", usage: emptyUsage(), timestamp: 2 };
  const tr1 = { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: JSON.stringify({ evidenceId: "E1", isError: false, output: "X".repeat(200) }) }], isError: false, timestamp: 3 };
  appendStageExchange(state, [a1, tr1]);

  const a1Done = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [{ type: "text", text: "Turn 1 answer" }], stopReason: "stop", usage: emptyUsage(), timestamp: 4 };
  const u2 = { role: "user", content: "Turn 2 unique user message", timestamp: 5 };
  appendStageUserTurn(state, u2, "Freshness notice: verify note.txt");

  const r2 = prepareRoleRequest(model, "SYS", [], [u1, a1Done, u2], "H", [], state, 1200);
  // Anchor remains u1 and Turn 1 prefix is byte-for-byte identical
  assert.deepEqual(r2.context.messages.slice(0, t1Prefix.length), t1Prefix);

  // Add a huge Turn 2 exchange to force multi-turn rollover via packFreshPrefix
  const a2 = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [{ type: "toolCall", id: "c2", name: "read", arguments: { path: "y" } }], stopReason: "toolUse", usage: emptyUsage(), timestamp: 6 };
  const tr2 = { role: "toolResult", toolCallId: "c2", toolName: "read", content: [{ type: "text", text: JSON.stringify({ evidenceId: "E2", isError: false, output: "Y".repeat(3600) }) }], isError: false, timestamp: 7 };
  appendStageExchange(state, [a2, tr2]);

  const r3 = prepareRoleRequest(model, "SYS", [], [u1, a1Done, u2], "H", [], state, 1200);
  const serialized = r3.context.messages.filter(m => m.role === "user").map(m => m.content);
  assert.equal(serialized.filter(c => c === "Turn 2 unique user message").length, 1, "current turn user message must appear exactly once after rollover");
  assert.match(JSON.stringify(r3.context.messages), /Freshness notice: verify note.txt/);
  assert.equal(r3.intactEvidenceIds.has("E1"), false);
  assert.equal(r3.intactEvidenceIds.has("E2"), true);
});

test("submit_plan enforces the advertised 24-item limit on both lists", async () => {
  const { validateToolArguments } = await import("@earendil-works/pi-ai");
  const { planTool } = await import("../src/contracts.ts");
  for (const field of ["steps", "criteria"]) {
    const args = { kind: "work", steps: ["Do work"], criteria: ["Verified"], [field]: Array(24).fill("Item") };
    const call = { type: "toolCall", id: "plan", name: planTool.name, arguments: args };
    assert.doesNotThrow(() => validateToolArguments(planTool, call));
    args[field].push("Extra");
    assert.throws(() => validateToolArguments(planTool, call), /24/);
  }
});

test("collapsed workflow fits narrow terminals and keeps the current slow tool visible", async () => {
  const { visibleWidth } = await import("@earendil-works/pi-tui");
  const { workingMessage } = await import("../src/workflow.ts");
  const steps = Array.from({ length: 24 }, (_, i) => "检查步骤 " + (i + 1) + " 以及调用方");
  const activity = {
    status: "running", stage: "execute", operations: [], repairRound: 3, totals: totals(),
    timeline: Array.from({ length: 8 }, () => ({ stage: "execute", title: "指派任务", model: "fixture/e", messages: steps })),
    startedAt: 0, operation: "bash npm test", operationStartedAt: Date.now() - 5600,
  };
  const theme = { fg: (_color, s) => s, bold: s => s };
  const ctx = { isError: false, keyHint: () => "Ctrl+O" };
  for (const width of [12, 40, 80]) {
    const lines = workflowView(activity, { expanded: false }, theme, ctx).render(width);
    assert.ok(lines.every(l => visibleWidth(l) <= width), lines.join("\n"));
    assert.ok(lines.length < 35);
    assert.match(lines.join("\n"), /5\.\ds/);
  }
  const expanded = workflowView(activity, { expanded: true }, theme, ctx).render(80).join("\n");
  assert.match(expanded, /检查步骤 24/);
  assert.match(workingMessage(activity, t("zh")), /执行者正在工作 · bash npm test · 5\.\ds/);
  const error = workflowView({}, { expanded: true }, theme, { ...ctx, isError: true }, "Missing executor model").render(80);
  assert.deepEqual(error, ["Missing executor model"]);
});

test("provider backoff respects Retry-After, retry settings and permanent quota errors", async () => {
  const { retryDelayFromHeaders } = await import("../src/retry.ts");
  assert.equal(retryDelayFromHeaders({ "Retry-After": "3" }), 3000);
  assert.equal(retryDelayFromHeaders({ "Retry-After": "3", "retry-after-ms": "25" }), 25);
  assert.equal(retryDelayFromHeaders({ "Retry-After": "not a date" }), undefined);
  assert.equal(parseHostStreamSettings({ retry: { provider: { maxRetries: 0 } } }).maxRetries, 0);
  assert.equal(parseHostStreamSettings({ retry: { enabled: false, provider: { maxRetries: 4 } } }).maxRetries, 0);
  assert.equal(isTransientStreamError("429 insufficient_quota"), false);
  assert.equal(isTransientStreamError("Rate limit of 400 requests per minute", 429), true);
});

test("workspace checks see empty directories, permission changes and retargeted symlinks", async t => {
  const { chmod, symlink, unlink } = await import("node:fs/promises");
  const dir = mkdtempSync(join(tmpdir(), "pi-orch-workspace-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const before = await workspaceFingerprint(dir);
  mkdirSync(join(dir, "created"));
  assert.notEqual(await workspaceFingerprint(dir), before);
  if (process.platform === "win32") return;
  const file = join(dir, "file");
  writeFileSync(file, "same bytes", { mode: 0o600 });
  const oldMode = await workspaceFingerprint(dir);
  await chmod(file, 0o700);
  assert.notEqual(await workspaceFingerprint(dir), oldMode);
  const link = join(dir, "link");
  await symlink("missing-A", link);
  const oldLink = await workspaceFingerprint(dir);
  await unlink(link);
  await symlink("missing-B", link);
  assert.notEqual(await workspaceFingerprint(dir), oldLink);
});

test("clipping and progress previews preserve complete Unicode characters at both edges", () => {
  assert.equal(clip("a🐱hello🐱b", 4), "a\n[… truncated …]\nb");
  assert.equal(clipOneLine("a🐱hello", 3), "a…");
  assert.equal(capStreamPreview("🐱" + "x".repeat(MAX_STREAM_PREVIEW_CHARS - 1)).isWellFormed(), true);
});

test("performance summaries aggregate repair rounds, failures and provider retries without double counting waits", async () => {
  const { summarizePerformance } = await import("../src/workflow-state.ts");
  const { performanceLines, workingMessage } = await import("../src/workflow.ts");
  const details = {
    startedAt: 100, durationMs: 10000,
    timeline: [
      { stage: "plan", startedAt: 100 }, { stage: "execute", startedAt: 1100 },
      { stage: "review", startedAt: 4100 }, { stage: "execute", startedAt: 6100 },
      { stage: "review", startedAt: 9100 },
    ],
    operations: [{ error: true }, { error: false }, { error: true, state: "interrupted" }],
    callMetrics: [
      { firstEventMs: 10, durationMs: 16 }, { stopReason: "error" }, { firstEventMs: 1500, retryAttempt: 1 },
    ],
  };
  assert.deepEqual(summarizePerformance(details), {
    stages: { plan: 1000, execute: 6000, review: 3000 }, retries: 1, failures: 1, slowestFirstEventMs: 1500,
  });
  const en = performanceLines(details, t("en")).join("\n");
  assert.match(en, /Plan 1.0s · Execute 6.0s · Review 3.0s/);
  assert.match(en, /1 failed tool call · 1 model retry · Slowest first event 1.5s/);
  assert.match(performanceLines(details, t("zh")).join("\n"), /执行 6.0s.*验收 3.0s/);
  assert.doesNotMatch(en, /Context trimmed/);
  assert.match(performanceLines({ ...details, contextReduced: true }, t("en")).join("\n"), /Context trimmed/);
  assert.deepEqual(performanceLines({ timeline: [{ stage: "plan" }] }), []);
  const batch = { stage: "execute", operation: "read index.ts", batchProgress: { completed: 3, total: 12 } };
  assert.match(workingMessage(batch, t("zh")), /已完成 3\/12/);
  assert.match(workingMessage(batch, t("en")), /3\/12 completed/);
});

for (const git of [false, true]) {
  test(`workspace digest cache validates unchanged files and catches same-size rewrites (${git ? "git" : "directory"})`, async t => {
    const dir = mkdtempSync(join(tmpdir(), "pi-orch-digest-cache-"));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    if (git && spawnSync("git", ["init", "-q"], {cwd: dir}).status !== 0) return t.skip("requires Git");
    const file = join(dir, "note.txt");
    writeFileSync(file, "first", {mode: 0o600});
    const initial = statSync(file, {bigint: true});
    const cache = new Map();
    const fingerprint = () => workspaceFingerprint(dir, undefined, cache);
    t.mock.timers.enable({ apis: ["Date"], now: Number(initial.ctimeNs / 1_000_000n) });
    const first = await fingerprint();
    assert.ok(first);
    assert.equal(cache.size, 0, "a freshly changed file cannot populate the cache yet");
    t.mock.timers.tick(1000);
    assert.equal(await fingerprint(), first);
    const cached = cache.get(file);
    if (initial.ctimeNs % 1_000_000n !== 0n) {
      assert.ok(cached);
      assert.ok(!JSON.stringify(cached).includes("first"));
    } else assert.equal(cache.size, 0);
    assert.equal(await fingerprint(), first);
    assert.equal(cache.get(file), cached);
    writeFileSync(file, "other");
    utimesSync(file, initial.atime, initial.mtime);
    const changed = await fingerprint();
    assert.notEqual(changed, first);
    assert.equal(changed, await workspaceFingerprint(dir));
    if (process.platform !== "win32") {
      const { chmod, symlink, unlink } = await import("node:fs/promises");
      await chmod(file, 0o700);
      const mode = await fingerprint();
      assert.notEqual(mode, changed);
      assert.equal(mode, await workspaceFingerprint(dir));
      writeFileSync(join(dir, "second.txt"), "other");
      const link = join(dir, "alias");
      await symlink("note.txt", link);
      const before = await fingerprint();
      await unlink(link);
      await symlink("second.txt", link);
      assert.notEqual(await fingerprint(), before);
      assert.equal(cache.has(link), false);
    }
    rmSync(file);
    assert.equal(await fingerprint(), await workspaceFingerprint(dir));
  });
}

test("acceptance requires unambiguous checks, with at least one cited post-change verification", () => {
  const plan = { kind: "work", criteria: ["Confirmed", "Confirmed"], steps: ["Update"] };
  const evidence = [
    { id: "E1", tool: "write", args: "{}", result: "done", revision: 1, error: false, mutated: true },
    { id: "E2", tool: "read", args: "{}", result: "checked", revision: 1, error: false, mutated: false },
  ];
  const check = (criterion, ...evidence) => ({ criterion, evidence });
  const accept = (...checks) => checkReview({ verdict: "accept", message: "Done", checks }, plan, evidence, 1);
  assert.throws(() => accept(check("Confirmed", "E2")), /one check|distinct/i);
  assert.throws(() => accept(check("C1", "E2"), check("C2", "E2"), check("C1", "E99")), /one check|extra/i);
  assert.throws(() => accept(check("C1", "E1"), check("C2", "E1")), /cite.*E2/i);
  assert.doesNotThrow(() => accept(check("C2", "E1"), check("C1", "E2")));
});

test("small reviewers see a labeled excerpt of top evidence even when the complete output cannot fit", () => {
  const model = { id: "p", provider: "fixture", input: ["text"], contextWindow: 2048, maxTokens: 256 };
  const history = [{ role: "user", content: "Verify the change.", timestamp: 0 }];
  const observations = Array.from({ length: 200 }, (_, i) =>
    `[E${i + 1}] read sample.txt (rev 2, ok)\nSTART${i + 1} ` + "测试".repeat(1900) + ` END${i + 1}`);
  const ids = observations.map((_, i) => `E${i + 1} (read sample.txt)`);
  const req = prepareRoleRequest(model, "SYS", [], history, "Verify", observations, createStageContextState(), 2048, ids);
  const packet = req.context.messages.at(-1).content;
  assert.match(packet, /\[E200\] read sample\.txt \(rev 2, ok\)\nSTART200 .*abbreviated.* END200/s);
  assert.match(packet, /Current-revision valid evidence: .*E200/);
  assert.ok(req.estimatedInput + req.maxTokens <= 2048 * 0.95);
  assert.deepEqual([...req.intactEvidenceIds], []);
});

test("branch stats count each completed user request once, retain usage subsets, and mark missing prices", async () => {
  const { branchStatsText, lastResult, summarizeBranch } = await import("../src/session-stats.ts");
  const { getOrchestratorCompletions } = await import("../src/commands.ts");
  const user = id => ({ type: "message", id, message: { role: "user", content: "PRIVATE_TASK" } });
  const receipt = (id, status, price) => {
    const roles = totals();
    roles.planner.usage = {
      ...emptyUsage(), input: 10, output: 5, imageOutput: 2, reasoning: 1, cacheRead: 85, totalTokens: 100,
      cost: { ...emptyUsage().cost, total: price },
    };
    roles.executor.calls = 0;
    return { type: "message", message: { role: "toolResult", toolCallId: id, toolName: "orchestrate_run",
      content: [{ type: "text", text: "PRIVATE_REPORT" }],
      details: { status, durationMs: 1000, repairRounds: status === "accepted" ? 1 : 0, totals: roles,
        operations: [{ tool: "read", target: "PRIVATE_PATH", error: status === "partial" }], callMetrics: [{}, { retryAttempt: 1 }] } } };
  };
  const entries = [
    user("u1"), receipt("a", "accepted", 0.1), receipt("replay", "accepted", 0.1),
    user("u2"), receipt("b", "partial", 0), user("u3"), receipt("c", "steered", 0.1),
    user("u4"), receipt("d", "answered", 0.1), user("u5"), receipt("e", "running", 2),
    user("u6"), { type: "message", message: { role: "toolResult", toolName: "orchestrate_run", isError: true, details: {} } },
    { type: "custom", customType: "ignored" },
  ];
  const stats = summarizeBranch(entries);
  assert.equal(lastResult(entries).status, "answered");
  assert.equal(stats.tasks, 4);
  assert.equal(stats.tools, 4);
  assert.equal(stats.failures, 1);
  assert.equal(stats.repairs, 1);
  assert.equal(stats.retries, 4);
  assert.equal(stats.durationMs, 4000);
  assert.equal(stats.usage.totalTokens, 400);
  assert.equal(stats.usage.imageOutput, 8);
  assert.equal(stats.usage.reasoning, 4);
  assert.equal(stats.usage.cacheRead, 340);
  assert.equal(stats.planner.unknownCost, true);
  const en = branchStatsText(entries, t("en"));
  assert.match(en, /Direct replies 1 · Accepted 1 · Not accepted 1 · Steered 1/);
  assert.match(en, /Total · 4 calls · 400 tok/);
  assert.match(en, /1 failed tool call/);
  assert.match(en, /\$0.300 known \(some costs missing\)/);
  assert.doesNotMatch(en, /PRIVATE|NaN/);
  assert.match(branchStatsText(entries, t("zh")), /当前分支 · 4 次任务/);
  assert.equal(getOrchestratorCompletions("stats", [])[0].value, "stats");
  assert.deepEqual(getOrchestratorCompletions("stats ", ["fixture/p"]).map(s => s.value), ["stats pairs"]);
  assert.equal(getOrchestratorCompletions("stats pairs ", ["fixture/p"]), null);
});

test("unusable saved records cannot break the timeline, replace the last result or contaminate branch totals", async () => {
  const { branchStatsText, lastResult } = await import("../src/session-stats.ts");
  const wrap = (details, toolCallId) => ({ type: "message", message: { role: "toolResult", toolCallId, toolName: "orchestrate_run", details } });
  const good = { status: "answered", totals: totals(), operations: [] };
  const valid = wrap(good, "first");
  const theme = { fg: (_, text) => text, bold: text => text };
  const corrupted = [
    { operations: [null] }, { timeline: [null] }, { timeline: [{ messages: "broken" }] }, { checks: [null] },
    { durationMs: "bad" }, { repairRounds: -1 }, { callMetrics: [null] }, { criteria: [42] },
    { totals: { planner: { calls: 1, usage: { cost: {} } }, executor: good.totals.executor } },
    { totals: { ...good.totals, planner: { ...good.totals.planner, usage: { ...emptyUsage(), input: "7" } } } },
  ];
  for (const change of corrupted) {
    const details = { ...good, status: "accepted", ...change };
    const entries = [valid, wrap(details, "bad")];
    assert.equal(lastResult(entries), good);
    assert.equal(branchStatsText(entries), branchStatsText([valid]));
    for (const expanded of [false, true]) {
      const text = workflowView(details, { expanded }, theme, { isError: false, state: {} }).render(100).join("\n");
      assert.equal(text, t().workflow.invalidReceipt);
    }
  }
});
