import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, linkSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { visibleWidth } from "@earendil-works/pi-tui";
import { modelUpdates } from "../src/live-stream.ts";
import { usableReceipt } from "../src/receipt.ts";
import { workflowView } from "../src/workflow.ts";
import { SteerAbortError } from "../src/workflow-state.ts";
import {
  adaptive,
  answer,
  bash,
  blocked,
  call,
  delegate,
  outcome,
  outputs,
  read,
  report,
  stage,
  tools,
  write,
} from "./adaptive-fixture.mjs";

const replies = ctx => outputs(ctx).map(raw => JSON.parse(raw));
const goal = ctx => ctx.messages.find(m => m.role === "user").content;
const patch = path => delegate(path, "patch", [path]);
const done = ctx => answer(replies(ctx).flatMap(r => r.evidence));

test("every independent read overlaps while replies stay ordered and sessions stay isolated", async t => {
  const tasks = ["a", "b", "c", "d", "e"];
  const sessions = new Map();
  const started = Promise.withResolvers();
  const timeout = setTimeout(started.resolve, 3000);
  t.after(() => clearTimeout(timeout));
  let active = 0,
    peak = 0;
  const f = adaptive(t, {
    prompt: "PRIVATE_PARENT",
    planner: [
      tasks.map(p => delegate(p)),
      ctx => {
        const results = replies(ctx);
        assert.deepEqual(
          results.map(r => r.worker),
          tasks.map((_, i) => "W" + (i + 1))
        );
        assert.deepEqual(
          results.map(r => r.summary),
          tasks.map(s => "saw " + s)
        );
        assert.equal(new Set(results.flatMap(r => r.evidence)).size, 5);
        return done(ctx);
      },
    ],
    worker: (ctx, opts) => {
      const task = goal(ctx);
      assert.ok(tasks.includes(task));
      assert.ok(!JSON.stringify(ctx).includes("PRIVATE_PARENT"));
      assert.ok(
        !tools(ctx).some(name => ["write", "edit", "bash", "delegate", "stage_file", "orchestrate_run"].includes(name))
      );
      if (!sessions.has(task)) sessions.set(task, opts.sessionId);
      assert.equal(opts.sessionId, sessions.get(task));
      if (!outputs(ctx).length) return read(task);
      assert.equal(outputs(ctx).length, 1);
      assert.equal(replies(ctx)[0].output, "source " + task);
      return report("saw " + task);
    },
    async execute(name, args) {
      assert.equal(name, "read");
      peak = Math.max(peak, ++active);
      if (active === tasks.length) started.resolve();
      await started.promise;
      if (args.path === "a") await delay(5);
      active--;
      return outcome(name, args, "source " + args.path);
    },
  });
  const r = await f.run(undefined, { resolveSessionId: role => ({ sessionId: "shared-" + role, ephemeral: false }) });
  assert.equal(r.details.status, "answered", r.content[0].text);
  assert.equal(r.details.route, "delegated");
  assert.equal(peak, tasks.length);
  assert.equal(new Set(sessions.values()).size, 5);
  assert.ok(![...sessions.values()].includes("shared-executor"));
  assert.deepEqual(r.details.workers, { total: 5, active: 0, peak: 5, finished: 5, failed: 0 });
  assert.ok(f.updates.some(u => u.workers?.active === tasks.length));
  assert.equal(r.details.operations.length, 5);
  assert.deepEqual(
    r.details.operations.map(op => op.id),
    ["E1", "E2", "E3", "E4", "E5"]
  );
  for (const op of r.details.operations) assert.equal(op.workerId, "W" + (tasks.indexOf(op.target) + 1));
  assert.equal(r.details.totals.executor.calls, 10);
  assert.equal(r.details.callMetrics.filter(m => m.workerId).length, 10);
  assert.equal(r.usage.totalTokens, 12 * 60);
  assert.equal(usableReceipt(r.details), true);
  for (const bad of [{ peak: 0 }, { total: 7 }, { active: 1 }, { peak: 6 }, { failed: 6 }, { finished: -1 }]) {
    assert.equal(usableReceipt({ ...r.details, workers: { ...r.details.workers, ...bad } }), false);
  }
  assert.equal(usableReceipt({ ...r.details, operations: [{ ...r.details.operations[0], workerId: "W6" }] }), false);
  assert.equal(usableReceipt({ ...r.details, route: "direct" }), false);
  assert.equal(usableReceipt({ ...r.details, workers: undefined }), false);
  assert.deepEqual(
    r.details.timeline.map(n => n.stage),
    ["plan", "execute", "plan"]
  );
  assert.doesNotMatch(JSON.stringify(r.details), /source [a-e]|PRIVATE_PARENT|saw [a-e]/);
});

