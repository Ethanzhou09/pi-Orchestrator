import {
  fauxAssistantMessage as reply,
  fauxToolCall as tool,
  getCurrentTools,
  type FauxProviderHandle,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const call = (name: string, args: Parameters<typeof tool>[1]) => reply(tool(name, args), { stopReason: "toolUse" });
const answer = (evidence: string[], body = "Verified.") => call("answer_directly", { answer: body, evidence });
const blocked = () => call("answer_directly", { answer: "Could not verify.", blocked: true });
const write = (content: string) => call("write", { path: "note.txt", content });

export function adaptiveModels(
  pi: ExtensionAPI,
  scenario: string,
  planner: FauxProviderHandle,
  worker: FauxProviderHandle
) {
  if (scenario === "lookup" || scenario === "lookup-command" || scenario === "lookup-readonly") {
    const text = "你好！今天有什么我能帮你的吗？";
    const command = "printf '%s\\n' '" + text + "' | grep -F '你好'";
    const check = scenario === "lookup-command";
    pi.registerTool({
      name: "wiki_recall",
      label: "Wiki lookup",
      description: "Find wiki entries.",
      ...(scenario === "lookup-readonly" ? { annotations: { readOnlyHint: true } } : {}),
      parameters: Type.Object({ query: Type.String() }),
      async execute(_id, { query }) {
        return { content: [{ type: "text", text: query }], details: undefined };
      },
    });
    const finish = () =>
      call("answer_directly", {
        answer: text,
        evidence: check ? ["E1", "E2"] : ["E1"],
        ...(check ? { commands: [command] } : {}),
      });
    // A regression will exhaust the two correction turns and surface the original validation error.
    planner.setResponses([
      call("wiki_recall", { query: "你好" }),
      ...(check ? [call("bash", { command })] : []),
      finish(),
      finish(),
      finish(),
    ]);
    return;
  }
  if (scenario === "edit-check") {
    const command = "grep -Fx OK note.txt";
    planner.setResponses([
      call("edit", { path: "note.txt", edits: [{ oldText: "BEFORE", newText: "OK" }] }),
      call("bash", { command }),
      call("answer_directly", { answer: "Updated and tested.", evidence: ["E1", "E2"], commands: [command] }),
    ]);
    return;
  }
  if (scenario === "edit") {
    planner.setResponses([
      call("edit", { path: "note.txt", edits: [{ oldText: "BEFORE", newText: "OK" }] }),
      answer(["E1"], ""),
    ]);
    return;
  }
  if (scenario === "command" || scenario === "wrong-command") {
    const bad = scenario === "wrong-command";
    planner.setResponses([
      call("bash", { command: bad ? "printf other" : "printf OK" }),
      answer(["E1"], ""),
      ...(bad ? [blocked()] : []),
    ]);
    return;
  }
  if (scenario === "deny") {
    pi.on("tool_call", event =>
      event.toolName === "write" ? { block: true, reason: "Pi declined this write." } : undefined
    );
    planner.setResponses([write("OK"), answer(["E1"]), blocked()]);
    return;
  }
  if (scenario === "single" || scenario === "roundtrip" || scenario === "wrong" || scenario === "unrelated") {
    const read = scenario !== "single";
    const bad = scenario === "wrong" || scenario === "unrelated";
    planner.setResponses([
      write(bad ? "WRONG" : "OK"),
      ...(read ? [call("read", { path: scenario === "unrelated" ? "other.txt" : "note.txt" })] : []),
      answer([read ? "E2" : "E1"]),
      ...(bad ? [blocked()] : []),
    ]);
    return;
  }
  if (scenario === "background") {
    planner.setResponses([
      call("delegate", { mode: "read", task: "Read other.txt", background: true }),
      call("read", { path: "note.txt" }),
      call("collect_workers", {}),
      answer(["E1", "E2"], "Both files checked."),
    ]);
    worker.setResponses([call("read", { path: "other.txt" }), call("submit_work", { summary: "File checked." })]);
    return;
  }
  if (scenario === "parallel") {
    planner.setResponses([
      reply(
        ["one.txt", "two.txt"].map(path => tool("delegate", { task: path, mode: "patch", paths: [path] })),
        { stopReason: "toolUse" }
      ),
      context => {
        const results = context.messages.filter(m => m.role === "toolResult");
        if (results.length !== 2 || results.some(r => r.isError))
          throw Error("Patch batch rejected: " + JSON.stringify(results));
        const refs = results.map(r =>
          r.content[0].type === "text" ? JSON.parse(r.content[0].text).evidence.at(-1) : null
        );
        return answer(refs, "Both files updated.");
      },
    ]);
    const step: FauxResponseFactory = context => {
      const tools = getCurrentTools(context.messages);
      if (
        !tools.some(t => t.name === "stage_file") ||
        tools.some(t => ["write", "edit", "delegate", "bash"].includes(t.name))
      ) {
        throw Error("Worker tools not isolated.");
      }
      const goal = context.messages.find(m => m.role === "user")?.content;
      if (goal !== "one.txt" && goal !== "two.txt") throw Error("Unexpected worker context");
      const previous = context.messages.filter(m => m.role === "toolResult");
      if (previous.some(r => r.isError)) throw Error("Worker tool rejected.");
      if (!previous.length) return call("read", { path: goal });
      if (previous.length === 1) return call("stage_file", { path: goal, content: "updated " + goal });
      return call("submit_work", { summary: "Draft ready." });
    };
    worker.setResponses(Array.from({ length: 6 }, () => step));
    return;
  }
  if (scenario === "reviewed") {
    planner.setResponses([
      context => {
        if (getCurrentTools(context.messages).some(t => ["write", "bash", "delegate"].includes(t.name)))
          throw Error("Unexpected write access");
        return call("submit_plan", {
          kind: "work",
          steps: ["Set note.txt"],
          criteria: ["Content matches"],
          independent: true,
        });
      },
      call("finish_review", { verdict: "accept", checks: [{ criterion: "C1", evidence: ["E1"] }], message: "" }),
    ]);
    worker.setResponses([write("OK"), call("submit_work", { summary: "Set note.txt." })]);
    return;
  }
  throw new Error("Unknown adaptive test");
}
