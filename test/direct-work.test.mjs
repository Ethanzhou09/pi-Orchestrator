import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { usableReceipt } from "../src/receipt.ts";
import { requestRequirements } from "../src/requirements.ts";
import { validateSettings, defaults, parseConfigArgs } from "../src/settings.ts";
import { currentPlanReadIds } from "../src/planner-thread.ts";
import {
  adaptive,
  accept,
  answer,
  bash,
  blocked,
  call,
  delegate,
  outcome,
  outputs,
  plan,
  read,
  report,
  tools,
  user,
  write,
} from "./adaptive-fixture.mjs";

function unscannable(t, options) {
  const fixture = adaptive(t, { names: ["read", "write", "bash", "powershell", "lookup"], ...options });
  mkdirSync(fixture.abs("nested/".repeat(12)), { recursive: true });
  return fixture;
}

const lookup = () => call("lookup", { query: "hello" });

test("an unknown scan does not turn a lookup into a change to test or allow invented citations", async t => {
  const f = unscannable(t, {
    prompt: "Hello",
    planner: [lookup(), answer(["E99"]), answer(["E1"], "Hello there.")],
    config: { streamFinal: false },
  });
  const r = await f.run();
  assert.equal(r.details.status, "accepted");
  assert.equal(r.details.operations[0].workspaceEffect, "unknown");
  assert.equal(r.content[0].text, "Hello there.");
  assert.equal(f.actions.length, 1);
  assert.match(outputs(f.requests.at(-1).context).at(-1), /Cite the current tool result E1/);
});

for (const tool of ["bash", "powershell"]) {
  test(tool + " can supply a current host result when the workspace cannot be fingerprinted", async t => {
    const command = tool === "bash" ? "printf OK" : "Write-Output OK";
    const f = unscannable(t, {
      planner: [lookup(), call(tool, { command }), answer(["E2"], "OK")],
      execute: (name, args) => outcome(name, args, "OK", name === tool ? 0 : undefined),
    });
    const r = await f.run();
    assert.equal(r.details.status, "accepted");
    assert.equal(r.details.totals.planner.calls, 3);
    assert.deepEqual(
      r.details.operations.map(op => op.workspaceEffect),
      ["unknown", "unknown"]
    );
    assert.equal(r.details.operations[1].exitCode, 0);
  });
}

for (const [label, operation, run] of [
  ["a failed lookup", lookup(), (name, args) => outcome(name, args, "not found", undefined, true)],
  ["a failed shell", bash("printf OK"), (name, args) => outcome(name, args, "exit_code=0", 9)],
  ["stdout without an exit code", bash("printf OK"), (name, args) => outcome(name, args, "exit_code=0")],
  ["different command arguments", bash("printf OK"), name => outcome(name, { command: "other" }, "OK", 0)],
]) {
  test("unknown workspace impact cannot promote " + label + " to successful evidence", async t => {
    const f = unscannable(t, {
      planner: [operation, answer(["E1"], "FALSE_PASS"), blocked()],
      execute: run,
    });
    const r = await f.run();
    assert.equal(r.details.status, "partial");
    assert.equal(r.details.operations[0].workspaceEffect, "unknown");
    assert.doesNotMatch(JSON.stringify(r), /FALSE_PASS/);
    assert.equal(f.actions.length, 1);
  });
}

test("unknown scans still invalidate older files, checks and unsupported lookup results", async t => {
  for (const [first, refs, prompt] of [
    [read("a"), ["E1", "E2"], "Inspect file a."],
    [bash("npm test"), ["E1", "E2"], "Run `npm test`."],
    [lookup(), ["E1"], "Look up both entries."],
  ]) {
    const f = unscannable(t, { prompt, planner: [first, lookup(), answer(refs), blocked()] });
    writeFileSync(f.abs("a"), "original");
    const r = await f.run();
    assert.equal(r.details.status, "partial");
    assert.equal(r.details.operations[1].workspaceEffect, "unknown");
    if (first.name === "bash") assert.equal(r.details.commandChecks[0].state, "stale");
  }
});

