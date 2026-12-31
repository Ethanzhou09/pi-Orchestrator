import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getKeybindings, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { promptUserQuestions, renderQuestionCard } from "../src/ask-user.ts";
import { ChangeTracker, computeLineDiff, parseDiffCounts } from "../src/change-tracker.ts";
import { getOrchestratorCompletions } from "../src/commands.ts";
import { compactRows } from "../src/compact-view.ts";
import { openDiffReviewer, renderChangesWidget, renderDiffReviewer } from "../src/diff-view.ts";
import { setLocaleSetting, t as i18n } from "../src/i18n.ts";
import { usableReceipt } from "../src/receipt.ts";
import { renderStepSummaryLines, renderStepsWidget } from "../src/steps-view.ts";
import { renderCard } from "../src/tui-chrome.ts";
import { workflowView } from "../src/workflow.ts";
import { adaptive, answer, call, outcome, read, tools, write } from "./adaptive-fixture.mjs";

const plainTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: text => text,
};

test("renderCard wraps rounded borders within width and degrades cleanly on narrow screens", () => {
  const wide = renderCard(["Hello world", "Second line"], 40, plainTheme).map(stripTerminalSequences);
  assert.equal(wide.length, 4);
  assert.ok(wide[0].startsWith("╭") && wide[0].endsWith("╮"));
  assert.ok(wide[3].startsWith("╰") && wide[3].endsWith("╯"));
  assert.ok(wide.every(line => visibleWidth(line) === 40));
  const narrow = renderCard(["Very long line here"], 12, plainTheme).map(stripTerminalSequences);
  assert.equal(narrow.length, 1);
  assert.ok(visibleWidth(narrow[0]) <= 12);
});

test("ChangeTracker computes net line diffs for new, edited, and multi-edit files and strips ANSI", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-diff-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "a.ts"), "line1\nline2\nline3\n");
  const tracker = new ChangeTracker();

  // First edit on a.ts
  await tracker.captureBefore(cwd, "a.ts");
  writeFileSync(join(cwd, "a.ts"), "line1\nupdated2\nline3\nadded4\n");
  await tracker.recordAfter(cwd, "a.ts", undefined, undefined);

  // Second edit on a.ts — stats must reflect net change vs initial snapshot
  await tracker.captureBefore(cwd, "a.ts");
  writeFileSync(join(cwd, "a.ts"), "line1\nfinal2\nline3\nadded4\n\x1b[31mcolored\x1b[0m\n");
  await tracker.recordAfter(cwd, "a.ts", undefined, undefined);

  // New file b.ts
  await tracker.captureBefore(cwd, "b.ts");
  writeFileSync(join(cwd, "b.ts"), "hello\nworld\n");
  await tracker.recordAfter(cwd, "b.ts", "hello\nworld\n", undefined);

  const records = tracker.records();
  assert.equal(records.length, 2);
  assert.equal(records[0].path, "a.ts");
  assert.equal(records[0].added, 3);
  assert.equal(records[0].removed, 1);
  assert.equal(records[0].created, undefined);
  assert.doesNotMatch(records[0].diff ?? "", /\x1b\[/);
  assert.match(records[0].diff ?? "", /@@ /);
  assert.equal(records[1].path, "b.ts");
  assert.equal(records[1].created, true);
  assert.equal(records[1].added, 2);
  assert.equal(records[1].removed, 0);
  assert.deepEqual(tracker.totals(), { files: 2, added: 5, removed: 1 });

  // Edit diff fallback count parser
  assert.deepEqual(parseDiffCounts("--- a\n+++ b\n@@ -1 +1,2 @@\n-old\n+new1\n+new2\n"), { added: 2, removed: 1 });

  // Large-file LCS fallback stays bounded without throwing
  const bigA = Array.from({ length: 600 }, (_, i) => "a" + i).join("\n");
  const bigB = Array.from({ length: 600 }, (_, i) => "b" + i).join("\n");
  const huge = computeLineDiff(bigA, bigB);
  assert.equal(huge.added, 600);
  assert.equal(huge.removed, 600);
  assert.match(huge.diff, /more added lines/);
});

