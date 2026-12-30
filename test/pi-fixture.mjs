import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, on, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../", import.meta.url));

export function startRpc(t, cwd, env, args, responders = {}) {
  const child = spawn("pi", [...args, "--mode", "rpc"], {cwd, env, stdio: ["pipe","pipe","pipe"]});
  t.after(() => { child.stdin.end(); child.kill(); });
  const picks = [];
  const inputs = [];
  const notifications = new EventEmitter();
  const events = [];
  const pending = new Map();
  let sequence = 0;
  const rl = createInterface({input: child.stdout});
  rl.on("line", line => {
    const event = JSON.parse(line);
    events.push(event);
    notifications.emit("event", event);
    if (event.type === "agent_settled") notifications.emit("settled");
    if (event.type === "extension_ui_request" && event.method === "select") {
      picks.push(event.options);
      const value = responders.select?.(event, picks) ?? ["fixture-p/p", "fixture-e/e"][picks.length - 1];
      child.stdin.write(JSON.stringify({type:"extension_ui_response", id:event.id, value}) + "\n");
    } else if (event.type === "extension_ui_request" && event.method === "input") {
      inputs.push({title: event.title, value: event.value ?? event.placeholder});
      const value = responders.input?.(event, inputs) ?? "";
      child.stdin.write(JSON.stringify({type:"extension_ui_response", id:event.id, value}) + "\n");
    } else if (event.type === "response") pending.get(event.id)?.(event);
  });
  function command(type, fields = {}) {
    const id = String(++sequence);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(Error("RPC timeout: " + type)); }, 8000);
      pending.set(id, event => {
        clearTimeout(timer);
        pending.delete(id);
        if (event.success) resolve(event.data);
        else reject(Error(event.error));
      });
      child.stdin.write(JSON.stringify({id, type, ...fields}) + "\n");
    });
  }
  async function promptAndSettle(message) {
    const start = events.length;
    await Promise.all([
      once(notifications, "settled", {signal: AbortSignal.timeout(8000)}),
      command("prompt", {message}),
    ]);
    return events.slice(start).filter(e => e.type === "message_end" && e.message.role === "assistant").map(e => e.message);
  }
  function respond(event, response) {
    child.stdin.write(JSON.stringify({type: "extension_ui_response", id: event.id, ...response}) + "\n");
  }
  return {command, picks, inputs, promptAndSettle, events, notifications, respond};
}

export async function waitForRpcEvent(notifications, matches) {
  for await (const [event] of on(notifications, "event", {signal: AbortSignal.timeout(8000)})) {
    if (matches(event)) return event;
  }
}

export function modeFixture(t, scenario, mode, profile = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-orchestrator-mode-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const config = join(cwd, "config");
  mkdirSync(config);
  const path = join(config, "orchestrator.json");
  writeFileSync(path, JSON.stringify({version: 1, ...profile}));
  const env = { ...process.env, PI_CODING_AGENT_DIR: config, PI_OFFLINE: "1", PI_TELEMETRY: "0",
    PI_ORCHESTRATOR_LANG: "en", ORCHESTRATOR_TEST: scenario };
  const args = ["-na", "-ne", "-ns", "-np", "-nc", "--no-mcp", "--no-session",
    "-e", root, "-e", join(root, "test/models.ts"), "--model", "orchestrator",
    "--orchestrator-planner", "fixture-p/p", "--orchestrator-executor", "fixture-e/e"];
  if (mode) args.push("--orchestrator-mode", mode);
  return { cwd, path, env, args, sample: join(cwd, "sample.txt") };
}

export const modeReceipt = events => events.filter(e => e.type === "message_end" && e.message.toolName === "orchestrate_run")
  .map(e => e.message.details);
export const confirmation = event => event.type === "extension_ui_request" && event.method === "confirm";
export const notice = events => events.findLast(e => e.type === "extension_ui_request" && e.method === "notify")?.message;

export const isPublicDelta = event => event.type === "message_update" && event.assistantMessageEvent.type === "text_delta";
export const publicText = events => events.filter(isPublicDelta).map(event => event.assistantMessageEvent.delta).join("");

export function assertFinalStream(events, text) {
  const receipt = events.findIndex(e => e.type === "message_end" && e.message.toolName === "orchestrate_run");
  const first = events.findIndex(isPublicDelta);
  const end = events.filter(e => e.type === "message_end" && e.message.role === "assistant" && e.message.content.some(b => b.type === "text"));
  assert.ok(receipt >= 0 && first > receipt);
  assert.equal(events[receipt].message.details.delivery, "pending");
  assert.equal(end.length, 1);
  assert.equal(end[0].message.stopReason, "stop");
  assert.equal(events.filter(isPublicDelta).length > 1, true);
  assert.equal(publicText(events), text);
  assert.deepEqual(end[0].message.content, [{type: "text", text}]);
  assert.equal(events.filter(e => e.assistantMessageEvent?.type === "text_start").length, 1);
  assert.equal(events.filter(e => e.assistantMessageEvent?.type === "text_end").length, 1);
  assert.doesNotMatch(JSON.stringify(events), /"answerPreview"|"streamingPreview"|PRIVATE_NOTE|PRIVATE_THINKING|UNVERIFIED/);
}
