import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendStageExchange, collectIntactEvidenceIds, createStageContextState, prepareRoleRequest } from "../src/context.ts";
import { requiredCommandsForPlan } from "../src/criteria.ts";
import { checkReview, DEDUP_READ_MIN_CHARS, EvidenceLedger, READ_TOOLS, ReadLoopTracker } from "../src/evidence.ts";
import { runTask } from "../src/run.ts";
import { emptyUsage, SteerAbortError } from "../src/workflow-state.ts";

function tempDir(t) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orch-long-run-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

let nextCallId = 0;
function call(name, args) {
  return { type: "toolCall", id: `call-${++nextCallId}`, name, arguments: args };
}
const read = path => call("read", { path });
const report = () => call("submit_work", { summary: "Probe finished." });
const model = (id, contextWindow) => ({ id, api: "fixture", provider: "fixture", input: ["text"], contextWindow, maxTokens: 384 });
const reply = (model, content) => ({
  role: "assistant", api: model.api, provider: model.provider, model: model.id,
  content: Array.isArray(content) ? content : [content], stopReason: "toolUse", usage: emptyUsage(), timestamp: 0,
});
const toolOutcome = (name, args, output, { error = false, metadata } = {}) => ({
  toolCall: call(name, args), isError: error, durationMs: 0,
  result: { content: [{ type: "text", text: output }], structuredContent: metadata },
});
const plan = { kind: "work", steps: ["Probe"], criteria: ["Probe result checked"] };
const history = [{ role: "user", content: "Probe the project.", timestamp: 0 }];

async function drive(t, steps, execute, window = 32000) {
  const cwd = tempDir(t);
  const models = { planner: model("planner", 32000), executor: model("executor", window) };
  const requests = [];
  const dispatched = [];
  const ctx = {
    cwd,
    tools: ["read", "bash"].map(name => ({ name, description: name, parameters: { type: "object" } })),
    modelRegistry: {
      find: (_provider, id) => models[id],
      streamSimple: (current, context) => ({
        result: async () => {
          if (current.id === "executor") {
            const next = steps[requests.length];
            requests.push(context);
            assert.ok(next, "unexpected extra executor request");
            return reply(current, next);
          }
          return reply(current, !requests.length ? call("submit_plan", plan) : call("finish_review", {
            verdict: "accept", message: "Probe accepted.", checks: [{ criterion: "C1", evidence: [`E${dispatched.length}`] }],
          }));
        },
      }),
    },
    executeTool: async (name, args) => {
      dispatched.push([name, args]);
      return execute(name, args, cwd, dispatched.length);
    },
  };
  const profile = { planner: models.planner, executor: models.executor, maxRepairRounds: 0, deadlineSeconds: 0 };
  const result = await runTask(ctx, profile, { system: "Fixture", history }, new AbortController().signal, () => {}, () => {});
  return { result, dispatched, requests };
}

function visibleTools(request) {
  return request.tools.map(tool => tool.name);
}

for (const batch of [false, true]) {
  for (const thrown of [false, true]) {
    test(`C1: ${thrown ? "thrown" : "returned"} identical errors close a ${batch ? "read batch" : "single-tool"} loop`, async t => {
      const steps = Array.from({ length: 4 }, (_, i) => {
        const args = i % 2 ? { path: "broken.txt", range: { end: 2, start: 1 } } : { range: { start: 1, end: 2 }, path: "broken.txt" };
        const target = call("read", args);
        return batch ? [target, read(`alternate-${i}`)] : target;
      });
      const { result, dispatched, requests } = await drive(t, steps, (name, args) => {
        const error = args.path === "broken.txt" ? "BROKEN_INPUT" : "UNAVAILABLE";
        if (thrown) throw Error(error);
        return toolOutcome(name, args, error, { error: true });
      });
      assert.equal(result.details.status, "partial");
      assert.equal(result.details.stage, "execute");
      assert.match(result.content[0].text, /read broken\.txt.*BROKEN_INPUT/);
      assert.equal(dispatched.length, batch ? 6 : 3);
      assert.equal(requests.length, 4);
      assert.doesNotMatch(JSON.stringify(requests[1].messages), /Change approach/);
      assert.match(JSON.stringify(requests[2].messages), /BROKEN_INPUT.*Change approach/);
      assert.ok(visibleTools(requests[2]).includes("read"));
      assert.deepEqual(visibleTools(requests[3]), ["submit_work"]);
      assert.equal(result.details.operations.length, dispatched.length);
      assert.ok(result.details.operations.every(op => op.error));
    });
  }
}