test("custom tool results cannot certify an observed workspace change or replace a checked write", async t => {
  const changed = adaptive(t, {
    names: ["lookup"],
    planner: [lookup(), answer(["E1"]), blocked()],
    execute(name, args) {
      writeFileSync(changed.abs("changed"), "modified");
      return outcome(name, args, "OK");
    },
  });
  const r = await changed.run();
  assert.equal(r.details.status, "partial");
  assert.equal(r.details.operations[0].workspaceEffect, "changed");
  const f = unscannable(t, { planner: [write("a", "new"), lookup(), answer(["E2"]), blocked()] });
  assert.equal((await f.run()).details.status, "partial");
});

test("auto runs an exact command with no plan, worker or model review and hands off once", async t => {
  const f = adaptive(t, { prompt: "Run printf OK.", planner: [bash("printf OK"), answer(["E1"])] });
  let handoff;
  const result = await f.run(undefined, {
    onReplyReady: r => {
      assert.equal(handoff, undefined);
      handoff = r;
    },
  });
  const d = result.details;
  assert.equal(d.status, "accepted");
  assert.equal(d.route, "direct");
  assert.equal(d.delivery, "pending");
  assert.equal(handoff.stage, "plan");
  assert.equal(d.totals.planner.calls, 2);
  assert.equal(d.totals.executor.calls, 0);
  assert.deepEqual(
    d.callMetrics.map(c => c.stage),
    ["plan", "plan"]
  );
  assert.deepEqual(
    d.commandChecks.map(c => [c.state, c.evidenceId]),
    [["passed", "E1"]]
  );
  assert.equal(usableReceipt(d), true);
  assert.equal(f.actions.length, 1);
  const available = tools(f.requests[0].context);
  for (const name of ["read", "write", "bash", "delegate", "submit_plan", "answer_directly"])
    assert.ok(available.includes(name));
  for (const name of ["orchestrate_run", "submit_work", "finish_review", "stage_file"])
    assert.ok(!available.includes(name));
});

test("direct completion confirms bytes without a second tool and protects the delivery boundary", async t => {
  const f = adaptive(t, {
    prompt: "Create note.txt containing exactly OK.",
    planner: [write("note.txt", "OK"), answer(["E1"], "")],
  });
  let handoff;
  const result = await f.run(undefined, {
    onReplyReady: r => {
      handoff = r;
    },
  });
  assert.equal(result.details.status, "accepted", result.content[0].text);
  assert.ok(usableReceipt(result.details));
  assert.match(result.content[0].text, /write note\.txt.*E1/);
  assert.deepEqual(
    f.actions.map(a => a.name),
    ["write"]
  );
  assert.equal(readFileSync(f.abs("note.txt"), "utf8"), "OK");
  assert.equal(handoff.reads.length, 1);
  writeFileSync(f.abs("note.txt"), "NO");
  assert.equal((await currentPlanReadIds(handoff.reads, f.cwd, new AbortController().signal)).size, 0);
});

for (const route of ["direct", "reviewed"])
  for (const [path, value, expected] of [
    ["unrelated.md", "WRONG", /required file/],
    ["note.txt", "WRONG", /mismatch/],
    ["unrelated.md", "OK", /required file/],
  ])
    test(route + " rejects " + value + " citing " + path + " for an exact target", async t => {
      const review = route === "reviewed";
      const operations = [write("note.txt", value), read(path)];
      const planner = review
        ? [
            plan(),
            accept(["E2"], "FALSE_PASS"),
            call("finish_review", { verdict: "blocked", checks: [], message: "Cannot verify." }),
          ]
        : [...operations, answer(["E2"], "FALSE_PASS"), blocked()];
      const f = adaptive(t, {
        prompt: "Create note.txt containing exactly OK.",
        planner,
        worker: [...operations, report()],
      });
      writeFileSync(f.abs("unrelated.md"), "Hello");
      const result = await f.run();
      assert.equal(result.details.status, "partial");
      assert.equal(result.details.delivery, undefined);
      assert.match(outputs(f.requests.at(-1).context).at(-1), expected);
      assert.doesNotMatch(JSON.stringify([result, f.updates]), /FALSE_PASS/);
    });

