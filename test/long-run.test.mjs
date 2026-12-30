import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { estimateContextTokens, estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { appendStageExchange, collectIntactEvidenceIds, createStageContextState, prepareRoleRequest } from "../src/context.ts";
import { requiredCommandsForPlan } from "../src/criteria.ts";
import { checkReview, DEDUP_READ_MIN_CHARS, EvidenceLedger, READ_TOOLS, ReadLoopTracker } from "../src/evidence.ts";
import { t as messages } from "../src/i18n.ts";
import { PlannerThread } from "../src/planner-thread.ts";
import { runTask } from "../src/run.ts";
import { buildStageConfig } from "../src/stage-config.ts";
import { steeringHandoff } from "../src/steering.ts";
import { captureTaskSnapshot } from "../src/task-input.ts";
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

test("malformed tool arguments report the actual failing tool without exposing credentials or dispatching", async t => {
  const steps = Array.from({ length: 3 }, () => ({
    ...call("bash", { command: "check" }),
    argumentsError: "Invalid input --client-secret 'PRIVATE VALUE' --token=HIDDEN\nInternal trace",
  }));
  const { result, dispatched } = await drive(t, steps, () => assert.fail("invalid call was dispatched"));
  assert.equal(result.details.status, "partial");
  assert.deepEqual(dispatched, []);
  assert.match(result.content[0].text, /bash.*Invalid input.*\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|HIDDEN|Internal trace|submit_work/);
});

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

/** Drive the plan stage with an interrupted dispatch and scripted recovery calls. */
async function recoveryRun(t, respond, snapshot, window = 8000) {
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
  const result = await runTask(ctx, profile, { ...snapshot, system: "Fixture" },
    new AbortController().signal, () => {}, () => {});
  return { result, requests, calls };
}

function commandLookupRun(t, respond, command, window) {
  return recoveryRun(t, respond, { history, interruptedCommand: { evidenceId: "E1", tool: "bash", command } }, window);
}

function interruptedWrite(target) {
  return {
    role: "toolResult", toolName: "orchestrate_run", toolCallId: "previous", timestamp: 0,
    content: [{ type: "text", text: "Optional public summary" }],
    details: { status: "steered", operations: [
      { id: "E1", tool: "custom_write", state: "interrupted", interruptedTarget: target },
    ] },
  };
}

test("consecutive steers preserve individual targets across history eviction without replay or false evidence", async t => {
  const targets = ["x".repeat(1023) + "👩‍💻目录/测试.json", "https://example.invalid/" + "报告".repeat(820)];
  const prior = [interruptedWrite(targets[0]), ...history, interruptedWrite(targets[1]),
    { role: "user", content: "PADDING " + "earlier ".repeat(8000), timestamp: 1 }, ...history];
  const snapshot = captureTaskSnapshot(prior);
  const recovered = ["", ""];
  let index = 0;
  let offset = 0;
  const { result, requests } = await recoveryRun(t, (i, context) => {
    assert.ok(i < 6);
    assert.ok(visibleTools(context).includes("read_interrupted_target"));
    assert.ok(!context.messages.some(m => m.content === messages().run.commandPageRepeat));
    if (i === 0) {
      const packed = JSON.stringify(context.messages);
      assert.match(packed, /outcome unknown.*read_interrupted_target for 2 targets/);
      assert.doesNotMatch(packed, /PADDING|Optional public summary|example\.invalid|目录/);
    } else {
      const page = JSON.parse(context.messages.at(-1).content[0].text);
      assert.equal(page.outcome, "unknown");
      assert.equal(page.previousEvidenceId, "E1");
      assert.equal(page.offset, offset);
      assert.ok(page.chunk.isWellFormed() && page.chunk.length > 0 && page.chunk.length <= 1024);
      recovered[index] += page.chunk;
      if (page.nextOffset === null) {
        index++;
        offset = 0;
      } else {
        offset = page.nextOffset;
        assert.equal(offset, recovered[index].length);
      }
    }
    return index === targets.length ? call("answer_directly", { answer: "Recovered." })
      : call("read_interrupted_target", { index, offset, limit: 1024 });
  }, snapshot);
  assert.equal(result.details.status, "answered", result.content[0].text);
  assert.equal(requests.length, 5);
  assert.deepEqual(recovered, targets);
  assert.deepEqual(result.details.operations, []);
  assert.doesNotMatch(JSON.stringify(result), /example\.invalid|目录/);
  const settled = { ...interruptedWrite(""), details: result.details };
  assert.equal(captureTaskSnapshot([...prior, settled, ...history]).interruptedTargets, undefined);
});

test("recovery pages reject invalid offsets and keep shell and custom targets separate from host tools", () => {
  const interruptedCommand = { evidenceId: "E2", tool: "bash", command: "a😀b" };
  const interruptedTargets = [{ evidenceId: "E1", tool: "write", target: "长".repeat(1025) }];
  const { lookups } = steeringHandoff(interruptedCommand, interruptedTargets);
  const shell = args => lookups.get("read_interrupted_command").read(call("read_interrupted_command", args));
  assert.equal(JSON.parse(shell({ limit: 2 }).text).nextOffset, 1);
  assert.equal(JSON.parse(shell({ offset: 1, limit: 2 }).text).chunk, "😀");
  assert.throws(() => shell({ offset: 1, limit: 1 }), /Increase limit/);
  assert.throws(() => shell({ offset: 2 }), /splitting a character/);
  assert.throws(() => shell({ offset: 5 }), /beyond/);
  assert.throws(() => lookups.get("read_interrupted_target").read(call("read_interrupted_target", { index: 1 })), /target index/);
  const role = model("role", 8000);
  const ctx = { tools: [...lookups.values()].map(l => l.tool), modelRegistry: { find: () => role } };
  for (const kind of ["plan", "execute", "review"]) {
    const config = buildStageConfig(ctx, { planner: role, executor: role },
      { system: "Fixture", history, interruptedCommand, interruptedTargets }, new Set(lookups.keys()), kind);
    assert.equal(config.allowedHostToolNames.size, 0);
    assert.equal(config.tools.filter(t => lookups.has(t.name)).length, kind === "plan" ? 2 : 0);
  }
});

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
    assert.ok(!requests[1].messages.some(m => m.content === messages().run.commandPageRepeat));
    assert.ok(requests[2].messages.some(m => m.content === messages().run.commandPageRepeat));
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
  assert.ok(requests[3].messages.some(m => m.content === messages().run.commandPageRepeat));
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
  assert.ok(!requests.some(request => request.messages.some(m => m.content === messages().run.commandPageRepeat)));
  assert.ok(requests.every(request => visibleTools(request).includes("read_interrupted_command")));
  assert.deepEqual(result.details.operations, []);
});