test("inline work can use live tools but cannot delegate recursively", async t => {
  const f = adaptive(t, {
    planner: [
      delegate("change", "work"),
      ctx => {
        const [res] = replies(ctx);
        assert.equal(res.worker, "W1");
        assert.equal(res.evidence[0], "E1");
        assert.match(res.observations[0], /write a/);
        return answer(["E1"]);
      },
    ],
    worker: [
      ctx => {
        assert.ok(tools(ctx).includes("write"));
        assert.ok(!tools(ctx).includes("delegate"));
        return delegate("loop", "work");
      },
      ctx => {
        assert.match(outputs(ctx).at(-1), /unavailable/);
        return write("a", "updated");
      },
      report(),
    ],
  });
  const result = await f.run();
  assert.equal(result.details.status, "accepted", result.content[0].text);
  assert.deepEqual(
    result.details.callMetrics.map(c => c.stage),
    ["plan", "execute", "execute", "execute", "plan"]
  );
  assert.equal(readFileSync(f.abs("a"), "utf8"), "updated");
  assert.deepEqual(
    f.actions.map(a => a.name),
    ["write"]
  );
});

test("a read-only worker cannot use a forged shell, write or stage_file", async t => {
  const f = adaptive(t, {
    planner: [delegate("investigate"), blocked()],
    worker: [
      [write("x", "x"), bash("printf BAD"), stage("x", "x")],
      ctx => {
        assert.equal(outputs(ctx).length, 3);
        assert.ok(ctx.messages.filter(m => m.role === "toolResult").every(m => m.isError));
        return report();
      },
    ],
  });
  const result = await f.run();
  assert.equal(result.details.status, "partial");
  assert.equal(f.actions.length, 0);
});

for (const [label, actions] of [
  ["mixed delegate and write", [delegate("x"), write("x", "x")]],
  ["live job and a reader", [delegate("x", "work"), delegate("y")]],
  ["bad second assignment", [delegate("x"), delegate("bad", "unknown")]],
  ["repeated path", [patch("same"), patch("./same")]],
  ["case alias", [patch("README"), patch("readme")]],
  ["ancestor", [patch("parent"), patch("parent/child")]],
  ["relative escape", [patch("../x")]],
  ["absolute path", [patch("/tmp/outside-test")]],
  ["git metadata", [patch(".git/config")]],
  ["omitted assignment", [delegate("x", "patch")]],
])
  test("batch preflight blocks " + label + " before any dispatch", async t => {
    const f = adaptive(t, {
      planner: [
        actions,
        ctx => {
          const results = ctx.messages.filter(m => m.role === "toolResult");
          assert.equal(results.length, actions.length);
          assert.ok(results.every(r => r.isError));
          return blocked();
        },
      ],
    });
    const r = await f.run();
    assert.equal(r.details.status, "partial");
    assert.equal(r.details.totals.executor.calls, 0);
    assert.equal(f.actions.length, 0);
  });

