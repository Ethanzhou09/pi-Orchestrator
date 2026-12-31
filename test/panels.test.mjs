import assert from "node:assert/strict";
import { test } from "node:test";
import { getKeybindings, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { getOrchestratorCompletions } from "../src/commands.ts";
import { openConfigPanel, renderConfigPanel } from "../src/config-view.ts";
import { setLocaleSetting, t } from "../src/i18n.ts";
import { openInspector, renderInspector } from "../src/inspect-view.ts";
import { countBranchTasks } from "../src/session-recovery.ts";
import { defaults } from "../src/settings.ts";
import { formatLiveElapsed, highlightQuery, scrollbarChar } from "../src/tui-chrome.ts";
import { emptyUsage } from "../src/usage.ts";
import { taskStatusLines } from "../src/task-status.ts";

const theme = {
  fg: (color, text) => `<${color}>${text}</${color}>`,
  bg: (color, text) => `[${color}]${text}[/${color}]`,
  bold: text => `*${text}*`,
};
const plainTheme = {
  fg: (_, text) => text,
  bg: (_, text) => text,
  bold: text => text,
};

test("tui-chrome helpers format live elapsed, highlight subsequence matches, and render scrollbars", () => {
  assert.equal(formatLiveElapsed(0), "0s");
  assert.equal(formatLiveElapsed(4999), "4s");
  assert.equal(formatLiveElapsed(65000), "1m 5s");
  assert.equal(formatLiveElapsed(3665000), "1h 1m 5s");
  assert.equal(highlightQuery("anthropic/claude-opus", "aco", theme, "text"), "<accent>*a*</accent><text>nthropi</text><accent>*c*</accent><text>/claude-</text><accent>*o*</accent><text>pus</text>");
  assert.equal(highlightQuery("openai/gpt-5", "zzz", theme, "muted"), "<muted>openai/gpt-5</muted>");
  assert.equal(scrollbarChar(5, 5, 0, 0, plainTheme), "");
  assert.equal(scrollbarChar(20, 5, 0, 0, plainTheme), "┃");
  assert.equal(scrollbarChar(20, 5, 0, 4, plainTheme), "│");
  assert.equal(scrollbarChar(20, 5, 15, 4, plainTheme), "┃");
});

test("taskStatusLines formats token counts consistently with totalInput basis", () => {
  const details = {
    status: "accepted",
    stage: "review",
    durationMs: 1500,
    operations: [],
    totals: {
      planner: { model: "p/one", calls: 2, usage: { ...emptyUsage(), input: 1000, cacheRead: 2000, output: 500, totalTokens: 3500 } },
      executor: { model: "e/two", calls: 0, usage: emptyUsage() },
    },
  };
  const out = taskStatusLines(details, undefined, t("en")).join("\n");
  assert.match(out, /3\.5K tok \(in 3K\/out 500\/cache 2K\)/);
  assert.doesNotMatch(out, /3500 tokens/);
});

test("config panel edits all settings, validates numeric ranges, previews locale, and supports mouse", async () => {
  const current = { ...defaults, locale: "en", executionMode: "auto", streamFinal: true, maxRepairRounds: 3, deadlineSeconds: 0 };
  const tui = { terminal: { rows: 24 }, requestRender() {} };
  let view;
  const ctx = {
    mode: "tui",
    ui: {
      custom: builder => new Promise(resolve => {
        view = builder(tui, plainTheme, getKeybindings(), resolve);
      }),
    },
  };
  const promise = openConfigPanel(ctx, current, { mode: "plan" });
  const render = (w = 80, h = 24) => {
    tui.terminal.rows = h;
    const lines = view.render(w).map(stripTerminalSequences);
    assert.ok(lines.every(l => visibleWidth(l) <= w), lines.join("\n"));
    assert.ok(lines.length <= h, lines.join("\n"));
    return lines.join("\n");
  };
  assert.match(render(), /--orchestrator-mode plan/);
  view.handleInput("\x1b[C"); // mode: auto -> ask
  view.handleInput("\x1b[B"); // stream row
  view.handleInput(" "); // stream: true -> false
  view.handleInput("\x1b[B"); // lang row
  view.handleInput("\x1b[C"); // lang: en -> auto
  view.handleInput("\x1b[C"); // lang: auto -> zh
  assert.match(render(), /未保存更改/);
  view.handleInput("\x1b[B"); // repair row
  view.handleInput("\x7f"); // no-op when not editing
  view.handleInput("9"); // invalid > 5
  view.handleInput("\r"); // blocked with validation error
  assert.match(render(), /0–5/);
  view.handleInput("\x7f"); // clear 9
  view.handleInput("2"); // valid 2
  view.handleInput("\x1b[B"); // timeout row (commits repair=2)
  view.handleInput("\x1b[C"); // preset 0 -> 30
  view.handleMouse({ type: "wheel", wheelDelta: -1 }); // back to repair
  assert.ok(render(42, 16).length > 0);
  view.handleInput("\r"); // save
  const patch = await promise;
  assert.deepEqual(patch, {
    executionMode: "ask",
    streamFinal: false,
    locale: "zh",
    maxRepairRounds: 2,
    deadlineSeconds: 30,
  });

  // Esc while editing only cancels edit buffer; second Esc cancels panel without saving.
  const cancelled = openConfigPanel(ctx, current);
  view.handleInput("\x1b[B"); // stream
  view.handleInput("\x1b[B"); // lang
  view.handleInput("\x1b[B"); // repair
  view.handleInput("4");
  view.handleInput("\x1b"); // cancel edit buffer
  view.handleInput("\x1b"); // cancel panel
  assert.equal(await cancelled, undefined);

  // Confirm narrow layout safety
  for (const w of [16, 28, 44, 62, 100]) {
    const { lines } = renderConfigPanel(w, 20, plainTheme, current, {
      active: 0,
      draft: { ...current },
      editing: {},
    });
    assert.ok(lines.every(l => visibleWidth(l) <= w));
  }
});

test("inspector panel switches all 5 tabs, paginates audit tasks, wraps safely, and sanitizes text", async () => {
  setLocaleSetting("en");
  const role = { model: "fixture/p", calls: 1, usage: { ...emptyUsage(), input: 100, output: 50, totalTokens: 150 } };
  const makeReceipt = (id, status, note) => ([
    { type: "message", id: "u-" + id, message: { role: "user", content: "PRIVATE_USER_" + id } },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "orchestrate_run",
        toolCallId: id,
        details: {
          status,
          stage: status === "answered" ? "plan" : "review",
          durationMs: 1200,
          repairRounds: 0,
          totals: { planner: role, executor: { ...role, calls: status === "answered" ? 0 : 1, model: "fixture/e" } },
          operations: [{ id: "E1", tool: "read", target: note, error: false, node: 0 }],
          criteria: ["Verify " + note],
        },
      },
    },
  ]);
  const branch = [
    ...makeReceipt("r1", "accepted", "old-file.ts"),
    ...makeReceipt("r2", "answered", "latest-secret=PRIVATE.ts"),
  ];
  assert.equal(countBranchTasks(branch), 2);
  const data = {
    branch,
    statusLines: ["Status: Active", "Planner & Reviewer: fixture/p"],
    helpLines: ["/orchestrator status · Show status", "/orchestrator config · Configure"],
  };
  const tui = { terminal: { rows: 20 }, requestRender() {} };
  let view;
  const ctx = {
    mode: "tui",
    ui: {
      custom: builder => new Promise(resolve => {
        view = builder(tui, plainTheme, getKeybindings(), resolve);
      }),
    },
  };
  const promise = openInspector(ctx, { tab: "audit", auditPosition: 1 }, data);
  const render = (w = 80, h = 20) => {
    tui.terminal.rows = h;
    const lines = view.render(w).map(stripTerminalSequences);
    assert.ok(lines.every(l => visibleWidth(l) <= w), lines.join("\n"));
    assert.ok(lines.length <= h, lines.join("\n"));
    return lines.join("\n");
  };
  const page1 = render();
  assert.match(page1, /1 \/ 2/);
  assert.match(page1, /redacted/);
  assert.doesNotMatch(page1, /PRIVATE/);
  view.handleInput("\x1b[D"); // left -> older task (pos 2)
  const page2 = render();
  assert.match(page2, /2 \/ 2/);
  assert.match(page2, /old-file\.ts/);
  view.handleInput("1"); // status
  assert.match(render(), /Status: Active/);
  view.handleInput("3"); // stats
  assert.match(render(), /Current branch · 2 tasks/);
  view.handleInput("4"); // pairs
  assert.match(render(), /fixture\/p → fixture\/e/);
  view.handleInput("5"); // help
  assert.match(render(), /Execution Modes/);
  view.handleInput("j"); // scroll down
  view.handleInput("q"); // close
  await promise;

  // Layout bounds across narrow/wide sizes
  for (const w of [14, 28, 48, 80, 120]) {
    for (const tab of ["status", "audit", "stats", "pairs", "help"]) {
      const { lines } = renderInspector(w, 16, plainTheme, tab, data, 1, 0);
      assert.ok(lines.every(l => visibleWidth(l) <= w), `${tab}@${w}`);
      assert.ok(lines.length <= 16, `${tab}@${w}`);
    }
  }
});

test("autocomplete prioritizes subcommands before model names unless query contains a provider slash", () => {
  const models = ["openai/status-helper", "anthropic/sonnet-4", "sample/swap-model"];
  const sMatches = getOrchestratorCompletions("s", models);
  assert.deepEqual(sMatches.slice(0, 3).map(i => i.value), ["status", "stats", "swap"]);
  const slashMatches = getOrchestratorCompletions("openai/s", models);
  assert.equal(slashMatches[0].value, "openai/status-helper ");
});