function ledgerCall(ledger, options) {
  return ledger.executeAndRecordTool({
    nodeIndex: 0, isReadAllowed: name => READ_TOOLS.has(name), acceptsImages: false,
    readTracker: new ReadLoopTracker(), signal: new AbortController().signal, onStart: () => {}, ...options,
  });
}

test("masked command previews preserve exact dispatch, receipt validation and steering recovery", async t => {
  const command = "check --api-key PRIVATE_FIXTURE";
  const ledger = new EvidenceLedger();
  const controller = new AbortController();
  const ctx = {
    cwd: tempDir(t),
    async executeTool(name, args) {
      assert.equal(args.command, command);
      if (ledger.entries.length) controller.abort(new SteerAbortError());
      return toolOutcome(name, args, "passed", { metadata: { exit_code: 0 } });
    },
  };
  const execute = () => ledgerCall(ledger, { ctx, toolCall: call("bash", { command }), signal: controller.signal,
    onStart: label => assert.doesNotMatch(label, /PRIVATE/) });
  await execute();
  const review = { verdict: "accept", message: "OK", checks: [{ criterion: "C1", evidence: ["E1"] }] };
  const verify = command => ledger.validateReview(review, { ...plan, criteria: ["Checks pass"],
    requiredCommands: [{ criterion: "C1", tool: "bash", command }] });
  verify(command);
  assert.throws(() => verify("check --api-key [redacted]"));
  assert.doesNotMatch(JSON.stringify(ledger.operations), /PRIVATE/);
  await assert.rejects(execute(), err => err === controller.signal.reason);
  assert.doesNotMatch(ledger.formatRecentActions(messages().run), /PRIVATE/);
  assert.equal(ledger.operations[1].interruptedCommand, command);
  const previous = interruptedWrite("ok.txt");
  previous.details.operations.push(null, ...ledger.operations, null);
  const snapshot = captureTaskSnapshot([previous]);
  assert.equal(snapshot.interruptedTargets[0].target, "ok.txt");
  assert.equal(snapshot.interruptedCommand.command, command);
});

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
    assert.equal(ledger.operations[0].workspaceEffect, "unknown");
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
  const prepare = (limit = window) => prepareRoleRequest({
    model: current, systemPrompt: "Fixture", tools: [], history,
    handoff: "Handoff", state, window: limit,
  });
  const prefix = prepare().context.messages;
  let request;
  let latestId;
  for (let i = 0; i < 60; i++) {
    latestId = `E${i + 1}`;
    const tc = read(`file-${i}`);
    const toolResult = {
      role: "toolResult", toolCallId: tc.id, toolName: tc.name, isError: false, timestamp: 0,
      content: [{ type: "text", text: JSON.stringify({ evidenceId: latestId, isError: false, output: (`RAW${i}:`).repeat(660) }) }],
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
  assert.equal(result.details.contextReduced, undefined);
  assert.ok(visibleTools(requests[2]).includes("read"));
  assert.deepEqual(visibleTools(requests[3]), ["submit_work"]);
  const folded = requests[2].messages.map(resultEnvelope).filter(e => e?.outputReduced).map(e => e.output);
  assert.deepEqual(folded, ["[Unchanged content already shown in E1]", "[Unchanged content already shown in E2]"]);
});

test("a new large read cannot leave other results in its batch pointing to shortened copies", async t => {
  const text = name => "BEGIN_" + name + " " + "x".repeat(name === "large" ? 6300 : 2300) + " END_" + name;
  const steps = [[read("a"), read("b")], [read("a"), read("b"), read("large")], report()];
  const { result, requests } = await drive(t, steps, (name, args) => toolOutcome(name, args, text(args.path)), 3000);
  assert.equal(result.details.status, "accepted", result.content[0].text);
  assert.deepEqual([...collectIntactEvidenceIds(requests[1].messages)], ["E1", "E2"]);
  const final = requests[2].messages;
  assertPaired(final);
  const latest = final.map(resultEnvelope).filter(Boolean).slice(-3);
  assert.deepEqual(latest.map(record => record.evidenceId), ["E3", "E4", "E5"]);
  assert.match(latest[0].output, /^BEGIN_a .* END_a$/s);
  assert.match(latest[1].output, /^BEGIN_b .* END_b$/s);
  assert.equal(latest[2].output, text("large"));
  assert.equal(latest[0].outputReduced, true);
  assert.ok(collectIntactEvidenceIds(final).has("E5"));
  assert.ok(visibleTools(requests[2]).includes("read"));
});

