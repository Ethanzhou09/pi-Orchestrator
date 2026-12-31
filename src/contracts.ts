import { Type, type Static } from "typebox";

const text = Type.String({minLength: 1, maxLength: 8000});
const list = (item: typeof text) => Type.Array(item, {minItems: 1, maxItems: 24});
const criterion = Type.String({pattern: "^C[1-9][0-9]*$"});

export const answerTool = {
  name: "answer_directly",
  description: "Conclude alone. Cite evidence first (empty for ordinary questions), then preview=true, then the public answer.",
  parameters: Type.Object({
    evidence: Type.Optional(Type.Array(Type.String({description: "Supporting host evidence IDs, e.g. E1."}))),
    preview: Type.Optional(Type.Boolean({description: "Allow live display of the public answer only."})),
    answer: Type.String(),
    blocked: Type.Optional(Type.Boolean({description: "Report unfinished work without claiming success."})),
    commands: Type.Optional(Type.Array(text, {maxItems: 24, description: "Exact shell arguments for checks required by the task. Omit for conversation and lookups."})),
  }),
};
export const planTool = {
  name: "submit_plan",
  description: "Delegate a plan for formal review. Use work for actions. Give steps and criteria in the user's language. Bind required commands and exact file contents to C1, C2, ...",
  parameters: Type.Object({
    kind: Type.Union([Type.Literal("work"), Type.Literal("answer")]),
    steps: list(text), criteria: list(text),
    independent: Type.Optional(Type.Boolean({description: "Review in a fresh context."})),
    reviewOnly: Type.Optional(Type.Boolean({description: "In auto, independently review existing work without starting an executor or automatic repairs."})),
    requiredFiles: Type.Optional(Type.Array(Type.Object({
      criterion, path: text, content: Type.String({maxLength: 8000}),
    }), {maxItems: 24})),
    requiredCommands: Type.Optional(Type.Array(Type.Object({
      criterion, tool: Type.Union([Type.Literal("bash"), Type.Literal("powershell")]),
      command: Type.String({minLength: 1, maxLength: 8000, description: "Exact command argument, successful on the final revision."}),
    }), {maxItems: 24})),
  }),
};
export const reportTool = {
  name: "submit_work",
  description: "Finish this attempt. Summarize changes, evidence IDs and blockers in the user's language.",
  parameters: Type.Object({summary: Type.String({minLength: 1}), blocked: Type.Optional(Type.Boolean())}),
};
export const reviewTool = {
  name: "finish_review",
  description: "Accept with one check per criterion (C1, C2, ...). Cite current host evidence. For revise or blocked give specific gaps. Write message in the user's language.",
  parameters: Type.Object({
    verdict: Type.Union([Type.Literal("accept"), Type.Literal("revise"), Type.Literal("blocked")]),
    checks: Type.Array(Type.Object({
      criterion: Type.String({description: "Only the criterion ID, such as C1."}),
      evidence: Type.Array(Type.String({description: "Only an observed ID such as E2."})),
    })),
    message: Type.String(),
  }),
};

/** Each delegate call creates one isolated worker for the planner's assignment. */
export const delegateTool = {
  name: "delegate",
  description: "Optional isolated executor. Send independent calls together. read investigates, patch stages disjoint files for checked merge, work uses live tools alone. Give the goal and relevant context.",
  parameters: Type.Object({
    task: text,
    background: Type.Optional(Type.Boolean({description: "Read batch only. Continue local reads before collect_workers."})),
    mode: Type.Optional(Type.Union([Type.Literal("read"), Type.Literal("patch"), Type.Literal("work")])),
    paths: Type.Optional(Type.Array(text, {minItems: 1, maxItems: 24, description: "Exclusive workspace-relative file names for patch."})),
  }),
};
export type Assignment = Static<typeof delegateTool.parameters>;
export const collectTool = {
  name: "collect_workers",
  description: "Wait for pending read workers before actions, further delegation or completion. Call alone.",
  parameters: Type.Object({}),
};
export const stageFileTool = {
  name: "stage_file",
  description: "Set a private file draft. Omit content to inspect the draft. Read existing originals before replacing. Only the host publishes after all workers finish.",
  parameters: Type.Object({path: text, content: Type.Optional(Type.String())}),
};
export const stepStatuses = ["pending", "in_progress", "done", "skipped", "failed"] as const;
export type StepStatus = typeof stepStatuses[number];
export const updateStepsTool = {
  name: "update_steps",
  description: "Update the live task checklist shown to the user (3–8 concise imperative steps for multi-step work; skip for simple replies). Send the full list each time. May be batched with other tools.",
  parameters: Type.Object({
    focus: Type.Optional(Type.String({minLength: 1, maxLength: 120, description: "Optional concise live activity summary."})),
    steps: Type.Array(Type.Object({
      title: Type.String({minLength: 1, maxLength: 120}),
      status: Type.Union(stepStatuses.map(s => Type.Literal(s))),
    }), {minItems: 1, maxItems: 12}),
  }),
};
export type TaskStep = { title: string; status: StepStatus };

export const askUserTool = {
  name: "ask_user",
  description: "Ask the user 1–4 concise multiple-choice clarification questions and wait for answers. Use only when requirements are genuinely ambiguous; do not use for trivial questions or final approvals. Call alone (or with update_steps).",
  parameters: Type.Object({
    questions: Type.Array(Type.Object({
      question: Type.String({minLength: 1, maxLength: 400}),
      options: Type.Array(Type.String({minLength: 1, maxLength: 160}), {minItems: 2, maxItems: 6}),
      multiSelect: Type.Optional(Type.Boolean()),
    }), {minItems: 1, maxItems: 4}),
  }),
};
export type AskQuestion = Static<typeof askUserTool.parameters>["questions"][number];
export type AskUserParams = Static<typeof askUserTool.parameters>;

export const controlToolNames = new Set([
  answerTool.name, planTool.name, reportTool.name, reviewTool.name,
  delegateTool.name, collectTool.name, stageFileTool.name,
  updateStepsTool.name, askUserTool.name,
]);
export type Plan = Static<typeof planTool.parameters>;
export type DirectAnswer = Static<typeof answerTool.parameters>;
export type WorkReport = Static<typeof reportTool.parameters>;
export type Review = Static<typeof reviewTool.parameters>;
export type Stage = "plan" | "execute" | "review";
export type TaskStatus = "answered" | "planned" | "accepted" | "partial" | "steered";
export type ShellTool = NonNullable<Plan["requiredCommands"]>[number]["tool"];
