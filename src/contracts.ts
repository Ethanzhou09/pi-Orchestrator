import { Type, type Static } from "typebox";

const text = Type.String({minLength: 1, maxLength: 8000});
const summaryText = Type.String({minLength: 1, maxLength: 16000});
const list = (item: typeof text) => Type.Array(item, {minItems: 1, maxLength: 24});

export const answerTool = {
  name: "answer_directly",
  description: "Answer a question or ask for clarification. For read-only analysis of the workspace, cite the successful evidence IDs supporting the answer. Delegate tasks that require action.",
  parameters: Type.Object({
    answer: Type.String({minLength: 1}),
    evidence: Type.Optional(Type.Array(Type.String({description: "Observed read-only evidence IDs supporting the answer (or failed read IDs when reporting missing files/gaps or asking for clarification)."}))),
  }),
};
export const planTool = {
  name: "submit_plan",
  description: "Delegate to the executor. List concrete steps and verifiable criteria, numbered C1, C2, ... by the host. The user sees the assigned steps: write them in the user's language. Use work for files, commands or verification. Use answer for a self-contained text task only when delegation is requested.",
  parameters: Type.Object({
    kind: Type.Union([Type.Literal("work"), Type.Literal("answer")]),
    steps: list(text), criteria: list(text),
  }),
};
export const reportTool = {
  name: "submit_work",
  description: "Finish this attempt. Give the user and reviewer a concise summary of actual changes, observed evidence IDs, and outstanding work in the user's language.",
  parameters: Type.Object({summary: summaryText}),
};
export const reviewTool = {
  name: "finish_review",
  description: "Decide whether to accept, request repairs or report a blocker. For accept, cite successful observed evidence for every work criterion; criterion numbering starts at C1. For revise or blocked give specific gaps. Write message in the user's language.",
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
export type Review = Static<typeof reviewTool.parameters>;