test("overflow repacking recovers folded text under the new ID without reviving dropped source messages", () => {
  const state = createStageContextState();
  const current = model("executor", 12000);
  const first = "AAA " + "文档📚".repeat(1800) + " ZZZ";
  function add(id, output, prior) {
    const tool = read("doc.txt");
    const envelope = { evidenceId: id, output, isError: false, ...(prior ? { outputReduced: true } : {}) };
    appendStageExchange(state, [reply(current, tool), {
      role: "toolResult", toolName: "read", toolCallId: tool.id, timestamp: 0, isError: false,
      content: [{ type: "text", text: JSON.stringify(envelope) }],
    }], [id], prior && new Map([[id, prior]]));
  }
  const pack = window => prepareRoleRequest({ model: current, systemPrompt: "SYS", tools: [], history, handoff: "Plan", state, window });
  add("E1", first);
  add("E2", "[Unchanged content already shown in E1]", "E1");
  const before = pack(12000);
  assert.equal(resultEnvelope(before.context.messages.at(-1)).outputReduced, true);
  assert.deepEqual([...before.intactEvidenceIds], ["E1"]);
  const after = pack(1600);
  assertPaired(after.context.messages);
  assert.ok(after.estimatedInput + after.maxTokens <= 1600);
  const latest = resultEnvelope(after.context.messages.at(-1));
  assert.equal(latest.evidenceId, "E2");
  assert.match(latest.output, /^AAA .*abbreviated.* ZZZ$/s);
  assert.equal(latest.outputReduced, true);
  assert.equal(after.intactEvidenceIds.size, 0);
  assert.doesNotMatch(JSON.stringify(after.context.messages), /Unchanged content/);
  assert.equal(state.groups.at(-1).folded, undefined);
  assert.ok(!JSON.stringify(state).includes(first));
  assert.ok(!JSON.stringify(pack(12000)).includes(first));
  assert.equal(resultEnvelope(before.context.messages.at(-1)).outputReduced, true);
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

test("a nonzero structured shell exit code is a failure even if a host omits its error flag", async t => {
  for (const name of ["bash", "powershell", "read"]) {
    const ledger = new EvidenceLedger();
    const ctx = { cwd: tempDir(t), executeTool: async (name, args) =>
      toolOutcome(name, args, "output that looks successful", { metadata: { exit_code: 17 } }) };
    const result = await ledgerCall(ledger, { ctx, toolCall: call(name, name === "read" ? { path: "a" } : { command: "probe" }) });
    assert.equal(result.isError, name !== "read");
    assert.equal(result.record.error, name !== "read");
    assert.equal(ledger.operations[0].error, name !== "read");
    assert.equal(ledger.operations[0].exitCode, name === "read" ? undefined : 17);
    if (name !== "read") {
      assert.match(result.record.result, /exit_code=17/);
      assert.equal(result.record.commandDigest, undefined);
      assert.throws(() => ledger.validateReview({ verdict: "accept", message: "OK", checks: [{ criterion: "C1", evidence: ["E1"] }] }, plan));
    }
  }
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
    assert.ok(res.content[0].text.startsWith(messages().run.notAcceptedPrefix));
    assert.match(res.content[0].text, /STREAM_BOOM/);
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

test("a follow-up hashes each historical image once and checks a replaced attachment before reuse", async t => {
  const cwd = tempDir(t);
  const plannerThread = new PlannerThread();
  const role = model("text-only", 8000);
  const requests = [];
  const ctx = {
    cwd, tools: [],
    modelRegistry: {
      find: () => role,
      streamSimple: (current, context) => ({ result: async () => {
        requests.push(context);
        return reply(current, call("answer_directly", { answer: "OK" }));
      } }),
    },
  };
  const profile = { planner: role, executor: role, deadlineSeconds: 0, maxRepairRounds: 0 };
  let reads = 0;
  let data = "YWJj";
  const image = { type: "image", mimeType: "image/png", get data() { reads++; return data; } };
  const transcript = [{ role: "user", content: [image], timestamp: 0 }];
  const previous = () => ({ ...reply(role, { type: "text", text: "OK" }), stopReason: "stop" });
  async function turn() {
    transcript.push(previous(), ...history);
    const result = await runTask(ctx, profile, { system: "Test", history: [...transcript] },
      new AbortController().signal, () => {}, () => {}, new Set(), { plannerThread, hostSessionId: "host" });
    assert.equal(result.details.status, "answered", result.content[0].text);
    assert.equal(reads, requests.length);
    return requests.at(-1).messages.some(m => m.role === "toolResult" && m.toolName === "answer_directly");
  }
  assert.equal(await turn(), false);
  assert.equal(await turn(), true);
  data = "ZGVm";
  assert.equal(await turn(), false, "changed data on the same object invalidates the old private exchanges");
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
    answer("Listing only", ["E2"]),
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
  // Even the initial answer must reject a file which changed while read() was running.
  assert.equal(first.content[0].text, "Listing only");
  assert.equal(queries, 3);
  const previous = { ...reply(models.planner, [{ type: "text", text: first.content[0].text }]), stopReason: "stop" };
  const next = await run([...history, previous, { role: "user", content: "Check again", timestamp: 1 }]);
  assert.equal(next.content[0].text, "new");
  assert.equal(queries, 7);
});

test("provider errors preserve the stage, mask credentials and never deliver a truncated answer", async t => {
  const cwd = tempDir(t);
  const models = { planner: model("planner", 32000), executor: model("executor", 32000) };
  const run = async streamSimple => {
    const updates = [];
    const ctx = { cwd, tools: [], modelRegistry: { find: (_, id) => models[id], streamSimple } };
    const result = await runTask(ctx, { ...models, maxRepairRounds: 0, deadlineSeconds: 0 },
      { system: "Fixture", history }, new AbortController().signal, () => {}, a => updates.push(a),
      new Set(), { hostStreamOptions: { maxRetries: 1 } });
    assert.equal(result.details.status, "partial");
    assert.doesNotMatch(JSON.stringify([updates, result]), /PRIVATE|INCOMPLETE/);
    return { result, updates };
  };
  const thrown = await run((_model, _context, options) => {
    options.onResponse({ status: 429, headers: { "Retry-After-Ms": "0" } });
    throw "Bearer PRIVATE";
  });
  assert.equal(thrown.updates.filter(update => update.retrying).length, 1);
  assert.match(thrown.result.content[0].text, /fixture\/planner.*429/);
  assert.equal(thrown.result.details.callMetrics[1].retryAttempt, 1);
  const once = await run((_model, _context, options) => {
    options.onResponse({ status: 503, headers: { "X-Should-Retry": "FaLsE" } });
    throw new Error("Service unavailable");
  });
  assert.equal(once.result.details.totals.planner.calls, 1);
  const cutoff = await run(model => ({ result: async () => ({
    ...reply(model, call("answer_directly", { answer: "INCOMPLETE" })), stopReason: "length",
  }) }));
  assert.match(cutoff.result.content[0].text, /output limit|输出上限/);
  const overflow = await run(model => ({ result: async () => ({
    ...reply(model, []), stopReason: "error", errorMessage: "maximum context length is 8192 tokens",
  }) }));
  assert.equal(overflow.result.details.totals.planner.calls, 3);
  assert.match(overflow.result.content[0].text, /after compression|压缩后/);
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

for (const [window, length] of [[32000, 60000], [3000, 18000]]) {
  test(`repeating the same abbreviated read converges without pretending it was complete (${window})`, async t => {
    const steps = [read("huge.txt"), read("huge.txt"), read("huge.txt"), report()];
    const { result, requests, dispatched } = await drive(t, steps, (name, args) =>
      toolOutcome(name, args, "START" + "x".repeat(length) + "END"), window);
    assert.equal(result.details.status, "accepted", result.content[0].text);
    assert.equal(dispatched.length, 3);
    assert.equal(result.details.contextReduced, true);
    assert.deepEqual([...collectIntactEvidenceIds(requests[1].messages)], []);
    assert.match(JSON.stringify(requests[2].messages), /narrower|offset/);
    assert.ok(visibleTools(requests[2]).includes("read"));
    assert.deepEqual(visibleTools(requests[3]), ["submit_work"]);
    assert.doesNotMatch(JSON.stringify(requests), /Unchanged content already shown/);
  });
}

test("changing the range or content of a large read allows continued exploration", async t => {
  const steps = [read("huge.txt"), read("huge.txt"), read("huge.txt"), read("huge.txt"),
    call("read", { path: "huge.txt", offset: 42, limit: 1 }), read("marker"), report()];
  const { result, requests, dispatched } = await drive(t, steps, (name, args, _cwd, n) =>
    toolOutcome(name, args, n <= 4 ? "x".repeat(18000) + (n > 2 ? "new" : "old") : "ok"), 3000);
  assert.equal(result.details.status, "accepted", result.content[0].text);
  assert.equal(dispatched.length, 6);
  assert.ok(requests.every(req => visibleTools(req).includes("read")));
});

test("budget errors use the active retry window and reserve no notice for a single intact request", () => {
  const current = model("small", 4096);
  const prepare = (length, window) => prepareRoleRequest({
    model: current, systemPrompt: "Fixture", tools: [], history: [{ role: "user", content: "x".repeat(length), timestamp: 0 }],
    handoff: "Answer", state: createStageContextState(), window,
  });
  // This custom transport has a window smaller than the SDK safety margin.
  // Find the exact native token boundary without encoding a chars/token constant.
  const overhead = prepare(0, 4096).estimatedInput;
  const capacity = current.contextWindow - current.maxTokens;
  let length = 0;
  while (estimateTextTokens("x".repeat(length + 1)) <= capacity - overhead) length++;
  const atLimit = prepare(length, 4096);
  assert.equal(atLimit.contextReduced, false);
  assert.equal(atLimit.estimatedInput, capacity);
  assert.equal(atLimit.maxTokens, current.maxTokens);
  assert.throws(() => prepare(length + 1, 4096));
  for (const window of [4096, 2252]) {
    const usable = window;
    const reserve = current.maxTokens;
    assert.throws(() => prepare(20000, window), error => {
      for (const value of ["fixture/small", "4096", window, reserve, usable - reserve, "/orchestrator"]) {
        assert.ok(error.message.includes(String(value)), error.message);
      }
      assert.equal(/overflow retry|溢出重试/i.test(error.message), window < current.contextWindow);
      return true;
    });
  }
});

test("context packing uses the available space for CJK, JSON escapes and emoji without splitting surrogate pairs", () => {
  const current = { ...model("p", 4096), maxTokens: 512 };
  for (const raw of [
    "中文设计说明".repeat(3300), "x" + "🐱".repeat(10000) + "y", "\"\\\n".repeat(10000),
    "标题".repeat(2000) + "x".repeat(19000) + "中文".repeat(2000),
  ]) {
    const state = createStageContextState();
    const tc = read("note.md");
    const output = "START" + raw + "END";
    appendStageExchange(state, [reply(current, tc), {
      role: "toolResult", toolName: "read", toolCallId: tc.id, timestamp: 0, isError: false,
      content: [{ type: "text", text: JSON.stringify({ evidenceId: "E1", isError: false, output }) }],
    }]);
    const request = prepareRoleRequest({ model: current, systemPrompt: "Fixture", tools: [], history, handoff: "Read", state });
    const envelope = resultEnvelope(request.context.messages.at(-1));
    assert.equal(envelope.outputReduced, true);
    assert.equal(envelope.output.isWellFormed(), true);
    assert.match(envelope.output, /^START.+abbreviated.+END$/s);
    assert.ok(envelope.output.length > 3000);
    assert.ok(request.estimatedInput > 3200);
    assert.equal(request.estimatedInput, estimateContextTokens(normalizeContext(request.context)).tokens);
    assert.equal(request.maxTokens, current.maxTokens);
    assert.ok(request.estimatedInput + request.maxTokens <= current.contextWindow);
    assert.equal(request.intactEvidenceIds.size, 0);
    assertPaired(request.context.messages);
  }
});

test("oversize fresh reads displace optional history, and omitting oversized tool images restores useful text", () => {
  const current = { ...model("p", 4096), input: ["text", "image"], maxTokens: 512 };
  const previous = { role: "user", content: "a".repeat(10240), timestamp: 1 };
  for (const withImage of [true, false]) {
    const state = createStageContextState();
    const prepare = () => prepareRoleRequest({
      model: current, systemPrompt: "Fixture", tools: [], history: [previous, ...history],
      handoff: "Read", state,
    });
    assert.ok(prepare().context.messages.includes(previous));
    const tc = read("note.md");
    const output = withImage ? "REPORT.".repeat(500) : "中文设计说明".repeat(3300);
    const content = [{ type: "text", text: JSON.stringify({ evidenceId: "E1", isError: false, output }) }];
    if (withImage) content.push({ type: "image", mimeType: "image/png", data: "A".repeat(2_000_000) });
    appendStageExchange(state, [reply(current, tc), {
      role: "toolResult", toolName: "read", toolCallId: tc.id, timestamp: 0, isError: false, content,
    }]);
    const request = prepare();
    const last = request.context.messages.at(-1);
    const envelope = resultEnvelope(last);
    assert.equal(last.content.length, 1);
    assert.equal(envelope.outputReduced, true);
    if (withImage) {
      assert.ok(envelope.output.startsWith(output));
      assert.match(envelope.output, /images omitted/);
    } else assert.ok(envelope.output.length > 3000);
    assert.equal(request.estimatedInput, estimateContextTokens(normalizeContext(request.context)).tokens);
    assert.equal(request.maxTokens, current.maxTokens);
    assert.ok(request.estimatedInput + request.maxTokens <= current.contextWindow);
    assert.equal(request.intactEvidenceIds.size, 0);
    assertPaired(request.context.messages);
  }
});

test("a whitespace work report needs correction before review and does not repeat the tool", async t => {
  const { result, requests, dispatched } = await drive(t, [read("a"), call("submit_work", { summary: " \n  " }), report()],
    (name, args) => toolOutcome(name, args, "Checked"));
  assert.equal(result.details.status, "accepted", result.content[0].text);
  assert.equal(dispatched.length, 1);
  assert.equal(requests.length, 3);
  assert.match(JSON.stringify(requests[2].messages), /non-empty work summary/);
});

test("Pi receives consecutive reads together without crossing writes, shell commands or sequential tools", async t => {
  const models = { planner: model("planner", 32000), executor: model("executor", 32000) };
  const batch = [
    read("a"), call("grep", { pattern: "a" }), call("lookup", { query: "a" }),
    call("find", { pattern: "b" }), call("ls", { path: "." }), read("b"),
    call("write", { path: "b", content: "changed" }),
    read("b"), call("lookup", { query: "b" }),
    call("bash", { command: "check" }),
    read("c"), read("d"), call("serial_lookup", {}), read("e"), read("f"),
  ];
  const script = [call("submit_plan", plan), batch, report(), call("finish_review", {
    // Cite the changed file and command. The final unrelated read of f cannot verify b.
    verdict: "accept", message: "Verified.", checks: [{ criterion: "C1", evidence: ["E8", "E10"] }],
  })];
  const groups = [];
  let active = 0;
  let toolResults;
  const ctx = {
    cwd: tempDir(t),
    tools: [...new Set(batch.map(c => c.name))].map(name => ({
      name, description: name, parameters: { type: "object" },
      executionMode: name === "serial_lookup" ? "sequential" : undefined,
    })),
    modelRegistry: {
      find: (_, id) => models[id],
      streamSimple: (current, context) => ({ result: async () => {
        if (current === models.executor) toolResults = context.messages.filter(m => m.role === "toolResult");
        return reply(current, script.shift());
      } }),
    },
    executeTool: async (name, args) => {
      if (active === 0) groups.push([]);
      active++;
      groups.at(-1).push(name);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return toolOutcome(name, args, "ok", { metadata: { exit_code: 0 } });
    },
  };
  // A read-only hint must never turn a known write or shell command into a read.
  const result = await runTask(ctx, { ...models, deadlineSeconds: 0, maxRepairRounds: 0 }, { system: "SYS", history },
    new AbortController().signal, () => {}, () => {}, new Set(["lookup", "serial_lookup", "write", "bash"]));
  assert.equal(result.details.status, "accepted", result.content[0].text);
  assert.deepEqual(groups, [
    ["read", "grep", "lookup", "find", "ls", "read"], ["write"], ["read", "lookup"], ["bash"],
    ["read", "read"], ["serial_lookup"], ["read", "read"],
  ]);
  assert.deepEqual(toolResults.map(m => m.toolCallId), batch.map(c => c.id));
  assert.deepEqual(toolResults.map(m => JSON.parse(m.content[0].text).evidenceId), batch.map((_, i) => "E" + (i + 1)));
  assert.equal(result.details.operations[6].workspaceEffect, "write");
});

test("slow read batches report completed counts, keep a single clock, and publish operations in call order", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 5000 });
  const models = { planner: model("planner", 32000), executor: model("executor", 32000) };
  const updates = [];
  const script = [[read("slow"), read("fast"), read("middle")], call("answer_directly", {
    answer: "Read three files.", evidence: ["E1", "E2", "E3"],
  })];
  const ready = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  const ctx = {
    cwd: tempDir(t),
    tools: [{ name: "read", description: "read", parameters: { type: "object" } }],
    modelRegistry: { find: (_, id) => models[id], streamSimple: current => ({ result: async () => reply(current, script.shift()) }) },
    executeTool: async (name, args) => {
      if (args.path === "slow") await unblock.promise;
      if (args.path === "middle") await ready.promise;
      t.mock.timers.tick(450);
      return toolOutcome(name, args, args.path);
    },
  };
  const result = await runTask(ctx, { ...models, deadlineSeconds: 0, maxRepairRounds: 0 }, { system: "SYS", history },
    new AbortController().signal, () => {}, activity => {
      updates.push(activity);
      if (activity.batchProgress?.completed === 1) ready.resolve();
      if (activity.batchProgress?.completed === 2) unblock.resolve();
    });
  const running = updates.filter(activity => activity.batchProgress);
  assert.deepEqual(running.map(a => a.batchProgress.completed), [0, 1, 2]);
  assert.deepEqual(running.map(a => a.batchProgress.pending), [
    ["read slow", "read fast", "read middle"], ["read slow", "read middle"], ["read slow"],
  ]);
  assert.ok(running.every(a => a.batchProgress.total === 3 && a.operationStartedAt === 5000));
  assert.ok(running.every(a => !a.operations.length));
  assert.equal(result.details.status, "answered", result.content[0].text);
  assert.equal(result.details.durationMs, 1350);
  assert.deepEqual(result.details.operations.map(op => op.target), ["slow", "fast", "middle"]);
  assert.equal(updates.at(-1).batchProgress, undefined);
  assert.equal(updates[0].totals.planner.calls, 0);
});

test("a fast burst followed by one stalled read updates the pending name without waiting for another result", async t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 5000});
  const ledger = new EvidenceLedger();
  const gate = Promise.withResolvers(), updates = [];
  const ctx = {
    cwd: tempDir(t),
    async executeTool(name, args) {
      if (args.path === "slow") await gate.promise;
      return toolOutcome(name, args, "PRIVATE_CONTENT");
    },
  };
  const batch = ledger.executeReadBatch({
    ctx, nodeIndex: 0, signal: new AbortController().signal, readTracker: new ReadLoopTracker(),
    toolCalls: ["one", "two", "three", "four", "slow"].map(read),
    onStart: (name, _, progress) => updates.push({ name, ...progress }),
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].pending.length, 3);
  t.mock.timers.tick(151);
  assert.deepEqual(updates[1], {name: "read slow", pending: ["read slow"], completed: 4, total: 5});
  assert.equal(ledger.operations.length, 0);
  gate.resolve();
  const items = await batch;
  assert.deepEqual(items.map(item => item.record.id), ["E1", "E2", "E3", "E4", "E5"]);
  t.mock.timers.tick(500);
  assert.equal(updates.length, 2);
});

