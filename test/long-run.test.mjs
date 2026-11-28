import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendStageExchange, collectIntactEvidenceIds, createStageContextState, prepareRoleRequest } from "../src/context.ts";
import { requiredCommandsForPlan } from "../src/criteria.ts";
import { checkReview, DEDUP_READ_MIN_CHARS, EvidenceLedger, READ_TOOLS, ReadLoopTracker } from "../src/evidence.ts";
import { PlannerThread } from "../src/planner-thread.ts";
import { runTask } from "../src/run.ts";
import { formatRoleSessionId, RoleSessionPool } from "../src/transport.ts";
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

/** Drive only the plan stage with an interrupted shell dispatch and scripted planner calls. */
async function commandLookupRun(t, respond, command, window = 8000) {
  const cwd = tempDir(t);
  const models = { planner: model("planner", window), executor: model("executor", 32000) };
  const requests = [];
  let calls = 0;
  const ctx = {
    cwd,
    tools: ["read"].map(name => ({ name, description: name, parameters: { type: "object" } })),
    modelRegistry: {
      find: (_provider, id) => models[id],
      streamSimple: (current, context) => ({
        result: async () => {
          const index = calls++;
          requests.push(context);
          const next = respond(index, context);
          assert.ok(next, "unexpected extra planner request");
          return reply(current, next);
        },
      }),
    },
    executeTool: async (name, args) => toolOutcome(name, args, "ok"),
  };
  const profile = { planner: models.planner, executor: models.executor, maxRepairRounds: 0, deadlineSeconds: 0 };
  const result = await runTask(ctx, profile,
    { system: "Fixture", history, interruptedCommand: { evidenceId: "E1", tool: "bash", command } },
    new AbortController().signal, () => {}, () => {});
  return { result, requests, calls };
}

const commandPage = offset => call("read_interrupted_command", { offset, limit: 1024 });

for (const windows of [8000, 96000]) {
  test(`C2: an idle repeat of one still-visible command page converges instead of looping (window ${windows})`, async t => {
    const command = "echo " + "payload ".repeat(3000);
    const script = [commandPage(0), commandPage(0), commandPage(0),
      call("answer_directly", { answer: "Recovered the first slice." })];
    const { result, requests, calls } = await commandLookupRun(t, i => script[i], command, windows);

    assert.equal(result.details.status, "answered", result.content[0].text);
    assert.equal(result.content[0].text, "Recovered the first slice.");
    assert.equal(calls, 4, "the run must not keep calling the model for the same page");
    assert.equal(requests.length, 4);
    // The actual outbound requests show one delivered copy, then a warning, then a collapsed tool set.
    assert.equal(JSON.stringify(requests[1].messages).split("previousEvidenceId").length - 1, 1);
    assert.doesNotMatch(JSON.stringify(requests[1].messages), /already fully present/);
    assert.match(JSON.stringify(requests[2].messages), /already fully present in this context/);
    assert.ok(visibleTools(requests[0]).includes("read_interrupted_command"));
    assert.ok(visibleTools(requests[2]).includes("read_interrupted_command"), "one warning keeps the lookup usable");
    assert.deepEqual(visibleTools(requests[3]), ["submit_plan", "answer_directly"]);
    assert.deepEqual(result.details.operations, [], "a lookup never becomes workspace evidence");
  });
}

test("C2: successive different pages stay available and never stall the stage", async t => {
  const command = "echo " + "slice ".repeat(6000);
  const script = [commandPage(0), commandPage(1024), commandPage(0), commandPage(2048),
    call("answer_directly", { answer: "Read every slice." })];
  const { result, requests, calls } = await commandLookupRun(t, i => script[i], command);

  assert.equal(result.details.status, "answered", result.content[0].text);
  assert.equal(calls, 5);
  assert.equal(requests.length, 5);
  // Re-reading page 0 after a different page is one warned repeat, not a stall.
  assert.match(JSON.stringify(requests[3].messages), /already fully present in this context/);
  assert.ok(requests.every(request => visibleTools(request).includes("read_interrupted_command")));
  assert.doesNotMatch(JSON.stringify(requests), /Conclude now/);
});

