<div align="center">

<img src="docs/assets/hero-banner.png" alt="Pi Orchestrator" width="100%" />

# Pi Orchestrator

**Work directly in [Pi Coding Agent](https://docs.pi.dev), delegate independent tasks when useful and stream a verified reply.**

[![Pi Coding Agent](https://img.shields.io/badge/Pi_Coding_Agent-1.6.1%2B-6366F1?style=flat-square)](https://docs.pi.dev)
[![Node.js](https://img.shields.io/badge/Node.js-22.19%2B-339933?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-10B981?style=flat-square)](LICENSE)

**English** · [简体中文](README.zh-CN.md)

[Quick start](#quick-start) · [Review changes](#review-file-changes) · [Commands](#slash-commands) · [Benchmarks](docs/orchestrator/verification.md)

</div>

---

## Overview

Choose `orchestrator` in Pi’s `/model` menu to investigate, edit and verify code in one conversation. Use a different model for each role or assign one model to both.

- In the default `auto` mode, the **Planner** can inspect code, edit files and run tests with Pi tools. A simple change can finish with zero Executor calls.
- The **Executor** model can handle several assignments in parallel. The Planner decides how much work to delegate.
- **Review** can follow a formal plan or examine existing work in a fresh context. All engineering results require evidence from actual tools.

**Upgrading**　Existing `auto` profiles adopt this behavior automatically. Use `/orchestrator config mode reviewed` to require delegation and review for actions or `ask` to approve a plan first. You still configure both roles and may use the same model for both.

**Data sharing**　The Planner and a formal Executor may see public history, instructions, attachments and tool results. On-demand workers receive project instructions, their own assignment and data they read. Assignments may include source code. Choose providers appropriate for your project.

---

## Quick Start

### 1. Installation

Requires **Pi Coding Agent `1.6.1+`** and **Node.js `22.19.0+`**. Install from GitHub with the following command.

```sh
pi install git:github.com/Ethanzhou09/pi-Orchestrator
```

> For local development from a cloned repository, run `pi install "$PWD"` in the repo root.

If Pi is already running, reload extensions with `/reload`.

### 2. Select and check the models

1. Run `/orchestrator` in Pi. Press `Ctrl+L` in the picker to switch between English and Chinese.
2. Choose a **Planner Model**. Press `Ctrl+S` to use it for both roles, or `→` to choose a different **Executor Model**. Press `Enter` to save and enable the pair. Use `/model orchestrator` to switch back later.
3. Run `/orchestrator status` to check the active models, execution mode, shared window and temporary overrides. This step makes no model calls. To review plans before delegation, enter `/orchestrator config mode ask`.
4. Try a read-only question such as “Where does this project start?” For a change, ask “Fix the empty-list case in `paginate.ts`, add a regression test and run it.” Press `Ctrl+O` to inspect the tool results and review. Once the task finishes, press `Alt+R` to review file changes.

### Updating

```sh
# Update all installed Pi extensions
pi update --extensions

# Or update only Pi Orchestrator
pi update --extension git:github.com/Ethanzhou09/pi-Orchestrator
```

If startup reports `Cannot find module` for `@earendil-works/pi-ai/utils/estimate` or `@earendil-works/pi-ai/api/simple-options`, run the single-extension update above and restart Pi. The Git installation uses the host’s Pi packages. You do not need to install dependencies inside the checkout.

Updates preserve your saved settings. To use the current defaults of three repair rounds and no task deadline, run `/orchestrator config repair 3 timeout 0`.

---

## Features

### Choose an execution mode

| Save a preference in Pi | Behavior |
| --- | --- |
| `/orchestrator config mode auto` | Default. The Planner can act directly, delegate or submit a formal plan. No separate model classifies the request. |
| `/orchestrator config mode reviewed` | Read-only planning, execution by the Executor and formal review. No approval dialog. |
| `/orchestrator config mode ask` | Review the model, repair limit, steps, criteria and required commands. Execution and review follow approval. Without a confirmation UI, Pi returns the plan. |
| `/orchestrator config mode plan` | Investigate and return a plan without running commands or changing files. |

All four modes allow direct answers. In `ask`, `plan` and `reviewed` the Planner cannot start an on-demand worker or run actions directly. Read-only roles can use `read`, `grep`, `find`, `ls` and enabled custom or MCP tools marked `readOnlyHint: true`. Enable only trusted tools.

In the terminal, scroll with `↑` / `↓`, Page Up/Down or the mouse wheel. **Enter keeps the plan by default.** To run it, press `→` then `Enter`, or click the run option once to select it and again to confirm. `Esc` keeps the plan. Approval covers the whole task, including repair rounds. The Executor can use other enabled tools and commands beyond the required checks. Pi’s tool restrictions still apply.

When you approve, the extension rechecks files the Planner read. Changed files, listings, searches and unverifiable results need fresh evidence. The task timeout includes time spent reading the plan. If you keep a plan, you can refine the request and send it again. A new request gets a new decision.

Use `/orchestrator stats` to see approval decisions and total waiting time on the current conversation branch. Approval and review outcomes are counted separately. An approved task can still fail review.

### Follow progress and answer questions

For multi-step work, the Planner can update a checklist with `update_steps`. The counter above the editor includes completed and skipped steps. The receipt keeps the last checklist reported by the Planner. Use `/orchestrator audit` to see which tool results support acceptance.

```text
Worked 12s · ◐ 2/3 steps
╭────────────────────────────────────────╮
│ ✓ Inspect paginate.ts                  │
│ ✓ Fix empty pages                      │
│ ◐ Run npm test                         │
╰────────────────────────────────────────╯
Changed 1 file  +5 -2         Alt+R review
```

When a requirement is unclear, the Planner can use `ask_user` to ask 1–4 questions at a time. Each question offers 2–6 options and custom input. Answers clarify the request. In `ask` mode, running a plan still requires separate approval. Both waits count toward the task deadline.

- **Terminal**　For a single choice, press a number or use the arrow keys and `Enter`. For multiple choices, toggle options with Space or the number keys, then press `Enter` to submit. `Esc` leaves custom input. From the options, `Esc` cancels the group of questions.
- **RPC**　The client receives one selection request per question. It accepts one choice even for a multi-select question. Choosing custom input triggers a separate text request.
- **Print and JSON**　The Planner has no interactive question tool. Include constraints and preferences in the prompt for unattended work.

### Review file changes

The bar above the editor shows files and line counts tracked through Pi’s `write` and `edit` tools during this task. Repeated edits normally use the file contents before the first edit as the baseline. Files changed only by shell commands or external programs may be missing. Use `git status` and `git diff` to check the workspace before committing.

After the task finishes, press **`Alt+R`** or run **`/orchestrator diff`** to open the read-only reviewer. Switch files with `←` / `→` or `Tab`, scroll with `↑` / `↓` or `j` / `k`, and close with `Esc` or `q`.

- Review the diff before starting another task. The extension keeps the preview in memory. After reopening a session, the latest receipt can supply file names and counts. RPC also reports only the statistics.
- Previews retain up to 320 diff lines per file. Large changes may be sampled. Files over 256 KiB and binary files need a tool-supplied diff for a preview.

### Assigning work

The Planner chooses how many workers to use, including zero. All independent assignments in a validated batch start together. The extension sets no worker limit. Each worker has a separate context and temporary session and cannot start other workers. Pi's native read scheduling is unchanged. Provider rate limits still apply, and more workers may increase usage.

| Planner tool | Use and boundaries |
| --- | --- |
| `delegate`, default `read` | Investigate independent questions in parallel. With `background: true` the Planner can continue reading and must call `collect_workers` before other actions or completion. |
| `delegate`, `patch` | Prepare private in-memory drafts for disjoint `paths`. Workers read existing files in full before using `stage_file`. After the batch passes preflight, Pi receives writes in assignment order. |
| `delegate`, `work` | Use live Pi tools exclusively. Suitable for commands, large edits and interdependent changes. |
| `submit_plan` | Request execution and review. `independent: true` starts review in a fresh context. In `auto`, `reviewOnly: true` checks existing work independently without starting an Executor or automatic repairs. |

**Limits of parallel edits**　Drafts support complete text files. Workers share live reads and have no private shell or Git checkout. The host checks paths, links, aliases, file versions and worker outcomes, then sends each write through Pi's permission hooks. Another program can still change a file between the last check and the actual write. Multi-file publication is non-atomic. A later failure stops publication and preserves the record of earlier writes. Check `/orchestrator audit` before retrying.

### Questions and acceptance

- The Planner uses `answer_directly` for both questions and engineering results. On-demand workers contribute to the same evidence ledger. Formal reviews use `finish_review`. Simple operations can use a host-generated receipt with evidence IDs.
- **Conversation and lookups**　Greetings can be answered directly. If a workspace scan is incomplete, the audit shows `Workspace impact unknown`. With no file write or detected change, a successful current lookup or host-confirmed command can support a direct answer without a second test. Earlier successful custom tool results can supply background information. Acceptance still requires current evidence. Stale built-in reads, earlier command checks and failed calls cannot establish success. Trusted lookup extensions can declare `readOnlyHint: true` to skip workspace scans and use Pi’s read scheduling.
- **Follow-up questions about code.** After the Planner reads `paginate.ts`, ask “What happens if the list is empty?” in the same session. The Planner checks the file version and can reuse the earlier read if the file is unchanged and the full result is still in context. A changed file needs a fresh read. Questions about current directory contents or search matches need a fresh listing or search. [File version benchmark](docs/orchestrator/verification.md#规划者的文件版本检查)
- **File evidence**　Pi tool results have evidence IDs such as `E1` and workspace revisions. A write can be checked against its actual target, version and final bytes. An edit must have changed the file to serve as its own proof. Exact content requirements also check the final bytes. An unrelated read or a worker summary cannot establish a matching file.
- **Required commands**　Cite the latest run of the exact command in the specified shell, with a host-confirmed zero exit status on the final revision. A later failed or unconfirmed rerun supersedes a pass. A successful build confirms execution. The generated files may need additional checks.
- **Stating requirements**　Examples include “Run `npm test`” and “Create `note.txt` containing exactly `OK`.” The host recognizes a small set of literal English and Chinese requests and never executes a command inferred from text. For complex tasks the model binds `requiredCommands` and `requiredFiles` to criteria such as `C1`, or names `commands` on direct completion. Implicit goals still require judgment.

### Long tasks and interruptions

- **Project memory**　Planning, regular review and follow-ups share a Planner transcript on the active Pi branch. The delivered answer is recorded. Changed files need fresh evidence. A restart, tree change, model change or host compaction rebuilds from visible history and matching receipts.
- **Separate roles**　An independent review gets public history, the plan and evidence without the prior private planning transcript. Pi's outer indicator uses the smaller window. Each role uses its model's actual window. With a deadline enabled the model also receives remaining time and reported usage.
- **When context fills.** Pi settings, including model overrides, control compaction. The extension uses the SDK's normalized token estimates and output clamp. It keeps tool calls paired with results and preserves the current request. In a small window it prioritizes the latest complete tool result when there is still room for a reply. When Pi's threshold evicts earlier decisions, the Planner may make one additional, metered summary request. Ending a turn alone does not trigger compaction.
- **Truncated responses.** A `length` response cannot run tools or finish a stage. The role gets one continuation per stage to split large operations and reuse recorded results. A confirmed overflow allows up to two repacks at the same window size. The recovery guard rejects identical previously dispatched writes and shell commands, including uncertain outcomes. Check any side effects if recovery stops.
- **Concurrent reads.** Both roles are prompted to group independent reads in one response. The extension submits consecutive read-only calls to Pi together without adding a concurrency cap. Evidence stays in call order. Tools marked `sequential`, shell commands and writes run in sequence. Calls in separate responses still require separate model round trips.
- **Repeated reads.** The model gets a warning if it rereads unchanged content already in context or immediately repeats the same abbreviated result. It can request a narrower range, follow a new lead, or reread an evicted result after other work. Two consecutive idle repeats prompt it to conclude the stage. Productive exploration has no total call limit. Reads and visible recovery pages count together. Repeated identical failures also trigger a warning and can end the stage, even if the model alternates between failed calls.
- **Interrupted work.** After a timeout or steering, a dispatched operation may have taken effect. The next Planner can inspect its exact target or retrieve a long path, URL or command in read-only slices. Looking up this data never runs the command or visits the URL.
- **Manual cancellation.** Pi can discard the final tool result. `/orchestrator status` and `/orchestrator audit` show the cancelled stage and up to six recent labels for tools that could have changed state. Check the workspace before retrying. A missing receipt is marked as unknown, even if the preceding task succeeded.
- **Session recovery.** Pi records a checkpoint before work starts. On retry, the extension reuses the matching result from that task. If the result is missing or the command summary contradicts the saved operations, check the workspace before starting a new task.
- **Permissions**　Direct work, formal execution, on-demand workers and draft publication use Pi's tool interface and respect the enabled tools and permission hooks.

---

## Interactive TUI

The footer shows both models and their thinking levels. It also shows the mode when it differs from `auto` and a `CLI` tag for launch overrides. The default language setting, `auto`, follows the system locale. Run `/orchestrator config lang en` to save English or set `PI_ORCHESTRATOR_LANG=zh` to use Chinese for one process.

| Open | Controls |
| --- | --- |
| `/orchestrator config` | Open settings while idle. Use `↑` / `↓` to choose a field and `←` / `→` to change it. Type numbers for repair rounds or timeout. Press `Enter` or `Ctrl+S` to save |
| `/orchestrator status` | Open the read-only inspector. Use `Tab` or `1`–`5` for status, audit, statistics, model pairs and help. In audit, `←` shows an older task and `→` a newer one. Press `End` to see the shortcuts at the bottom of Help and `q` to close |
| `/orchestrator diff` | Review the latest task’s file changes. The shortcut is `Alt+R` |

### Model picker

Run `/orchestrator` to configure both roles. Below 62 columns, the picker shows two clickable role rows above one active list. Each role keeps its own filter and remembers your thinking-level choices while the picker is open. The price strip shows input and output prices per million tokens when space allows.

The 80-column layout below uses two example models.

```text
Pi Orchestrator · Dual-Model Setup                                    Shared 32K
▸ Planner Model · Plan / Review        │   Executor Model · Execute
───────────────────────────────────────┼────────────────────────────────────────
  / Type to filter (2)                 │   2 models
  demo/fast                        32K │ • demo/fast                         32K
→ demo/large                      128K │   demo/large                       128K
  Thinking high [Tab]                  │   Thinking low
  128K ctx · 8.2K out                  │   32K ctx · 8.2K out
────────────────────────────────────────────────────────────────────────────────
Pair  demo/large (high)  →  demo/fast (low)
← → column · ↑ ↓ select · type to filter · Tab thinking · Ctrl+X swap
Ctrl+S match · Ctrl+L 中文
Enter save pair · Esc cancel
```

| Shortcut / Action | Behavior |
| --- | --- |
| `←` / `→` | Switch focus between **Planner Model** (left) and **Executor Model** (right) |
| Type or paste | Search model IDs and names. An exact `provider/model` wins. `Backspace` deletes one character and `Ctrl+U` clears the filter |
| `↑` / `↓` / `PageUp` / `PageDown` / `Home` / `End` | Move through matches, jump to either end, click or scroll |
| `Tab` / `Shift+Tab` | Cycle thinking levels forward or backward, or click the thinking row. A level fixed by Pi’s model scope stays fixed |
| `Ctrl+X` | Swap the models, thinking levels and filters |
| `Ctrl+S` | Use the selected model for both roles and clear the other filter. Each role keeps its own thinking-level settings |
| `Ctrl+L` | Live-toggle UI language between English and Chinese (`en` ↔ `zh`) |
| `Enter` | Save both roles to `orchestrator.json` and activate `orchestrator` (blocked while either column has an active zero-match filter) |
| `Esc` | Clear the active filter, or cancel without saving if it is already empty |

### Live Workflow &amp; Expanded Audit View

**The folded view** uses up to five lines for live tool progress and usually zero to two lines for the result. A checklist and the bar above the editor take additional space. A conversation shows just the reply. A single lookup fits on one line. If Pi cannot determine the workspace impact, the line reports that the tool returned. When work stops, the blocking check and any confirmed write take precedence. A draft is marked as staged until Pi writes it.

Foreground and background workers update independently. Failures, retries, recovery and longer waits get priority. Other visible workers stay in launch order. The display limit leaves concurrency unchanged. With two of forty workers still waiting, the view looks like this.

```text
● Workers · 38/40 finished        ctrl+o
  W39 src/module-39.ts · Waiting
  W40 src/module-40.ts · Waiting
```

Pi's working indicator shows the phase and wait time. When Bash, a test runner or a custom or MCP tool sends Pi progress, the log preview prioritizes failures and test summaries. Up to three sanitized lines totaling at most 512 characters remain visible during the next model request. File reads, searches and edits never echo source text in the preview. The active row stays below long checklists in the expanded view.

**The final answer streams by default** in the terminal, JSON and RPC modes. After validation, the Planner makes one extra request without tools. Pi displays the result in a single assistant message. This adds usage and can increase time to first text. Planning, reasoning and review drafts stay private.

- **Accepted work** uses the complete, trimmed `answer_directly.answer`, `finish_review.message` or host receipt. Each forwarded native delta must match the approved text. If the model ends normally but changes the wording, Pi receives only the remaining approved text. This protects the delivery step. It cannot detect a mistake already present in the approved reply.
- **Direct answers and read-only analysis** may expand on the validated answer using the public conversation. Providers that only return a full message display it once. A transport error after text starts, steering, timeout, cancellation or a stale file reference interrupts the reply.

Use `/orchestrator config stream off` or pass `--orchestrator-stream off` for one process to deliver the tool receipt verbatim and skip the extra request. Direct answers can then show a labeled preview in the card. Plain `pi -p`, plans and incomplete tasks also skip the extra call. For a script, use `pi --mode json --model orchestrator -p "Explain this project"` to read the stream.

Press `Ctrl+O` for the full timeline, repairs, files written, tool durations, checks and separate context readings. Concurrent workers have independent context windows. The Executor reading identifies the sampled worker. Each role shows its latest input/output and input cache hit rate when available. The rate is `cacheRead / (input + cacheRead + cacheWrite)`. A pending request shows an estimate. Task usage and the cumulative branch total appear separately. Stage time counts overlapping reads once.

<div align="center">
<img src="docs/assets/tui-workflow.svg" alt="A reviewed task with a plan, an edit, a test and a final file check" width="92%" />

*Example of the `reviewed` workflow in an earlier terminal layout.*
</div>

---

## Commands and Configuration

### Slash Commands

| Command | Description |
| --- | --- |
| `/orchestrator` | Open the responsive model picker (TUI) or step-by-step selector (RPC) |
| `/orchestrator help` | Show commands, the role order and available settings |
| `/orchestrator <planner> <executor>` | Directly bind two `provider/model` IDs (e.g. `/orchestrator deepseek/deepseek-v4-pro deepseek/deepseek-flash`) |
| `/orchestrator status` | Check the effective pairing, CLI overrides, limits and current activity. When idle, inspect the last recorded task’s timings, tool failures, retries and per-role usage |
| `/orchestrator audit [n]` | Inspect a task on this branch. Use `audit` for the latest or `audit 2` for the preceding task. See the outcome, criteria, required commands, key operations and any blocker |
| `/orchestrator diff` | Review files tracked for the latest task. Press `Alt+R` in the terminal. RPC sends a notification with file names and line counts |
| `/orchestrator stats` | Compare first-pass accepts, results after repairs and unresolved checks. See time, retries, tools, costs and input cache hits |
| `/orchestrator stats pairs` | Compare delegated results, time, usage and cost for each recorded Planner → Executor pair |
| `/orchestrator swap` | Swap the saved Planner and Executor models. Temporary CLI overrides stay in effect for this process and stay out of the saved pairing |
| `/orchestrator config` | Choose mode, streaming, language, repair limit or deadline interactively |
| `/orchestrator config mode <auto\|ask\|plan\|reviewed>` | Save the execution mode for future tasks. Can be combined with other settings |
| `/orchestrator config stream <on\|off>` | Enable or disable the extra Planner request for final text. Check the effective setting with `/orchestrator status` |
| `/orchestrator config repair <n> timeout <s> lang <l>` | Update repair rounds, timeout (`0` disables the limit), and/or UI language inline |

Tab completes partial arguments. A fully typed command submits on Enter. `help`, `status`, `audit`, `diff` and `stats` run locally without model calls.

**When a task stops**, use `/orchestrator audit` before retrying. It shows the original model pairing, execution mode and approval decision, and marks roles with no calls. Up to six operations are shown, prioritizing uncertain effects, writes, workspace changes and failures. A failed command can still change files. Use `Ctrl+O` on the original task for its complete operation list. While a task is running, `audit 2` inspects the preceding task.

For example, if `npm test` passed as `E1` and a rerun failed as `E2`, the audit points to `E2`. A successful retry on the final revision supplies new evidence, such as `E3`. The reviewer must cite `E3` for that criterion.

**Reading the statistics**　`stats` counts each valid turn once, including `steered` turns. It reports direct work, on-demand delegation, formal reviews and independent reviews separately. Worker totals include peak concurrency and failures. The pairing breakdown excludes work with zero Executor calls. Invalid receipts, running tasks and host errors are skipped.

**Latency and reliability**　`stats` separates replies and engineering tasks, showing P50, P95 and sample sizes for first activity, first public text, longest silence and active time. Active time excludes waits for clarification and plan approval. Heartbeats and repeated reasoning counts do not reset silence. Disabling streaming omits the first text sample. The report also covers Planner continuity, grouped reads, Executor truncation, overflow and recovery.

**Comparing model pairs.** `stats pairs` groups delegated tasks by the original provider and model for each role. Tokens per accepted task include unsuccessful attempts and delivery calls. Spending $0.90 on three tasks with two accepted gives $0.45 per accepted task. Missing prices omit the cost average. Groups with no acceptances have neither average. Compare similar tasks and permissions. Thinking levels and execution modes share a group. When the recorded Executor window varies, truncation counts are broken down by actual window size. Missing window data stays outside that breakdown.

### Headless / CLI Usage

Use `--orchestrator-mode` for a process-only override. For example, preview a change without starting the Executor.

```sh
pi --model orchestrator --orchestrator-mode plan -p "Fix empty pages in paginate.ts and run the tests"
```

Print and JSON modes cannot request approval. When `ask` requires approval, Pi returns a plan and leaves the Executor idle. A zero exit code can mean that only the plan was delivered. For automation, use `--mode json` and check both the `orchestrate_run` result’s `details.status` and the final assistant message’s `stopReason`. Plain print returns only the reply.

After saving a profile, use `--model orchestrator` to run Pi non-interactively.

```sh
pi --model orchestrator -p "Inspect the project examples and summarize the results"
```

Use the role flags to override the saved pair for one run.

```sh
pi --model orchestrator \
  --orchestrator-planner anthropic/claude-opus-4-6 \
  --orchestrator-executor deepseek/deepseek-flash \
  -p "Fix the bug in src/parser.ts and verify with npm test"
```

> If you pass a strict `--tools` whitelist, include `orchestrate_run` alongside the host tools your task needs (e.g., `--tools orchestrate_run,read,edit,write,bash`).

**JSON and RPC clients.** Each `tool_execution_update.partialResult.details` is a snapshot.
Filter for `toolName === "orchestrate_run"`. Replace the previous snapshot on each event. Only the final assistant message belongs in the chat transcript.

- `steps` holds up to 12 entries with `title` and `status`. Status values are `pending`, `in_progress`, `done`, `skipped` and `failed`. The optional `focus` describes current activity. The final receipt retains the latest `steps`.
- Progress and receipts may include `fileChanges`. Each entry contains `path`, `added`, `removed` and optionally `created: true`. This field excludes diff text.
- `modelState` reports phase, start time and optional current block size, tool name and `toolIndex`. Interleaved calls keep separate counts. The optional `modelState.draft` holds counts such as `contentChars` or a filename. Check counts are provisional until validation. `batchProgress.pending` lists up to three outstanding reads.
- `toolProgress.output` is the live log. `recentOutput` pairs the last operation ID with a short sanitized excerpt. Both are transient. With streaming off, `answerPreview` and `streamingPreview` are card updates only.
- After the tool returns, the terminal working message and RPC `setStatus` distinguish file verification, waiting, reply preparation and writing. Only the native assistant text events carry the streamed answer.
- For the reply, append each `message_update.assistantMessageEvent.delta` of type `text_delta`. On `message_end` with `stopReason: "stop"`, **replace** the live text with the final message. Discard the live text on `error` or `aborted`. Already displayed text cannot be recalled. An ordinary provider failure before any text falls back to the validated answer. Once output starts, there is no retry or second answer.
- A tool receipt with `details.delivery: "pending"` predates the public request. Its text is the validated fallback. The session entry `pi-orchestrator.delivery` records the outcome, reported usage, time to first text and native delta count where available. Status, audit and stats join it to the same run on the current branch. Use `/orchestrator status` or `/orchestrator audit` to check delivery time, time to first text and the number of deltas.
- New `details.metrics` include `timing`, `plannerReads`, `executor` and optional `plannerContinued`. The delivery entry's `timing` replaces the tool measurement. `firstReplyMs` starts at the initial request. `metric.firstTextMs` starts at public delivery and ends at the first forwarded native delta. `approvedText: true` indicates an exact reviewed reply. During `fallback`, `textDeltas` counts only forwarded native chunks.
- `contexts.planner` and `contexts.executor` report `tokens`, `window`, optional `estimated`, latest `request` and a `reduction` reason. For delegated work, `contexts.executor.workerId` identifies the worker that produced the sample. `sessionTokens` is cumulative for the branch. `historyChange` explains a rebuild. `summarizing` and `recovery` indicate summary work or a bounded continuation. The final `callMetrics` includes any summary attempt.
- `inputWaitingStartedAt` marks a wait for clarification. RPC sends an `extension_ui_request` with method `select` for each question. Echo a string from `options` in `{"type":"extension_ui_response","id":"<request id>","value":"<option text>"}`. For custom input, reply to the subsequent `input` request using its new ID and the text as `value`. To cancel, replace the `value` field with `"cancelled":true`.
- `executionMode` records the effective setting. In `ask`, `approvalStartedAt` marks the wait. RPC clients receive an `extension_ui_request` with method `confirm`. Reply with `{"type":"extension_ui_response","id":"<request id>","confirmed":true}` to proceed. A negative response or dismissal keeps the plan. With no deadline, the wait lasts until a reply or interruption. Use `plan` if your client cannot handle dialogs.
- `planned` means a plan was delivered without execution. `approval` records the decision and wait where applicable. `accepted` means the engineering result passed the applicable checks. Inspect the route to distinguish independent review.
- Optional `route` values are `direct`, `delegated`, `reviewed` and `independent`. `workers` contains `total`, `active`, `peak`, `finished` and `failed` for on-demand workers. `operations`, `callMetrics` and live events can include `workerId`. Plain answers and older sessions may omit these fields.
- A final `partial` receipt can include a short `failureReason`. For bound commands, `commandChecks` contains the criterion, shell, masked preview, latest matching evidence ID if present and a state of `passed`, `failed`, `missing`, `stale`, `interrupted` or `unverified`. A plan-only receipt lists checks without executing them. These fields are diagnostic and may be absent from older sessions.
- `operations[].workspaceEffect` records a successful explicit write (`write`), a detected workspace difference (`changed`) or uncertain impact (`unknown`). A missing field cannot rule out external effects.
- `operations` contains the last 32 operations. `operationOffset` counts earlier entries and defaults to zero. `nodeOperationCounts` covers all stages. Shell operations include `exitCode` when the host reports one.
- Each stage transition carries the full `timeline` and `criteria`. During the stage, `handoffReduced: true` means the messages and criteria share a 4,096 UTF-16 code unit preview budget. Keep the last full version if you need the original text.
- The final tool result and interactive TUI retain the complete ordered records. These previews do not change what the models receive.
- `currentBudget.contextReduced: true` indicates that history, tool results or handoff text were shortened for the current model request. The final `contextReduced: true` flags a task where this happened at least once. Look for “Context trimmed” in `/orchestrator status` or the expanded view.

### Configuration (`orchestrator.json`)

Pi Orchestrator saves the model pair and settings atomically with file mode `0600` in Pi’s agent directory. The default path is `~/.pi/agent/orchestrator.json`.

```json
{
  "version": 1,
  "executionMode": "auto",
  "streamFinal": true,
  "planner": {
    "provider": "anthropic",
    "id": "claude-opus-4-6",
    "thinkingLevel": "high"
  },
  "executor": {
    "provider": "deepseek",
    "id": "deepseek-flash",
    "thinkingLevel": "low"
  },
  "maxRepairRounds": 3,
  "deadlineSeconds": 0,
  "locale": "auto"
}
```

| Field | Range / Type | Default | Description |
| --- | --- | --- | --- |
| `planner` / `executor` | `{ provider, id, thinkingLevel }` | — | Physical model references and reasoning levels (reuses Pi credentials) |
| `executionMode` | `"auto"` \| `"ask"` \| `"plan"` \| `"reviewed"` | `"auto"` | Adaptive, approve before execution, plan only, or delegate and review |
| `streamFinal` | Boolean | `true` | Stream final answers with one extra Planner call in supported modes. Existing profiles default to on. |
| `maxRepairRounds` | Integer `0–5` | `3` | Maximum rework rounds after `verdict: "revise"` |
| `deadlineSeconds` | Integer `0` or `1–3600` | `0` | Total task timeout in seconds. `0` means no time limit, so long exploratory tasks keep running until they finish, are cancelled, or are steered |
| `locale` | `"en" \| "zh" \| "auto"` | `"auto"` | UI display language (`"auto"` detects OS locale; `PI_ORCHESTRATOR_LANG=zh\|en` overrides for a single process) |

The extension reads and writes schema version `1`, preserves files with an unsupported version, and ignores legacy `maxModelCalls` and `maxWorkers` fields. Saving v1 settings removes both fields.

#### Review repairs and provider retries

| Trigger | Default behavior on `main` | Setting |
| --- | --- | --- |
| The Reviewer returns `revise` | The Executor addresses the unmet criteria and submits the work for review again. Up to 3 repairs give at most 4 reviews including the initial review. | `maxRepairRounds` in `orchestrator.json` |
| A planning, execution or review request hits a transient error, such as HTTP 429 | The orchestrator retries that call up to 2 times, for at most 3 attempts. | `retry.provider.maxRetries` in Pi’s `settings.json`. Set `retry.enabled` to `false` to disable these retries. |

The workflow displays the wait before a provider retry. If the server’s `Retry-After` exceeds the configured `retry.provider.maxRetryDelayMs` ceiling, the call ends with an error.

On a provider error, check the stage and model named in the reply. For authentication failures, check the provider key or use `/login`. If a continuation also reaches the limit, try a focused change or a model with more output room. Cancellation stops waiting for stalled model streams and reads, including trusted tools marked read-only. Inspect interrupted writes before retrying.

**Credentials and session history.** The extension masks common credential fields in diagnostics and previews. Tools receive the original arguments. Pi can log raw nested tool arguments even on cancellation. After steering or a timeout, the next Planner can retrieve the interrupted command or target. Use environment variables or a credential manager to keep secrets out of commands and URLs. Review session files, logs and RPC output before sharing.

---

## Architecture

```mermaid
flowchart TD
    U[User request] --> M[Planner]
    M -->|Question or analysis| Q[Check references]
    M -->|auto| T[Direct Pi tools]
    M -->|auto delegation| W[Read, draft or exclusive live work]
    W -->|Results and evidence| M
    T --> M
    M -->|Submit work result| V[Check evidence, commands and files]
    M -->|Formal plan| P{Mode and approval}
    P -->|Plan only or no approval| H[Deliver plan]
    P -->|Authorized| E[Executor]
    E --> R[Regular or independent review]
    R -->|Bounded repair| E
    M -->|auto review only| I[Fresh read-only review]
    I --> V
    R --> V
    V -->|Gap| B[Correct or report blocker]
    Q --> D[Tool-free public delivery]
    V -->|Pass| D
```

`orchestrate_run` reports live progress and authorizes one final reply from the local provider after validation. Pi's own `reason === "direct"` summary requests use the Executor in `auto` and the Planner in other modes. They do not create an orchestration task.

Explicit writes, detected changes and unknown effects advance the revision. Independently changed files can be rechecked against their current versions. Shell commands and custom tools without a read-only hint use workspace fingerprints. Git changes are scanned in pages. After an incomplete scan, older records cannot establish the current workspace state. Ignored files, external systems and changes reverted between snapshots can escape detection.

### Module Map

| Module | Responsibility |
| --- | --- |
| [`src/extension.ts`](src/extension.ts) | Registers virtual model `orchestrator`, local provider, CLI flags, steering/shutdown hooks, status bar, and `orchestrate_run` tool |
| [`src/commands.ts`](src/commands.ts) | Slash commands, status, autocomplete and role selection |
| [`src/settings.ts`](src/settings.ts) | Defaults, bounds and parsing for editable settings |
| [`src/config-view.ts`](src/config-view.ts) | Terminal settings, temporary overrides and number validation |
| [`src/inspect-view.ts`](src/inspect-view.ts) | Status, audit, statistics, model pairs and help tabs with task history navigation |
| [`src/ask-user.ts`](src/ask-user.ts) | Terminal single and multiple selection, custom answers and RPC prompts |
| [`src/plan-approval.ts`](src/plan-approval.ts) | Plan preview, scrollable terminal dialog, RPC approval and cancellation |
| [`src/session-recovery.ts`](src/session-recovery.ts) | Branch-local task selection, cancellation markers and recovery after compaction |
| [`src/task-audit.ts`](src/task-audit.ts) | Local task inspection and required command outcomes |
| [`src/task-status.ts`](src/task-status.ts) | Live activity and completed task status, including delivery timing |
| [`src/session-stats.ts`](src/session-stats.ts) | Deduplicated outcomes, repair effectiveness, time and usage for the current branch |
| [`src/diagnostics.ts`](src/diagnostics.ts) | Bounded provider diagnostics, masking of common credential fields and recovery hints |
| [`src/deadline.ts`](src/deadline.ts) | Task deadlines and cancellation while waiting for a provider or read-only tools |
| [`src/provider.ts`](src/provider.ts) | Local stream adapter and pairing of each orchestration call with its result |
| [`src/transport.ts`](src/transport.ts) | Host request settings and per-role provider sessions |
| [`src/task-input.ts`](src/task-input.ts) | Public conversation snapshot and exact targets or commands from interrupted operations |
| [`src/steering.ts`](src/steering.ts) | Planner-only reminders and read-only recovery of interrupted commands, paths and URLs |
| [`src/planner-thread.ts`](src/planner-thread.ts) | Planner conversation reuse and file version checks across turns |
| [`src/run.ts`](src/run.ts) | Task lifecycle, handoffs, repair rounds, planner continuity, and terminal results |
| [`src/delegation.ts`](src/delegation.ts) | Scheduling, joining, cancellation and publication of on-demand work |
| [`src/worker-workspace.ts`](src/worker-workspace.ts) | Private file drafts, paths and conflict detection |
| [`src/requirements.ts`](src/requirements.ts) | Literal user requirements and typed acceptance criteria |
| [`src/work-proof.ts`](src/work-proof.ts) | Verification of files, commands and citations, plus mechanical receipts |
| [`src/change-tracker.ts`](src/change-tracker.ts) | Per-task file snapshots, line counts and diff previews |
| [`src/task-progress.ts`](src/task-progress.ts) | Stage progress, heartbeat, snapshots and the final tool receipt |
| [`src/worker-progress.ts`](src/worker-progress.ts) | Per-worker phases, tools, draft metadata and context samples for the open batch |
| [`src/task-metrics.ts`](src/task-metrics.ts) | Time and counters across the tool and the public request, with validation |
| [`src/metric-report.ts`](src/metric-report.ts) | Branch and model-pair percentiles, recovery and continuity |
| [`src/stage-config.ts`](src/stage-config.ts) | Role model, tool permissions, instructions, and planner completion rules for each stage |
| [`src/stage-runner.ts`](src/stage-runner.ts) | Model and tool calls within one stage, private transcript, and completion validation |
| [`src/stage-tools.ts`](src/stage-tools.ts) | Batch validation, parallel and sequential scheduling, recovery queries |
| [`src/tool-dispatch.ts`](src/tool-dispatch.ts) | Pi tool calls, progress and concurrent reads in request order |
| [`src/stage-loop-guard.ts`](src/stage-loop-guard.ts) | Idle reads, repeated corrections and failures, truncation and overflow recovery |
| [`src/model-call.ts`](src/model-call.ts) | Pi registry requests and summaries, retry waits and per-attempt usage and timing |
| [`src/delivery.ts`](src/delivery.ts) | Tool-free Planner request, file checks and incremental matching of the approved reply |
| [`src/host-replies.ts`](src/host-replies.ts) | Pi handoff queue, cancellation, status and version-specific billing |
| [`src/live-stream.ts`](src/live-stream.ts) | Public answer previews, activity counts and throttled tool output |
| [`src/workflow-state.ts`](src/workflow-state.ts) | Workflow state, stage display and call diagnostics |
| [`src/usage.ts`](src/usage.ts) | Usage, cost and input cache-hit accounting |
| [`src/receipt.ts`](src/receipt.ts) | Validation of stored receipts, bound commands and optional fields |
| [`src/criteria.ts`](src/criteria.ts) | Lightweight criterion matching (`findCriterionCheck`), keyword extraction, and pass/evidence display resolution |
| [`src/host-tools.ts`](src/host-tools.ts) | Built-in and annotated read-only tools, tool targets, and display labels |
| [`src/evidence.ts`](src/evidence.ts) | Recorded results, side effect checks and workspace revisions |
| [`src/concurrency.ts`](src/concurrency.ts) | Concurrency limits for workspace fingerprinting and file version checks |
| [`src/evidence-checks.ts`](src/evidence-checks.ts) | Evidence citations for direct answers and reviews, including receipts for required commands |
| [`src/retry.ts`](src/retry.ts) | Transient stream/exception classification and bounded backoff retry helper (`callModelWithRetry`) |
| [`src/workspace.ts`](src/workspace.ts) | Abortable Git change scans, bounded directory fallback and targeted file snapshots |
| [`src/pi-budget.ts`](src/pi-budget.ts) | Resolve public budget helpers from the matching host SDK and use Pi’s built-in estimates in standalone installations |
| [`src/context-budget.ts`](src/context-budget.ts) | Model window, output headroom and compaction thresholds |
| [`src/context.ts`](src/context.ts) | Named role request, paired history and visible evidence |
| [`src/contracts.ts`](src/contracts.ts) | TypeBox contracts for delegation, steps, clarification, drafts, completion and review |
| [`src/profile.ts`](src/profile.ts) | Pure candidate model resolution (zero locale side effects), role swapping/validation, config version guards, atomic `orchestrator.json` persistence, and settings updates |
| [`src/picker.ts`](src/picker.ts) | TUI model selection, filtering, keyboard and mouse input |
| [`src/picker-view.ts`](src/picker-view.ts) | Wide and compact layouts, visible ranges, model capabilities and prices |
| [`src/tui-chrome.ts`](src/tui-chrome.ts) | Shared terminal cards, scrollbars, highlighting and elapsed time |
| [`src/steps-view.ts`](src/steps-view.ts) | Live checklists and receipt summaries |
| [`src/diff-view.ts`](src/diff-view.ts) | Changed-files bar and read-only diff reviewer |
| [`src/terminal-text.ts`](src/terminal-text.ts) | Terminal-safe labels and width-aware shortening of model IDs and filenames |
| [`src/workflow.ts`](src/workflow.ts) | Pi working indicator, previews, expanded timeline, checks and per-role usage breakdown |
| [`src/compact-view.ts`](src/compact-view.ts) | Folded rows, terminal width and key hints |
| [`src/task-presentation.ts`](src/task-presentation.ts) | Select files, checks and workers from recorded events and rank log lines for display |
| [`src/i18n.ts`](src/i18n.ts) | Automatic system locale detection and bilingual Chinese/English UI message catalogs |
| [`src/format.ts`](src/format.ts) | Shared formatting and clipping helpers for tokens, USD costs, durations, short model IDs, and bounded text |

---

## Testing &amp; Documentation

Run the suite from the repository root. Integration tests use real `pi` CLI processes, isolated directories and offline fixture providers. Install `expect` to include the terminal tests.

```sh
npm install
npm run typecheck
npm test
npm run benchmark
```

The offline benchmark measures small and large context windows, live progress serialization, delivery of up to 10,000 assistant deltas, workspace hashing, expanded terminal redraws and long conversations. See the [measurement method and sample results](docs/orchestrator/verification.md). No API keys are needed.

The [adaptive specification](docs/orchestrator/adaptive-spec.md) is covered by `test/direct-work.test.mjs`, `test/delegation.test.mjs` and `test/pi-adaptive.test.mjs`. Real Pi with scripted responses checks files, commands, streaming and request counts. Provider quality, cost and latency require separate online measurements.

The [optimization specification](docs/orchestrator/spec.md) defines release criteria for delivery, workspace checks, context and costs. Run `node --test test/architecture.test.mjs` to check static dependency cycles, orchestration complexity and the role request interface. `npm run benchmark` also compares grouped reads and checks that prior conversations do not increase the input for exact delivery.

The suite includes these scenarios.

- `test/dynamic-ui.test.mjs` covers steps, file statistics, diff review, prompts and RPC fallback. `test/panels.test.mjs` covers settings, the inspector and audit navigation. `test/tui.test.mjs` covers folded results, worker progress and narrow displays.
- `test/pi-fixture.mjs` shares the offline host and RPC assertions. `orchestrator.test.mjs`, `pi-session.test.mjs`, `pi-approval.test.mjs` and `pi-delivery.test.mjs` cover CLI scenarios, sessions, approval and public replies.
- `test/installed.test.mjs` starts Pi from a managed Git checkout outside the development tree. It checks registration, streaming and token estimates with and without a separate SDK installation.
- `test/delivery.test.mjs` blocks further generation until the client observes the first delta. Integration tests cover terminal, JSON, RPC and plain print, including interruption, usage and session recovery.
- `test/runtime.test.mjs` checks SDK payloads before HTTP, preservation of recent evidence in 8K windows, recovery without action replay, incremental previews, live tool output, ten consecutive engineering turns, Pi summaries and branch restoration. Separate benchmark runs simulate 100,000 tool updates and 100,000 fragments of a file write.
- Long-run regressions: repeated failures versus productive exploration, steering after a file is written, bounded transcript retention and re-reading evicted evidence, and exact required-command verification
- Unit tests (`test/unit.test.mjs`): stage-state transitions, criterion matching &amp; revision checks, `EvidenceLedger` mutation/throw/null-fingerprint soundness, concurrent reads with ordered results, large repeated-read folding, abortable Git-root &amp; non-Git fingerprinting, transient retry logic, format helpers, and input cache-hit calculations
- Direct answers (`direct`, `direct-image`), read-only codebase analysis (`architecture`, `project-analysis`), clarification &amp; read/grep loop termination (`missing-file-clarify`, `read-loop`, `grep-loop`)
- Full Plan → Execute → Review cycles (`success`, `en-success`), repair rework (`repair`), shell-based mutations (`shell-mutation`), large evidence/review outputs (`many-evidence-review`, `long-review`), historical image turns (`historical-image`), host tool blocking (`denied`, `en-denied`), and `--print`
- Transient `429` retry recovery (`transient-retry`), planning errors (`plan-error`), non-consecutive format corrections (`non-consecutive-corrections`), per-role context window budgeting (`windows`, `oversize`), legacy `maxModelCalls` migration (`legacy-call-limit`), profile purity &amp; prefix-stable `StageContextState`, and expanded/collapsed cache-hit UI rendering
- Interactive PTY TUI picker navigation, fuzzy filtering, `Esc` filter clear, zero-match `Enter` guard, `Ctrl+X` swap, `Ctrl+L` live language toggle, and live workflow rendering (`interactive.exp`, `interactive-picker.exp`, `interactive-picker-empty.exp`, `interactive-en.exp`)
- Compact and wide picker layouts, bracketed paste, mouse and keyboard input, and restored sessions with a different model pairing (`test/picker.test.mjs`, `interactive-compact.exp` and `interactive-history.exp`)
- RPC role selection, `/orchestrator swap`, `/orchestrator config`, live `/orchestrator status`, branch `/orchestrator stats`, mid-run `steer` interruption, and live extension reload upgrade
- Execution modes, narrow terminal approval, changes during approval, deadline and steering, cross-turn isolation and compaction routing (`test/approval.test.mjs`, `test/interactive-approval.exp`, `test/orchestrator.test.mjs`)
- Reopened sessions after timeout and cancellation, local task lookup, latest command checks and repair outcomes (`test/recovery.test.mjs`, `test/audit.test.mjs`, `test/interactive-history.exp` and `test/orchestrator.test.mjs`)

For deeper architectural specifications and verification logs, see:
- [Design Document (`docs/orchestrator/design.md`)](docs/orchestrator/design.md)
- [Verification &amp; Benchmarks (`docs/orchestrator/verification.md`)](docs/orchestrator/verification.md)

---

## License

[MIT](LICENSE)