test("isolated drafts never reach disk until the whole batch joins, then Pi writes in input order", async t => {
  const f = adaptive(t, {
    planner: [
      [patch("a"), patch("b")],
      ctx => {
        const results = replies(ctx);
        assert.deepEqual(
          results.map(r => r.evidence.at(-1)),
          ["E2", "E3"]
        );
        return answer(["E2", "E3"]);
      },
    ],
    worker: async ctx => {
      const name = goal(ctx);
      assert.ok(tools(ctx).includes("stage_file"));
      assert.ok(!tools(ctx).includes("write") && !tools(ctx).includes("bash"));
      assert.equal(readFileSync(f.abs("a"), "utf8"), "original");
      assert.equal(existsSync(f.abs("b")), false);
      const data = outputs(ctx);
      if (!data.length && name === "a") return read("a");
      if (!data.some(s => s.includes('"staged"'))) return stage(name, "new " + name);
      if (!data.some(s => s.includes('"draft"'))) return stage(name);
      assert.equal(JSON.parse(data.at(-1)).draft, "new " + name);
      if (name === "a") await delay(15);
      return report();
    },
  });
  writeFileSync(f.abs("a"), "original");
  const r = await f.run();
  assert.equal(r.details.status, "accepted", r.content[0].text);
  assert.equal(r.details.workers.peak, 2);
  assert.deepEqual(
    f.actions.map(a => [a.name, a.args.path]),
    [
      ["read", "a"],
      ["write", "a"],
      ["write", "b"],
    ]
  );
  assert.deepEqual(
    r.details.operations.map(op => op.workerId),
    ["W1", "W1", "W2"]
  );
  assert.equal(readFileSync(f.abs("a"), "utf8"), "new a");
  assert.equal(readFileSync(f.abs("b"), "utf8"), "new b");
  assert.doesNotMatch(JSON.stringify(r.details), /new a|new b|original/);
});

for (const kind of ["symlink", "hardlink", "parent link", "missing write tool"]) {
  test("patch preflight rejects " + kind, async t => {
    const f = adaptive(t, {
      names: kind === "missing write tool" ? ["read"] : undefined,
      planner: [patch(kind === "parent link" ? "link/source" : "link"), blocked()],
    });
    writeFileSync(f.abs("source"), "original");
    if (kind === "symlink") symlinkSync(f.abs("source"), f.abs("link"));
    if (kind === "hardlink") linkSync(f.abs("source"), f.abs("link"));
    if (kind === "parent link") symlinkSync(f.cwd, f.abs("link"), "dir");
    const r = await f.run();
    assert.equal(r.details.totals.executor.calls, 0);
    assert.equal(f.actions.length, 0);
    assert.equal(readFileSync(f.abs("source"), "utf8"), "original");
  });
}

for (const kind of ["external write", "worker blocked", "wrong target", "incomplete read", "missing draft"]) {
  test("no partial publication on preflight error · " + kind, async t => {
    const f = adaptive(t, {
      planner: [
        [patch("a"), patch("b")],
        ctx => {
          const results = replies(ctx);
          assert.ok(results.every(r => r.error));
          return blocked();
        },
      ],
      worker: ctx => {
        const name = goal(ctx);
        const n = outputs(ctx).length;
        if (name === "a") return n ? report() : stage(name, "new a");
        if (!n) return read("b");
        if (n === 1) return kind === "missing draft" ? report() : stage(kind === "wrong target" ? "a" : "b", "new b");
        if (kind === "external write") writeFileSync(f.abs("b"), "external");
        return report("worker report", { blocked: kind === "worker blocked" });
      },
      execute: (name, args) =>
        kind === "incomplete read" && name === "read" ? outcome(name, args, "only first line") : undefined,
    });
    writeFileSync(f.abs("b"), "original");
    const r = await f.run();
    assert.equal(r.details.workers.failed, 2);
    assert.equal(existsSync(f.abs("a")), false);
    assert.equal(readFileSync(f.abs("b"), "utf8"), kind === "external write" ? "external" : "original");
    assert.ok(!f.actions.some(a => a.name === "write"));
  });
}