test("C2: re-reading a page that packing already dropped counts as necessary progress", async t => {
  const command = "MARK_PAGE_ZERO " + "slice ".repeat(12000);
  let evictedAt;
  const respond = (index, context) => {
    if (index === 0) return commandPage(0);
    if (!JSON.stringify(context.messages).includes("MARK_PAGE_ZERO")) {
      evictedAt ??= index;
      return commandPage(0);
    }
    if (index >= 30) return call("answer_directly", { answer: "Re-read a dropped slice." });
    return commandPage(index * 1024);
  };
  const { result, requests, calls } = await commandLookupRun(t, respond, command);

  assert.ok(evictedAt !== undefined, "packing never dropped the page, so the necessary re-read was not exercised");
  assert.equal(result.details.status, "answered", result.content[0].text);
  assert.equal(result.content[0].text, "Re-read a dropped slice.");
  assert.equal(calls, requests.length);
  // The request that asks again really has no copy left, so it must not be treated as an idle repeat.
  assert.equal(JSON.stringify(requests[evictedAt].messages).includes("MARK_PAGE_ZERO"), false);
  assert.doesNotMatch(JSON.stringify(requests), /already fully present in this context/);
  assert.ok(requests.every(request => visibleTools(request).includes("read_interrupted_command")));
  assert.deepEqual(result.details.operations, []);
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

test("runTask forwards hostStreamOptions, reuses role session IDs across stages, and records compact diagnostics", async t => {
  const cwd = tempDir(t);
  const models = { planner: model("planner", 32000), executor: model("executor", 32000) };
  const calls = [];
  const cleaned = [];
  const pool = new RoleSessionPool();
  let plannerCalls = 0;

  const hostStreamOptions = {
    transport: "sse",
    timeoutMs: 45_000,
    websocketConnectTimeoutMs: 5_000,
    maxRetryDelayMs: 12_000,
    identity: { userAgent: "detailed", version: "1.7.0", attribution: { name: "pi", url: "https://pi.dev", categories: ["cli-agent"] } },
  };

  const ctx = {
    cwd,
    tools: ["read"].map(name => ({ name, description: name, parameters: { type: "object" } })),
    modelRegistry: {
      find: (_provider, id) => models[id],
      streamSimple: (current, _context, options) => {
        calls.push({ roleModel: current.id, options });
        return {
          result: async () => {
            if (current.id === "executor") {
              return reply(current, [report()]);
            }
            plannerCalls++;
            if (plannerCalls === 1) {
              return {
                ...reply(current, [call("submit_plan", { kind: "work", steps: ["Verify note"], criteria: ["Read note.txt"] })]),
                diagnostics: [{
                  type: "provider_transport_failure",
                  timestamp: 1,
                  error: { message: "WebSocket closed 1006", stack: "TRACE_OMITTED", code: 1006 },
                  details: { configuredTransport: "auto", fallbackTransport: "sse", phase: "before_message_stream_start" },
                }],
              };
            }
            if (plannerCalls === 2) return reply(current, [call("read", { path: "note.txt" })]);
            return reply(current, [call("finish_review", {
              verdict: "accept", message: "Verified.", checks: [{ criterion: "C1", evidence: ["E1"] }],
            })]);
          },
        };
      },
    },
    executeTool: async (name, args) => toolOutcome(name, args, "ok"),
  };

  const profile = { planner: models.planner, executor: models.executor, maxRepairRounds: 0, deadlineSeconds: 0 };
  const result = await runTask(
    ctx,
    profile,
    { system: "Fixture", history },
    new AbortController().signal,
    () => {},
    () => {},
    new Set(),
    {
      hostStreamOptions,
      resolveSessionId: (role, currentModel) => pool.sessionIdFor(role, currentModel, "host-session-1", id => cleaned.push(id)),
    },
  );

  assert.equal(result.details.status, "accepted");
  assert.equal(calls.length, 4);
  for (const c of calls) {
    assert.equal(c.options.transport, "sse");
    assert.equal(c.options.timeoutMs, 45_000);
    assert.equal(c.options.websocketConnectTimeoutMs, 5_000);
    assert.equal(c.options.maxRetryDelayMs, 12_000);
    assert.equal(c.options.identity, hostStreamOptions.identity);
  }
  const plannerSessionIds = calls.filter(c => c.roleModel === "planner").map(c => c.options.sessionId);
  const executorSessionIds = calls.filter(c => c.roleModel === "executor").map(c => c.options.sessionId);
  const expectedPlannerId = formatRoleSessionId("host-session-1", "planner", models.planner);
  const expectedExecutorId = formatRoleSessionId("host-session-1", "executor", models.executor);
  assert.deepEqual(plannerSessionIds, [expectedPlannerId, expectedPlannerId, expectedPlannerId]);
  assert.deepEqual(executorSessionIds, [expectedExecutorId]);
  // Pooled session IDs remain alive for subsequent runs in the same Pi session.
  assert.deepEqual(cleaned, []);
  assert.equal(result.details.callMetrics[0].diagnostics?.length, 1);
  assert.equal(result.details.callMetrics[0].diagnostics[0].fallbackTransport, "sse");
  assert.equal("stack" in result.details.callMetrics[0].diagnostics[0], false);
  assert.equal(result.details.callMetrics[1].diagnostics, undefined);
});

function makeMockEventStream(events, finalMessage) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const ev of events) yield ev;
    },
    async result() {
      return finalMessage;
    },
  };
}