test("renderChangesWidget and openDiffReviewer enforce bounds and support switching/scrolling/mouse", async () => {
  setLocaleSetting("zh");
  const records = [
    { path: "src/alpha.ts", added: 12, removed: 3, diff: "@@ -1,3 +1,4 @@\n ctx\n-old\n+new\n+more\n" },
    { path: "src/beta.ts", added: 4, removed: 0, created: true, diff: "@@ -0,0 +1,4 @@\n+a\n+b\n+c\n+d\n" },
  ];
  for (const w of [16, 32, 54, 80, 120]) {
    const lines = renderChangesWidget(w, plainTheme, records).map(stripTerminalSequences);
    assert.ok(lines.length >= 1);
    assert.ok(lines.every(l => visibleWidth(l) <= w), `widget@${w}`);
  }
  assert.match(renderChangesWidget(80, plainTheme, records).map(stripTerminalSequences).join("\n"), /已更改 2 个文件.*\+16 -3.*Alt\+R/);

  const tui = { terminal: { rows: 20 }, requestRender() {} };
  let view;
  const ctx = {
    mode: "tui",
    ui: { custom: builder => new Promise(resolve => { view = builder(tui, plainTheme, getKeybindings(), resolve); }) },
  };
  const promise = openDiffReviewer(ctx, records);
  const render = (w = 80, h = 20) => {
    tui.terminal.rows = h;
    const lines = view.render(w).map(stripTerminalSequences);
    assert.ok(lines.every(l => visibleWidth(l) <= w), lines.join("\n"));
    assert.ok(lines.length <= h, lines.join("\n"));
    return lines.join("\n");
  };
  assert.match(render(), /src\/alpha\.ts/);
  assert.match(render(), /\+new/);
  view.handleInput("\t"); // switch to beta.ts
  assert.match(render(), /新增/);
  assert.match(render(), /\+d/);
  view.handleInput("\x1b[D"); // back to alpha.ts
  assert.match(render(), /-old/);
  view.handleMouse({ type: "click", button: "left", x: 5, y: 4 }); // click beta.ts row
  assert.match(render(), /\+d/);
  view.handleInput("j");
  view.handleInput("q");
  await promise;

  for (const w of [14, 28, 60, 100]) {
    const { lines } = renderDiffReviewer(w, 16, plainTheme, records, 0, 0);
    assert.ok(lines.every(l => visibleWidth(l) <= w), `diff@${w}`);
    assert.ok(lines.length <= 16, `diff@${w}`);
  }
});

test("update_steps works batched with host tools without polluting EvidenceLedger or hasActions", async t => {
  setLocaleSetting("en");
  const f = adaptive(t, {
    prompt: "Inspect note.txt carefully",
    planner: [
      [
        call("update_steps", {
          focus: "Reading project note",
          steps: [
            { title: "Read note.txt", status: "in_progress" },
            { title: "Summarize findings", status: "pending" },
          ],
        }),
        read("note.txt"),
      ],
      call("update_steps", {
        steps: [
          { title: "Read note.txt", status: "done" },
          { title: "Summarize findings", status: "done" },
        ],
      }),
      answer(["E1"], "note.txt says OK."),
    ],
  });
  writeFileSync(f.abs("note.txt"), "OK");
  const res = await f.run();
  assert.equal(res.details.status, "answered", res.content[0].text);
  assert.equal(res.details.operations.length, 1);
  assert.equal(res.details.operations[0].tool, "read");
  assert.equal(res.details.steps?.length, 2);
  assert.equal(res.details.steps[0].status, "done");
  assert.equal(usableReceipt(res.details), true);

  // Verify live steps widget and finished step card rendering bounds
  for (const w of [16, 36, 72]) {
    const widget = renderStepsWidget(w, plainTheme, {
      steps: res.details.steps,
      focus: "Finishing",
      startedAt: Date.now() - 12_000,
    }).map(stripTerminalSequences);
    assert.ok(widget.every(l => visibleWidth(l) <= w), `stepsWidget@${w}`);
    const summary = renderStepSummaryLines(w, plainTheme, res.details.steps, 12_000).map(stripTerminalSequences);
    assert.ok(summary.every(l => visibleWidth(l) <= w), `stepsSummary@${w}`);
  }
  const expanded = workflowView(res.details, { expanded: true, isPartial: false }, plainTheme, { isError: false, keyHint: (_, s) => s })
    .render(80).map(stripTerminalSequences).join("\n");
  assert.match(expanded, /2\/2 steps/);
  assert.match(expanded, /Read note\.txt/);
  const compact = compactRows(res.details, { width: 80, theme: plainTheme, m: i18n("en") }, { keyHint: (_, s) => s })
    .map(stripTerminalSequences).join("\n");
  assert.match(compact, /2\/2 steps/);
});