test("C1: successes and verified changes reset failure streaks without a global tool-error limit", async t => {
  const steps = [
    ...Array.from({ length: 8 }, (_, i) => [read("broken.txt"), read(`different-${i}.txt`)]).flat(),
    ...Array.from({ length: 5 }, () => call("bash", { command: "probe changing workspace" })),
    read("current.txt"), report(),
  ];
  const { result, requests, dispatched } = await drive(t, steps, (name, args, cwd, i) => {
    if (args.path === "broken.txt") throw Error("BROKEN_INPUT");
    if (name === "bash") {
      writeFileSync(join(cwd, "current.txt"), String(i));
      return toolOutcome(name, args, "Try again after partial progress", { error: true });
    }
    return toolOutcome(name, args, `Read ${args.path}`);
  });
  assert.equal(result.details.status, "accepted", result.content[0].text);
  assert.equal(dispatched.length, steps.length - 1);
  assert.ok(requests.every(request => visibleTools(request).includes("read")));
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /Change approach/);
});

function ledgerCall(ledger, options) {
  return ledger.executeAndRecordTool({
    nodeIndex: 0, isReadAllowed: name => READ_TOOLS.has(name), acceptsImages: false,
    readTracker: new ReadLoopTracker(), signal: new AbortController().signal, onStart: () => {}, ...options,
  });
}

for (const phase of ["before dispatch", "during tool", "during post-tool fingerprint"]) {
  test(`C2: cancellation ${phase} settles only dispatched side effects`, async t => {
    const cwd = tempDir(t);
    const path = join(cwd, "side-effect.txt");
    writeFileSync(path, "before");
    const ledger = new EvidenceLedger();
    const controller = new AbortController();
    const reason = new SteerAbortError("fixture steer");
    let fingerprints = 0;
    let starts = 0;
    let pending;
    const command = "printf written > side-effect.txt";
    const ctx = {
      get cwd() {
        fingerprints++;
        if ((fingerprints === 1 && phase === "before dispatch") || (fingerprints === 2 && phase === "during post-tool fingerprint")) {
          queueMicrotask(() => controller.abort(reason));
        }
        return cwd;
      },
      async executeTool(name, args) {
        starts++;
        pending = ledger.operationsSnapshot();
        writeFileSync(path, "written");
        if (phase === "during tool") {
          controller.abort(reason);
          throw Error("aborted after write");
        }
        return toolOutcome(name, args, "success", { metadata: { exit_code: 0 } });
      },
    };
    await assert.rejects(ledgerCall(ledger, { ctx, toolCall: call("bash", { command }), signal: controller.signal }),
      err => err === reason || err.cause === reason);
    if (phase === "before dispatch") {
      assert.equal(starts, 0);
      assert.equal(readFileSync(path, "utf8"), "before");
      assert.deepEqual(ledger.entries, []);
      assert.deepEqual(ledger.operations, []);
      assert.deepEqual(ledger.nodeOperationCountsSnapshot(), []);
      return;
    }
    assert.equal(starts, 1);
    assert.equal(fingerprints, phase === "during tool" ? 1 : 2);
    assert.equal(readFileSync(path, "utf8"), "written");
    assert.equal(pending[0].state, "running");
    assert.equal(ledger.entries.length, 1);
    assert.equal(ledger.operations.length, 1);
    assert.deepEqual(ledger.nodeOperationCountsSnapshot(), [1]);
    assert.equal(ledger.operations[0].state, "interrupted");
    assert.equal(ledger.operations[0].target, command);
    assert.equal(ledger.entries[0].error, true);
    assert.equal(ledger.entries[0].commandDigest, undefined);
    assert.equal(ledger.revision, 1);
  });
}

function resultEnvelope(message) {
  if (message?.role === "toolResult" && message.content[0]?.type === "text") return JSON.parse(message.content[0].text);
}

function assertPaired(messages) {
  let pending = new Set();
  for (const message of messages) {
    if (message.role === "assistant") {
      assert.equal(pending.size, 0);
      pending = new Set(message.content.filter(block => block.type === "toolCall").map(block => block.id));
    }
    if (message.role === "toolResult") assert.ok(pending.delete(message.toolCallId), "orphan tool result");
  }
  assert.equal(pending.size, 0);
}

