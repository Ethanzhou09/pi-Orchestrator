import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { normalizeContext } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { estimateTokens } from "@earendil-works/pi-coding-agent";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = "github.com/Ethanzhou09/pi-Orchestrator";

// A checkout inside the development repository would accidentally resolve
// pi-ai's utility subpaths from the repository's own node_modules.
for (const embedded of [false, true]) {
  test("Pi loads a managed Git checkout without installed peers · " + (embedded ? "embedded APIs only" : "host SDK"), t => {
    const cwd = mkdtempSync(join(tmpdir(), "pi install 独立-"));
    t.after(() => rmSync(cwd, {recursive: true, force: true}));
    const agent = join(cwd, "agent");
    const installed = join(agent, "git", source);
    mkdirSync(installed, {recursive: true});
    cpSync(join(root, "src"), join(installed, "src"), {recursive: true});
    copyFileSync(join(root, "package.json"), join(installed, "package.json"));
    for (const file of ["models.ts", "adaptive-models.ts"]) copyFileSync(join(root, "test", file), join(cwd, file));
    writeFileSync(join(agent, "settings.json"), JSON.stringify({packages: ["git:" + source]}));
    const env = { ...process.env, NODE_PATH: "", PI_CODING_AGENT_DIR: agent, GIT_ALLOW_PROTOCOL: "file",
      PI_TELEMETRY: "0", PI_OFFLINE: "1", ORCHESTRATOR_TEST: "public-direct" };
    // A binary supplies package roots through Pi but has no separate SDK files.
    if (embedded) env.PI_PACKAGE_DIR = cwd;
    else delete env.PI_PACKAGE_DIR;
    const args = ["-na", "-ns", "-np", "-nc", "--no-mcp", "--no-session"];
    const run = flags => {
      const result = spawnSync("pi", [...args, ...flags], { cwd, env, encoding: "utf8", timeout: 20000 });
      assert.ifError(result.error);
      assert.doesNotMatch(result.stderr, /Failed to load|Cannot find module|Unknown options/);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    assert.match(run(["--help"]), /--orchestrator-stream/);
    writeFileSync(join(cwd, "probe.ts"), `
      import { writeFileSync } from "node:fs";
      import { normalizeContext } from "@earendil-works/pi-ai";
      import { estimateInput, limits } from "./agent/git/${source}/src/pi-budget.ts";
      export default function () {
        const context = normalizeContext({messages: [{role:"user", content:"x".repeat(70000), timestamp:1}]});
        const input = estimateInput(context);
        const cap = limits?.clampMaxTokensToContext({contextWindow:32000}, context, 10000);
        writeFileSync("budget.json", JSON.stringify({input, cap}));
      }`);
    const events = run(["-e", "./models.ts", "-e", "./probe.ts", "--model", "orchestrator",
      "--orchestrator-planner", "fixture-p/p", "--orchestrator-executor", "fixture-e/e",
      "--mode", "json", "-p", "Explain recursion."]).trim().split("\n").map(JSON.parse);
    const answers = events.filter(e => e.type === "message_end" && e.message.role === "assistant" && e.message.stopReason === "stop");
    const deltas = events.filter(e => e.assistantMessageEvent?.type === "text_delta").map(e => e.assistantMessageEvent.delta);
    assert.equal(answers.length, 1);
    assert.ok(deltas.length > 1);
    assert.equal(deltas.join(""), answers[0].message.content[0].text);
    assert.match(deltas.join(""), /base case/);
    assert.equal(existsSync(join(installed, "node_modules")), false);
    const context = normalizeContext({messages: [{role:"user", content:"x".repeat(70000), timestamp:1}]});
    const budget = JSON.parse(readFileSync(join(cwd, "budget.json"), "utf8"));
    assert.deepEqual(budget, embedded ? {input: estimateTokens(context.messages[0])} : {
      input: estimateContextTokens(context).tokens,
      cap: clampMaxTokensToContext({contextWindow: 32000}, context, 10000),
    });
  });
}
