import { adaptiveModels } from "./adaptive-models.ts";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fauxProvider, fauxAssistantMessage as reply, fauxText, fauxThinking, fauxToolCall, getCurrentTools, type FauxResponseFactory, type TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const call = (name: string, args: Record<string, any>) => reply(fauxToolCall(name, args), {stopReason: "toolUse"});
const report = (s: string) => call("submit_work", {summary: s});
function accept(evidence: string, message = "Reviewed fixture.") {
  return call("finish_review", {verdict: "accept", checks: [{criterion: "C1", evidence: [evidence]}], message});
}

export default function(pi: ExtensionAPI) {
  const scenario = process.env.ORCHESTRATOR_TEST;
  const publicScenario = scenario?.startsWith("public-");
  const speed = scenario === "terminal" ? 90 : scenario === "live-run" || publicScenario ? 120 : 100000;
  const squeezeHistory = scenario === "steer-after-long-shell-write" || scenario === "steer-after-custom-write";
  const smallPlanner = scenario === "many-evidence-review" || squeezeHistory;
  const plannerWindow = smallPlanner ? 8000 : 96000;
  const plannerMax = smallPlanner ? 2048 : 32000;
  const plannerModel = {id: "p", reasoning: scenario === "terminal", contextWindow: plannerWindow, maxTokens: plannerMax};
  const planner = fauxProvider({provider: "fixture-p", api: "fixture-p", tokensPerSecond: speed,
    ...(scenario === "architecture" || scenario === "live-run" || publicScenario ? {tokenSize: {min: 1, max: 1}} : {}),
    models: scenario === "transport-model-switch" ? [plannerModel, {...plannerModel, id: "p-next"}] : [plannerModel]});
  const worker = fauxProvider({provider: "fixture-e", api: "fixture-e", tokensPerSecond: speed,
    ...(scenario === "public-progress" ? {tokenSize: {min: 1, max: 1}} : {}),
    models: [{id: "e", input: ["text"], contextWindow: 32000, maxTokens: 10000}]});
  // Older fixtures script the control turns only. Supply their separate tool-free
  // reply from another faux provider, without consuming the next scripted control.
  for (const {provider} of [planner, worker]) {
    if (publicScenario) {
      pi.registerProvider(provider);
      continue;
    }
    const render = fauxProvider({ provider: provider.id, tokensPerSecond: 100000, tokenSize: {min: 1, max: 1} });
    pi.registerProvider({
      ...provider,
      streamSimple(model, context, options) {
        const last = context.messages.at(-1);
        if (last?.role === "user" && typeof last.content === "string" && last.content.startsWith('{"approvedAnswer":') &&
            !getCurrentTools(context.messages).length) {
          render.setResponses([reply(JSON.parse(last.content).approvedAnswer)]);
          return render.provider.streamSimple(model, context, options);
        }
        return provider.streamSimple(model, context, options);
      },
    });
  }
  if (scenario?.startsWith("adaptive-")) return adaptiveModels(pi,scenario.slice(9),planner,worker);
  if (publicScenario) {
    const brief = "A function may call itself.";
    const detailed = "Recursion means a function calls itself.\nThe base case stops the recursion. 递归需要终止条件。";
    const answer = (text = brief) => call("answer_directly", { answer: text, evidence: [], preview: true });
    const publicReply = (expected: string, output: string): FauxResponseFactory => (context, options) => {
      const serialized = JSON.stringify(context.messages);
      const last = context.messages.at(-1);
      if (getCurrentTools(context.messages).length || last?.role !== "user" || typeof last.content !== "string" ||
          JSON.parse(last.content).approvedAnswer !== expected || !serialized.includes("public reply") ||
          /PRIVATE_|UNVERIFIED|TOOL_SECRET|WORKER_RAW|REVISE/.test(serialized) || options?.maxRetries !== 0) {
        throw new Error("Unsafe final request");
      }
      return reply([fauxThinking("PRIVATE_THINKING"), fauxText(output)]);
    };
    if (scenario === "public-guarded") {
      const requiredCommands = ["printf test", "printf build"].map((command, i) =>
        ({criterion: "C" + (i + 1), tool: "bash", command}));
      const approved = "Checks: 2 passed. No files changed.";
      planner.setResponses([
        call("submit_plan", {kind: "work", steps: ["Run both commands"], criteria: ["Test", "Build"], requiredCommands}),
        call("finish_review", {verdict: "accept", message: approved,
          checks: requiredCommands.map(({criterion}, i) => ({criterion, evidence: ["E" + (i + 1)]}))}),
        publicReply(approved, "Checks: 3 passed. Modified README.md."),
      ]);
      worker.setResponses([
        reply(requiredCommands.map(({command}) => fauxToolCall("bash", {command})), {stopReason: "toolUse"}),
        report("Both commands passed, E1 and E2."),
      ]);
      return;
    }
    if (scenario === "public-progress") {
      const command = "printf 'Building\\n'; sleep 0.35; test -s sample.ts && printf 'PASS %s\\n' 42";
      planner.setResponses([
        call("submit_plan", {kind: "work", steps: ["写入 sample.ts", "运行检查并核对结果"], criteria: ["文件已写入且验证脚本运行成功"],
          requiredCommands: [{criterion: "C1", tool: "bash", command}]}),
        call("finish_review", {verdict: "accept", checks: [{criterion: "C1", evidence: ["E1", "E2"]}],
          message: "检查完成，脚本成功退出。"}),
        reply([fauxThinking("PRIVATE_THINKING".repeat(18)), fauxText("检查完成，脚本成功退出。")]),
      ]);
      worker.setResponses([
        call("write", {path: "sample.ts", content: "// PRIVATE_SOURCE\n".repeat(24)}),
        call("bash", {command}),
        reply([fauxThinking("PRIVATE_WORK".repeat(16)), fauxToolCall("submit_work", {summary: "已运行检查，见 E2。"})], {stopReason: "toolUse"}),
      ]);
      return;
    }
    if (scenario === "public-success") {
      planner.setResponses([
        reply([fauxText("PRIVATE_NOTE"), fauxToolCall("answer_directly", {answer: brief, preview: true, evidence: []})], {stopReason: "toolUse"}),
        publicReply(brief, detailed),
        context => {
          if (JSON.stringify(context.messages).split("The base case stops the recursion.").length !== 2) throw Error("lost public reply");
          return call("read", {path: "sample.txt"});
        },
        call("answer_directly", {answer: "UNVERIFIED", evidence: ["E99"]}),
        call("answer_directly", {answer: "The entry is main.", evidence: ["E1"]}),
        publicReply("The entry is main.", "The entry point in sample.txt is main. It invokes the parser."),
        call("submit_plan", {kind: "work", steps: ["Check sample"], criteria: ["Read sample"]}),
        accept("E99", "UNVERIFIED"),
        call("finish_review", {verdict: "revise", checks: [], message: "REVISE: check again."}),
        accept("E3", "Verified the entry point in sample.txt after a second check."),
        publicReply("Verified the entry point in sample.txt after a second check.", "Verified the entry point in sample.txt after a second check."),
        call("submit_plan", {kind: "work", steps: ["Check sample"], criteria: ["Read sample"]}),
        call("finish_review", {verdict: "blocked", checks: [], message: "Missing permission."}),
        answer("After a blocked request."),
        publicReply("After a blocked request.", "This is a new question after the blocker."),
      ]);
      worker.setResponses([
        call("read", {path: "sample.txt"}), report("WORKER_RAW"),
        call("read", {path: "sample.txt"}), report("Checked again."),
        report("Unable to confirm."),
      ]);
      return;
    }
    if (scenario === "public-work-broken") {
      planner.setResponses([
        call("submit_plan", {kind: "work", steps: ["Update sample.txt"], criteria: ["Check the written file"]}),
        accept("E2", "Verified the change to sample.txt."),
        reply("Verified the change", {stopReason: "error", errorMessage: "503 PRIVATE_ERROR"}),
        context => {
          const history = JSON.stringify(context.messages);
          if (!history.includes("WORK_REPORT_MARKER") || context.messages.some(m => m.role === "assistant" &&
            m.content.some(b => b.type === "text" && b.text === "Verified the change"))) {
            throw new Error("Lost the reviewed work or replayed a draft.");
          }
          return answer("Existing work acknowledged.");
        },
        publicReply("Existing work acknowledged.", "The previous change was verified once."),
      ]);
      worker.setResponses([call("write", {path: "sample.txt", content: "OK"}),
        call("read", {path: "sample.txt"}), report("WORK_REPORT_MARKER")]);
      return;
    }
    if (scenario === "public-off") {
      planner.setResponses([answer(), answer("A second concise reply."), publicReply("A second concise reply.", detailed)]);
      return;
    }
    if (scenario === "public-stale") {
      planner.setResponses([call("read", {path: "sample.txt"}), call("answer_directly", {answer: brief, evidence: ["E1"]}),
        publicReply(brief, "Partial about file ".repeat(16))]);
      return;
    }
    const first = scenario === "public-error" ? reply([], {stopReason: "error", errorMessage: "429 PRIVATE_ERROR"}) :
      scenario === "public-tool" ? call("write", {path: "unexpected.txt", content: "PRIVATE_ARGUMENT"}) :
      scenario === "public-length" ? reply("Unfinished body.", {stopReason: "length"}) :
      scenario === "public-broken" ? reply("Unfinished body.", {stopReason: "error", errorMessage: "503 PRIVATE_ERROR"}) :
      scenario === "public-timeout" ? reply("Unfinished body. ".repeat(100)) :
      scenario === "public-cancel" || scenario === "public-steer" ? reply("Unfinished body. ".repeat(30)) :
      publicReply(brief, detailed);
    planner.setResponses([answer(), first, context => {
      if (JSON.stringify(context).includes("Unfinished body.")) throw new Error("draft in follow-up");
      return answer("Follow-up.");
    }, publicReply("Follow-up.", "Follow-up received exactly once.")]);
    return;
  }
  if (scenario === "accepted-resume") {
    if (!process.env.ORCHESTRATOR_REOPEN) {
      planner.setResponses([
        call("submit_plan", {kind: "work", steps: ["SAVED_PLAN"], criteria: ["SAVED_CRITERION"]}),
        accept("E1", "SAVED_ANSWER"),
      ]);
      worker.setResponses([call("read", {path: "sample.txt"}), report("SAVED_REPORT")]);
      return;
    }
    const follow: FauxResponseFactory = context => {
      const text = JSON.stringify(context.messages);
      for (const marker of ["SAVED_PLAN", "SAVED_CRITERION", "SAVED_ANSWER", "SAVED_REPORT"]) {
        if (text.split(marker).length !== 2) throw Error("lost or duplicated " + marker);
      }
      if (text.includes("EXECUTOR_SOURCE")) throw Error("replayed tool output");
      if (text.includes("NEW_BRANCH")) {
        if (text.includes("PREVIOUS_BRANCH")) throw Error("fork included an abandoned turn");
        return call("answer_directly", {answer: "Branch restored."});
      }
      if (context.messages.at(-1)?.role !== "toolResult") return call("answer_directly", {evidence: ["E1"], answer: "STALE_PROOF"});
      return call("answer_directly", {answer: "PREVIOUS_BRANCH restored."});
    };
    planner.setResponses([follow, follow, follow]);
    return;
  }
  if (scenario === "live-run") {
    planner.setResponses([
      call("answer_directly", {evidence: [], preview: true,
        answer: "The first paragraph introduces a recursive function. The second paragraph explains why a base case is necessary."}),
      call("submit_plan", {kind: "work", steps: ["Run the build check"], criteria: ["Check the result"]}),
      accept("E1", "Build checked."),
    ]);
    worker.setResponses([
      call("bash", {command: "printf 'Building now\\n'; sleep 0.35; printf 'PASS 42\\n'"}),
      report("Build succeeded in E1."),
    ]);
    return;
  }
  if (scenario === "pair-stats") {
    const plan = () => call("submit_plan", {kind: "work", steps: ["Inspect sample.txt"], criteria: ["Read the file"]});
    const inspect = () => call("read", {path: "sample.txt"});
    planner.setResponses([plan(), accept("E1", "First pair."), inspect(), report("Second inspection.")]);
    worker.setResponses([inspect(), report("First inspection."), plan(),
      call("finish_review", {verdict: "blocked", checks: [], message: "Needs a follow-up."})]);
    return;
  }
  if (scenario === "audit-blocked" || scenario === "audit-repair") {
    const repair = scenario === "audit-repair";
    const command = ': --token HIDDEN123; printf x >> .cache/counter; test "$(cat .cache/counter)" != xx || exit 7';
    planner.setResponses([
      call("submit_plan", {kind: "work", steps: ["Probe twice"], criteria: ["Probe succeeds"],
        requiredCommands: [{criterion: "C1", tool: "bash", command}]}),
      context => {
        if (!JSON.stringify(context.messages).includes("1. C1: failed (E2)")) throw Error("missing latest failed attempt");
        return accept("E1", "INCORRECT_PASS");
      },
      context => {
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || !last.isError) throw Error("earlier pass superseded newer failure");
        return call("finish_review", {verdict: repair ? "revise" : "blocked", checks: [], message: "The second probe failed."});
      },
      ...(repair ? [accept("E3", "Verified after repair.")] : []),
      call("answer_directly", {answer: "Another reply."}),
    ]);
    worker.setResponses([
      call("bash", {command}), call("bash", {command}), report("Check E1 and E2."),
      context => {
        if (!JSON.stringify(context.messages).includes("1. C1: failed (E2)")) throw Error("missing command gap during repair");
        return call("bash", {command});
      },
      report("Fresh evidence E3."),
    ]);
    return;
  }
  if (scenario === "cancel-recovery" || scenario === "timeout-recovery") {
    const timedOut = scenario === "timeout-recovery";
    const command = ": --token HIDDEN123; printf written >> done.txt; printf SIDE_EFFECT_READY; sleep 30";
    const verify: FauxResponseFactory[] = [
      context => {
        const text = JSON.stringify(context.messages);
        const hasLookup = getCurrentTools(context.messages).some(tool => tool.name === "read_interrupted_command");
        if (timedOut !== hasLookup || text.includes("interrupted by user steering") || text.includes("HIDDEN123")) {
          throw Error("wrong recovery source");
        }
        if (!timedOut && (!text.includes("ended without a final receipt") || !text.includes("done.txt"))) {
          throw Error("missing cancellation warning");
        }
        if (timedOut && !text.includes("outcome unknown")) throw Error("missing timeout warning");
        return timedOut ? call("read_interrupted_command", {}) : call("read", {path: "done.txt"});
      },
      ...(timedOut ? [(context: TranscriptContext) => {
        const result = context.messages.at(-1);
        if (result?.role !== "toolResult" || result.content[0]?.type !== "text" ||
          JSON.parse(result.content[0].text).chunk !== command) throw Error("lost interrupted command");
        return call("read", {path: "done.txt"});
      }] : []),
      context => {
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || last.content[0]?.type !== "text") throw Error("no file confirmation");
        const record = JSON.parse(last.content[0].text);
        if (record.output !== "written") throw Error("unexpected file contents");
        return call("answer_directly", {answer: "Confirmed once.", evidence: [record.evidenceId]});
      },
      context => {
        if (getCurrentTools(context.messages).some(tool => tool.name === "read_interrupted_command") ||
          JSON.stringify(context.messages).includes("ended without a final receipt")) throw Error("stale recovery warning");
        return call("answer_directly", {answer: "New task."});
      },
    ];
    if (process.env.ORCHESTRATOR_REOPEN) planner.setResponses(verify);
    else planner.setResponses([
      call("answer_directly", {answer: "Earlier reply."}),
      call("submit_plan", {kind: "work", steps: ["Append to file"], criteria: ["Updated once"]}),
    ]);
    worker.setResponses([call("bash", {command})]);
    return;
  }
  if (scenario === "approval-turns") {
    planner.setResponses([
      call("submit_plan", {kind: "work", steps: ["Verify file"], criteria: ["Read sample.txt"]}),
      accept("E1", "Verified the file."),
      call("submit_plan", {kind: "work", steps: ["Replace file"], criteria: ["File changed"]}),
      context => {
        const last = context.messages.findLast(m => m.role === "toolResult" && m.toolName === "submit_plan");
        if (last?.role !== "toolResult" || last.content[0]?.type !== "text" ||
          JSON.parse(last.content[0].text).executed !== false) throw Error("missing unexecuted plan marker");
        return call("answer_directly", {answer: "The second task stopped after planning."});
      },
    ]);
    worker.setResponses([
      call("read", {path: "sample.txt"}), report("Read E1."),
      call("write", {path: "sample.txt", content: "UNEXPECTED"}),
    ]);
    return;
  }
  if (scenario === "mode-compaction") {
    const direct = call("answer_directly", {answer: "Read-only reply."});
    const summary = (role: string) => reply([fauxText(role + " summarized this session.")], {stopReason: "stop"});
    const after: FauxResponseFactory = context => getCurrentTools(context.messages).some(tool => tool.name === "answer_directly")
      ? call("answer_directly", {answer: "After compaction."}) : summary("Planner");
    planner.setResponses([direct, direct, after, after, after]);
    worker.setResponses([summary("Executor"), summary("Executor")]);
    return;
  }
  if (scenario === "approval-freshness") {
    planner.setResponses([
      reply(["sample.txt", "stable.txt"].map(path => fauxToolCall("read", {path})), {stopReason: "toolUse"}),
      call("ls", {path: "."}),
      call("submit_plan", {kind: "work", steps: ["Verify both files"], criteria: ["Confirm the current contents"]}),
      accept("E1", "ACCEPTED_STALE"),
      accept("E3", "ACCEPTED_LISTING"),
      context => {
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || !last.isError) throw Error("accepted an outdated observation");
        return accept("E4", "Verified current contents.");
      },
    ]);
    worker.setResponses([
      context => {
        const prompt = JSON.stringify(context.messages);
        if (prompt.includes("BEFORE_EDIT") || !prompt.includes("SAME_FILE") || !prompt.includes("intervening edits")) {
          throw Error("unexpected observations after approval");
        }
        return call("read", {path: "sample.txt"});
      },
      context => {
        if (!JSON.stringify(context.messages).includes("AFTER_EDIT")) throw Error("did not read the latest file");
        return report("Verified E2 and E4.");
      },
    ]);
    return;
  }
  if (scenario === "transport-model-switch") {
    const log = process.env.ORCHESTRATOR_TRANSPORT_LOG!;
    // Simulate Pi 1.7's sticky fallback: the key is only the sessionId supplied to this request.
    const fellBack = new Set<string>();
    const respond: FauxResponseFactory = async (context, options, _state, model) => {
      const tools = getCurrentTools(context.messages);
      const stage = tools.some(tool => tool.name === "submit_plan") ? "plan" :
        tools.some(tool => tool.name === "submit_work") ? "execute" : "review";
      const {sessionId, transport} = options ?? {};
      if (!sessionId) throw Error("missing role sessionId");
      const attemptedWebSocket = transport !== "sse" && !fellBack.has(sessionId);
      if (attemptedWebSocket && stage === "plan" && model.id === "p") fellBack.add(sessionId);
      const usedTransport = attemptedWebSocket && !fellBack.has(sessionId) ? "websocket" : "sse";
      await appendFile(log, JSON.stringify({sessionId, transport, attemptedWebSocket, usedTransport, stage, model: model.id}) + "\n");
      if (stage === "plan") return call("submit_plan", {kind: "work", steps: ["Verify note"], criteria: ["Read note.txt"]});
      if (stage === "execute") return context.messages.at(-1)?.role === "toolResult"
        ? report("Verified the note.") : call("read", {path: "note.txt"});
      const handoff = context.messages.at(-1)?.content;
      const evidence = typeof handoff === "string" && handoff.match(/\[(E\d+)\] read note\.txt/);
      if (!evidence) throw Error("Review did not receive the executor's read receipt");
      return accept(evidence[1], "Transport fixture OK.");
    };
    planner.setResponses(Array.from({length: 16}, () => respond));
    return;
  }
  if (scenario === "direct-image") {
    pi.on("context", event => ({messages: event.messages.map(m => m.role === "user"
      ? {...m, content: [{type: "text", text: "Describe the supplied image."}, {type: "image", mimeType: "image/png",
          data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB1kAAAAASUVORK5CYII="}]} : m)}));
  }
  if (scenario === "planner-thread") {
    planner.setResponses([
      call("read", {path: "note.txt"}),
      context => {
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || last.content[0]?.type !== "text") throw Error("missing read receipt");
        const record = JSON.parse(last.content[0].text);
        if (record.evidenceId !== "E1" || record.output !== "v1") throw Error("unexpected turn 1 read: " + JSON.stringify(record));
        return call("answer_directly", {evidence: ["E1"], answer: "note.txt says v1"});
      },
      context => {
        const hasTurn1Read = context.messages.some(
          m => m.role === "toolResult" && m.toolName === "read" && m.content[0]?.type === "text" && JSON.parse(m.content[0].text).evidenceId === "E1",
        );
        const hasClosingAnswer = context.messages.some(
          m => m.role === "toolResult" && m.toolName === "answer_directly",
        );
        if (!hasTurn1Read || !hasClosingAnswer) {
          throw Error("missing persisted planner turn 1 context");
        }
        return call("answer_directly", {evidence: ["E1"], answer: "Still v1 (reused E1)"});
      },
      context => {
        const serialized = JSON.stringify(context.messages);
        if (!serialized.includes("Workspace update:") || !serialized.includes("note.txt")) {
          throw Error("missing stale file workspace update notice");
        }
        return call("answer_directly", {evidence: ["E1"], answer: "STALE_SHOULD_FAIL"});
      },
      context => {
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || !last.isError) throw Error("stale E1 citation was not rejected");
        return call("read", {path: "note.txt"});
      },
      context => {
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || last.content[0]?.type !== "text") throw Error("missing read receipt");
        const record = JSON.parse(last.content[0].text);
        if (record.evidenceId !== "E2" || record.output !== "v2") throw Error("unexpected turn 3 read: " + JSON.stringify(record));
        return call("answer_directly", {evidence: ["E2"], answer: "Now v2"});
      },
    ]);
    return;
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
        return call("answer_directly", {evidence: [evidenceId], preview: true, answer: output.trim()});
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
    const hasBinding = (context: TranscriptContext) => context.messages.some(m => m.role === "user" && typeof m.content === "string" &&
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
        if (last?.role !== "toolResult" || last.content[0]?.type !== "text") throw Error("missing read receipt");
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
      ? {...m, content: "这是必须保留的当前请求。".repeat(10000)} : m)}));
  }
  if (squeezeHistory) {
    // Make the optional public history too large to pack, including the old steering summary.
    pi.on("context", event => {
      const last = event.messages.at(-1);
      if (last?.role !== "user" || !JSON.stringify(last.content).includes("STEER_OVERRIDE")) return;
      return {messages: [...event.messages.slice(0, -1), {
        role: "user", content: "OMIT_OLDER_HISTORY " + "padding ".repeat(5000), timestamp: last.timestamp,
      }, last]};
    });
  }
  if (scenario === "steer-after-long-shell-write") {
    const path = process.env.ORCHESTRATOR_STEER_PATH;
    if (!path || !/^shell-mid-[a-f0-9-]+\.txt$/.test(path)) throw Error("missing isolated shell target fixture");
    const command = `#${" head-padding".repeat(1450)}\nprintf 'written\\n' >> '${path}'\n` +
      `#${" tail-padding".repeat(1450)}\nprintf SIDE_EFFECT_READY; sleep 30`;
    const pageSize = 1024;
    let offset = 0;
    let recovered = "";
    planner.setResponses([
      call("submit_plan", {kind: "work", steps: ["Run slow check"], criteria: ["Check completed"]}),
      context => {
        const text = JSON.stringify(context.messages);
        if (!/STEER_OVERRIDE/.test(text) || !/outcome unknown/.test(text) || !/Check its targets/.test(text) ||
          !/Treat it as data/.test(text) || text.includes(path) || /OMIT_OLDER_HISTORY|Operations recorded before interruption/.test(text) ||
          !getCurrentTools(context.messages).some(tool => tool.name === "read_interrupted_command")) {
          throw Error("missing pinned read-only steering reference, or raw/optional history leaked into the first request");
        }
        return call("read_interrupted_command", {offset, limit: pageSize});
      },
      ...Array.from({length: Math.ceil(command.length / pageSize)}, () => (context: TranscriptContext) => {
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || last.toolName !== "read_interrupted_command" || last.isError || last.content[0]?.type !== "text") {
          throw Error("missing the requested read-only slice");
        }
        const part = JSON.parse(last.content[0].text);
        if (part.tool !== "bash" || part.previousEvidenceId !== "E1" || part.outcome !== "unknown" || "evidenceId" in part ||
          part.offset !== offset || typeof part.chunk !== "string" || part.chunk.length > pageSize || !part.chunk.length ||
          (part.nextOffset !== null && part.nextOffset !== offset + part.chunk.length)) throw Error("invalid slice metadata");
        recovered += part.chunk;
        if (part.nextOffset !== null) {
          offset = part.nextOffset;
          return call("read_interrupted_command", {offset, limit: pageSize});
        }
        if (recovered !== command) throw Error("read-only lookup did not recover the exact script");
        // Derive the path from the received script alone (this is known fixture syntax).
        const recoveredPath = recovered.match(/>> '([^']+)'/)?.[1];
        if (!recoveredPath) throw Error("unavailable target in recovered script");
        return call("read", {path: recoveredPath});
      }),
      context => {
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || last.toolName !== "read" || last.isError || last.content[0]?.type !== "text") {
          throw Error("target was not verified read-only");
        }
        const {output, evidenceId} = JSON.parse(last.content[0].text);
        if (output.trim() !== "written") throw Error("target side effect was missing or duplicated");
        return call("answer_directly", {answer: "Verified interrupted shell output.", evidence: [evidenceId]});
      },
    ]);
    worker.setResponses([call("bash", {command})]);
    return;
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
        if (customPath && /OMIT_OLDER_HISTORY|Operations recorded before interruption/.test(text)) {
          throw Error("optional history should have been dropped before checking the exact custom target");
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
      const tools = new Set(getCurrentTools(context.messages).map(t => t.name));
      if (!tools.has("submit_plan") || tools.has("write") !== tools.has("delegate")) throw Error("bad planner tool set");
      return reply([fauxText("PRIVATE_PLAN"), fauxToolCall("submit_plan", {kind: "work", steps: ["Update sample.txt", "Check its contents"], criteria: ["sample.txt contains OK"]})], {stopReason: "toolUse"});
    },
    ...scenario === "repair" ? [call("finish_review", {verdict: "revise", checks: [], message: "Fix sample.txt; it contains WRONG."})] : [],
    ...scenario === "denied" || scenario === "en-denied" ? [
      accept("E1"),
      call("finish_review", {verdict: "blocked", checks: [], message: "Required write was denied."}),
    ] : [
      call("read", {path: "sample.txt"}),
      async (context: TranscriptContext) => {
        if (getCurrentTools(context.messages).some(t => t.name === "answer_directly")) throw Error("direct answer exposed during review");
        const last = context.messages.at(-1);
        if (last?.role !== "toolResult" || last.content[0]?.type !== "text") throw Error("missing read receipt");
        const record = JSON.parse(last.content[0].text);
        if (last.isError || record.output !== "OK") throw Error("reviewer did not observe final file");
        if (scenario === "profile-changed-before-delivery") {
          await writeFile(join(process.cwd(), "config", "orchestrator.json"), JSON.stringify({ version: 99 }));
        }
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
    reply([fauxText("PRIVATE_REPORT"), fauxToolCall("submit_work", {
      summary: scenario === "long-review" ? "Updated. " + "交接明细🎨".repeat(1200) + " Report end." : "Updated sample.txt.",
    })], {stopReason: "toolUse"}),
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