test("C3: small stage windows retain only the packed exchanges and release old image and text payloads", () => {
  const state = createStageContextState();
  const window = 2400;
  const current = { ...model("executor", window), input: ["text", "image"] };
  const prepare = (limit = window) => prepareRoleRequest(current, "Fixture", [], history, "Handoff", [], state, limit);
  const prefix = prepare().context.messages;
  let request;
  let latestId;
  for (let i = 0; i < 60; i++) {
    latestId = `E${i + 1}`;
    const tc = read(`file-${i}`);
    const toolResult = {
      role: "toolResult", toolCallId: tc.id, toolName: tc.name, isError: false, timestamp: 0,
      content: [{ type: "text", text: JSON.stringify({ evidenceId: latestId, isError: false, output: (`RAW${i}:`).repeat(520) }) }],
    };
    if (i === 0) toolResult.content.push({ type: "image", mimeType: "image/png", data: "OLD_IMAGE_A".repeat(5000) });
    appendStageExchange(state, [reply(current, tc), toolResult], [`[${latestId}] read file-${i}`]);
    request = prepare();
    assert.deepEqual(request.context.messages.slice(0, prefix.length), prefix);
    assertPaired(request.context.messages);
    assert.equal(resultEnvelope(request.context.messages.at(-1)).evidenceId, latestId);
    assert.ok(state.groups.length < 20);
    assert.ok(state.groups.reduce((sum, group) => sum + group.cost, 0) < window);
  }
  assert.ok(state.droppedGroups > 40);
  assert.ok(state.droppedEvidence.length <= 8);
  assert.match(JSON.stringify(request.context.messages), /earlier exchanges omitted.*Re-check if needed/);
  const retained = JSON.stringify(state);
  assert.ok(retained.length < 30000);
  assert.doesNotMatch(retained, /RAW0:|OLD_IMAGE_A/);
  assert.deepEqual(request.intactEvidenceIds, collectIntactEvidenceIds(request.context.messages));

  const shrunk = prepare(1000);
  assert.ok(shrunk.estimatedInput + shrunk.maxTokens <= 1000);
  assertPaired(shrunk.context.messages);
  assert.equal(resultEnvelope(shrunk.context.messages.at(-1)).evidenceId, latestId);
  assert.equal(shrunk.intactEvidenceIds.has(latestId), false);
  assert.equal(resultEnvelope(state.groups.at(-1).messages.at(-1)).outputReduced, true);
  const expanded = prepare();
  assertPaired(expanded.context.messages);
  assert.doesNotMatch(JSON.stringify(expanded.context.messages), /RAW0:|OLD_IMAGE_A/);
  assert.ok(!expanded.intactEvidenceIds.has(latestId), "growing the window must not resurrect discarded payloads");
});

for (const batch of [false, true]) {
  test(`C4: ${batch ? "read batches" : "single reads"} re-send evidence that is no longer intact, without closing the stage`, async t => {
    const first = () => batch ? [read("a"), read("a-extra")] : read("a");
    const second = () => batch ? [read("b"), read("b-extra")] : read("b");
    const fillers = Array.from({ length: 28 }, (_, i) => read(`filler-${i}`));
    const content = path => path.startsWith("filler") ? `${path} `.repeat(520) : `${path} `.repeat(800 / path.length);
    const steps = [first(), second(), ...fillers, first(), second(), read("marker"), report()];
    const { result, requests, dispatched } = await drive(t, steps, (name, args) => toolOutcome(name, args, content(args.path)), 3000);
    assert.equal(result.details.status, "accepted", result.content[0].text);
    // The two old reads must really be outside the intact context; then both re-reads get original output.
    const repeatAt = 2 + fillers.length;
    const before = collectIntactEvidenceIds(requests[repeatAt].messages);
    assert.equal(before.has("E1"), false);
    assert.equal(before.has(batch ? "E3" : "E2"), false);
    for (const [i, path] of ["a", "b"].entries()) {
      const newId = `E${(batch ? 4 : 2) + fillers.length + (batch ? i * 2 : i) + 1}`;
      const outbound = requests[repeatAt + i + 1].messages.map(resultEnvelope).find(e => e?.evidenceId === newId);
      assert.equal(outbound?.output, content(path));
    }
    assert.ok(visibleTools(requests[repeatAt + 2]).includes("read"));
    assert.deepEqual(dispatched.at(-1), ["read", { path: "marker" }]);
  });
}

