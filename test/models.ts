import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fauxProvider, fauxAssistantMessage as reply, fauxText, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const call = (name: string, args: Record<string, any>) => reply(fauxToolCall(name, args), {stopReason: "toolUse"});
const report = (s: string) => call("submit_work", {summary: s});
function accept(evidence: string, message = "Reviewed fixture.") {
  return call("finish_review", {verdict: "accept", checks: [{criterion: "C1", evidence: [evidence]}], message});
}

export default function(pi: ExtensionAPI) {
  const scenario = process.env.ORCHESTRATOR_TEST;
  const speed = scenario === "terminal" ? 90 : 100000;
  const plannerWindow = scenario === "many-evidence-review" ? 8000 : 96000;
  const plannerMax = scenario === "many-evidence-review" ? 2048 : 32000;
  const planner = fauxProvider({provider: "fixture-p", api: "fixture-p", tokensPerSecond: speed, models: [{id: "p", reasoning: scenario === "terminal", contextWindow: plannerWindow, maxTokens: plannerMax}]});
  const worker = fauxProvider({provider: "fixture-e", api: "fixture-e", tokensPerSecond: speed, models: [{id: "e", input: ["text"], contextWindow: 32000, maxTokens: 10000}]});
  pi.registerProvider(planner.provider);
  pi.registerProvider(worker.provider);
  if (scenario === "direct-image") {
    pi.on("context", event => ({messages: event.messages.map(m => m.role === "user"
      ? {...m, content: [{type: "text", text: "Describe the supplied image."}, {type: "image", mimeType: "image/png",
          data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB1kAAAAASUVORK5CYII="}]} : m)}));
  }
  if (scenario === "direct" || scenario === "direct-image") {
    planner.setResponses([context => {
      if (!getCurrentTools(context.messages).some(t => t.name === "answer_directly")) throw Error("missing direct answer tool");
      if (scenario === "direct-image" && !JSON.stringify(context.messages).includes("image/png")) throw Error("missing image");
      return reply([fauxText("PRIVATE_PLAN"), fauxToolCall("answer_directly", {answer: "Direct fixture."})], {stopReason: "toolUse"});
    }]);
    return;
  }
  if (scenario === "plan-error") {
    planner.setResponses([reply([], {stopReason: "error", errorMessage: "401 Unauthorized"})]);
    return;
  }
  if (scenario === "architecture" || scenario === "read-loop" || scenario === "grep-loop") {
    const readPart = (offset: number) => scenario === "grep-loop"
      ? call("grep", {pattern: "Parser", path: "sample.txt"})
      : call("read", {path: "sample.txt", offset, limit: 1});
    const loop = scenario === "read-loop" || scenario === "grep-loop";
    planner.setResponses([
      readPart(1), readPart(loop ? 1 : 2), readPart(loop ? 1 : 3),
      context => {
        const readTool = scenario === "grep-loop" ? "grep" : "read";
        const canRead = getCurrentTools(context.messages).some(t => t.name === readTool);
        if (canRead === loop) throw Error("failed to distinguish repeated reads from different line ranges");
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || last.isError || last.content[0]?.type !== "text") throw Error("missing file contents");
        const {output, evidenceId} = JSON.parse(last.content[0].text);
        return call("answer_directly", {answer: output.trim(), evidence: [evidenceId]});
      },
    ]);
    return;
  }
  if (scenario === "project-analysis") {
    planner.setResponses([
      reply(["src/extension.ts", "src/run.ts"].map(path => fauxToolCall("read", {path})), {stopReason: "toolUse"}),
      call("answer_directly", {answer: "PRIVATE_PLAN", evidence: ["E37"]}),
      context => {
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || !last.isError) throw Error("accepted a fabricated reference");
        const observed = context.messages.flatMap(m => m.role === "toolResult" && m.toolName === "read" && !m.isError && m.content[0]?.type === "text"
          ? [JSON.parse(m.content[0].text)] : []);
        if (!observed[0]?.output.includes("registerVirtualModel") || !observed[1]?.output.includes("runTask")) throw Error("missing source evidence");
        return call("answer_directly", {answer: "extension.ts 注册虚拟模型，run.ts 驱动规划、执行和验收。", evidence: observed.map(o => o.evidenceId)});
      },
    ]);
    return;
  }
  if (scenario === "missing-file-clarify") {
    planner.setResponses([
      call("read", {path: "does-not-exist.txt"}),
      call("answer_directly", {answer: "PRIVATE_DRAFT", evidence: ["E99"]}),
      context => {
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || !last.isError) throw Error("fabricated evidence ID was not rejected");
        return call("answer_directly", {answer: "File does-not-exist.txt was not found; please confirm the path.", evidence: ["E1"]});
      },
    ]);
    return;
  }
  if (scenario === "historical-image") {
    pi.on("context", event => ({
      messages: [
        {
          role: "user",
          timestamp: 1,
          content: [
            {type: "text", text: "Earlier screenshot"},
            {type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB1kAAAAASUVORK5CYII="},
          ],
        },
        {
          role: "assistant",
          api: "fixture-p",
          provider: "fixture-p",
          model: "p",
          content: [{type: "text", text: "Noted the screenshot."}],
          stopReason: "stop",
          usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
          timestamp: 2,
        },
        ...event.messages,
      ],
    }));
  }
  if (scenario === "required-command") {
    const command = "printf '%s\\n' verified";
    const base = {kind: "work", steps: ["Run the configured check"], criteria: ["Check succeeds"]};
    const binding = (criterion: string) => call("submit_plan", { ...base, requiredCommands: [{ criterion, tool: "bash", command }] });
    const hasBinding = context => context.messages.some(m => m.role === "user" && typeof m.content === "string" &&
      m.content.includes("C1 bash: " + JSON.stringify(command)));
    planner.setResponses([
      binding("C2"),
      context => {
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || !last.isError) throw Error("accepted a binding to a non-existent criterion");
        return binding("C1");
      },
      context => {
        if (!hasBinding(context) || !JSON.stringify(context.messages).includes("1. C1: E3")) throw Error("missing reviewer command handoff");
        if (getCurrentTools(context.messages).some(t => t.name === "bash")) throw Error("reviewer can execute commands");
        return accept("E1");
      },
      context => {
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || !last.isError) throw Error("ls receipt was accepted for the command");
        return accept("E2");
      },
      context => {
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || !last.isError) throw Error("similar command receipt was accepted");
        return accept("E3", "Accepted exact command evidence.");
      },
    ]);
    worker.setResponses([
      context => {
        if (!hasBinding(context)) throw Error("missing executor command handoff");
        return call("ls", {path: "."});
      },
      call("bash", {command: command + "; true"}),
      call("bash", {command}),
      report("Ran the requested check."),
    ]);
    return;
  }
  if (scenario === "shell-mutation") {
    planner.setResponses([
      call("submit_plan", {kind: "work", steps: ["Write sample.txt and verify"], criteria: ["sample.txt contains OK"]}),
      accept("E2"),
      context => {
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || !last.isError) throw Error("stale pre-shell-mutation evidence was accepted");
        return accept("E3");
      },
      context => {
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || !last.isError) throw Error("mutating bash evidence was accepted as verification");
        return call("finish_review", {verdict: "revise", checks: [], message: "sample.txt was modified by bash; restore OK."});
      },
      call("read", {path: "sample.txt"}),
      context => {
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || last.isError || last.content[0]?.type !== "text") throw Error("missing read of restored file");
        const record = JSON.parse(last.content[0].text);
        if (record.output !== "OK") throw Error("reviewer did not observe restored OK");
        return accept(record.evidenceId);
      },
    ]);
    worker.setResponses([
      call("write", {path: "sample.txt", content: "OK"}),
      call("read", {path: "sample.txt"}),
      call("bash", {command: "printf WRONG > sample.txt"}),
      report("Wrote sample.txt and ran shell command."),
      call("write", {path: "sample.txt", content: "OK"}),
      report("Restored sample.txt to OK."),
    ]);
    return;
  }
  if (scenario === "windows") {
    pi.on("context", event => ({messages: [
      {role: "user", timestamp: 1, content: "OLDER_TURN " + "1234".repeat(37000)},
      ...event.messages,
    ]}));
  }
  if (scenario === "oversize") {
    pi.on("context", event => ({messages: event.messages.map(m => m.role === "user"
      ? {...m, content: "这是必须保留的当前请求。".repeat(4800)} : m)}));
  }
  if (scenario === "steer" || scenario === "steer-after-write" || scenario === "steer-after-custom-write") {
    const afterShellWrite = scenario === "steer-after-write";
    const customPath = scenario === "steer-after-custom-write" ? process.env.ORCHESTRATOR_STEER_PATH : undefined;
    if (scenario === "steer-after-custom-write" && !customPath) throw Error("missing custom write target fixture");
    if (customPath) {
      pi.registerTool({
        name: "fixture_write_then_wait", label: "Fixture write", description: "Write to a path and wait for interruption.",
        parameters: Type.Object({path: Type.String()}),
        async execute(_id, {path}, signal, onUpdate, ctx) {
          const target = join(ctx.cwd, path);
          await mkdir(dirname(target), {recursive: true});
          await writeFile(target, "written");
          onUpdate?.({content: [{type: "text", text: "SIDE_EFFECT_READY"}], details: undefined});
          await delay(30000, undefined, {signal});
          return {content: [{type: "text", text: "done"}], details: undefined};
        },
      });
    }
    const expectedTarget = customPath ?? (afterShellWrite ? "side-effect.txt" : undefined);
    planner.setResponses([
      call("submit_plan", {kind: "work", steps: ["Run slow check"], criteria: ["Check completed"]}),
      context => {
        const text = JSON.stringify(context.messages);
        if (!text.includes("STEER_OVERRIDE") || !text.includes("interrupted by user steering")) {
          throw Error("missing steered handoff context");
        }
        if (expectedTarget && (!text.includes(expectedTarget) || !text.includes("outcome unknown") || !text.includes("Check their targets"))) {
          throw Error("missing the exact uncertain target and re-check instruction in the next planner context");
        }
        return call("answer_directly", {answer: "Steered fixture OK."});
      },
    ]);
    worker.setResponses([
      customPath ? call("fixture_write_then_wait", {path: customPath})
        : call("bash", {command: afterShellWrite ? "printf written > side-effect.txt; printf SIDE_EFFECT_READY; sleep 30" : "sleep 1.5"}),
      report("Slow check finished."),
    ]);
    return;
  }
  if (scenario === "deadline") {
    planner.setResponses([
      call("submit_plan", {kind: "work", steps: ["Run slow check"], criteria: ["Check completed"]}),
      call("finish_review", {verdict: "blocked", checks: [], message: "Slow check finished."}),
    ]);
    worker.setResponses([
      call("bash", {command: "sleep 2"}),
      report("Slow check finished."),
    ]);
    return;
  }
  planner.setResponses([
    ...scenario === "inspected" ? [
      call("read", {path: "sample.txt"}),
      call("answer_directly", {answer: "PRIVATE_PLAN: unreviewed result"}),
    ] : [],
    ...scenario === "mixed" ? [reply([
      fauxToolCall("answer_directly", {answer: "PRIVATE_PLAN: premature answer"}),
      fauxToolCall("read", {path: "sample.txt"}),
    ], {stopReason: "toolUse"})] : [],
    (context, options) => {
      if (scenario === "windows" && (!JSON.stringify(context.messages).includes("OLDER_TURN") || options?.maxTokens !== 32000)) throw Error("planner window or output cap incorrect");
      const last = context.messages.at(-1);
      if ((scenario === "inspected" || scenario === "mixed") && (last?.role !== "toolResult" || !last.isError)) throw Error("premature completion was not rejected");
      if (!getCurrentTools(context.messages).some(t => t.name === "submit_plan") || getCurrentTools(context.messages).some(t => t.name === "write")) throw Error("bad planner tool set");
      return reply([fauxText("PRIVATE_PLAN"), fauxToolCall("submit_plan", {kind: "work", steps: ["Update sample.txt", "Check its contents"], criteria: ["sample.txt contains OK"]})], {stopReason: "toolUse"});
    },
    ...scenario === "repair" ? [call("finish_review", {verdict: "revise", checks: [], message: "Fix sample.txt; it contains WRONG."})] : [],
    ...scenario === "denied" || scenario === "en-denied" ? [
      accept("E1"),
      call("finish_review", {verdict: "blocked", checks: [], message: "Required write was denied."}),
    ] : [
      call("read", {path: "sample.txt"}),
      (context: any) => {
        if (getCurrentTools(context.messages).some(t => t.name === "answer_directly")) throw Error("direct answer exposed during review");
        const last = context.messages.at(-1);
        const record = JSON.parse(last.content[0].text);
        if (last.role !== "toolResult" || last.isError || record.output !== "OK") throw Error("reviewer did not observe final file");
        const msg = scenario === "long-review" ? "Reviewed fixture. " + "Long verified detail. ".repeat(500) : "Reviewed fixture.";
        return accept(record.evidenceId, msg);
      },
    ],
  ]);
  worker.setResponses([
    ...scenario === "transient-retry" ? [reply([], {stopReason: "error", errorMessage: "429 Rate limit exceeded"})] : [],
    ...scenario === "non-consecutive-corrections" ? [reply([fauxText("Plain text 1")], {stopReason: "stop"})] : [],
    (context, options) => {
      if (scenario === "windows" && (JSON.stringify(context.messages).includes("OLDER_TURN") || options?.maxTokens !== 10000 ||
        !JSON.stringify(context.messages).includes("Update sample.txt"))) throw Error("worker window or output cap incorrect");
      if (scenario === "historical-image") {
        const serialized = JSON.stringify(context.messages);
        if (serialized.includes("image/png")) throw Error("historical image was passed to text-only executor");
        if (!serialized.includes("Earlier image omitted")) throw Error("historical image was not degraded cleanly");
      }
      if (getCurrentTools(context.messages).some(t => t.name === "answer_directly")) throw Error("direct answer exposed during execution");
      if (!JSON.stringify(context).includes("Check its contents") || !getCurrentTools(context.messages).some(t => t.name === "write")) throw Error("plan not handed to worker");
      return call("write", {path: "sample.txt", content: scenario === "repair" ? "WRONG" : "OK"});
    },
    ...scenario === "non-consecutive-corrections" ? [reply([fauxText("Plain text 2")], {stopReason: "stop"})] : [],
    ...(scenario === "long-task" || scenario === "legacy-call-limit" || scenario === "many-evidence-review"
      ? Array.from({length: scenario === "many-evidence-review" ? 35 : 18}, (_, i) => call("read", {path: "checklist.txt", offset: i + 1, limit: 1}))
      : []),
    reply([fauxText("PRIVATE_REPORT"), fauxToolCall("submit_work", {summary: "Updated sample.txt."})], {stopReason: "toolUse"}),
    ...scenario === "repair" ? [
      (context: any) => {
        if (!JSON.stringify(context.messages).includes("Fix sample.txt")) throw Error("missing repair handoff");
        return call("write", {path: "sample.txt", content: "OK"});
      },
      report("Corrected sample.txt."),
    ] : [],
  ]);
  if (scenario === "denied" || scenario === "en-denied") pi.on("tool_call", event => event.toolName === "write" ? {block: true, reason: "fixture denied write"} : undefined);
}