test("runTask streams thinking phase and pre-validated answer/accept previews without leaking into FinishedDetails", async t => {
  // 1. Plan direct-answer streaming: waiting -> thinking -> generating + growing preview
  {
    const cwd = tempDir(t);
    const models = { planner: model("planner", 32000), executor: model("executor", 32000) };
    const activities = [];
    const finalReply = reply(models.planner, [call("answer_directly", { answer: "Hello world!" })]);
    const p1 = reply(models.planner, [{ type: "thinking", thinking: "hmm" }]);
    const p2 = reply(models.planner, [{ type: "thinking", thinking: "hmm" }, { type: "toolCall", id: "c1", name: "answer_directly", arguments: { answer: "Hello " } }]);
    const p3 = reply(models.planner, [{ type: "thinking", thinking: "hmm" }, { type: "toolCall", id: "c1", name: "answer_directly", arguments: { answer: "Hello world!" } }]);
    const streamEvents = [
      { type: "start", partial: reply(models.planner, []) },
      { type: "thinking_start", contentIndex: 0, partial: p1 },
      { type: "thinking_delta", contentIndex: 0, delta: "hmm", partial: p1 },
      { type: "thinking_end", contentIndex: 0, content: "hmm", partial: p1 },
      { type: "toolcall_start", contentIndex: 1, partial: reply(models.planner, [{ type: "thinking", thinking: "hmm" }, { type: "toolCall", id: "c1", name: "answer_directly", arguments: {} }]) },
      { type: "toolcall_delta", contentIndex: 1, delta: '"Hello "', partial: p2 },
      { type: "toolcall_delta", contentIndex: 1, delta: '"world!"', partial: p3 },
      { type: "toolcall_end", contentIndex: 1, toolCall: finalReply.content[0], partial: p3 },
      { type: "done", reason: "toolUse", message: finalReply },
    ];
    const ctx = {
      cwd,
      tools: ["read"].map(name => ({ name, description: name, parameters: { type: "object" } })),
      modelRegistry: {
        find: (_provider, id) => models[id],
        streamSimple: () => makeMockEventStream(streamEvents, finalReply),
      },
      executeTool: async () => toolOutcome("read", {}, "ok"),
    };
    const profile = { planner: models.planner, executor: models.executor, maxRepairRounds: 0, deadlineSeconds: 0 };
    const res = await runTask(ctx, profile, { system: "Fixture", history }, new AbortController().signal, () => {}, a => activities.push(a));
    assert.equal(res.details.status, "answered");
    assert.equal(res.content[0].text, "Hello world!");
    assert.equal("streamingPreview" in res.details, false);
    assert.equal(activities.some(a => a.modelState?.phase === "thinking" && a.streamingPreview === undefined), true);
    const previews = activities.map(a => a.streamingPreview).filter(Boolean);
    assert.deepEqual(previews, ["Hello world!"]);
  }

  // 2. Plan -> Execute -> Review: suppress submit_work, revise, and invalid/draft chunks; stream validated accept
  {
    const cwd = tempDir(t);
    const models = { planner: model("planner", 32000), executor: model("executor", 32000) };
    const activities = [];
    let plannerStep = 0;
    let execStep = 0;

    const ctx = {
      cwd,
      tools: ["read"].map(name => ({ name, description: name, parameters: { type: "object" } })),
      modelRegistry: {
        find: (_provider, id) => models[id],
        streamSimple: current => {
          if (current.id === "executor") {
            execStep++;
            if (execStep === 1) {
              const readFinal = reply(current, [call("read", { path: "a.txt" })]);
              return makeMockEventStream([
                { type: "toolcall_end", contentIndex: 0, toolCall: readFinal.content[0], partial: readFinal },
              ], readFinal);
            }
            const reportFinal = reply(current, [report()]);
            return makeMockEventStream([
              { type: "toolcall_delta", contentIndex: 0, delta: "done", partial: reportFinal },
            ], reportFinal);
          }
          plannerStep++;
          if (plannerStep === 1) {
            const planFinal = reply(current, [call("submit_plan", plan)]);
            return makeMockEventStream([
              { type: "toolcall_delta", contentIndex: 0, delta: "plan", partial: planFinal },
            ], planFinal);
          }
          if (plannerStep === 2) {
            const reviseFinal = reply(current, [call("finish_review", { verdict: "revise", checks: [], message: "SECRET_REVISE" })]);
            return makeMockEventStream([
              { type: "toolcall_delta", contentIndex: 0, delta: "revise", partial: reviseFinal },
            ], reviseFinal);
          }
          const badPartial = reply(current, [call("finish_review", { verdict: "accept", checks: [{ criterion: "C1", evidence: ["E99"] }], message: "UNVERIFIED" })]);
          const goodPartial1 = reply(current, [call("finish_review", { verdict: "accept", checks: [{ criterion: "C1", evidence: ["E1"] }], message: "All " })]);
          const goodFinal = reply(current, [call("finish_review", { verdict: "accept", checks: [{ criterion: "C1", evidence: ["E1"] }], message: "All verified." })]);
          return makeMockEventStream([
            { type: "toolcall_delta", contentIndex: 0, delta: "bad", partial: badPartial },
            { type: "toolcall_delta", contentIndex: 0, delta: "good1", partial: goodPartial1 },
            { type: "toolcall_delta", contentIndex: 0, delta: "good2", partial: goodFinal },
          ], goodFinal);
        },
      },
      executeTool: async (name, args) => toolOutcome(name, args, "file content"),
    };

    const profile = { planner: models.planner, executor: models.executor, maxRepairRounds: 1, deadlineSeconds: 0 };
    const res = await runTask(ctx, profile, { system: "Fixture", history }, new AbortController().signal, () => {}, a => activities.push(a));
    assert.equal(res.details.status, "accepted");
    assert.equal("streamingPreview" in res.details, false);
    const previews = activities.map(a => a.streamingPreview).filter(Boolean);
    assert.deepEqual(previews, ["All verified."]);
    assert.doesNotMatch(JSON.stringify(activities), /UNVERIFIED/);
    assert.equal(activities.some(a => /SECRET_REVISE|UNVERIFIED|^All $/.test(a.streamingPreview ?? "")), false);
  }
});