test("headless Node delivers its timeout even when a stalled model is the only pending work", () => {
  const proc = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { runTask } from ${JSON.stringify(new URL("../src/run.ts", import.meta.url))};
    import { taskSignal } from ${JSON.stringify(new URL("../src/deadline.ts", import.meta.url))};
    const model = ${JSON.stringify(model("planner", 32000))};
    const ctx = { mode: "print", cwd: process.cwd(), tools: [], modelRegistry: {
      find: () => model, streamSimple: () => ({ result: () => new Promise(() => {}) }),
    } };
    const profile = { planner: model, executor: model, deadlineSeconds: 0.05, maxRepairRounds: 0 };
    const signal = taskSignal(new AbortController().signal, profile.deadlineSeconds);
    const result = await runTask(ctx, profile, { system: "SYS", history: ${JSON.stringify(history)} }, signal, () => {}, () => {});
    console.log(result.details.status, result.content[0].text);
  `], { encoding: "utf8", timeout: 6000 });
  assert.equal(proc.status, 0, proc.stderr);
  assert.match(proc.stdout, /^partial .*?(timed out|任务超时)/);
});

for (const [tool, n] of [["read", 1], ["read", 8], ["lookup", 1], ["lookup", 8]]) {
  test(`a deadline releases ${n} unresponsive ${tool} call(s) and ignores later completions`, async t => {
    const control = new AbortController();
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const updates = [];
    const models = { planner: model("planner", 32000), executor: model("executor", 32000) };
    let dispatched = 0;
    const ctx = {
      cwd: tempDir(t), tools: [{ name: tool, description: tool, parameters: { type: "object" } }],
      modelRegistry: {
        find: (_, id) => models[id],
        streamSimple: current => ({ result: async () => reply(current, Array.from({ length: n }, (_, i) => call(tool, { path: "file-" + i }))) }),
      },
      executeTool: async (name, args) => {
        dispatched++;
        started.resolve();
        await release.promise;
        return toolOutcome(name, args, "LATE_READ");
      },
    };
    const run = runTask(ctx, { ...models, maxRepairRounds: 0, deadlineSeconds: 0 }, { system: "SYS", history },
      control.signal, () => {}, update => updates.push(update), new Set(["lookup"]));
    await started.promise;
    assert.equal(getEventListeners(control.signal, "abort").length, 1);
    control.abort(new DOMException("Expired", "TimeoutError"));
    const first = await Promise.race([run, new Promise(resolve => setImmediate(resolve, "stuck"))]);
    const count = updates.length;
    release.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.notEqual(first, "stuck");
    assert.equal(first.details.status, "partial");
    assert.match(first.content[0].text, /timed out|任务超时/);
    assert.equal(dispatched, n);
    assert.equal(getEventListeners(control.signal, "abort").length, 0);
    assert.equal(updates.length, count);
    assert.deepEqual(first.details.operations, []);
    assert.doesNotMatch(JSON.stringify([first, updates]), /LATE_READ/);
  });
}

for (const stuckAt of ["iterator", "result"]) {
  test(`steering does not wait for an unresponsive model ${stuckAt} and ignores late output`, async t => {
    const control = new AbortController();
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const updates = [];
    const models = { planner: model("planner", 32000), executor: model("executor", 32000) };
    const ctx = {
      cwd: tempDir(t), tools: [],
      modelRegistry: {
        find: (_, id) => models[id],
        streamSimple: current => ({
          async *[Symbol.asyncIterator]() {
            if (stuckAt === "iterator") {
              started.resolve();
              await release.promise;
              yield { type: "text_delta", delta: "PRIVATE_LATE_DRAFT" };
            }
          },
          async result() {
            started.resolve();
            await release.promise;
            return reply(current, call("answer_directly", { answer: "LATE_ANSWER" }));
          },
        }),
      },
    };
    const run = runTask(ctx, { ...models, maxRepairRounds: 0, deadlineSeconds: 0 }, { system: "SYS", history },
      control.signal, () => {}, update => updates.push(update));
    await started.promise;
    control.abort(new SteerAbortError());
    // Even if the provider keeps its promise pending, the caller must regain control.
    const first = await Promise.race([run, new Promise(resolve => setImmediate(resolve, "stuck"))]);
    const length = updates.length;
    release.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.notEqual(first, "stuck");
    assert.equal(first.details.status, "steered");
    assert.deepEqual(first.details.callMetrics.map(metric => metric.stopReason), ["aborted"]);
    assert.equal(first.details.totals.planner.calls, 1);
    assert.equal(updates.length, length);
    assert.doesNotMatch(JSON.stringify([first, updates]), /PRIVATE_LATE_DRAFT|LATE_ANSWER/);
  });
}

test("very long worker reports cannot crowd out current evidence or required repairs on a small window", async t => {
  const models = { planner: model("planner", 3600), executor: model("executor", 3000) };
  const largeReport = "BEGIN " + "工作报告".repeat(3900) + " END";
  const scripts = [
    call("submit_plan", plan), read("first"), call("submit_work", { summary: largeReport }),
    call("finish_review", { verdict: "revise", message: "Also check second.", checks: [] }),
    read("second"), report(),
    call("finish_review", { verdict: "accept", message: "All done.", checks: [{ criterion: "C1", evidence: ["E2"] }] }),
  ];
  const requests = [];
  const updates = [];
  const ctx = {
    cwd: tempDir(t), mode: "tui", tools: [{ name: "read", description: "read", parameters: { type: "object" } }],
    modelRegistry: {
      find: (_, id) => models[id],
      streamSimple: (current, context) => {
        requests.push(context.messages.map(m => m.content).join("\n"));
        return { result: async () => reply(current, scripts.shift()) };
      },
    },
    executeTool: async (name, args) => toolOutcome(name, args, "OBSERVED_" + args.path),
  };
  const result = await runTask(ctx, { ...models, deadlineSeconds: 0, maxRepairRounds: 1 }, { system: "SYS", history },
    new AbortController().signal, () => {}, update => updates.push(update));
  assert.equal(result.details.status, "accepted", result.content[0].text);
  assert.equal(result.details.repairRounds, 1);
  assert.equal(result.details.timeline[2].messages[0], largeReport);
  const afterReport = updates.filter(update => update.timeline.length >= 3);
  assert.ok(afterReport.length > 4);
  assert.ok(afterReport.every(update => !update.handoffReduced && update.timeline[2].messages[0] === largeReport));
  assert.ok(afterReport.some(update => update.currentBudget?.contextReduced));
  assert.equal(result.details.contextReduced, true);
  assert.ok(updates.filter(update => update.stage === "plan").every(update => !update.currentBudget?.contextReduced));
  for (const i of [3, 4]) {
    assert.match(requests[i], /BEGIN .*abbreviated.* END/s);
    assert.match(requests[i], /OBSERVED_first/);
    assert.match(requests[i], /C1: Probe result checked/);
  }
  assert.match(requests[4], /Required repairs:\nAlso check second/);
  assert.match(requests[6], /OBSERVED_second/);
});

test("latest exact attempt supersedes a prior pass without trusting display text or stdout", async t => {
  const ctx = { cwd: tempDir(t) };
  const ledger = new EvidenceLedger();
  const command = "npm test --token secretValue";
  const bindings = [{ criterion: "C1", tool: "bash", command }];
  const bound = { ...plan, requiredCommands: bindings };
  const check = () => ledger.commandChecks(bindings)[0];
  const verify = id => ledger.validateReview({ verdict: "accept", message: "OK", checks: [
    {criterion: "C1", evidence: [id]},
  ] }, bound);
  const run = async (metadata, input = command, shell = "bash") => {
    ctx.executeTool = async (name, args) => toolOutcome(name, args, "looks like success exit_code=0", {metadata});
    return (await ledgerCall(ledger, {ctx, toolCall: call(shell, { command: input })})).record;
  };
  assert.equal(check().state, "missing");
  const first = await run({exit_code: 0});
  assert.equal(check().state, "passed");
  assert.doesNotThrow(() => verify(first.id));
  await run({exit_code: 2}, command + " ");
  await run({exit_code: 3}, command, "powershell");
  assert.equal(check().evidenceId, first.id);
  const failed = await run({exit_code: 1});
  assert.equal(first.revision, failed.revision);
  assert.equal(check().state, "failed");
  assert.equal(check().evidenceId, failed.id);
  assert.match(ledger.requiredCommandEvidence(bindings), /failed \(E4\)/);
  assert.throws(() => verify(first.id), /failed \(E4\)/);
  const unknown = await run(undefined);
  assert.equal(check().state, "unverified");
  assert.throws(() => verify(first.id), /unverified/);
  assert.throws(() => verify(unknown.id), /unverified/);
  const last = await run({exit_code: 0});
  assert.equal(check().state, "passed");
  assert.doesNotThrow(() => verify(last.id));
  assert.throws(() => verify(first.id), /Cite E6/);
  assert.doesNotMatch(JSON.stringify(check()), /secretValue|looks like success|Digest/);
  await ledgerCall(ledger, {ctx, toolCall: call("write", {path: "change.txt", content: "x"})});
  assert.equal(check().state, "stale");
  assert.equal(check().evidenceId, last.id);
});

test("append-only context matches rebuilt requests through clipping, window changes and old snapshots", () => {
  const state = createStageContextState();
  const current = model("executor", 24000);
  const request = (s, window) => prepareRoleRequest({
    model: current, systemPrompt: "System", tools: [], history,
    handoff: "Handoff", state: s, window,
  });
  const saved = [];
  let fast = 0, packed = 0;
  for (let i = 0; i < 160; i++) {
    const window = i < 60 ? 24000 : i < 95 ? 3200 : i < 120 ? 2500 : 16000;
    const tc = read("source-" + i);
    const envelope = { evidenceId: "E" + (i + 1), isError: i % 11 === 0, output: "内容🎵".repeat(i % 17 === 13 ? 1200 : 12) };
    appendStageExchange(state, [reply(current, tc), {
      role: "toolResult", toolCallId: tc.id, toolName: tc.name, timestamp: i, isError: envelope.isError,
      content: [{type: "text", text: JSON.stringify(envelope)}],
    }], ["E" + (i + 1)]);
    const rebuilt = request(structuredClone(state), window);
    const actual = request(state, window);
    assert.equal(rebuilt.evidenceRepacked, true);
    if (actual.evidenceRepacked) packed++;
    else fast++;
    assert.deepEqual({...actual, evidenceRepacked: true}, rebuilt);
    assert.deepEqual(actual.intactEvidenceIds, collectIntactEvidenceIds(actual.context.messages));
    if (i % 22 === 0) saved.push([actual, structuredClone(actual)]);
  }
  assert.ok(fast > 80 && packed > 6);
  for (const [earlier, snapshot] of saved) assert.deepEqual(earlier, snapshot);
});

test("interleaved failures warn and close the stage without dispatching a sixth failed read", async t => {
  const steps = ["a", "b", "a", "b", "a", "must-not-dispatch"].map(read);
  const { result, dispatched, requests } = await drive(t, steps, (name, args) =>
    toolOutcome(name, args, "missing " + args.path + " --token HIDDEN", {error: true}));
  assert.equal(result.details.status, "partial");
  assert.match(result.content[0].text, /read a.*missing a.*redacted/);
  assert.doesNotMatch(result.content[0].text, /HIDDEN/);
  assert.equal(dispatched.length, 5);
  assert.match(JSON.stringify(requests[3].messages), /Change approach/);
  assert.deepEqual(visibleTools(requests[5]), ["submit_work"]);
});

test("failure tracking counts once per batch and forgets old or changing failures", async t => {
  const steps = [];
  for (let i = 0; i < 4; i++) {
    steps.push([read("retry"), read("retry"), read("retry")]);
    for (let j = 0; j < 9; j++) steps.push(read("different-error"));
  }
  steps.push(read("ready"), report());
  const { result, requests, dispatched } = await drive(t, steps, (name, args, _cwd, i) =>
    toolOutcome(name, args, args.path === "retry" ? "missing" : "progress " + i, {error: args.path !== "ready"}));
  assert.equal(result.details.status, "accepted", result.content[0].text);
  assert.equal(dispatched.length, 49);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /Change approach/);
  assert.ok(requests.every(context => visibleTools(context).includes("read")));
});

for (const pattern of ["mixed batch", "alternating", "duplicate page in one batch"]) {
  test("repeated recovery lookups and visible reads share idle detection · " + pattern, async t => {
    const script = pattern === "mixed batch" ? Array.from({length: 3}, () => [read("same"), commandPage(0)])
      : pattern === "alternating" ? [read("same"), commandPage(0), read("same"), commandPage(0)]
      : Array.from({length: 3}, () => [commandPage(0), commandPage(0)]);
    const evidence = pattern === "duplicate page in one batch" ? [] : ["E1"];
    const finish = call("answer_directly", { answer: "Stopped.", evidence });
    const {result, requests} = await commandLookupRun(t, i => script[i] ?? finish, "echo saved", 32000);
    assert.equal(result.details.status, "answered", result.content[0].text);
    assert.equal(requests.length, script.length + 1);
    assert.ok(visibleTools(requests.at(-2)).includes("read_interrupted_command"));
    assert.deepEqual(visibleTools(requests.at(-1)), ["submit_plan", "answer_directly"]);
    assert.ok(result.details.operations.every(op => op.tool === "read"));
  });
}

test("new recovery pages and changed read targets keep a mixed stage productive", async t => {
  const script = Array.from({length: 15}, (_, i) => [
    read("target-" + Math.floor(i / 3)), commandPage(Math.floor(i / 2) * 1024),
  ]);
  script.push(call("answer_directly", {answer: "Checked.", evidence: ["E15"]}));
  const {result, requests} = await commandLookupRun(t, i => script[i], "x".repeat(9000), 32000);
  assert.equal(result.details.status, "answered", result.content[0].text);
  assert.equal(result.details.operations.length, 15);
  assert.ok(requests.every(context => visibleTools(context).includes("read_interrupted_command")));
});