test("an exact requirement in the plan checks bytes even when the latest prompt is qualitative", async t => {
  const f = adaptive(t, {
    planner: [
      plan({ requiredFiles: [{ criterion: "C1", path: "note.txt", content: "期待" }] }),
      accept(["E1"]),
      call("finish_review", { verdict: "blocked", message: "Mismatch.", checks: [] }),
    ],
    worker: [write("note.txt", "错误"), report()],
  });
  const result = await f.run();
  assert.equal(result.details.status, "partial");
  assert.match(outputs(f.requests.at(-1).context).at(-1), /mismatch/);
});

test("a direct write changed while answering cannot be accepted as the old operation", async t => {
  const f = adaptive(t, {
    planner: [
      write("a", "ok"),
      () => {
        writeFileSync(f.abs("a"), "no");
        return answer(["E1"]);
      },
      blocked(),
    ],
  });
  assert.equal((await f.run()).details.status, "partial");
  assert.match(outputs(f.requests.at(-1).context).at(-1), /Files changed/);
});

test("several checked files remain citable across independent workspace revisions", async t => {
  const f = adaptive(t, { planner: [[write("a", "a"), write("b", "b")], answer(["E1", "E2"])] });
  const result = await f.run();
  assert.equal(result.details.status, "accepted", result.content[0].text);
  assert.deepEqual(result.details.checks[0].evidence, ["E1", "E2"]);
  assert.equal(result.details.totals.planner.calls, 2);
});

for (const [caseName, cmd, exit] of [
  ["wrong command", "printf other", 0],
  ["no structured exit", "printf OK", undefined],
  ["failed command", "printf OK", 18],
])
  test("auto rejects " + caseName + " even when stdout reports success", async t => {
    const f = adaptive(t, {
      prompt: "执行 `printf OK`",
      planner: [bash(cmd), answer(["E1"]), blocked()],
      execute: (name, args) => outcome(name, args, "exit_code=0", exit),
    });
    const r = await f.run();
    assert.equal(r.details.status, "partial");
    assert.equal(f.actions.length, 1);
    assert.equal(usableReceipt(r.details), true);
    assert.deepEqual(
      r.details.commandChecks.map(c => c.state),
      [cmd !== "printf OK" ? "missing" : exit === undefined ? "unverified" : "failed"]
    );
  });

test("a required command cannot be bypassed with a read, a write or an unbound plan", async t => {
  const f = adaptive(t, {
    prompt: "Run `npm test`",
    planner: [
      write("note", "OK"),
      answer(["E1"]),
      plan(),
      accept(["E2"]),
      call("finish_review", { verdict: "blocked", message: "Test missing.", checks: [] }),
    ],
    worker: [read("note"), report()],
  });
  const r = await f.run();
  assert.equal(r.details.status, "partial");
  assert.deepEqual(
    r.details.commandChecks.map(c => c.state),
    ["missing"]
  );
  assert.match(outputs(f.requests.at(-1).context).at(-1), /Missing successful/);
  assert.equal(usableReceipt(r.details), true);
});

test("independent review uses a new session with evidence and no planner scratchpad", async t => {
  const f = adaptive(t, {
    prompt: "Perform an independent code review",
    planner: [[{ type: "text", text: "SECRET_PLAN" }, plan()], accept(["E1"])],
    worker: [read("note"), report()],
  });
  writeFileSync(f.abs("note"), "EVIDENCE");
  const r = await f.run(undefined, { resolveSessionId: role => ({ sessionId: "shared-" + role, ephemeral: false }) });
  assert.equal(r.details.status, "accepted", r.content[0].text);
  assert.equal(r.details.route, "independent");
  const review = f.requests.at(-1);
  assert.notEqual(review.opts.sessionId, "shared-planner");
  assert.match(JSON.stringify(review.context.messages), /EVIDENCE/);
  assert.doesNotMatch(JSON.stringify(review.context.messages), /SECRET_PLAN/);
  for (const tool of ["write", "bash", "delegate", "orchestrate_run"]) assert.ok(!tools(review.context).includes(tool));
});

