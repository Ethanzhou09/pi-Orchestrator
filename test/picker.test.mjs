import assert from "node:assert/strict";
import { test } from "node:test";
import { getKeybindings, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { pickRoleModels } from "../src/picker.ts";

const models = Array.from({ length: 30 }, (_, index) => ({
  provider: "fixture", id: "model-family-高级版-" + String(index).padStart(2, "0"),
  reasoning: true, contextWindow: 32768, maxTokens: 2048, input: ["text", "image"],
  cost: { input: 1, output: 5 },
}));
const keys = { right: "\x1b[C", left: "\x1b[D", down: "\x1b[B", up: "\x1b[A", home: "\x1b[H", end: "\x1b[F",
  pageDown: "\x1b[6~", tab: "\t", back: "\x1b[Z", lang: "\x0c", swap: "\x18", esc: "\x1b", enter: "\r" };

function picker(items = models, scopedModels = [], previous) {
  const finished = [];
  const theme = { fg: (_color, text) => text, bold: text => text, getThinkingBorderColor: () => text => text };
  const tui = { terminal: { rows: 24 }, requestRender() {} };
  const ctx = {
    model: items[0], scopedModels,
    modelRegistry: { getAvailable: () => assert.fail("navigation must use the picker snapshot") },
    ui: { custom: builder => builder(tui, theme, getKeybindings(), result => finished.push(result)) },
  };
  const view = pickRoleModels(ctx, items, previous);
  const render = (width = 90, height = 24) => {
    tui.terminal.rows = height;
    return view.render(width).map(stripTerminalSequences);
  };
  const send = (...input) => input.forEach(data => view.handleInput(keys[data] ?? data));
  const click = (x, y) => view.handleMouse({ type: "click", button: "left", x, y });
  return { view, render, send, click, finished };
}

test("picker keeps both role choices, distinct suffixes and actions visible after resize in both languages", () => {
  const { render, send } = picker();
  send("down", "right", "end", "left");
  for (let i = 0; i < 2; i++) {
    for (const width of [1, 2, 3, 8, 12, 24, 30, 40, 52, 60, 61, 62, 63, 70, 80, 100, 125]) {
      for (const height of [9, 12, 15, 16, 20, 30]) {
        const lines = render(width, height);
        const output = lines.join("\n");
        assert.ok(lines.every(line => visibleWidth(line) <= width), `${width}x${height}\n${output}`);
        assert.ok(lines.length <= height, `${width}x${height}\n${output}`);
        if (width >= 30) {
          assert.match(output, /→ .*01/);
          assert.match(output, /29/);
          assert.match(output, /Enter/);
          assert.match(output, /Esc/);
        }
      }
    }
    send("lang");
  }
});

test("picker remembers draft thinking levels, including reversed cycling and fixed scoped levels", () => {
  const { send, finished } = picker(models, [{ model: models[1], thinkingLevel: "medium" }]);
  send("back", "back", "down", "tab", "up", "right", "down", "back", "swap", "enter");
  assert.deepEqual(finished, [{
    planner: { provider: "fixture", id: models[1].id, thinkingLevel: "medium" },
    executor: { provider: "fixture", id: models[0].id, thinkingLevel: "low" },
  }]);
});

test("the picker shows long selected IDs on separate lines and recovers a surviving role after a scope change", () => {
  const items = ["family-similar-distinct-A-provider-version", "family-similar-distinct-B-provider-version"]
    .map(id => ({ ...models[0], id }));
  const { render, send, finished } = picker(items, [], {
    planner: { provider: "obsolete", id: "unavailable", thinkingLevel: "low" },
    executor: { provider: "fixture", id: items[1].id, thinkingLevel: "no-longer-supported" },
  });
  const text = render(78, 24).join("\n");
  assert.ok(items.every(model => text.includes("fixture/" + model.id)), text);
  send("enter");
  assert.equal(finished[0].planner.id, items[0].id);
  assert.equal(finished[0].executor.id, items[1].id);
  assert.equal(finished[0].executor.thinkingLevel, "low");
});

test("double language toggle keeps the auto locale, and resolving a pair uses one model snapshot", async () => {
  const { chooseRoles } = await import("../src/commands.ts");
  const { getLocaleSetting, setLocaleSetting } = await import("../src/i18n.ts");
  const old = getLocaleSetting();
  let count = 0;
  const ctx = {
    model: models[0], mode: "tui", scopedModels: [],
    modelRegistry: { getAvailable() { count++; return models; } },
    ui: { custom: builder => new Promise(resolve => {
      const view = builder({ requestRender() {} }, {}, getKeybindings(), resolve);
      view.handleInput(keys.lang);
      view.handleInput(keys.lang);
      view.handleInput(keys.enter);
    }) },
  };
  try {
    setLocaleSetting("auto");
    const picked = await chooseRoles(ctx, [], async () => ({}));
    assert.equal(picked.locale, undefined);
    assert.equal(getLocaleSetting(), "auto");
    count = 0;
    const ids = models.slice(0, 2).map(m => m.provider + "/" + m.id);
    const typed = await chooseRoles(ctx, ids, async () => ({}));
    assert.equal(typed.roles.executor.id, models[1].id);
    assert.equal(count, 1);
  } finally {
    setLocaleSetting(old);
  }
});

test("pasting a model ID selects the exact variant, without submitting embedded control keys", () => {
  const items = ["fast-mini", "fast", "slow"].map(id => ({ ...models[0], id }));
  const { send, finished, render } = picker(items);
  send("\x1b[200~fixture/", "fast\r\n\x1b[20", "1~");
  assert.equal(finished.length, 0);
  assert.match(render(48).join("\n"), /→ fixture\/fast /);
  send("esc", "right", "end", "enter");
  assert.equal(finished[0].planner.id, "fast");
  assert.equal(finished[0].executor.id, "slow");
});

test("picker erases one grapheme and focuses the unmatched role before save, even across swaps", () => {
  const { send, finished, render } = picker();
  send("高级版-03", "👩‍💻", "right", "enter");
  assert.equal(finished.length, 0);
  assert.match(render(40).join("\n"), /👩‍💻/);
  send("swap", "enter");
  assert.equal(finished.length, 0);
  send("\x7f", "enter");
  assert.equal(finished[0].executor.id, models[3].id);
});

test("compact role tabs, page navigation, wheel, and wide column clicks target the visible role", () => {
  const { send, finished, render, click, view } = picker();
  let lines = render(40, 16);
  const row = lines.findIndex(line => line.includes("→ "));
  const visible = lines.filter(line => /高级版-\d\d\s+33K/.test(line)).length;
  assert.ok(visible >= 2);
  click(5, 2); // compact executor tab
  click(1, row + 1);
  send("pageDown");
  render(40, 16);
  view.handleMouse({ type: "wheel", x: 2, y: row, wheelDelta: -1 });
  lines = render(100, 24);
  click(5, lines.findIndex(line => line.includes("• ")) + 2);
  send("enter");
  assert.equal(finished[0].planner.id, models[2].id);
  assert.equal(finished[0].executor.id, models[visible].id);
});

test("picker fixes unfocused selection contrast, supports Ctrl+S match, thinking click, and >8 rows with scrollbar", () => {
  const styledTheme = {
    fg: (color, text) => `\x1b[38;5;${color.length}m${text}\x1b[39m`,
    bg: (color, text) => `\x1b[48;5;${color.length}m${text}\x1b[49m`,
    bold: text => `\x1b[1m${text}\x1b[22m`,
    getThinkingBorderColor: () => text => text,
  };
  const tui = { terminal: { rows: 32 }, requestRender() {} };
  const finished = [];
  const ctx = {
    model: models[0],
    scopedModels: [],
    ui: { custom: builder => builder(tui, styledTheme, getKeybindings(), result => finished.push(result)) },
  };
  const view = pickRoleModels(ctx, models, {
    planner: { provider: "fixture", id: models[2].id, thinkingLevel: "high" },
    executor: { provider: "fixture", id: models[5].id, thinkingLevel: "low" },
  });
  const lines = view.render(100);
  const text = lines.join("\n");
  // Unfocused selected row uses text (len 4) + bold; unselected rows use muted (len 5).
  assert.match(text, /\x1b\[38;5;4m\x1b\[1m• fixture\/model-family-高级版-05\x1b\[22m\x1b\[39m/);
  assert.match(text, /\x1b\[38;5;5mfixture\/model-family-高级版-00\x1b\[39m/);
  // Focused selected row uses selectedBg (len 10) highlight.
  assert.match(text, /\x1b\[48;5;10m\x1b\[38;5;6m\x1b\[1m→ fixture\/model-family-高级版-02/);
  // Tall terminal shows scrollbar and more than 8 visible rows.
  const plainLines = lines.map(stripTerminalSequences);
  assert.match(plainLines.join("\n"), /┃/);
  assert.ok(plainLines.filter(l => /高级版-\d\d/.test(l)).length > 8);
  // Click thinking row on focused column to cycle thinking level (high -> next).
  const thinkingY = plainLines.findIndex(l => l.includes("Thinking high") || l.includes("思考 high"));
  assert.ok(thinkingY >= 0);
  view.handleMouse({ type: "click", button: "left", x: 6, y: thinkingY });
  // Ctrl+S syncs executor to planner's selected model.
  view.handleInput("\x13");
  view.handleInput("\r");
  assert.equal(finished[0].planner.id, models[2].id);
  assert.equal(finished[0].executor.id, models[2].id);
  assert.notEqual(finished[0].planner.thinkingLevel, "high");
});

test("picker keeps constant line height when selecting the same model as the partner", () => {
  const two = models.slice(0, 2);
  const { render, send } = picker(two, [], {
    planner: { provider: "fixture", id: two[1].id, thinkingLevel: "off" },
    executor: { provider: "fixture", id: two[0].id, thinkingLevel: "off" },
  });
  const before = render(90, 30);
  send("up"); // planner moves to two[0], matching executor (sameSelection becomes true)
  const after = render(90, 30);
  assert.equal(after.length, before.length);
  assert.match(after.join("\n"), /00[^\n]*→[^\n]*00/);
});