test("C3: a rejected draft is never shown when a valid-looking answer gains another call or the stream fails", async t => {
  // 1. A complete-looking answer_directly is followed by a second tool call in the same response.
  {
    const cwd = tempDir(t);
    const models = { planner: model("planner", 32000), executor: model("executor", 32000) };
    const activities = [];
    const mixed = reply(models.planner, [
      call("answer_directly", { answer: "LEAKED_DRAFT" }),
      call("read", { path: "a.txt" }),
    ]);
    const safe = reply(models.planner, [call("answer_directly", { answer: "Safe answer." })]);
    let calls = 0;
    const ctx = {
      cwd,
      tools: ["read"].map(name => ({ name, description: name, parameters: { type: "object" } })),
      modelRegistry: {
        find: (_provider, id) => models[id],
        streamSimple: () => {
          const next = ++calls === 1 ? mixed : safe;
          return makeMockEventStream([
            { type: "toolcall_start", contentIndex: 0, partial: mixed },
            { type: "toolcall_delta", contentIndex: 0, delta: '"LEAKED_DRAFT"', partial: mixed },
          ], next);
        },
      },
      executeTool: async (name, args) => toolOutcome(name, args, "file content"),
    };
    const profile = { planner: models.planner, executor: models.executor, maxRepairRounds: 0, deadlineSeconds: 0 };
    const res = await runTask(ctx, profile, { system: "Fixture", history }, new AbortController().signal, () => {}, a => activities.push(a));
    assert.equal(calls, 2);
    assert.equal(res.details.status, "answered", res.content[0].text);
    assert.equal(res.content[0].text, "Safe answer.");
    assert.deepEqual(activities.map(a => a.streamingPreview).filter(Boolean), ["Safe answer."]);
    assert.doesNotMatch(JSON.stringify(activities), /LEAKED_DRAFT/);
  }

  // 2. The stream yields a draft chunk and then ends with an error instead of a usable response.
  {
    const cwd = tempDir(t);
    const models = { planner: model("planner", 32000), executor: model("executor", 32000) };
    const activities = [];
    const failed = { ...reply(models.planner, []), stopReason: "error", errorMessage: "STREAM_BOOM" };
    const draft = reply(models.planner, [call("answer_directly", { answer: "LEAKED_DRAFT" })]);
    const ctx = {
      cwd,
      tools: ["read"].map(name => ({ name, description: name, parameters: { type: "object" } })),
      modelRegistry: {
        find: (_provider, id) => models[id],
        streamSimple: () => makeMockEventStream([
          { type: "toolcall_start", contentIndex: 0, partial: draft },
          { type: "toolcall_delta", contentIndex: 0, delta: '"LEAKED_DRAFT"', partial: draft },
          { type: "error", reason: "error", error: failed },
        ], failed),
      },
      executeTool: async (name, args) => toolOutcome(name, args, "file content"),
    };
    const profile = { planner: models.planner, executor: models.executor, maxRepairRounds: 0, deadlineSeconds: 0 };
    const res = await runTask(ctx, profile, { system: "Fixture", history }, new AbortController().signal, () => {}, a => activities.push(a));
    assert.equal(res.details.status, "partial");
    assert.match(res.content[0].text, /Not accepted\./);
    assert.deepEqual(activities.map(a => a.streamingPreview).filter(Boolean), []);
    assert.doesNotMatch(JSON.stringify(activities), /LEAKED_DRAFT/);
    // Status feedback still works: the phase is reported even though no text is exposed.
    assert.ok(activities.some(a => a.modelState?.phase === "generating"));
  }
});