for (const mode of ["ask", "plan", "reviewed"])
  test(mode + " refuses forged live and delegate calls at dispatch", async t => {
    const f = adaptive(t, {
      config: { executionMode: mode },
      names: ["read", "write", "bash", "lookup"],
      planner: [
        [bash("printf BAD"), write("note", "no"), lookup()],
        delegate("change", "work"),
        mode === "reviewed" ? blocked() : plan(),
      ],
    });
    const r = await f.run();
    assert.equal(r.details.status, mode === "reviewed" ? "partial" : "planned", r.content[0].text);
    if (mode === "ask") assert.equal(r.details.approval.decision, "unavailable");
    assert.ok(!tools(f.requests[0].context).some(n => ["delegate", "write", "bash", "lookup"].includes(n)));
    assert.equal(f.actions.length, 0);
    assert.equal(r.details.operations.length, 0);
    assert.equal(r.details.totals.executor.calls, 0);
  });

test("retired worker configuration cannot impose a concurrency limit or invalidate old profiles", () => {
  assert.equal(Object.hasOwn(defaults, "maxWorkers"), false);
  assert.throws(() => parseConfigArgs(["workers", "8", "mode", "reviewed"]), /workers/);
  for (const n of [null, 0, 1, 1.5, 8, 32, 33, NaN])
    assert.doesNotThrow(() => validateSettings({ ...defaults, maxWorkers: n }));
});

test("literal requirements stay conservative about questions, examples and quoted labels", () => {
  for (const input of [
    "What does `npm test` do?",
    "Explain how to run npm test.",
    "Button label `npm test`",
    "Example:\nRun `npm test`",
  ]) {
    const r = requestRequirements(user(input), "bash");
    assert.deepEqual(r.commands, []);
  }
  assert.equal(requestRequirements(user("请执行 `npm test`"), "bash").commands[0].command, "npm test");
  assert.equal(requestRequirements(user("创建 note.txt，内容必须严格等于“好”"), "bash").files[0].content, "好");
});

test("zero-worker independent review sees the actual change and no proposal transcript", async t => {
  const f = adaptive(t, {
    planner: [
      write("note.txt", "OK"),
      [{ type: "text", text: "PRIVATE_PROPOSAL" }, plan({ reviewOnly: true })],
      ctx => {
        const text = JSON.stringify(ctx.messages);
        assert.match(text, /E1.*write note\.txt/);
        assert.doesNotMatch(text, /PRIVATE_PROPOSAL/);
        assert.ok(!tools(ctx).includes("write"));
        return accept(["E1"]);
      },
    ],
  });
  const r = await f.run();
  assert.equal(r.details.status, "accepted", r.content[0].text);
  assert.deepEqual(
    r.details.timeline.map(n => n.stage),
    ["plan", "review"]
  );
  assert.equal(r.details.totals.executor.calls, 0);
  assert.equal(r.details.route, "independent");
  assert.deepEqual(
    f.actions.map(a => a.name),
    ["write"]
  );
});

test("review-only requests never dispatch a repair on revise", async t => {
  const f = adaptive(t, {
    planner: [
      plan({ reviewOnly: true }),
      call("finish_review", { verdict: "revise", checks: [], message: "Requires work." }),
    ],
  });
  const r = await f.run();
  assert.equal(r.details.status, "partial");
  assert.equal(r.details.repairRounds, 0);
  assert.equal(r.details.totals.executor.calls, 0);
  assert.equal(f.actions.length, 0);
});

