import { Type, type Static } from "typebox";

const text = Type.String({minLength: 1, maxLength: 8000});
const list = (item: typeof text) => Type.Array(item, {minItems: 1, maxItems: 24});

export const answerTool = {
  name: "answer_directly",
  description: "Answer or clarify. For a public reply call this alone. Emit evidence (empty for ordinary questions), then preview=true, then answer. Delegate tasks requiring action.",
  parameters: Type.Object({
    evidence: Type.Optional(Type.Array(Type.String({description: "Observed read-only evidence IDs supporting the answer (or failed read IDs when reporting missing files/gaps or asking for clarification)."}))),
    preview: Type.Optional(Type.Boolean({description: "Allows live display of only the public answer. Never preview private drafts."})),
    answer: Type.String({minLength: 1}),
  }),
};
export const planTool = {
  name: "submit_plan",
  description: "Delegate to the executor. List concrete steps and verifiable criteria, numbered C1, C2, ... by the host. Bind each explicitly required test or command to its criterion with requiredCommands. Use exact commands that preserve the required exit status. Write steps in the user's language. Use work for files, commands or verification; use answer for self-contained text only when delegation is requested.",
  parameters: Type.Object({
    kind: Type.Union([Type.Literal("work"), Type.Literal("answer")]),
    steps: list(text), criteria: list(text),
    requiredCommands: Type.Optional(Type.Array(Type.Object({
      criterion: Type.String({pattern: "^C[1-9][0-9]*$", description: "The criterion ID this command verifies, such as C1."}),
      tool: Type.Union([Type.Literal("bash"), Type.Literal("powershell")]),
      command: Type.String({minLength: 1, maxLength: 8000, description: "Exact shell tool command argument; must exit successfully on the final revision."}),
    }), {maxItems: 24})),
  }),
};
export const reportTool = {
  name: "submit_work",
  description: "Finish this attempt. Give the user and reviewer a concise summary of actual changes, observed evidence IDs, and outstanding work in the user's language.",
  parameters: Type.Object({summary: Type.String({minLength: 1})}),
};
export const reviewTool = {
  name: "finish_review",
  description: "Decide whether to accept, request repairs or report a blocker. To accept, submit one check per criterion (C1, C2, ...). Cite current successful evidence for each work criterion and at least one verification after the last change. For revise or blocked give specific gaps. Write message in the user's language.",
  parameters: Type.Object({
    verdict: Type.Union([Type.Literal("accept"), Type.Literal("revise"), Type.Literal("blocked")]),
    checks: Type.Array(Type.Object({
      criterion: Type.String({description: "Only the criterion ID, such as C1."}),
      evidence: Type.Array(Type.String({description: "Only an observed ID such as E2, with no explanation."})),
    })),
    message: Type.String({minLength: 1}),
  }),
};
export const controlToolNames = new Set([answerTool.name, planTool.name, reportTool.name, reviewTool.name]);
export type Plan = Static<typeof planTool.parameters>;
export type DirectAnswer = Static<typeof answerTool.parameters>;
export type WorkReport = Static<typeof reportTool.parameters>;
export type Review = Static<typeof reviewTool.parameters>;

export type Stage = "plan" | "execute" | "review";
export type TaskStatus = "answered" | "planned" | "accepted" | "partial" | "steered";
export type ShellTool = NonNullable<Plan["requiredCommands"]>[number]["tool"];