test("PlannerThread persists planner prefix across turns, detects stale files, isolates executor, and resets on tree/steer", async t => {
  const cwd = tempDir(t);
  writeFileSync(join(cwd, "note.txt"), "AAA");
  const models = { planner: model("planner", 32000), executor: model("executor", 32000) };
  const plannerThread = new PlannerThread();
  const profile = { planner: models.planner, executor: models.executor, maxRepairRounds: 0, deadlineSeconds: 0 };
  const assistantMsg = (text, ts) => ({
    role: "assistant", api: models.planner.api, provider: models.planner.provider, model: models.planner.id,
    content: [{ type: "text", text }], stopReason: "stop", usage: emptyUsage(), timestamp: ts,
  });

  const plannerRequests = [];
  const executorRequests = [];
  let mode = "";
  let step = 0;

  const ctx = {
    cwd,
    tools: ["read", "write"].map(name => ({ name, description: name, parameters: { type: "object" } })),
    modelRegistry: {
      find: (_provider, id) => models[id],
      streamSimple: (current, context) => ({
        result: async () => {
          if (current.id === "executor") {
            executorRequests.push(context);
            if (mode === "turn4-delegate") {
              if (context.messages.at(-1)?.role !== "toolResult") {
                writeFileSync(join(cwd, "note.txt"), "CCC");
                return reply(current, [call("write", { path: "note.txt", content: "CCC" })]);
              }
              return reply(current, [call("submit_work", { summary: "EXEC_SECRET_STEP wrote CCC" })]);
            }
            if (mode === "turn7-steer") {
              throw new SteerAbortError("USER_STEERED");
            }
            throw new Error("unexpected executor call in " + mode);
          }
          plannerRequests.push(context);
          step++;
          if (mode === "turn1") {
            if (step === 1) return reply(current, [call("read", { path: "note.txt" })]);
            return reply(current, [call("answer_directly", { evidence: ["E1"], answer: "note=AAA" })]);
          }
          if (mode === "turn2") {
            return reply(current, [call("answer_directly", { evidence: ["E1"], answer: "Still AAA" })]);
          }
          if (mode === "turn3") {
            if (step === 1) return reply(current, [call("answer_directly", { evidence: ["E1"], answer: "STALE" })]);
            if (step === 2) {
              const last = context.messages.at(-1);
              assert.equal(last?.role, "toolResult");
              assert.equal(last.isError, true);
              return reply(current, [call("read", { path: "note.txt" })]);
            }
            const last = context.messages.at(-1);
            assert.equal(JSON.parse(last.content[0].text).evidenceId, "E2");
            return reply(current, [call("answer_directly", { evidence: ["E2"], answer: "Now BBB" })]);
          }
          if (mode === "turn4-delegate") {
            if (step === 1) {
              return reply(current, [call("submit_plan", { kind: "work", steps: ["Write CCC"], criteria: ["note.txt has CCC"] })]);
            }
            if (step === 2) return reply(current, [call("read", { path: "note.txt" })]);
            return reply(current, [call("finish_review", { verdict: "accept", message: "Updated to CCC", checks: [{ criterion: "C1", evidence: ["E4"] }] })]);
          }
          if (mode === "turn5") {
            if (step === 1) return reply(current, [read("note.txt")]);
            return reply(current, [call("answer_directly", { answer: "Done updating", evidence: ["E5"] })]);
          }
          if (mode === "turn6-branched") {
            if (step === 1) return reply(current, [call("read", { path: "note.txt" })]);
            const last = context.messages.at(-1);
            assert.equal(JSON.parse(last.content[0].text).evidenceId, "E1");
            return reply(current, [call("answer_directly", { evidence: ["E1"], answer: "Branched fresh" })]);
          }
          if (mode === "turn7-steer") {
            return reply(current, [call("submit_plan", { kind: "work", steps: ["Slow step"], criteria: ["Done"] })]);
          }
          if (mode === "turn8-after-steer") {
            if (step === 1) return reply(current, [call("read", { path: "note.txt" })]);
            const last = context.messages.at(-1);
            assert.equal(JSON.parse(last.content[0].text).evidenceId, "E1");
            return reply(current, [call("answer_directly", { evidence: ["E1"], answer: "Fresh after steer" })]);
          }
          throw new Error("unexpected planner mode " + mode);
        },
      }),
    },
    executeTool: async (name, args) => {
      if (name === "read") return toolOutcome(name, args, readFileSync(join(cwd, args.path), "utf8"));
      return toolOutcome(name, args, "ok");
    },
  };

  // Turn 1: Read note.txt (E1) and answer
  mode = "turn1"; step = 0;
  const history1 = [{ role: "user", content: "Inspect note.txt", timestamp: 1 }];
  const r1 = await runTask(ctx, profile, { system: "SYS", history: history1 }, new AbortController().signal, () => {}, () => {}, new Set(), { plannerThread, hostSessionId: "s1" });
  assert.equal(r1.details.status, "answered");
  const turn1Prefix = structuredClone(plannerRequests.at(-1).messages);

  // Turn 2: Prefix matches Turn 1 byte-for-byte, E1 reused with 0 new reads
  mode = "turn2"; step = 0;
  const history2 = [...history1, assistantMsg("note=AAA", 2), { role: "user", content: "What is inside note.txt?", timestamp: 3 }];
  const r2 = await runTask(ctx, profile, { system: "SYS", history: history2 }, new AbortController().signal, () => {}, () => {}, new Set(), { plannerThread, hostSessionId: "s1" });
  assert.equal(r2.details.status, "answered");
  assert.equal(r2.details.operations.length, 0);
  const turn2Req = plannerRequests.at(-1).messages;
  assert.deepEqual(turn2Req.slice(0, turn1Prefix.length), turn1Prefix);
  assert.equal(turn2Req[turn1Prefix.length].role, "assistant");
  assert.equal(turn2Req[turn1Prefix.length + 1].role, "toolResult");
  assert.equal(turn2Req[turn1Prefix.length + 1].toolName, "answer_directly");

  // Turn 3: Equal-length disk mutation invalidates E1, warns Planner, assigns monotonic E2
  writeFileSync(join(cwd, "note.txt"), "BBB");
  mode = "turn3"; step = 0;
  const history3 = [...history2, assistantMsg("Still AAA", 4), { role: "user", content: "Re-read note.txt", timestamp: 5 }];
  const r3 = await runTask(ctx, profile, { system: "SYS", history: history3 }, new AbortController().signal, () => {}, () => {}, new Set(), { plannerThread, hostSessionId: "s1" });
  assert.equal(r3.details.status, "answered");
  assert.equal(r3.content[0].text, "Now BBB");
  assert.deepEqual(r3.details.operations.map(o => o.id), ["E2"]);
  assert.match(JSON.stringify(plannerRequests.at(-3).messages), /Workspace update: previously read files changed.*note\.txt/);

  // Turn 4: Delegate submit_plan -> isolated executor -> review accepts
  mode = "turn4-delegate"; step = 0;
  const history4 = [...history3, assistantMsg("Now BBB", 6), { role: "user", content: "Update note.txt to CCC", timestamp: 7 }];
  const r4 = await runTask(ctx, profile, { system: "SYS", history: history4 }, new AbortController().signal, () => {}, () => {}, new Set(), { plannerThread, hostSessionId: "s1" });
  assert.equal(r4.details.status, "accepted");

  // Turn 5: PlannerThread sees compact submit_plan outcome and workspace update for note.txt, never raw executor steps
  mode = "turn5"; step = 0;
  const history5 = [...history4, assistantMsg("Updated to CCC", 8), { role: "user", content: "What happened last turn?", timestamp: 9 }];
  const r5 = await runTask(ctx, profile, { system: "SYS", history: history5 }, new AbortController().signal, () => {}, () => {}, new Set(), { plannerThread, hostSessionId: "s1" });
  assert.equal(r5.details.status, "answered", r5.content[0].text);
  assert.deepEqual(r5.details.operations.map(op => op.id), ["E5"], "keep executor and review receipts unique on follow-up");
  const turn5Text = JSON.stringify(plannerRequests.at(-1).messages);
  const submitResult = plannerRequests.at(-1).messages.find(m => m.role === "toolResult" && m.toolName === "submit_plan");
  assert.ok(submitResult);
  const submitPayload = JSON.parse(submitResult.content[0].text);
  assert.equal(submitPayload.status, "accepted");
  assert.match(submitPayload.executorSummary, /EXEC_SECRET_STEP/);
  assert.equal(plannerRequests.at(-1).messages.some(m => m.role === "toolResult" && m.toolName === "write"), false);
  assert.match(turn5Text, /Workspace update:.*note\.txt/);

  // Turn 6: Divergent history (/tree or /compact) resets PlannerThread back to E1
  mode = "turn6-branched"; step = 0;
  const history6 = [{ role: "user", content: "Branched turn", timestamp: 10 }];
  const r6 = await runTask(ctx, profile, { system: "SYS", history: history6 }, new AbortController().signal, () => {}, () => {}, new Set(), { plannerThread, hostSessionId: "s1" });
  assert.equal(r6.details.status, "answered");
  assert.deepEqual(r6.details.operations.map(o => o.id), ["E1"]);

  // Turn 7 -> Steer abort invalidates PlannerThread; Turn 8 resets cleanly to E1
  mode = "turn7-steer"; step = 0;
  const steerCtrl = new AbortController();
  const origExec = ctx.executeTool;
  const history7 = [...history6, assistantMsg("Branched fresh", 11), { role: "user", content: "Do work", timestamp: 12 }];
  // Trigger steer via executor throwing SteerAbortError while signal aborts
  steerCtrl.abort(new SteerAbortError("USER_STEERED"));
  const r7 = await runTask(ctx, profile, { system: "SYS", history: history7 }, steerCtrl.signal, () => {}, () => {}, new Set(), { plannerThread, hostSessionId: "s1" });
  assert.equal(r7.details.status, "steered");
  assert.equal(plannerThread.isActive, false);

  mode = "turn8-after-steer"; step = 0;
  const history8 = [...history7, { role: "user", content: "Continue cleanly", timestamp: 13 }];
  const r8 = await runTask(ctx, profile, { system: "SYS", history: history8 }, new AbortController().signal, () => {}, () => {}, new Set(), { plannerThread, hostSessionId: "s1" });
  assert.equal(r8.details.status, "answered");
  assert.deepEqual(r8.details.operations.map(o => o.id), ["E1"]);
  void origExec;
});