test("a host-reported successful edit with no filesystem change cannot certify itself", async t => {
  const f = adaptive(t, {
    planner: [call("edit", { path: "a", edits: [{ oldText: "old", newText: "new" }] }), answer(["E1"]), blocked()],
  });
  writeFileSync(f.abs("a"), "old");
  assert.equal((await f.run()).details.status, "partial");
  assert.equal(readFileSync(f.abs("a"), "utf8"), "old");
});

test("an unrelated command cannot pretend to check changed content", async t => {
  const f = adaptive(t, { planner: [write("note.txt", "OK"), bash("true"), answer(["E2"]), blocked()] });
  assert.equal((await f.run()).details.status, "partial");
  assert.match(outputs(f.requests.at(-1).context).at(-1), /checked write/);
});

test("the real deadline and usage reach the next model request without changing prior messages", async t => {
  const f = adaptive(t, {
    planner: [read("a"), answer(["E1"])],
    config: { deadlineSeconds: 60 },
    options: { deadlineAt: Date.now() + 60000 },
  });
  writeFileSync(f.abs("a"), "Seen");
  const r = await f.run();
  assert.equal(r.details.status, "answered");
  const first = f.requests[0].context;
  const next = f.requests[1].context;
  assert.equal(next.systemPrompt, first.systemPrompt);
  assert.match(next.systemPrompt, /context 64000, output up to 8192/);
  assert.match(JSON.stringify(first.messages), /Task deadline/);
  assert.deepEqual(next.messages.slice(0, first.messages.length), first.messages);
  assert.match(next.messages.at(-1).content[1].text, /remaining \d+ ms, reported usage 60 tokens/);
  assert.doesNotMatch(JSON.stringify([r.details, f.updates]), /Task deadline|reported usage/);
});

test("a later byte match cannot rehabilitate an earlier stale read under the same evidence ID", async t => {
  const f = adaptive(t, {
    prompt: "Create note.txt containing exactly OK.",
    planner: [
      write("note.txt", "WRONG"),
      read("note.txt"),
      () => {
        writeFileSync(f.abs("note.txt"), "OK");
        return answer(["E2"], "FALSE_PASS");
      },
      blocked(),
    ],
  });
  const r = await f.run();
  assert.equal(r.details.status, "partial");
  assert.match(outputs(f.requests.at(-1).context).at(-1), /Files changed since E2/);
  assert.doesNotMatch(JSON.stringify(r), /FALSE_PASS/);
});

test("dropping a declared command on a direct retry cannot bypass its check", async t => {
  const f = adaptive(t, {
    planner: [write("note.txt", "OK"), answer(["E1"], "Verified", { commands: ["npm test"] }), answer(["E1"]), blocked()],
  });
  const r = await f.run();
  assert.equal(r.details.status, "partial");
  assert.deepEqual(
    r.details.commandChecks.map(c => c.state),
    ["missing"]
  );
  assert.equal(usableReceipt(r.details), true);
});

test("literal linked checks are all required without matching examples or alternative commands", async t => {
  const expected = ["npm test", "npm run build"];
  for (const prompt of [
    "Run `npm test` and `npm run build`.",
    "Fix the crash, then run `npm test` and then run `npm run build`.",
    "修改代码，然后运行 `npm test` 和 `npm run build`。",
  ])
    assert.deepEqual(
      requestRequirements(user(prompt), "bash").commands.map(c => c.command),
      expected
    );
  for (const prompt of [
    "Run `npm test` or `npm run build`",
    "Explain `npm test` and run `npm run build`?",
    "Run npm test with the right environment.",
    "Example: fix the crash and run `npm test`.",
  ]) {
    assert.deepEqual(requestRequirements(user(prompt), "bash").commands, []);
  }
  const f = adaptive(t, {
    prompt: "Fix the crash and run `npm test` and `npm run build`.",
    planner: [bash("npm test"), answer(["E1"]), blocked()],
  });
  const r = await f.run();
  assert.equal(r.details.status, "partial");
  assert.deepEqual(
    r.details.commandChecks.map(c => c.state),
    ["passed", "missing"]
  );
  assert.equal(f.actions.length, 1);
});