test("a rejected Pi publication stops the rest of the batch without replay or rollback", async t => {
  const f = adaptive(t, {
    planner: [[patch("a"), patch("b"), patch("c")], blocked()],
    worker: ctx => (outputs(ctx).length ? report() : stage(goal(ctx), "updated")),
    execute: (name, args) => (args.path === "b" ? outcome(name, args, "denied", undefined, true) : undefined),
  });
  const r = await f.run();
  assert.equal(r.details.status, "partial");
  assert.equal(readFileSync(f.abs("a"), "utf8"), "updated");
  assert.equal(existsSync(f.abs("b")), false);
  assert.equal(existsSync(f.abs("c")), false);
  assert.deepEqual(
    r.details.operations.map(op => [op.target, op.error]),
    [
      ["a", false],
      ["b", true],
    ]
  );
});

test("steering releases the whole running batch without publishing late results", async t => {
  let finish;
  const late = new Promise(resolve => {
    finish = resolve;
  });
  const f = adaptive(t, {
    planner: [[delegate("a"), delegate("b"), delegate("c")]],
    worker: ctx => read(goal(ctx)),
    execute: async () => {
      if (f.actions.length === 3) f.controller.abort(new SteerAbortError());
      return late;
    },
  });
  const r = await f.run();
  assert.equal(r.details.status, "steered");
  assert.equal(f.actions.length, 3);
  assert.deepEqual(r.details.workers, { total: 3, active: 0, peak: 3, finished: 3, failed: 0 });
  assert.deepEqual(r.details.operations, []);
  const n = f.updates.length;
  finish(outcome("read", { path: "a" }, "late"));
  await delay(5);
  assert.equal(f.updates.length, n);
});

const background = task => call("delegate", { task, mode: "read", background: true });
const collect = () => call("collect_workers", {});

for (const asyncReads of [false, true]) {
  test("planner can start 40 " + (asyncReads ? "background" : "foreground") + " workers in one batch", async t => {
    const tasks = Array.from({ length: 40 }, (_, index) => "task-" + index);
    const active = new Set();
    let peak = 0;
    const f = adaptive(t, {
      planner: [
        tasks.map(task => asyncReads ? background(task) : delegate(task)),
        ...(asyncReads ? [collect()] : []),
        ctx => {
          const results = asyncReads ? replies(ctx).at(-1) : replies(ctx);
          assert.deepEqual(results.map(r => r.summary), tasks);
          return answer(results.flatMap(r => r.evidence));
        },
      ],
      worker: async (ctx, opts) => {
        if (outputs(ctx).length) return report(goal(ctx));
        // Measure overlapping provider requests, independently of reported worker counts.
        active.add(opts.sessionId);
        peak = Math.max(peak, active.size);
        await new Promise(resolve => setImmediate(resolve));
        active.delete(opts.sessionId);
        return read(goal(ctx));
      },
      execute: (name, args) => outcome(name, args, "Read " + args.path),
    });
    const r = await f.run();
    assert.equal(r.details.status, "answered", r.content[0].text);
    assert.equal(peak, tasks.length);
    assert.equal(active.size, 0);
    assert.deepEqual(r.details.workers, { total: 40, active: 0, peak: 40, finished: 40, failed: 0 });
    assert.equal(r.details.totals.executor.calls, 80);
    assert.equal(r.details.operations.length, tasks.length);
    assert.equal(usableReceipt(r.details), true);
    assert.doesNotMatch(f.requests[0].context.systemPrompt, /at most \d+ workers/i);
  });
}

test("background readers overlap the main model, and writes wait for an explicit join", async t => {
  let release;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  let started = false;
  const f = adaptive(t, {
    planner: [
      background("sibling"),
      ctx => {
        assert.ok(started);
        assert.ok(tools(ctx).includes("collect_workers"));
        return read("main");
      },
      () => write("premature", "bad"),
      ctx => {
        assert.match(outputs(ctx).at(-1), /pending/);
        release();
        return collect();
      },
      ctx => {
        assert.ok(!tools(ctx).includes("collect_workers"));
        const [result] = JSON.parse(outputs(ctx).at(-1));
        assert.equal(result.worker, "W1");
        assert.equal(result.summary, "Reader done");
        assert.equal(result.evidence[0], "E2");
        return write("final", "merged");
      },
      answer(["E3"]),
    ],
    worker: [
      async () => {
        started = true;
        await gate;
        return read("child");
      },
      report("Reader done"),
    ],
  });
  writeFileSync(f.abs("main"), "main");
  writeFileSync(f.abs("child"), "child");
  const r = await f.run();
  assert.equal(r.details.status, "accepted", r.content[0].text);
  assert.deepEqual(
    f.actions.map(x => x.args.path),
    ["main", "child", "final"]
  );
  assert.deepEqual(
    r.details.operations.map(op => op.workerId),
    [undefined, "W1", undefined]
  );
  assert.equal(r.details.totals.executor.calls, 2);
  assert.equal(r.details.workers.active, 0);
});

