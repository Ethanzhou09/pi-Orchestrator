import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { includeDelivery, readDelivery } from "../src/session-recovery.ts";
import { pairStatsText, summarizeBranch } from "../src/session-stats.ts";
import { taskAuditText } from "../src/task-audit.ts";
import { t as labels } from "../src/i18n.ts";
import { assertFinalStream, modeFixture, modeReceipt, publicText } from "./pi-fixture.mjs";

const prompts = {
  lookup: "你好",
  "lookup-command": "你好",
  "lookup-readonly": "你好",
  command: "Run printf OK.",
  "wrong-command": "Run printf OK.",
  parallel: "Update both files.",
  background: "Check both files.",
};

for (const [name, expected, requests] of [
  ["lookup", "accepted", 3],
  ["lookup-command", "accepted", 4],
  ["lookup-readonly", "answered", 3],
  ["command", "accepted", 3],
  ["single", "accepted", 3],
  ["roundtrip", "accepted", 4],
  ["edit", "accepted", 3],
  ["edit-check", "accepted", 4],
  ["wrong-command", "partial", 3],
  ["unrelated", "partial", 4],
  ["wrong", "partial", 4],
  ["deny", "partial", 3],
  ["parallel", "accepted", 9],
  ["background", "answered", 7],
  ["reviewed", "accepted", 5],
])
  test("Pi adaptive · " + name, t => {
    const profile = name === "parallel" ? { maxWorkers: 1 } : {};
    const mode = name === "lookup-readonly" ? "ask" : name === "reviewed" ? "reviewed" : "auto";
    const { cwd, env, args } = modeFixture(t, "adaptive-" + name, mode, profile);
    const session = join(cwd, "session.jsonl");
    args.splice(args.indexOf("--no-session"), 1, "--session", session);
    const prompt = prompts[name] ?? "Create note.txt containing exactly OK.";
    // The non-Git fallback refuses to fingerprint a tree this deep.
    if (name.startsWith("lookup") || name === "edit-check") mkdirSync(join(cwd, "deep/".repeat(12)), { recursive: true });
    for (const file of ["one.txt", "two.txt", "other.txt"]) writeFileSync(join(cwd, file), "Original\n");
    if (name === "background") writeFileSync(join(cwd, "note.txt"), "OK");
    if (name === "edit" || name === "edit-check") writeFileSync(join(cwd, "note.txt"), "BEFORE");
    const child = spawnSync("pi", [...args, "--mode", "json", "-p", prompt], {
      env,
      cwd,
      encoding: "utf8",
      timeout: 20000,
      maxBuffer: 6 * 1024 * 1024,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const events = child.stdout
      .trim()
      .split("\n")
      .map(line => JSON.parse(line));
    const [d] = modeReceipt(events);
    const entries = readFileSync(session, "utf8")
      .trim()
      .split("\n")
      .map(line => JSON.parse(line));
    const delivery = entries.map(readDelivery).find(Boolean);
    const message = publicText(events);
    assert.equal(d.status, expected, message);
    assert.equal(d.callMetrics.length + (delivery?.planner.calls ?? 0), requests, message);
    assert.equal(summarizeBranch(entries).tasks, 1);
    if (expected === "partial") {
      assert.equal(d.delivery, undefined);
      assert.equal(delivery, undefined);
      assert.doesNotMatch(message, /Verified\./);
      if (name === "deny") assert.equal(existsSync(join(cwd, "note.txt")), false);
      return;
    }
    assertFinalStream(events, message);
    assert.equal(includeDelivery(d, delivery).delivery, "streamed");
    const audit = taskAuditText(entries, 1, labels("en"));
    if (name === "lookup-readonly") {
      assert.equal(message, "你好！今天有什么我能帮你的吗？");
      assert.deepEqual(
        d.operations.map(op => op.tool),
        ["wiki_recall"]
      );
      assert.equal(d.operations[0].fingerprintMs, undefined);
      assert.equal(d.operations[0].workspaceEffect, undefined);
      assert.equal(d.totals.executor.calls, 0);
      assert.equal(d.route, undefined);
    } else if (name === "parallel" || name === "background") {
      assert.equal(d.route, "delegated");
      assert.equal(d.workers.peak, name === "parallel" ? 2 : 1);
      assert.equal(d.workers.failed, 0);
      assert.match(audit, /On-demand workers/);
      assert.match(audit, /W1/);
      if (name === "parallel") {
        for (const file of ["one.txt", "two.txt"]) assert.equal(readFileSync(join(cwd, file), "utf8"), "updated " + file);
        assert.deepEqual(
          d.operations.filter(op => op.tool === "write").map(op => op.workerId),
          ["W1", "W2"]
        );
      }
    } else if (name === "reviewed") {
      assert.equal(d.route, "independent");
      assert.match(message, /write note\.txt/);
      assert.match(audit, /Independent review/);
    } else {
      assert.equal(d.route, "direct");
      assert.match(audit, /Direct work/);
      assert.equal(d.totals.executor.calls, 0);
      assert.equal(pairStatsText(entries, labels("en")), labels("en").ext.emptyPairs);
      if (name.startsWith("lookup")) {
        const tools = name === "lookup" ? ["wiki_recall"] : ["wiki_recall", "bash"];
        assert.deepEqual(
          d.operations.map(op => [op.tool, op.workspaceEffect]),
          tools.map(tool => [tool, "unknown"])
        );
        assert.equal(message, "你好！今天有什么我能帮你的吗？");
        assert.deepEqual(d.checks, [{ criterion: "C1", evidence: ["E" + tools.length] }]);
        assert.match(audit, /E1 wiki_recall.*Workspace impact unknown/);
        assert.doesNotMatch(audit, /validation failed|Not accepted/);
        if (name === "lookup-command") {
          assert.equal(d.operations[1].exitCode, 0);
          assert.deepEqual(
            d.commandChecks.map(c => [c.evidenceId, c.state]),
            [["E2", "passed"]]
          );
          assert.match(audit, /Passed.*E2.*exit 0/);
        }
      } else if (name === "command") {
        assert.match(message, /printf OK.*exit 0/);
        assert.equal(d.commandChecks[0].state, "passed");
      } else {
        assert.equal(readFileSync(join(cwd, "note.txt"), "utf8"), "OK");
        if (name === "edit-check") {
          assert.deepEqual(
            d.operations.map(op => op.workspaceEffect),
            ["changed", "unknown"]
          );
          assert.deepEqual(d.checks[0].evidence, ["E1", "E2"]);
          assert.equal(d.commandChecks[0].state, "passed");
        }
      }
    }
  });