test("the requested build may produce files, but an unspecified mutating command cannot certify itself", async t => {
  for (const specified of [true, false]) {
    const f = adaptive(t, {
      prompt: specified ? "Run `npm run build`." : "Create the output.",
      planner: [bash("npm run build"), answer(["E1"], ""), blocked()],
      execute(name, args) {
        writeFileSync(f.abs("output.txt"), "OK");
        return outcome(name, args, "OK", 0);
      },
    });
    const r = await f.run();
    assert.equal(r.details.status, specified ? "accepted" : "partial", r.content[0].text);
    assert.equal(r.details.operations[0].workspaceEffect, "changed");
    if (specified) assert.equal(r.details.commandChecks[0].state, "passed");
  }
});

test("a successful live edit is checked against the changed file without requiring a second model", async t => {
  const f = adaptive(t, {
    planner: [call("edit", { path: "a", edits: [{ oldText: "old", newText: "new" }] }), answer(["E1"], "")],
    execute(name, args) {
      writeFileSync(f.abs(args.path), "new");
      return outcome(name, args, "Edited");
    },
  });
  writeFileSync(f.abs("a"), "old");
  const r = await f.run();
  assert.equal(r.details.status, "accepted", r.content[0].text);
  assert.equal(r.details.totals.executor.calls, 0);
  assert.match(r.content[0].text, /edit a.*E1/);
});

test("prior custom read-only tool outputs remain usable when a later custom action triggers an uncertain scan", async t => {
  const f = unscannable(t, {
    prompt: "Find recent AI news",
    names: ["read", "write", "bash", "web_search", "fetch_content", "memory_search", "memory_add"],
    readOnlyTools: new Set(["web_search", "fetch_content", "memory_search"]),
    planner: [
      [
        call("web_search", { query: "AI news" }),
        call("fetch_content", { url: "https://example.com" }),
        call("web_search", { query: "AI news 2" }),
        call("memory_search", { query: "past notes" }),
      ],
      call("memory_add", { note: "fetch blocked" }),
      answer(["E1", "E3", "E4", "E5"], "Here are the latest AI updates."),
    ],
    execute: (name, args) =>
      name === "fetch_content"
        ? outcome(name, args, "Blocked internal address 198.18.0.0/15", undefined, true)
        : outcome(name, args, "OK"),
  });
  const r = await f.run();
  assert.equal(r.details.status, "accepted", r.content[0].text);
  assert.equal(r.content[0].text, "Here are the latest AI updates.");
  assert.deepEqual(r.details.checks, [{ criterion: "C1", evidence: ["E5"] }]);
});

test("answer_directly reports flat evidence hints instead of finish_review checks on invalid or failed IDs", async t => {
  const f = unscannable(t, {
    prompt: "Find recent AI news",
    names: ["read", "write", "bash", "web_search", "fetch_content", "memory_search", "memory_add"],
    readOnlyTools: new Set(["web_search", "fetch_content", "memory_search"]),
    planner: [
      [
        call("web_search", { query: "AI news" }),
        call("fetch_content", { url: "https://example.com" }),
      ],
      call("memory_add", { note: "fetch blocked" }),
      answer(["E1", "E2", "E3"], "Should fail because E2 failed."),
      answer(["E1", "E3"], "Here are the latest AI updates."),
    ],
    execute: (name, args) =>
      name === "fetch_content"
        ? outcome(name, args, "Blocked internal address 198.18.0.0/15", undefined, true)
        : outcome(name, args, "OK"),
  });
  const r = await f.run();
  assert.equal(r.details.status, "accepted", r.content[0].text);
  const errorReply = outputs(f.requests.at(-1).context).at(-1);
  assert.match(errorReply, /Missing valid evidence for answer_directly/);
  assert.match(errorReply, /Invalid or stale IDs: E2/);
  assert.match(errorReply, /\{"evidence":\["E3"\]\}/);
  assert.doesNotMatch(errorReply, /Your checks must look like|"criterion"|Otherwise revise/);
});