test("follow-ups refresh listings and files changed during the original read", async t => {
  const cwd = tempDir(t);
  writeFileSync(join(cwd, "note"), "old");
  const models = { planner: model("planner", 32000), executor: model("executor", 32000) };
  const profile = { ...models, maxRepairRounds: 0, deadlineSeconds: 0 };
  const thread = new PlannerThread();
  const answer = (text, refs) => call("answer_directly", { answer: text, evidence: refs });
  const script = [
    [read("@note"), call("ls", { path: "." })], answer("Old view", ["E1", "E2"]),
    answer("Stale listing", ["E2"]), answer("Stale content", ["E1"]),
    read("@note"), answer("new", ["E3"]),
  ];
  let queries = 0;
  const ctx = {
    cwd, tools: ["read", "ls"].map(name => ({ name, description: name, parameters: { type: "object" } })),
    modelRegistry: {
      find: (_, id) => models[id],
      streamSimple: current => ({ result: async () => reply(current, script[queries++]) }),
    },
    executeTool: async (name, args) => {
      if (name === "ls") return toolOutcome(name, args, "note");
      const path = join(cwd, "note");
      const text = readFileSync(path, "utf8");
      if (text === "old") writeFileSync(path, "new");
      return toolOutcome(name, args, text);
    },
  };
  const run = history => runTask(ctx, profile, { system: "Fixture", history }, new AbortController().signal,
    () => {}, () => {}, new Set(), { plannerThread: thread });
  const first = await run(history);
  assert.equal(first.content[0].text, "Old view");
  const previous = { ...reply(models.planner, [{ type: "text", text: first.content[0].text }]), stopReason: "stop" };
  const next = await run([...history, previous, { role: "user", content: "Check again", timestamp: 1 }]);
  assert.equal(next.content[0].text, "new");
  assert.equal(queries, 6);
});