test("C4: repeated read batches still converge when both original outputs are visible", async t => {
  const steps = [...Array.from({ length: 3 }, () => [read("a"), read("b")]), report()];
  const { result, requests } = await drive(t, steps, (name, args) => toolOutcome(name, args, `${args.path}\n`.repeat(900)));
  assert.equal(result.details.status, "accepted", result.content[0].text);
  assert.ok(visibleTools(requests[2]).includes("read"));
  assert.deepEqual(visibleTools(requests[3]), ["submit_work"]);
  const folded = requests[2].messages.map(resultEnvelope).filter(e => e?.outputReduced).map(e => e.output);
  assert.deepEqual(folded, ["[Unchanged content already shown in E1]", "[Unchanged content already shown in E2]"]);
});

const shortReadPath = "short.txt";
const shortReadOutput = "READ_COPY ".repeat(100);

function assertOnlyIntactShortRead(request, evidenceId) {
  assert.ok(shortReadOutput.length < DEDUP_READ_MIN_CHARS);
  assert.deepEqual([...collectIntactEvidenceIds(request.messages)], [evidenceId]);
  const copy = request.messages.map(resultEnvelope).find(e => e?.evidenceId === evidenceId);
  assert.equal(copy?.output, shortReadOutput);
}

test("C4: single reads converge even when only the newest short copy fits", async t => {
  const steps = [read(shortReadPath), read(shortReadPath), read(shortReadPath), report()];
  const { result, requests, dispatched } = await drive(t, steps, (name, args) => toolOutcome(name, args, shortReadOutput), 950);
  assert.equal(result.details.status, "accepted", result.content[0].text);
  assert.equal(dispatched.length, 3);
  assertOnlyIntactShortRead(requests[1], "E1");
  assertOnlyIntactShortRead(requests[2], "E2");
  assert.ok(visibleTools(requests[2]).includes("read"));
  assert.deepEqual(visibleTools(requests[3]), ["submit_work"]);
});

test("C1/C4: one intact short read per mixed batch does not reset a fixed failure streak", async t => {
  const steps = [...Array.from({ length: 4 }, () => [read(shortReadPath), read("broken.txt")]), read("must-not-dispatch.txt"), report()];
  const { result, requests, dispatched } = await drive(t, steps, (name, args) => args.path === "broken.txt"
    ? toolOutcome(name, args, "BROKEN_INPUT", { error: true })
    : toolOutcome(name, args, shortReadOutput), 1050);
  assertOnlyIntactShortRead(requests[1], "E1");
  assertOnlyIntactShortRead(requests[2], "E3");
  assertOnlyIntactShortRead(requests[3], "E5");
  assert.doesNotMatch(JSON.stringify(requests[2].messages), /Change approach/);
  assert.match(JSON.stringify(requests[3].messages), /BROKEN_INPUT.*Change approach/);
  assert.ok(visibleTools(requests[3]).includes("read"));
  assert.deepEqual(visibleTools(requests[4]), ["submit_work"]);
  assert.equal(dispatched.length, 8);
  assert.equal(result.details.status, "partial");
  assert.match(result.content[0].text, /read broken\.txt.*BROKEN_INPUT/);
});

test("C4: a matching older full copy still counts when the newer copy is not intact", async t => {
  const ledger = new EvidenceLedger();
  const readTracker = new ReadLoopTracker();
  const ctx = { cwd: tempDir(t), executeTool: async (name, args) => toolOutcome(name, args, shortReadOutput) };
  const readOnce = (visibleEvidenceIds = new Set()) => ledgerCall(ledger, { ctx, toolCall: read(shortReadPath), readTracker, visibleEvidenceIds });
  const first = await readOnce();
  const second = await readOnce(new Set([first.record.id]));
  assert.equal(second.alreadyVisible, true);
  assert.equal(second.folded, false);
  assert.equal(JSON.parse(second.content[0].text).output, shortReadOutput);
  const third = await readOnce(new Set([first.record.id]));
  assert.equal(third.alreadyVisible, true);
});

test("C5: validate bindings, infer standalone requirements, and keep qualitative criteria unbound", () => {
  const example = { ...plan, criteria: ["npm test passes.", "`module.ts` passes", "运行 `node --test test/unit.test.mjs` 并通过。", "`npm test` 通过。"] };
  assert.deepEqual(requiredCommandsForPlan(example, "bash"), [
    { criterion: "C1", tool: "bash", command: "npm test" },
    { criterion: "C3", tool: "bash", command: "node --test test/unit.test.mjs" },
    { criterion: "C4", tool: "bash", command: "npm test" },
  ]);
  const binding = { criterion: "C1", tool: "powershell", command: " npm test " };
  assert.deepEqual(requiredCommandsForPlan({ ...example, requiredCommands: [binding, binding] }, "bash")[0], binding);
  for (const invalid of [{ ...binding, criterion: "C5" }, { ...binding, command: "   " }, { ...binding, tool: "ls" }]) {
    assert.throws(() => requiredCommandsForPlan({ ...example, requiredCommands: [invalid] }), /existing criterion ID/);
  }
});