test("ask_user renders rounded single/multi-select cards, handles custom input, mouse, abort, and RPC fallback", async () => {
  setLocaleSetting("en");
  const questions = [
    { question: "Which framework?", options: ["(Recommended) React", "Vue"], multiSelect: false },
    { question: "Which checks?", options: ["Lint", "Tests"], multiSelect: true },
  ];
  const tui = { terminal: { rows: 24 }, requestRender() {} };
  let view;
  const ctx = {
    hasUI: true,
    mode: "tui",
    ui: { custom: builder => new Promise(resolve => { view = builder(tui, plainTheme, getKeybindings(), resolve); }) },
  };
  const ac = new AbortController();
  const promise = promptUserQuestions(ctx, questions, ac.signal, Date.now() + 60_000);
  const render = (w = 72) => {
    const lines = view.render(w).map(stripTerminalSequences);
    assert.ok(lines.every(l => visibleWidth(l) <= w), lines.join("\n"));
    return lines.join("\n");
  };
  assert.match(render(), /Recommended/);
  view.handleInput("1"); // single-select option 1 -> advances to question 2
  assert.match(render(), /Question 2\/2/);
  view.handleInput(" "); // toggle Lint
  view.handleInput("2"); // toggle Tests
  view.handleInput("\r"); // submit multi-select
  const result = await promise;
  assert.deepEqual(result, {
    status: "answered",
    answers: [
      { question: "Which framework?", selected: ["(Recommended) React"] },
      { question: "Which checks?", selected: ["Lint", "Tests"] },
    ],
  });

  // Custom input via "Other" + grapheme backspace + Esc back + re-open & submit
  const p2 = promptUserQuestions(ctx, [questions[0]], new AbortController().signal);
  view.handleInput("3"); // select Custom answer
  view.handleInput("Svelte");
  view.handleInput("!");
  view.handleInput("\x7f");
  view.handleInput("\r");
  assert.deepEqual(await p2, {
    status: "answered",
    answers: [{ question: "Which framework?", selected: [], customText: "Svelte" }],
  });

  // AbortSignal immediately cancels
  const ac3 = new AbortController();
  const p3 = promptUserQuestions(ctx, [questions[0]], ac3.signal);
  ac3.abort();
  assert.deepEqual(await p3, { status: "cancelled" });

  // RPC/non-TUI fallback uses select/input
  const rpcCtx = {
    hasUI: true,
    mode: "rpc",
    ui: {
      select: async () => "Custom answer…",
      input: async () => "Solid",
    },
  };
  assert.deepEqual(await promptUserQuestions(rpcCtx, [questions[0]], new AbortController().signal), {
    status: "answered",
    answers: [{ question: "Which framework?", selected: [], customText: "Solid" }],
  });

  // Narrow width safety
  const { lines } = renderQuestionCard(18, 12, plainTheme, [questions[0]], {
    qIndex: 0, cursor: 0, selected: new Set(), typing: false, customText: "", answers: [],
  });
  assert.ok(lines.every(l => visibleWidth(l) <= 18));
});

test("ask_user is hidden without interactive UI and wired end-to-end when hasUI is true", async t => {
  const noUi = adaptive(t, {
    context: { hasUI: false, mode: "print" },
    planner: [answer([], "Done.")],
  });
  await noUi.run();
  assert.ok(!tools(noUi.requests[0].context).includes("ask_user"));
  assert.ok(tools(noUi.requests[0].context).includes("update_steps"));

  const withUi = adaptive(t, {
    context: {
      hasUI: true,
      mode: "rpc",
      ui: { select: async () => "Option B", input: async () => "" },
    },
    planner: [
      call("ask_user", { questions: [{ question: "Pick one", options: ["Option A", "Option B"] }] }),
      call("write", { path: "choice.txt", content: "Option B" }),
      answer(["E1"], "Saved Option B."),
    ],
  });
  const res = await withUi.run();
  assert.ok(tools(withUi.requests[0].context).includes("ask_user"));
  assert.equal(res.details.status, "accepted", res.content[0].text);
  assert.equal(readFileSync(withUi.abs("choice.txt"), "utf8"), "Option B");
  assert.equal(res.details.fileChanges?.[0]?.path, "choice.txt");
  assert.equal(res.details.fileChanges?.[0]?.added, 1);
  assert.equal(usableReceipt(res.details), true);
  // Autocomplete exposes diff
  const matches = getOrchestratorCompletions("d", []);
  assert.equal(matches[0].value, "diff");
});

test("write operation records fileChanges stats even in mock workflows", async t => {
  const f = adaptive(t, {
    planner: [write("out.txt", "a\nb\nc\n"), answer(["E1"], "Wrote out.txt.")],
  });
  const res = await f.run();
  assert.equal(res.details.status, "accepted");
  assert.deepEqual(res.details.fileChanges, [{ path: "out.txt", added: 3, removed: 0, created: true }]);
  const expanded = workflowView(res.details, { expanded: true, isPartial: false }, plainTheme, { isError: false, keyHint: (_, s) => s })
    .render(80).map(stripTerminalSequences).join("\n");
  assert.match(expanded, /out\.txt \+3 -0/);
});