test("a parent model failure cancels a stalled background request and releases the child", async t => {
  let cancelled = false;
  const f = adaptive(t, {
    planner: [background("wait"), { role: "assistant", stopReason: "error", content: [], errorMessage: "401 invalid key" }],
    worker: (_, opts) =>
      new Promise(resolve => {
        opts.signal.addEventListener(
          "abort",
          () => {
            cancelled = true;
            resolve(report("late"));
          },
          { once: true }
        );
      }),
  });
  const result = await f.run();
  assert.equal(result.details.status, "partial");
  assert.equal(cancelled, true);
  assert.equal(result.details.workers.active, 0);
  assert.equal(f.actions.length, 0);
});

test("a failed action worker cannot silently become a successful answer", async t => {
  const f = adaptive(t, {
    planner: [delegate("change", "work"), answer([], "FALSE_PASS"), blocked()],
    worker: [report("Cannot proceed.", { blocked: true })],
  });
  const r = await f.run();
  assert.equal(r.details.status, "partial");
  assert.match(outputs(f.requests.at(-1).context).at(-1), /worker failed/);
  assert.doesNotMatch(JSON.stringify(r), /FALSE_PASS/);
});

test("a background batch cannot include a live or patch action", async t => {
  const f = adaptive(t, {
    planner: [[background("x"), call("delegate", { mode: "work", task: "y", background: true })], blocked()],
  });
  assert.equal((await f.run()).details.totals.executor.calls, 0);
  assert.equal(f.actions.length, 0);
});

test("live draft progress counts the filename and characters without exposing the body", () => {
  const snapshots = [];
  const update = modelUpdates(Date.now(), event => snapshots.push(event), new Set(["stage_file"]));
  const toolCall = stage("src/main.ts", "PRIVATE_BODY");
  const partial = { content: [toolCall] };
  update({ type: "toolcall_start", contentIndex: 0, partial });
  update({ type: "toolcall_end", contentIndex: 0, partial, toolCall });
  update({ type: "done", reason: "toolUse", message: partial });
  assert.deepEqual(snapshots.at(-1).modelState.draft, { file: "main.ts", contentChars: 12 });
  assert.doesNotMatch(JSON.stringify(snapshots), /PRIVATE_BODY/);
});

test("adaptive progress has no promised review step and shows worker identities on narrow screens", async t => {
  const f = adaptive(t, { planner: [patch("note.txt"), answer(["E1"])], worker: [stage("note.txt", "PRIVATE"), report()] });
  const r = await f.run();
  const theme = { fg: (_, text) => text, bold: text => text };
  const view = (data, width) =>
    workflowView(data, { expanded: true }, theme, { state: {}, keyHint: () => "" }).render(width);
  const first = view(f.updates[0], 100).join("\n");
  assert.match(first, /Main model|主模型/);
  assert.doesNotMatch(first, /○ (?:Review|Execute|执行|验收)/);
  for (const width of [30, 60, 100]) {
    for (const item of [f.updates.find(u => u.workers?.active), r.details]) {
      const lines = view(item, width);
      assert.ok(lines.every(line => visibleWidth(line) <= width && line.isWellFormed()));
      assert.doesNotMatch(lines.join("\n"), /PRIVATE|○ (?:Review|验收)/);
    }
  }
  assert.match(view(r.details, 100).join("\n"), /W1 E1 write note.txt/);
});