test("C5: quoted UI labels are qualitative unless explicitly bound to a shell command", () => {
  const qualitative = { ...plan, criteria: ["`Save changes` 成功。", "`Publish updates` succeeds."] };
  const evidence = [{ id: "E1", tool: "read", args: "{}", result: "UI checks passed", error: false, revision: 0, mutated: false }];
  const review = { verdict: "accept", message: "Verified the UI", checks: [
    { criterion: "C1", evidence: ["E1"] }, { criterion: "C2", evidence: ["E1"] },
  ] };
  assert.deepEqual(requiredCommandsForPlan(qualitative, "bash"), []);
  assert.doesNotThrow(() => checkReview(review, qualitative, evidence, 0));
  const bound = { ...qualitative, requiredCommands: [{ criterion: "C1", tool: "bash", command: "node --test" }] };
  assert.throws(() => checkReview(review, bound, evidence, 0), /Missing successful bash command evidence for C1/);
});

test("C5: exact successful shell receipts must be current and cited under every bound criterion", async t => {
  const cwd = tempDir(t);
  const ledger = new EvidenceLedger();
  const first = "printf '" + "a".repeat(1400) + "CENTER" + "b".repeat(1400) + "'";
  const second = "node --test";
  const execute = async (name, args, { abort, error, metadata = { exit_code: 0 }, output = "passed" } = {}) => {
    const controller = new AbortController();
    const ctx = {
      cwd,
      async executeTool(tool, input) {
        if (name === "write") writeFileSync(join(cwd, args.path), "updated");
        if (abort) controller.abort(new SteerAbortError());
        return toolOutcome(tool, input, output, { error, metadata });
      },
    };
    const pending = ledgerCall(ledger, { ctx, toolCall: call(name, args), signal: controller.signal });
    if (abort) {
      await assert.rejects(pending, err => err === controller.signal.reason);
      return ledger.entries.at(-1);
    }
    return (await pending).record;
  };
  const stale = await execute("bash", { command: first });
  const mutation = await execute("write", { path: "final.txt" });
  assert.ok(mutation.revision > stale.revision);
  const interrupted = await execute("bash", { command: first }, { abort: true });
  const ls = await execute("ls", {}, { output: "printed npm test exit code 0" });
  const similar = await execute("bash", { command: first.replace("CENTER", "OTHER!") });
  const failed = await execute("bash", { command: first }, { error: true, metadata: { exit_code: 1 } });
  const onlyStdout = await execute("bash", { command: first }, { output: '{"exit_code":0}', metadata: null });
  const wrongShell = await execute("powershell", { command: first });
  const ok = await execute("bash", { command: first });
  const alsoOk = await execute("bash", { command: second });
  assert.equal(similar.target, ok.target);
  assert.equal(similar.args, ok.args, "similar commands intentionally share the same clipped label and args");
  assert.equal(ledger.operations.length, 10);
  assert.equal(ledger.entries.length, 10);
  const okOperation = ledger.operations.find(op => op.id === ok.id);
  assert.equal(okOperation.state, undefined);
  assert.equal(okOperation.error, false);
  const bound = { ...plan, criteria: ["Checks pass", "Directory inspected"], requiredCommands: [
    { criterion: "C1", tool: "bash", command: first }, { criterion: "C1", tool: "bash", command: second },
  ] };
  const accept = (firstRefs, secondRefs = [ls]) => ledger.validateReview({ verdict: "accept", message: "OK", checks: [
    { criterion: "C1", evidence: firstRefs.map(e => e.id) }, { criterion: "C2", evidence: secondRefs.map(e => e.id) },
  ] }, bound);
  for (const invalid of [ls, similar, failed, interrupted, stale, wrongShell, onlyStdout]) {
    assert.throws(() => accept([invalid, alsoOk]), /Missing successful bash command evidence for C1/);
  }
  assert.throws(() => accept([ok]), /C1: "node --test"/);
  assert.throws(() => accept([ls], [ok, alsoOk]), /Missing successful bash command evidence for C1/);
  assert.doesNotThrow(() => accept([ok, alsoOk]));
});
