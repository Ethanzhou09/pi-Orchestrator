import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EvidenceLedger, ReadLoopTracker } from "../src/evidence.ts";
import { parsePorcelainV2Paths, targetFileFingerprint, workspaceFingerprint } from "../src/workspace.ts";

const bindings = ["printf test", "printf build"].map((command, i) => ({criterion: "C" + (i + 1), tool: "bash", command}));
const plan = {kind: "work", steps: ["Check"], criteria: ["Test", "Build"], requiredCommands: bindings};
const review = {verdict: "accept", message: "Done", checks: bindings.map(({criterion}, i) => ({criterion, evidence: ["E" + (i + 1)]}))};

async function runCommands(cwd, onSecond = () => {}) {
  const ledger = new EvidenceLedger();
  const tracker = new ReadLoopTracker();
  for (const [i, binding] of bindings.entries()) {
    const toolCall = {type: "toolCall", id: String(i), name: "bash", arguments: {command: binding.command}};
    const ctx = {cwd, executeTool: async () => {
      if (i === 1) onSecond();
      return {toolCall, durationMs: 1, isError: false, result: {content: [], structuredContent: {exit_code: 0}}};
    }};
    await ledger.executeAndRecordTool({ctx, toolCall, nodeIndex: 1, isReadAllowed: () => false, acceptsImages: false,
      readTracker: tracker, signal: new AbortController().signal, onStart() {}});
  }
  return ledger;
}

test("two required commands stay valid across the 2,000/2,001 Git path boundary but detect the last dirty file", async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-orch-worktree-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  execFileSync("git", ["init", "-q"], {cwd: root});
  const cwd = join(root, "subdir");
  mkdirSync(cwd);
  for (let i = 0; i < 2000; i++) writeFileSync(join(root, "file-" + i), "x");
  const last = join(root, "zz-last");
  for (const n of [2000, 2001]) {
    if (n === 2001) writeFileSync(last, "1");
    const ledger = await runCommands(cwd);
    assert.deepEqual(ledger.commandChecks(bindings).map(c => c.state), ["passed", "passed"], String(n));
    assert.equal(ledger.revision, 0);
    ledger.validateReview(review, plan);
  }
  const changed = await runCommands(cwd, () => {
    const stat = statSync(last);
    writeFileSync(last, "2");
    utimesSync(last, stat.atime, stat.mtime);
  });
  assert.equal(changed.operations[1].workspaceEffect, "changed");
  assert.equal(changed.commandChecks(bindings)[0].state, "stale");
  assert.throws(() => changed.validateReview(review, plan));
});

test("an unscannable tree never validates earlier checks by equating two unknown snapshots", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orch-unknown-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  mkdirSync(join(cwd, "d/".repeat(12)), {recursive: true});
  assert.equal(await workspaceFingerprint(cwd), null);
  const ledger = await runCommands(cwd);
  assert.equal(ledger.revision, 2);
  assert.deepEqual(ledger.operations.map(op => op.workspaceEffect), ["unknown", "unknown"]);
  assert.equal(ledger.hasWriteOrObservedChange, false);
  assert.equal(ledger.modifiedSummary(), "(none)");
  assert.throws(() => ledger.validateReview(review, plan));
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

    // A large untracked set cannot hide tracked edits.
    for (let i = 510; i < 2050; i++) {
      writeFileSync(join(dir, `f-${String(i).padStart(4, "0")}.txt`), "x");
    }
    const large = await workspaceFingerprint(dir);
    assert.ok(large);
    writeFileSync(join(dir, "tracked.txt"), "DDDD");
    assert.notEqual(await workspaceFingerprint(dir), large);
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
  // Exceed the non-Git traversal depth so the scan is genuinely incomplete.
  mkdirSync(join(cwd, "dir/".repeat(12)), {recursive: true});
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

test("a scan budget expiry returns unknown, an in-flight caller abort propagates instead", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-orch-scan-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const caller = new AbortController();
  const running = workspaceFingerprint(dir, caller.signal);
  caller.abort(new Error("stop during scan"));
  await assert.rejects(running, /stop during scan/);
  const budget = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => budget.signal);
  const timed = workspaceFingerprint(dir);
  budget.abort(new Error("budget expired"));
  assert.equal(await timed, null);
});