test("provider retry waits honor the server delay, record thrown attempts and have one owner", async t => {
  const cwd = tempDir(t);
  const models = { planner: model("planner", 32000), executor: model("executor", 32000) };
  const profile = { ...models, maxRepairRounds: 0, deadlineSeconds: 0 };
  const ctx = { cwd, tools: [], modelRegistry: { find: (_, id) => models[id] } };
  const run = async (delay, limit, maxRetries) => {
    const updates = [];
    let calls = 0;
    ctx.modelRegistry.streamSimple = (current, _context, options) => {
      assert.equal(options.maxRetries, 0);
      if (++calls === 1) {
        options.onResponse({ status: 429, headers: { "retry-after-ms": String(delay) } }, current);
        throw Error("429 rate limit");
      }
      return { result: async () => reply(current, call("answer_directly", { answer: "Done" })) };
    };
    const result = await runTask(ctx, profile, { system: "Fixture", history }, new AbortController().signal,
      () => {}, a => updates.push(a), new Set(), { hostStreamOptions: { maxRetries, maxRetryDelayMs: limit } });
    assert.equal(result.details.callMetrics.length, calls);
    assert.equal(result.details.callMetrics[0].stopReason, "error");
    assert.equal(result.details.callMetrics[0].firstEventMs, undefined);
    return { result, updates, calls };
  };
  const retry = await run(20, 50, 1);
  assert.equal(retry.result.content[0].text, "Done");
  assert.equal(retry.calls, 2);
  assert.ok(retry.updates.some(a => a.retrying?.attempt === 1 && a.retrying.maxAttempts === 1 && a.retrying.retryAt));
  const capped = await run(80, 50, 1);
  assert.equal(capped.calls, 1);
  assert.match(capped.result.content[0].text, /80ms.*50ms/);
  assert.equal(capped.updates.some(a => a.retrying), false);
  assert.equal((await run(20, 50, 0)).calls, 1);
});

