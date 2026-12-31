import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { runTask } from "../src/run.ts";
import { defaults } from "../src/settings.ts";
import { emptyUsage } from "../src/usage.ts";

let id = 0;
export const call = (name, args) => ({ type: "toolCall", name, arguments: args, id: "t" + ++id });
export const write = (path, content) => call("write", { path, content });
export const read = path => call("read", { path });
export const bash = command => call("bash", { command });
export const answer = (evidence = [], answer = "Done.", more = {}) =>
  call("answer_directly", { evidence, answer, ...more });
export const blocked = () => answer([], "Verification incomplete.", { blocked: true });
export const report = (summary = "Summary", more = {}) => call("submit_work", { summary, ...more });
export const plan = (extra = {}) =>
  call("submit_plan", { kind: "work", steps: ["Implement"], criteria: ["Check the result"], ...extra });
export const accept = (evidence, message = "Approved.") =>
  call("finish_review", { verdict: "accept", message, checks: [{ criterion: "C1", evidence }] });
export const delegate = (task, mode = "read", paths) => call("delegate", { task, mode, ...(paths ? { paths } : {}) });
export const stage = (path, content) => call("stage_file", { path, ...(content !== undefined ? { content } : {}) });
export const user = content => ({ role: "user", content, timestamp: Date.now() });
export const outputs = ctx => ctx.messages.filter(m => m.role === "toolResult").map(m => m.content[0].text);
export const ids = ctx =>
  outputs(ctx)
    .map(s => JSON.parse(s).evidenceId)
    .filter(Boolean);
export const tools = ctx => ctx.tools.map(t => t.name);
export const outcome = (name, args, text, exit, error = false) => ({
  toolCall: call(name, args),
  isError: error,
  durationMs: 1,
  result: { content: [{ type: "text", text }], ...(exit === undefined ? {} : { structuredContent: { exit_code: exit } }) },
});

export function adaptive(
  t,
  { planner = [], worker = [], execute, config, names, prompt = "Update workspace", context, options, readOnlyTools = new Set() } = {}
) {
  const cwd = mkdtempSync(resolve(tmpdir(), "pi-adaptive-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const abs = path => resolve(cwd, path);
  const requests = [],
    actions = [],
    updates = [],
    errors = [];
  const controller = new AbortController();
  const models = Object.fromEntries(
    ["planner", "executor"].map(id => [
      id,
      {
        id,
        api: "fixture",
        provider: "fixture",
        name: id,
        contextWindow: 64000,
        maxTokens: 8192,
        input: ["text"],
        thinkingLevel: "off",
      },
    ])
  );
  const registry = {
    find: (_provider, id) => models[id],
    streamSimple(model, context, opts) {
      const scripts = model.id === "executor" ? worker : planner;
      const next = Array.isArray(scripts) ? scripts.shift() : scripts;
      const request = { model, context, opts };
      requests.push(request);
      return {
        result: async () => {
          try {
            assert.ok(
              next,
              "Unexpected extra " + model.id + " call. Last message " + JSON.stringify(context.messages.at(-1)).slice(-500)
            );
            const result = typeof next === "function" ? await next(context, opts, requests) : next;
            const usage = { ...emptyUsage(), input: 50, output: 10, totalTokens: 60 };
            return {
              role: "assistant",
              api: model.api,
              provider: model.provider,
              model: model.id,
              stopReason: "toolUse",
              content: Array.isArray(result) ? result : [result],
              timestamp: Date.now(),
              usage,
              ...(result?.role ? result : {}),
            };
          } catch (err) {
            errors.push(err);
            throw err;
          }
        },
      };
    },
  };
  async function executeTool(name, args, opts) {
    actions.push({ name, args });
    const value = await execute?.(name, args, opts, cwd);
    if (value) return value;
    if (name === "write") writeFileSync(abs(args.path), args.content);
    const output = name === "read" ? readFileSync(abs(args.path), "utf8") : "OK";
    return outcome(name, args, output, name === "bash" ? 0 : undefined);
  }
  const ctx = {
    cwd,
    mode: "json",
    tools: (names ?? ["read", "write", "edit", "bash", "ls", "grep", "orchestrate_run"]).map(name => ({
      name,
      parameters: { type: "object" },
      description: name,
    })),
    modelRegistry: registry,
    executeTool,
    ...context,
  };
  const profile = { ...defaults, ...models, ...config };
  const run = async (history = [user(prompt)], extra = {}) => {
    const result = await runTask(
      ctx,
      profile,
      { history, system: "Fixture system" },
      controller.signal,
      () => {},
      u => updates.push(u),
      readOnlyTools,
      { ...options, ...extra }
    );
    if (errors.length) throw errors[0];
    return result;
  };
  return { run, requests, actions, updates, errors, controller, ctx, profile, cwd, abs, models };
}
