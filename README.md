<div align="center">

<img src="docs/assets/hero-banner.png" alt="Pi Orchestrator — Plan & Review with One Model · Execute with Another" width="100%" />

# Pi Orchestrator

**Dual-model orchestration for [Pi Coding Agent](https://docs.pi.dev) — plan &amp; verify with a reasoning model, execute with a fast coding model, deliver one clean reply.**

[![Pi Coding Agent](https://img.shields.io/badge/Pi_Coding_Agent-1.6.1%2B-6366F1?style=flat-square)](https://docs.pi.dev)
[![Node.js](https://img.shields.io/badge/Node.js-22.19%2B-339933?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-10B981?style=flat-square)](LICENSE)

**English** · [简体中文](README.zh-CN.md)

[Quick start](#quick-start) · [Commands](#slash-commands) · [Benchmarks](docs/orchestrator/verification.md)

</div>

---

## Overview

Choose `orchestrator` in Pi’s `/model` menu to investigate, edit and verify code in one conversation. Use a different model for each role or assign one model to both.

- The **Planner** can answer questions and inspect code directly. For changes or independent verification, it defines steps and acceptance criteria (`C1`, `C2` and so on).
- The **Executor** edits files, runs commands and tests, and reports what happened.
- During **review**, the Planner checks tool results (`E1`, `E2` and so on) against the current workspace revision. It can approve delivery, request repairs or explain a blocker.

Pi shows progress in a workflow card and returns one public reply in the conversation.

**What can the models see?** Each model involved in a task can receive your request, project instructions, relevant history, attachments and tool results, including source code. A read-only question can stay with the Planner. When work is delegated, the Executor also receives the plan and acceptance criteria. Choose providers appropriate for the project data in both roles.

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
2. Select the Planner and Reviewer (`Orchestrator Model`). Press `→` to select the Executor (`Executor Model`), then `Enter` to save and enable the pair. Use `/model orchestrator` to switch back later.
3. Run `/orchestrator status` to check the active models, execution mode, shared window and temporary overrides. This step makes no model calls. To review plans before delegation, enter `/orchestrator config mode ask`.
4. Try a read-only question such as “Where does this project start?” For a change, ask “Fix the empty-list case in `paginate.ts`, add a regression test and run it.” Press `Ctrl+O` to inspect the tool results and review.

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

### Choose when to start the Executor

| Save a preference in Pi | What happens after planning |
| --- | --- |
| `/orchestrator config mode auto` | Start the Executor immediately. This is the default, including for existing profiles. |
| `/orchestrator config mode ask` | Show the executor model, repair limit, steps, acceptance criteria and any required commands. Wait for approval. |
| `/orchestrator config mode plan` | Return the proposed plan in the conversation and stop before execution. |

Direct answers and clarifying questions skip the dialog in all three modes. Planning can still use Pi's read tools and custom tools marked `readOnlyHint: true`. Choose trusted tools. Both roles must be configured.

In the terminal, scroll with ↑/↓, Page Up/Down or the mouse wheel. **Enter keeps the plan by default.** Press → then Enter to run it. Esc keeps the plan. Approval covers the whole task, including repair rounds. The Executor can use other enabled tools and commands beyond the required checks. Pi's tool restrictions still apply.

When you approve, the extension rechecks files the Planner read. Changed files, listings, searches and unverifiable results need fresh evidence. The task timeout includes time spent reading the plan. If you keep a plan, you can refine the request and send it again. A new request gets a new decision.

Use `/orchestrator stats` to see approval decisions and total waiting time on the current conversation branch. Approval and review outcomes are counted separately. An approved task can still fail review.

### Questions and acceptance

- For a read-only question, the Planner can use `answer_directly` with zero Executor calls. For edits, commands or independent verification, it submits a plan with `submit_plan`. Once execution finishes, the Planner records a decision with `finish_review`.
- **Follow-up questions about code.** After the Planner reads `paginate.ts`, ask “What happens if the list is empty?” in the same session. The Planner checks the file version and can reuse the earlier read if the file is unchanged and the full result is still in context. A changed file needs a fresh read. Questions about current directory contents or search matches need a fresh listing or search. [File version benchmark](docs/orchestrator/verification.md#规划者的文件版本检查)
- **Evidence and revisions.** Each tool result gets an evidence ID (`E1..En`) and workspace revision (`rev`). The revision advances after observed changes, successful writes, or unknown side effects. Acceptance requires one check per criterion (`C1..Cn`) with current successful evidence for each work criterion. After a change, the reviewer must cite at least one successful check that left the final revision unchanged.
- **Required commands.** For each binding the reviewer must cite the latest run of that exact command in the specified shell. It must have a host-confirmed exit code of zero on the final revision. A newer failure or an unconfirmed rerun invalidates an earlier pass. Quoted UI labels such as `Save changes` do not create command requirements.

### Long tasks and interruptions

- **Project memory.** Planning, review and follow-up requests share a Planner transcript on the active Pi branch. It retains the original request, accepted plan, work report, changes, verdict and public answer while they fit. A still-visible, complete file read can be cited again after a version check. A restart, tree change, model change or host compaction rebuilds from visible history and matching accepted receipts. Refresh evidence after a rebuild.
- **Separate roles.** The Executor gets public history and the current assignment, with its own tools and model-specific `sessionId`. Planning and review share the Planner's ID but have different completion tools. Pi's outer context indicator uses the smaller window. Each role uses its own model's physical window.
- **When context fills.** Pi settings, including model overrides, control compaction. The extension uses the SDK's normalized token estimates and output clamp. It keeps tool calls paired with results and preserves the current request. When Pi's threshold evicts earlier decisions, the Planner may make one additional, metered summary request. Ending a turn alone does not trigger compaction.
- **Truncated responses.** A `length` response cannot run tools or finish a stage. The role gets one continuation per stage to split large operations and reuse recorded results. A confirmed overflow allows up to two repacks at the same window size. The recovery guard rejects identical previously dispatched writes and shell commands, including uncertain outcomes. Check any side effects if recovery stops.
- **Concurrent reads.** Both roles are prompted to group independent reads in one response. The extension submits consecutive read-only calls to Pi together without adding a concurrency cap. Evidence stays in call order. Tools marked `sequential`, shell commands and writes run in sequence. Calls in separate responses still require separate model round trips.
- **Repeated reads.** The model gets a warning if it rereads unchanged content already in context or immediately repeats the same abbreviated result. It can request a narrower range, follow a new lead, or reread an evicted result after other work. Two consecutive idle repeats prompt it to conclude the stage. Productive exploration has no total call limit. Reads and visible recovery pages count together. Repeated identical failures also trigger a warning and can end the stage, even if the model alternates between failed calls.
- **Interrupted work.** After a timeout or steering, a dispatched operation may have taken effect. The next Planner can inspect its exact target or retrieve a long path, URL or command in read-only slices. Looking up this data never runs the command or visits the URL.
- **Manual cancellation.** Pi can discard the final tool result. `/orchestrator status` and `/orchestrator audit` show the cancelled stage and up to six recent labels for tools that could have changed state. Check the workspace before retrying. A missing receipt is marked as unknown, even if the preceding task succeeded.
- **Session recovery.** Pi records a checkpoint before work starts. On retry, the extension reuses the matching result from that task. If the result is missing or the command summary contradicts the saved operations, check the workspace before starting a new task.
- **Tool access.** The Executor can use Pi’s enabled work tools. Planning and review can use `read`, `grep`, `find`, `ls` and enabled custom or MCP tools marked `readOnlyHint: true`.

---

## Interactive TUI

The footer shows the active pairing and thinking levels. The UI defaults to English. Run `/orchestrator config lang auto` to follow the system locale or set `PI_ORCHESTRATOR_LANG` for a temporary override. Input cache hit rate is calculated as `cacheRead / (input + cacheRead + cacheWrite)`.

### Model picker

Run `/orchestrator` to configure both roles. Below 62 columns, the picker shows two clickable role rows above one active list. Each role keeps its own filter and remembers your thinking-level choices while the picker is open. The price strip shows input and output prices per million tokens when space allows.

<div align="center">
<img src="docs/assets/tui-picker.svg" alt="Pi Orchestrator Dual-Column Role Picker" width="92%" />
</div>

| Shortcut / Action | Behavior |
| --- | --- |
| `←` / `→` | Switch focus between **Orchestrator Model** (left) and **Executor Model** (right) |
| Type or paste | Search model IDs and names. An exact `provider/model` wins. `Backspace` deletes one character and `Ctrl+U` clears the filter |
| `↑` / `↓` / `PageUp` / `PageDown` / `Home` / `End` | Move through matches, jump to either end, click or scroll |
| `Tab` / `Shift+Tab` | Cycle supported thinking levels forward or backward. A level fixed by Pi’s model scope stays fixed |
| `Ctrl+X` | Swap the models, thinking levels and filters |
| `Ctrl+L` | Live-toggle UI language between English and Chinese (`en` ↔ `zh`) |
| `Enter` | Save both roles to `orchestrator.json` and activate `orchestrator` (blocked while either column has an active zero-match filter) |
| `Esc` | Clear the active filter, or cancel without saving if it is already empty |

### Live Workflow &amp; Expanded Audit View

The live card distinguishes preparation, execution and completion. While the model builds a tool call, you can see plan and review counts, or a filename and write size when available. These are provisional. A checkmark appears only after the tool returns. The card keeps the latest two or three operations visible as work moves into review. Parallel reads show up to three outstanding targets and the completed count.

When Bash, a test runner or a custom or MCP tool sends Pi progress, the card shows the cleaned log tail. The last three lines remain visible during the next model request, up to 512 characters. Silent tools still show elapsed time. File reads, searches and edits never echo source text in the preview. The active row stays below long checklists in the expanded view.

**The final answer streams by default** in the terminal, JSON and RPC modes. After validation, the Planner makes one extra request without tools. Pi displays the result in a single assistant message. This adds usage and can increase time to first text. Planning, reasoning and review drafts stay private.

- **Accepted work** uses the complete, trimmed `finish_review.message`. The extension checks each native delta before showing it. If the model ends normally but changes the answer, Pi receives only the remaining approved text. This prevents changes to file names, counts or caveats during delivery. It cannot detect a mistake the reviewer already made.
- **Direct answers and read-only analysis** may expand on the validated answer using the public conversation. Providers that only return a full message display it once. A transport error after text starts, steering, timeout, cancellation or a stale file reference interrupts the reply.

Use `/orchestrator config stream off` or pass `--orchestrator-stream off` for one process to deliver the tool receipt verbatim and skip the extra request. Direct answers can then show a labeled preview in the card. Plain `pi -p`, plans and incomplete tasks also skip the extra call. For a script, use `pi --mode json --model orchestrator -p "Explain this project"` to read the stream.

Press `Ctrl+O` for the full timeline, repairs, files written, tool durations, checks and separate context readings. Each role shows its latest input/output and input cache hit rate when available. A pending request shows an estimate. The branch total counts orchestration usage across valid receipts, including this task. Stage time counts overlapping reads once.

<div align="center">
<img src="docs/assets/tui-workflow.svg" alt="Pi Orchestrator Workflow View" width="92%" />
</div>

---

## Commands and Configuration

### Slash Commands

| Command | Description |
| --- | --- |
| `/orchestrator` | Open the responsive model picker (TUI) or step-by-step selector (RPC) |
| `/orchestrator help` | Show the available commands, model order and settings |
| `/orchestrator <planner> <executor>` | Directly bind two `provider/model` IDs (e.g. `/orchestrator deepseek/deepseek-v4-pro deepseek/deepseek-flash`) |
| `/orchestrator status` | Check the effective pairing, CLI overrides, limits and current activity. When idle, inspect the last recorded task’s timings, tool failures, retries and per-role usage |
| `/orchestrator audit [n]` | Inspect a task on this branch. Use `audit` for the latest or `audit 2` for the preceding task. See the outcome, criteria, required commands, key operations and any blocker |
| `/orchestrator stats` | Compare first-pass accepts, results after repairs and unresolved checks. See time, retries, tools, costs and input cache hits |
| `/orchestrator stats pairs` | Compare delegated results, time, usage and cost for each recorded Planner → Executor pair |
| `/orchestrator swap` | Swap the saved Planner and Executor models. Temporary CLI overrides stay in effect for this process and stay out of the saved pairing |
| `/orchestrator config` | Choose execution mode, language, repair limit or deadline interactively |
| `/orchestrator config mode <auto\|ask\|plan>` | Save the execution mode for future tasks. Can be combined with other inline settings |
| `/orchestrator config stream <on\|off>` | Enable or disable the extra Planner request for final text. Check the effective setting with `/orchestrator status` |
| `/orchestrator config repair <n> timeout <s> lang <l>` | Update repair rounds, timeout (`0` disables the limit), and/or UI language inline |

Tab completes partial arguments. A fully typed command submits on Enter. `help`, `status`, `audit` and `stats` run locally without model calls.

**When a task stops**, use `/orchestrator audit` before retrying. It shows the original model pairing, execution mode and approval decision, and marks roles with no calls. Up to six operations are shown, prioritizing uncertain effects, writes, workspace changes and failures. A failed command can still change files. Use `Ctrl+O` on the original task for its complete operation list. While a task is running, `audit 2` inspects the preceding task.

For example, if `npm test` passed as `E1` and a rerun failed as `E2`, the audit points to `E2`. A successful retry on the final revision supplies new evidence, such as `E3`. The reviewer must cite `E3` for that criterion.

**Reading the statistics.** `stats` counts each user turn with a valid receipt once, including `steered` turns. It skips running tasks, malformed receipts and host errors. The delegated breakdown includes accepted tasks and tasks that stopped during execution or review. “Accepted after repair 2/3” means two of the three tasks that entered repair eventually passed. Average time excludes confirmation waits. Required commands count once per criterion binding using the final observed result. Missing prices are labeled unknown or partial. A provider-reported zero displays as `$0`.

**Latency and reliability.** `stats` reports P50, P95 and sample sizes for first activity, time to first public text, longest silence and elapsed time. Direct answers and delegated tasks have separate distributions. Timing starts when the extension receives the request and excludes approval waits. Timers, heartbeats and repeated reasoning counts never reset silence. Disabling streaming omits the first text sample. Older receipts with missing metrics add no samples. The report also shows Planner continuity and rebuild reasons, read grouping, Executor truncation, overflow and recovery counts.

**Comparing model pairs.** `stats pairs` groups delegated tasks by the original provider and model for each role. Tokens per accepted task include unsuccessful attempts and delivery calls. Spending $0.90 on three tasks with two accepted gives $0.45 per accepted task. Missing prices omit the cost average. Groups with no acceptances have neither average. Compare similar tasks and permissions. Thinking levels and execution modes share a group. When the recorded Executor window varies, truncation counts are broken down by actual window size. Missing window data stays outside that breakdown.

### Headless / CLI Usage

Use `--orchestrator-mode` for a process-only override. For example, preview a change without starting the Executor.

```sh
pi --model orchestrator --orchestrator-mode plan -p "Fix empty pages in paginate.ts and run the tests"
```

Print and JSON modes cannot request approval. In `ask` mode they return the plan without starting the Executor. A successful CLI exit can therefore mean a plan was delivered. Check the receipt's `status` before treating work as accepted. In JSON mode, also check the final assistant `stopReason`. Pi can report a configuration error in the event stream even with exit code 0.

Once a profile is saved, run Pi non-interactively with `--model orchestrator`:

```sh
pi --model orchestrator -p "Inspect the project examples and summarize the results"
```

Override the saved pair for a single run via CLI flags:

```sh
pi --model orchestrator \
  --orchestrator-planner anthropic/claude-opus-4-6 \
  --orchestrator-executor deepseek/deepseek-flash \
  -p "Fix the bug in src/parser.ts and verify with npm test"
```

> If you pass a strict `--tools` whitelist, include `orchestrate_run` alongside the host tools your task needs (e.g., `--tools orchestrate_run,read,edit,write,bash`).

**JSON and RPC clients.** Each `tool_execution_update.partialResult.details` is a snapshot.
Filter for `toolName === "orchestrate_run"`. Replace the previous snapshot on each event. Only the final assistant message belongs in the chat transcript.

- `modelState` reports phase, start time and optional current block size, tool name and `toolIndex`. Interleaved calls keep separate counts. The optional `modelState.draft` holds counts such as `contentChars` or a filename. Check counts are provisional until validation. `batchProgress.pending` lists up to three outstanding reads.
- `toolProgress.output` is the live log. `recentOutput` pairs the last operation ID with a short sanitized tail. Both are transient. With streaming off, `answerPreview` and `streamingPreview` are card updates only.
- After the tool returns, the terminal working message and RPC `setStatus` distinguish file verification, waiting, reply preparation and writing. Only the native assistant text events carry the streamed answer.
- For the reply, append each `message_update.assistantMessageEvent.delta` of type `text_delta`. On `message_end` with `stopReason: "stop"`, **replace** the live text with the final message. Discard the live text on `error` or `aborted`. Already displayed text cannot be recalled. An ordinary provider failure before any text falls back to the validated answer. Once output starts, there is no retry or second answer.
- A tool receipt with `details.delivery: "pending"` predates the public request. Its text is the validated fallback. The session entry `pi-orchestrator.delivery` records the outcome, reported usage, time to first text and native delta count where available. Status, audit and stats join it to the same run on the current branch. Use `/orchestrator status` or `/orchestrator audit` to check delivery time, time to first text and the number of deltas.
- New `details.metrics` include `timing`, `plannerReads`, `executor` and optional `plannerContinued`. The delivery entry's `timing` replaces the tool measurement. `firstReplyMs` starts at the initial request. `metric.firstTextMs` starts at public delivery and ends at the first forwarded native delta. `approvedText: true` indicates an exact reviewed reply. During `fallback`, `textDeltas` counts only forwarded native chunks.
- `contexts.planner` and `contexts.executor` report `tokens`, `window`, optional `estimated`, latest `request` and a `reduction` reason. `sessionTokens` is cumulative for the branch. `historyChange` explains a rebuild. `summarizing` and `recovery` indicate summary work or a bounded continuation. The final `callMetrics` includes any summary attempt.

- `executionMode` records the effective setting. In `ask`, `approvalStartedAt` marks the wait. RPC clients receive an `extension_ui_request` with method `confirm`. Reply with `{"type":"extension_ui_response","id":"<request id>","confirmed":true}` to proceed. A negative response or dismissal keeps the plan. With no deadline, the wait lasts until a reply or interruption. Use `plan` if your client cannot handle dialogs.
- The final receipt records `approval.decision` and `approval.waitMs` when applicable. Decisions are `approved`, `declined`, `unavailable` or `interrupted`. The `planned` status means no execution took place. It has a separate count in `/orchestrator stats`. Only `accepted` means delegated work passed review.
- A final `partial` receipt can include a short `failureReason`. For bound commands, `commandChecks` contains the criterion, shell, masked preview, latest matching evidence ID if present and a state of `passed`, `failed`, `missing`, `stale`, `interrupted` or `unverified`. A plan-only receipt lists checks without executing them. These fields are diagnostic and may be absent from older sessions.
- `operations[].workspaceEffect` records a successful explicit write (`write`), a detected workspace difference (`changed`) or uncertain impact (`unknown`). A missing field cannot rule out external effects.
- `operations` contains the last 32 operations. `operationOffset` counts earlier entries and defaults to zero. `nodeOperationCounts` covers all stages. Shell operations include `exitCode` when the host reports one.
- Each stage transition carries the full `timeline` and `criteria`. During the stage, `handoffReduced: true` means the messages and criteria share a 4,096 UTF-16 code unit preview budget. Keep the last full version if you need the original text.
- The final tool result and interactive TUI retain the complete ordered records. These previews do not change what the models receive.
- `currentBudget.contextReduced: true` indicates that history, tool results or handoff text were shortened for the current model request. The final `contextReduced: true` flags a task where this happened at least once. Look for “Context trimmed” in `/orchestrator status` or the expanded view.

### Configuration (`orchestrator.json`)

Role pairings and runtime settings are stored atomically (`0600`) in Pi's agent directory (typically `~/.pi/agent/orchestrator.json`):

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
  "locale": "en"
}
```

| Field | Range / Type | Default | Description |
| --- | --- | --- | --- |
| `planner` / `executor` | `{ provider, id, thinkingLevel }` | — | Physical model references and reasoning levels (reuses Pi credentials) |
| `executionMode` | `"auto"` \| `"ask"` \| `"plan"` | `"auto"` | Automatic execution, approval before delegation or plan only |
| `streamFinal` | Boolean | `true` | Stream final answers with one extra Planner call in supported modes. Existing profiles default to on. |
| `maxRepairRounds` | Integer `0–5` | `3` | Maximum rework rounds after `verdict: "revise"` |
| `deadlineSeconds` | Integer `0` or `1–3600` | `0` | Total task timeout in seconds. `0` means no time limit, so long exploratory tasks keep running until they finish, are cancelled, or are steered |
| `locale` | `"en" \| "zh" \| "auto"` | `"en"` | UI display language (`"auto"` detects OS locale; `PI_ORCHESTRATOR_LANG=zh\|en` overrides for a single process) |

The extension reads and writes schema version `1`, preserves files with an unsupported version, and strips the legacy `maxModelCalls` field from v1 settings.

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

<div align="center">
<img src="docs/assets/architecture.svg" alt="Pi Orchestrator System Architecture" width="96%" />
</div>

### Request &amp; Verification Sequence

```mermaid
sequenceDiagram
    actor U as User
    participant P as Pi Session (orchestrator)
    participant A as Local Adapter (provider.ts)
    participant O as orchestrate_run (run.ts)
    participant PL as Planner / Reviewer
    participant EX as Executor
    participant T as Pi Host Tools

    U->>P: Submit prompt
    P->>A: Route non-direct request
    A->>O: Emit toolCall orchestrate_run({ runId })
    O->>PL: Context budget + read-only tools + prompt

    alt Conversational or read-only inquiry
        opt Inspect source files
            PL->>O: read / grep / find / ls / readOnlyHint
            O->>T: ctx.executeTool()
            T-->>O: Tool result + Evidence ID (E1..En)
            O-->>PL: JSON envelope { evidenceId, isError, output }
        end
        PL-->>O: answer_directly(evidence?, preview?, answer)
    else Workspace action or verification needed
        PL-->>O: submit_plan(kind, steps, criteria C1..Cn)
        break Plan only, declined or approval unavailable
            O-->>A: planned
            A-->>P: Return the plan without starting the Executor
            P-->>U: Plan and next steps
        end
        loop Until accepted, blocked, or maxRepairRounds reached
            O->>EX: Approved steps, C1..Cn & planning evidence
            loop Implement & check
                EX->>O: Tool calls (edit, write, bash, MCP...)
                O->>T: ctx.executeTool() (tracks revision rev)
                T-->>O: Result + E_k
                O-->>EX: JSON envelope
            end
            EX-->>O: submit_work(summary)
            O->>PL: Plan, modified files, rev-valid E_k & evidence
            opt Reviewer verifies final state
                PL->>O: read / grep / readOnlyHint
                O->>T: ctx.executeTool()
                T-->>O: Fresh evidence
            end
            PL-->>O: finish_review(verdict, checks, message)
        end
    end

    O-->>A: Terminal toolResult (answered | planned | accepted | partial | steered)
    alt Streaming enabled and answered or accepted
        A->>PL: Public conversation + verified answer, no tools
        PL-->>A: Native text deltas
        A-->>P: Forward each delta
    else Other results or plain print
        A-->>P: Return the validated result once
    end
    P-->>U: One assistant reply
```

### Core Design Principles

1. **Public delivery.** `orchestrate_run` reports live progress. Its return value authorizes the local provider to stream the final answer in the next assistant turn. The public request has no access to the internal role transcripts or action tools. Pi's own `reason === "direct"` compaction requests use the Executor in `auto` and the Planner in `ask` or `plan`.
2. **Stage boundaries.** TypeBox validates `answer_directly`, `submit_plan`, `submit_work` and `finish_review`. Only the active stage's completion tools are available.
3. **Evidence.** Explicit writes advance the revision. Shell and custom tools use workspace fingerprints. Unknown effects invalidate old evidence. Every cited result must be successful and current. Acceptance after a change also requires a non-mutating verification and all bound commands. Git changes are scanned in pages. Oversized, timed out or incomplete scans return `unknown` and invalidate earlier evidence. Ignored files, external effects and changes reverted between snapshots can escape detection.
4. **Usage.** A changed prefix invalidates affected usage anchors only in replay copies. The original provider usage, costs and cache counts stay in the task ledger. Only complete results in the outgoing request count as intact evidence.

### Module Map

| Module | Responsibility |
| --- | --- |
| [`src/extension.ts`](src/extension.ts) | Registers virtual model `orchestrator`, local provider, CLI flags, steering/shutdown hooks, status bar, and `orchestrate_run` tool |
| [`src/commands.ts`](src/commands.ts) | Slash commands, status, autocomplete and role selection |
| [`src/settings.ts`](src/settings.ts) | Defaults, bounds and parsing for editable settings |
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
| [`src/task-progress.ts`](src/task-progress.ts) | Stage progress, heartbeat, snapshots and the final tool receipt |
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
| [`src/contracts.ts`](src/contracts.ts) | TypeBox schemas for `answer_directly`, `submit_plan`, `submit_work`, and `finish_review` |
| [`src/profile.ts`](src/profile.ts) | Pure candidate model resolution (zero locale side effects), role swapping/validation, config version guards, atomic `orchestrator.json` persistence, and settings updates |
| [`src/picker.ts`](src/picker.ts) | TUI model selection, filtering, keyboard and mouse input |
| [`src/picker-view.ts`](src/picker-view.ts) | Wide and compact layouts, visible ranges, model capabilities and prices |
| [`src/terminal-text.ts`](src/terminal-text.ts) | Terminal-safe labels and width-aware shortening of model IDs and filenames |
| [`src/workflow.ts`](src/workflow.ts) | Responsive TUI renderer (`workflowCallView` &amp; `workflowView`) with O(1) collapsed counts, live model-phase status, nested tool logs, criteria matrix, and usage/cost/cache-hit breakdown |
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

The [optimization specification](docs/orchestrator/spec.md) defines release criteria for delivery, workspace checks, context and costs. Run `node --test test/architecture.test.mjs` to check static dependency cycles, orchestration complexity and the role request interface. `npm run benchmark` also compares grouped reads and checks that prior conversations do not increase the input for exact delivery.

The suite includes these scenarios.

- `test/pi-fixture.mjs` shares the offline host and RPC assertions. `orchestrator.test.mjs`, `pi-session.test.mjs`, `pi-approval.test.mjs` and `pi-delivery.test.mjs` cover CLI scenarios, sessions, approval and public replies.
- `test/installed.test.mjs` starts Pi from a managed Git checkout outside the development tree. It checks registration, streaming and token estimates with and without a separate SDK installation.
- `test/delivery.test.mjs` blocks further generation until the client observes the first delta. Integration tests cover terminal, JSON, RPC and plain print, including interruption, usage and session recovery.
- `test/runtime.test.mjs` checks SDK payloads before HTTP, recovery without action replay, incremental previews, live tool output, ten consecutive engineering turns, Pi summaries and branch restoration. Separate benchmark runs simulate 100,000 tool updates and 100,000 fragments of a file write.
- Long-run regressions: repeated failures versus productive exploration, steering after a file is written, bounded transcript retention and re-reading evicted evidence, and exact required-command verification
- Unit tests (`test/unit.test.mjs`): stage-state transitions, criterion matching &amp; revision checks, `EvidenceLedger` mutation/throw/null-fingerprint soundness, concurrent reads with ordered results, large repeated-read folding, abortable Git-root &amp; non-Git fingerprinting, transient retry logic, format helpers, and input cache-hit calculations
- Direct answers (`direct`, `direct-image`), read-only codebase analysis (`architecture`, `project-analysis`), clarification &amp; read/grep loop termination (`missing-file-clarify`, `read-loop`, `grep-loop`)
- Full Plan → Execute → Review cycles (`success`, `en-success`), repair rework (`repair`), shell-based mutations (`shell-mutation`), large evidence/review outputs (`many-evidence-review`, `long-review`), historical image turns (`historical-image`), host tool blocking (`denied`, `en-denied`), and `--mode print`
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
