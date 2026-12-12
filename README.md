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
3. Run `/orchestrator status` to check the active models, thinking levels, shared window and temporary overrides. This step makes no model calls.
4. Try a read-only question such as “Where does this project start?” For a change, ask “Fix the empty-list case in `paginate.ts`, add a regression test and run it.” Press `Ctrl+O` to inspect the tool results and review.

### Updating

```sh
# Update all installed Pi extensions
pi update --extensions

# Or update only Pi Orchestrator
pi update --extension git:github.com/Ethanzhou09/pi-Orchestrator
```

Updates preserve your saved settings. To use the current defaults of three repair rounds and no task deadline, run `/orchestrator config repair 3 timeout 0`.

---

## Features

### Questions and acceptance

- For a read-only question, the Planner can use `answer_directly` with zero Executor calls. For edits, commands or independent verification, it submits a plan with `submit_plan`, delegates the work and records a decision with `finish_review`.
- **Follow-up questions about code.** After the Planner reads `paginate.ts`, ask “What happens if the list is empty?” in the same session. The Planner checks the file version and can reuse the earlier read if the file is unchanged and the full result is still in context. A changed file needs a fresh read. Questions about current directory contents or search matches need a fresh listing or search. [File version benchmark](docs/orchestrator/verification.md#规划者的文件版本检查)
- **Evidence and revisions.** Each tool result gets an evidence ID (`E1..En`) and workspace revision (`rev`). The revision advances after observed changes, successful writes, or unknown side effects. Acceptance requires one check per criterion (`C1..Cn`) with current successful evidence for each work criterion. After a change, the reviewer must cite at least one successful check that left the final revision unchanged.
- **Required commands.** Plans can specify the shell and exact command for a criterion. Acceptance requires a cited, successful execution on the current revision. The host supplies the exit code. Quoted UI labels such as `Save changes` do not create command requirements.

### Long tasks and interruptions

- **Per-role context and prompt caching.** Pi shows the smaller of the two model context windows. Each stage budgets against its own model’s window and output limit and keeps its own tool transcript. Within a Pi session, planning and review share the Planner’s model-specific `sessionId`. The Executor gets a separate ID even when both roles use the same model. As space runs low, the stage keeps evidence summaries and reuses the prompt prefix where it fits.
- **Concurrent reads.** Up to four independent `read`, `grep`, `find` and `ls` calls can run at once. Results stay in call order. After a confirmed context overflow, Pi Orchestrator can shrink the window and repack up to twice.
- **Repeated reads.** The model gets a warning if it rereads unchanged content already in context or immediately repeats the same abbreviated result. It can request a narrower range, follow a new lead, or reread an evicted result after other work. Two consecutive idle repeats prompt it to conclude the stage. Productive exploration has no total call limit.
- **Steering after a write.** An interrupted dispatch is recorded once with **outcome unknown**. Even if earlier messages no longer fit, the next planner receives the exact path or URL, or a read-only reference for long targets and shell commands. It can check the actual result before retrying. Recovery never runs a command or contacts a URL.
- **Session recovery.** Pi records a checkpoint before work starts. On replay, the extension reuses a completed result or asks you to check for side effects if it finds only the checkpoint.
- **Tool access.** The Executor can use Pi’s enabled work tools. Planning and review have access to built-in read-only tools and custom or MCP tools marked `readOnlyHint: true`.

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

The collapsed view shows up to three recent stages, progress on slow read batches and the cost of usage reported so far. The latest tool result stays visible while the model responds. Narrow terminals prioritize filenames, line ranges and command exit codes.

Press `Ctrl+O` for the full timeline, tool durations, acceptance checks and per-role usage. Stage times include waits and repairs, with parallel reads counted once. Completed cards retain the original pairing when you switch models. If two model IDs match, the title includes their providers.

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
| `/orchestrator stats` | Summarize completed runs on this branch, including outcomes, elapsed time, repairs, retries, tools, role costs and input cache hits |
| `/orchestrator swap` | Swap the saved Planner and Executor models. Temporary CLI overrides stay in effect for this process and stay out of the saved pairing |
| `/orchestrator config` | Interactively adjust `locale` (`auto`/`zh`/`en`), `maxRepairRounds` (`0–5`), and `deadlineSeconds` (`0` = unlimited, `1–3600`) |
| `/orchestrator config repair <n> timeout <s> lang <l>` | Update repair rounds, timeout (`0` disables the limit), and/or UI language inline |

Tab completes subcommands and available `provider/model` names. `help`, `status` and `stats` run locally without calling a model. `stats` counts each user turn once, including interrupted runs with a `steered` receipt. It skips in-progress calls, malformed records and host errors. Missing prices are marked as unknown or partial. A provider-reported zero displays as `$0`.

### Headless / CLI Usage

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

- `operations` contains the last 32 operations. `operationOffset` counts earlier entries and defaults to zero. `nodeOperationCounts` covers all stages. Shell operations include `exitCode` when the host reports one.
- Each stage transition carries the full `timeline` and `criteria`. During the stage, `handoffReduced: true` means the messages and criteria share a 4,096 UTF-16 code unit preview budget. Keep the last full version if you need the original text.
- The final tool result and interactive TUI retain the complete ordered records. These previews do not change what the models receive.
- `currentBudget.contextReduced: true` indicates that history, tool results or handoff text were shortened for the current model request. The final `contextReduced: true` flags a task where this happened at least once. Look for “Context trimmed” in `/orchestrator status` or the expanded view.

### Configuration (`orchestrator.json`)

Role pairings and runtime settings are stored atomically (`0600`) in Pi's agent directory (typically `~/.pi/agent/orchestrator.json`):

```json
{
  "version": 1,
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
| `maxRepairRounds` | Integer `0–5` | `3` | Maximum rework rounds after `verdict: "revise"` |
| `deadlineSeconds` | Integer `0` or `1–3600` | `0` | Total task timeout in seconds. `0` means no time limit, so long exploratory tasks keep running until they finish, are cancelled, or are steered |
| `locale` | `"en" \| "zh" \| "auto"` | `"en"` | UI display language (`"auto"` detects OS locale; `PI_ORCHESTRATOR_LANG=zh\|en` overrides for a single process) |

The extension reads and writes schema version `1`, preserves files with an unsupported version, and strips the legacy `maxModelCalls` field from v1 settings.

#### Review repairs and provider retries

| Trigger | Default behavior on `main` | Setting |
| --- | --- | --- |
| The Reviewer returns `revise` | The Executor addresses the unmet criteria and submits the work for review again. Up to 3 repairs give at most 4 reviews including the initial review. | `maxRepairRounds` in `orchestrator.json` |
| A model request hits a transient error, such as HTTP 429 | The orchestrator retries that call up to 2 times, for at most 3 attempts. | `retry.provider.maxRetries` in Pi’s `settings.json`. Set `retry.enabled` to `false` to disable these retries. |

The workflow displays the wait before a provider retry. If the server’s `Retry-After` exceeds the configured `retry.provider.maxRetryDelayMs` ceiling, the call ends with an error.

On a provider error, check the stage and model named in the reply. For authentication failures, check the provider key or use `/login`. If an output is cut short, narrow the task or select a model with a higher output limit. Cancellation stops waiting for stalled model streams and built-in reads. Inspect interrupted writes before retrying.

**Credentials and session history.** Diagnostics, command previews and URL labels mask common credential fields. Tools still receive the original arguments. Pi can save the full interrupted command or target in session history so the next planner can inspect it. Use environment variables or a credential manager to keep secrets out of commands and URLs. Check session files, logs and RPC output before sharing them.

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
        PL-->>O: answer_directly(answer, evidence?)
    else Workspace action or verification needed
        PL-->>O: submit_plan(kind, steps, criteria C1..Cn)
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

    O-->>A: Terminal toolResult (answered | accepted | partial | steered)
    A-->>P: Stream single public assistant message
    P-->>U: Final reply
```

### Core Design Principles

1. **Single Public Reply Boundary**: Pi's `message_update` streams assistant text directly to clients. To prevent private planning drafts or unverified executor claims from leaking into the session transcript, `extension.ts` routes normal turns through a deterministic local stream adapter (`provider.ts`) that emits only a `toolCall` to `orchestrate_run` and streams the final verified text only once after `orchestrate_run` returns. (`reason === "direct"` calls such as compaction bypass the adapter and route directly to the Executor model.)
2. **Typed Internal Contracts (`contracts.ts`)**: Plain assistant text inside any internal stage never mutates state or finishes a stage — models must invoke `answer_directly`, `submit_plan`, `submit_work`, or `finish_review` (each validated via TypeBox).
3. **Evidence &amp; Revision Integrity (`evidence.ts`, `workspace.ts`, `evidence-checks.ts`)**: Targeted snapshots track `edit` and `write`; abortable Git or directory fingerprints track shell and other potentially mutating tools. Unknown side effects invalidate prior evidence. `checkReview()` requires current-revision evidence for each work criterion, a fresh non-mutating check after workspace changes, and every bound command's exact shell and successful host receipt under its own criterion.
4. **Role-Isolated Context &amp; Cache-Friendly Packing (`context.ts`, `stage-runner.ts`)**: `StageContextState` appends whole exchanges with cached token estimates and releases payloads that are replaced or evicted. `prepareRoleRequest()` preserves the latest exchange and reuses the prefix when possible. Its `intactEvidenceIds` describes the outgoing context, not every result ever read in the stage.

### Module Map

| Module | Responsibility |
| --- | --- |
| [`src/extension.ts`](src/extension.ts) | Registers virtual model `orchestrator`, local provider, CLI flags, steering/shutdown hooks, status bar, and `orchestrate_run` tool |
| [`src/commands.ts`](src/commands.ts) | Slash commands, status, autocomplete and role selection |
| [`src/settings.ts`](src/settings.ts) | Defaults, bounds and parsing for editable settings |
| [`src/session-stats.ts`](src/session-stats.ts) | Deduplicated usage and outcome totals for the current branch |
| [`src/diagnostics.ts`](src/diagnostics.ts) | Bounded provider diagnostics, masking of common credential fields and recovery hints |
| [`src/deadline.ts`](src/deadline.ts) | Task deadlines and cancellation while waiting for a provider or built-in reads |
| [`src/provider.ts`](src/provider.ts) | Local stream adapter and pairing of each orchestration call with its result |
| [`src/transport.ts`](src/transport.ts) | Host request settings and per-role provider sessions |
| [`src/task-input.ts`](src/task-input.ts) | Public conversation snapshot and exact targets or commands from interrupted operations |
| [`src/steering.ts`](src/steering.ts) | Planner-only reminders and read-only recovery of interrupted commands, paths and URLs |
| [`src/planner-thread.ts`](src/planner-thread.ts) | Planner conversation reuse and file version checks across turns |
| [`src/run.ts`](src/run.ts) | Task lifecycle, handoffs, repair rounds, planner continuity, and terminal results |
| [`src/stage-config.ts`](src/stage-config.ts) | Role model, tool permissions, instructions, and planner completion rules for each stage |
| [`src/stage-runner.ts`](src/stage-runner.ts) | Model and tool calls within one stage, private transcript, and completion validation |
| [`src/stage-loop-guard.ts`](src/stage-loop-guard.ts) | Detects consecutive batches of repeated reads, recovery lookups or identical tool failures |
| [`src/model-call.ts`](src/model-call.ts) | Model requests, stream phase updates, retry waits and per-attempt usage and timing |
| [`src/workflow-state.ts`](src/workflow-state.ts) | Pure workflow state types, `Usage` &amp; input cache-hit aggregation (`summarizeInputCacheHit` / `summarizeTotalsCacheHit`), `SteerAbortError`, and deterministic stage-chip state resolution |
| [`src/criteria.ts`](src/criteria.ts) | Lightweight criterion matching (`findCriterionCheck`), keyword extraction, and pass/evidence display resolution |
| [`src/host-tools.ts`](src/host-tools.ts) | Built-in and annotated read-only tools, tool targets, and display labels |
| [`src/evidence.ts`](src/evidence.ts) | Host tool dispatch, concurrent reads, recorded results, and workspace revisions |
| [`src/concurrency.ts`](src/concurrency.ts) | Bounded parallel work with ordered results |
| [`src/evidence-checks.ts`](src/evidence-checks.ts) | Evidence citations for direct answers and reviews, including receipts for required commands |
| [`src/retry.ts`](src/retry.ts) | Transient stream/exception classification and bounded backoff retry helper (`callModelWithRetry`) |
| [`src/workspace.ts`](src/workspace.ts) | Abortable Git-root-aware `workspaceFingerprint` (with large-repo circuit-breaker and non-Git fallback) plus targeted file snapshots for detecting tool side effects |
| [`src/context.ts`](src/context.ts) | Per-role token estimation, prefix-stable `StageContextState`, high-water batch compaction, `intactEvidenceIds` tracking, and overflow shrinking |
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

The offline benchmark measures serialized live progress, workspace hashing, expanded TUI redraws and follow-ups in long conversations. See the [measurement method and sample results](docs/orchestrator/verification.md). The tests and benchmark require no API keys.

The test suite covers:
- Long-run regressions: repeated failures versus productive exploration, steering after a file is written, bounded transcript retention and re-reading evicted evidence, and exact required-command verification
- Unit tests (`test/unit.test.mjs`): stage-state transitions, criterion matching &amp; revision checks, `EvidenceLedger` mutation/throw/null-fingerprint soundness, bounded concurrent read batches, large repeated-read folding, abortable Git-root &amp; non-Git fingerprinting, transient retry logic, format helpers, and input cache-hit calculations
- Direct answers (`direct`, `direct-image`), read-only codebase analysis (`architecture`, `project-analysis`), clarification &amp; read/grep loop termination (`missing-file-clarify`, `read-loop`, `grep-loop`)
- Full Plan → Execute → Review cycles (`success`, `en-success`), repair rework (`repair`), shell-based mutations (`shell-mutation`), large evidence/review outputs (`many-evidence-review`, `long-review`), historical image turns (`historical-image`), host tool blocking (`denied`, `en-denied`), and `--mode print`
- Transient `429` retry recovery (`transient-retry`), planning errors (`plan-error`), non-consecutive format corrections (`non-consecutive-corrections`), per-role context window budgeting (`windows`, `oversize`), legacy `maxModelCalls` migration (`legacy-call-limit`), profile purity &amp; prefix-stable `StageContextState`, and expanded/collapsed cache-hit UI rendering
- Interactive PTY TUI picker navigation, fuzzy filtering, `Esc` filter clear, zero-match `Enter` guard, `Ctrl+X` swap, `Ctrl+L` live language toggle, and live workflow rendering (`interactive.exp`, `interactive-picker.exp`, `interactive-picker-empty.exp`, `interactive-en.exp`)
- Compact and wide picker layouts, bracketed paste, mouse and keyboard input, and restored sessions with a different model pairing (`test/picker.test.mjs`, `interactive-compact.exp` and `interactive-history.exp`)
- RPC role selection, `/orchestrator swap`, `/orchestrator config`, live `/orchestrator status`, branch `/orchestrator stats`, mid-run `steer` interruption, and live extension reload upgrade

For deeper architectural specifications and verification logs, see:
- [Design Document (`docs/orchestrator/design.md`)](docs/orchestrator/design.md)
- [Verification &amp; Benchmarks (`docs/orchestrator/verification.md`)](docs/orchestrator/verification.md)

---

## License

[MIT](LICENSE)