test("an action worker cannot replace an actual operation with an unverified report", async t => {
  const f = adaptive(t, {
    planner: [delegate("change a", "work"), answer([], "FALSE_PASS"), blocked()],
    worker: [report("done")],
  });
  const r = await f.run();
  assert.equal(f.actions.length, 0);
  assert.equal(r.details.status, "partial");
  assert.equal(r.details.workers.failed, 1);
  assert.match(outputs(f.requests[2].context).at(-1), /No successful live action/);
  assert.doesNotMatch(JSON.stringify([r, f.updates]), /FALSE_PASS/);
});

test("a successful-looking publish with different bytes stops subsequent writes", async t => {
  const f = adaptive(t, {
    planner: [[patch("a"), patch("b")], blocked()],
    worker: ctx => (outputs(ctx).length ? report() : stage(goal(ctx), "expected")),
    execute(name, args) {
      writeFileSync(f.abs(args.path), "wrong");
      return outcome(name, args, "OK");
    },
  });
  const r = await f.run();
  assert.equal(r.details.status, "partial");
  assert.deepEqual(
    f.actions.map(a => a.args.path),
    ["a"]
  );
  assert.equal(existsSync(f.abs("b")), false);
  assert.equal(r.details.workers.failed, 2);
});

for (const inBackground of [false, true])
  test(
    "repeated unchanged " + (inBackground ? "background" : "foreground") + " read delegations prompt a conclusion",
    async t => {
      const ask = () => (inBackground ? [background("note"), collect()] : [delegate("note")]);
      const f = adaptive(t, {
        planner: [
          ...ask(),
          ...ask(),
          ...ask(),
          ctx => {
            assert.ok(!tools(ctx).includes("delegate"));
            assert.match(JSON.stringify(ctx.messages), /same result/);
            return answer(["E3"]);
          },
        ],
        worker: ctx => (outputs(ctx).length ? report("Observed the note") : read("note")),
      });
      writeFileSync(f.abs("note"), "same");
      const r = await f.run();
      assert.equal(r.details.status, "answered");
      assert.equal(r.details.workers.total, 3);
    }
  );

test("repeated worker goals with different observations remain productive", async t => {
  const f = adaptive(t, {
    planner: [
      delegate("note"),
      delegate("note"),
      delegate("note"),
      ctx => {
        assert.ok(tools(ctx).includes("delegate"));
        assert.doesNotMatch(JSON.stringify(ctx.messages), /same result/);
        return answer(["E3"]);
      },
    ],
    worker: ctx => (outputs(ctx).length ? report("Observed the note") : read("note")),
    execute(name, args) {
      return outcome(name, args, "Snapshot " + f.actions.length);
    },
  });
  const r = await f.run();
  assert.equal(r.details.status, "answered");
  assert.equal(r.details.workers.total, 3);
});

test("a repeated private draft cannot cause an unbounded local write loop", async t => {
  const draft = () => stage("note", "content");
  const f = adaptive(t, {
    planner: [patch("note"), answer(["E1"])],
    worker: [
      draft(),
      draft(),
      draft(),
      ctx => {
        assert.deepEqual(tools(ctx), ["submit_work"]);
        return report("Complete");
      },
    ],
  });
  const r = await f.run();
  assert.equal(r.details.status, "accepted", r.content[0].text);
  assert.equal(f.actions.length, 1);
});

test("a host tool with a control name cannot shadow an internal assignment or force a plan", async t => {
  const f = adaptive(t, {
    names: ["delegate", "collect_workers", "stage_file", "read"],
    planner: [delegate("a"), answer(["E1"])],
    worker: [read("a"), report()],
  });
  writeFileSync(f.abs("a"), "ok");
  const r = await f.run();
  assert.equal(r.details.status, "answered");
  assert.deepEqual(
    f.actions.map(a => a.name),
    ["read"]
  );
  assert.equal(tools(f.requests[0].context).filter(n => n === "delegate").length, 1);
});
