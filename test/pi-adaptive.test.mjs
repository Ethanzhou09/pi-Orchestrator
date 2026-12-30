import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { includeDelivery, readDelivery } from "../src/session-recovery.ts";
import { pairStatsText, summarizeBranch } from "../src/session-stats.ts";
import { taskAuditText } from "../src/task-audit.ts";
import { t as labels } from "../src/i18n.ts";
import { assertFinalStream, modeFixture, modeReceipt, publicText } from "./pi-fixture.mjs";

for (const [name, expected, requests] of [
  ["command", "accepted", 3],
  ["single", "accepted", 3],
  ["roundtrip", "accepted", 4],
  ["edit", "accepted", 3],
  ["wrong-command", "partial", 3],
  ["unrelated", "partial", 4],
  ["wrong", "partial", 4],
  ["deny", "partial", 3],
  ["parallel", "accepted", 9],
  ["background", "answered", 7],
  ["reviewed", "accepted", 5],
])
  test("Pi adaptive · " + name, t => {
    const { cwd, env, args } = modeFixture(t, "adaptive-" + name, name === "reviewed" ? "reviewed" : "auto");
    const session = join(cwd, "session.jsonl");
    args.splice(args.indexOf("--no-session"), 1, "--session", session);
    const prompt = name.includes("command")
      ? "Run printf OK."
      : name === "parallel"
        ? "Update both files."
        : name === "background"
          ? "Check both files."
          : "Create note.txt containing exactly OK.";
    for (const file of ["one.txt", "two.txt", "other.txt"]) writeFileSync(join(cwd, file), "Original\n");
    if (name === "background") writeFileSync(join(cwd, "note.txt"), "OK");
    if (name === "edit") writeFileSync(join(cwd, "note.txt"), "BEFORE");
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
    if (name === "parallel" || name === "background") {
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
      if (name === "command") {
        assert.match(message, /printf OK.*exit 0/);
        assert.equal(d.commandChecks[0].state, "passed");
      } else assert.equal(readFileSync(join(cwd, "note.txt"), "utf8"), "OK");
    }
  });
