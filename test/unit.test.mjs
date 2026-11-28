import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseConfigArgs, parseInteractiveNumber } from "../src/settings.ts";
import { resolveCriterionDisplay } from "../src/criteria.ts";
import { deadlineSignal, taskSignal } from "../src/deadline.ts";
import {
  checkReview, DEDUP_READ_MIN_CHARS, EvidenceLedger, findCriterionCheck, prioritizeReviewEvidence,
  ReadLoopTracker, validateDirectAnswerEvidence,
} from "../src/evidence.ts";
import { clip, clipOneLine, formatCost, formatDuration, formatTokens, shortModelId } from "../src/format.ts";
import { callModelWithRetry, isTransientStreamError } from "../src/retry.ts";
import { defaults, UNLIMITED_DEADLINE, validateSettings } from "../src/settings.ts";
import { emptyUsage, resolveStageStates, resolveStoppedStage, summarizeInputCacheHit, summarizeTotalsCacheHit } from "../src/workflow-state.ts";
import { parsePorcelainV2Paths, targetFileFingerprint, workspaceFingerprint } from "../src/workspace.ts";

function totals() {
  return {
    planner: { model: "p/p", calls: 1, usage: emptyUsage() },
    executor: { model: "e/e", calls: 1, usage: emptyUsage() },
  };
}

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
  await new Promise(resolve => timer.addEventListener("abort", resolve, { once: true }));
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