test("slow tools publish elapsed-time updates without extra model calls, and clear phase budgets at handoff", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 5000 });
  const cwd = tempDir(t);
  const models = { planner: model("planner", 32000), executor: model("executor", 8000) };
  const script = [call("submit_plan", plan), read("file"), report(),
    call("finish_review", { verdict: "accept", checks: [{ criterion: "C1", evidence: ["E1"] }], message: "Done" })];
  const activities = [];
  const ctx = { cwd, tools: [{ name: "read", description: "read", parameters: { type: "object" } }],
    modelRegistry: { find: (_, id) => models[id], streamSimple: current => ({ result: async () => reply(current, script.shift()) }) },
    executeTool: async (name, args) => {
      t.mock.timers.tick(4000);
      return toolOutcome(name, args, "ok");
    },
  };
  const result = await runTask(ctx, { ...models, maxRepairRounds: 0, deadlineSeconds: 0 },
    { system: "Fixture", history }, new AbortController().signal, () => {}, activity => activities.push(activity));
  assert.equal(result.details.status, "accepted", result.content[0].text);
  assert.equal(result.details.callMetrics.length, 4);
  const toolWait = activities.filter(a => a.operation === "read file");
  assert.ok(toolWait.length >= 2);
  assert.ok(toolWait.every(a => a.operationStartedAt === 5000));
  const before = activities.length;
  t.mock.timers.tick(10000);
  assert.equal(activities.length, before);
  for (const stage of ["execute", "review"]) assert.equal(activities.find(a => a.stage === stage).currentBudget, undefined);
});

test("the default review budget returns the fourth revise verdict after three repairs", async t => {
  const { defaults } = await import("../src/settings.ts");
  const models = { planner: model("planner", 32000), executor: model("executor", 32000) };
  const ctx = {
    cwd: tempDir(t), tools: [],
    modelRegistry: {
      find: (_, id) => models[id],
      streamSimple: (current, context) => ({
        result: async () => {
          if (current === models.executor) return reply(current, report());
          if (context.tools.some(tool => tool.name === "submit_plan")) return reply(current, call("submit_plan", plan));
          return reply(current, call("finish_review", { verdict: "revise", message: "Missing verification.", checks: [] }));
        },
      }),
    },
  };
  const result = await runTask(ctx, { ...defaults, ...models }, { system: "Fixture", history },
    new AbortController().signal, () => {}, () => {});
  assert.equal(result.details.status, "partial");
  assert.equal(result.details.verdict, "revise");
  assert.equal(result.details.repairRounds, 3);
  assert.equal(result.details.callMetrics.filter(c => c.stage === "review").length, 4);
});
