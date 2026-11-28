<div align="center">

<img src="docs/assets/hero-banner.png" alt="Pi Orchestrator — Plan & Review with One Model · Execute with Another" width="100%" />

# Pi Orchestrator

**Dual-model orchestration for [Pi Coding Agent](https://docs.pi.dev) — plan &amp; verify with a reasoning model, execute with a fast coding model, deliver one clean reply.**

[![Pi Coding Agent](https://img.shields.io/badge/Pi_Coding_Agent-1.6.1%2B-6366F1?style=flat-square)](https://docs.pi.dev)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-10B981?style=flat-square)](LICENSE)

**English** · [简体中文](README.zh-CN.md)

</div>

---

## Overview

**Pi Orchestrator** brings an AGY-style **Architect → Executor → Reviewer** workflow into Pi Coding Agent as a first-class virtual model (`orchestrator`).

You can pair a reasoning model with a faster coding model, or assign the same model to both roles.

1. **Planner &amp; Reviewer (`Orchestrator Model`)** — analyzes the request, answers simple questions or read-only codebase inquiries directly, or drafts a concrete plan with numbered acceptance criteria (`C1, C2, ...`).
2. **Executor (`Executor Model`)** — receives only the approved plan, constraints, and relevant evidence to implement edits, run commands/tests, and submit a work report.
3. **Evidence-Verified Acceptance** — the Planner inspects real tool evidence (`E1, E2, ...`) tied to the latest workspace revision before approving delivery (`accept`), requesting targeted repairs (`revise`), or reporting a blocker (`blocked`).

Throughout the entire flow, internal planning drafts, tool-call chatter, and rework loops stay inside the orchestration tool card — the main Pi session receives **a single clean public assistant reply**.

---

## Features

- **Dual-Path Intelligence**: Conversational questions and read-only codebase analyses are answered directly via `answer_directly` (zero executor calls), while tasks requiring edits, commands, or verification automatically route through `submit_plan` → Executor → `finish_review`.
- **Follow-up questions about code.** After the Planner reads `paginate.ts`, ask “What happens if the list is empty?” in the same session. The Planner checks the file version and can reuse the earlier read if the file is unchanged and the full result is still in context. A changed file needs a fresh read. Questions about current directory contents or search matches need a fresh listing or search. [File version benchmark](docs/orchestrator/verification.md#规划者的文件版本检查)
- **Evidence &amp; Revision Ledger**: Host tool executions get evidence IDs (`E1..En`) and workspace revisions (`rev`). The revision advances after observed changes, successful writes, or when a dispatched tool's side effects cannot be determined. Acceptance requires successful evidence from the current revision for each work criterion (`C1..Cn`).
- **Required Command Evidence**: A plan can bind exact `bash` or `powershell` commands to criteria. Each bound command needs a successful host execution on the current revision, cited under that criterion. Exit codes come from host metadata, not stdout or the worker's report. Quoting a UI label such as `Save changes` does not turn it into a command requirement.
- **Per-role context and prompt caching.** Pi shows the smaller of the two model context windows. Each stage budgets against its own model’s window and output limit and keeps its own tool transcript. Within a Pi session, planning and review share the Planner’s model-specific `sessionId`. The Executor gets a separate ID even when both roles use the same model. As space runs low, the stage keeps evidence summaries and reuses the prompt prefix where it fits.
- **Crafted Interactive TUI**:
  - **Bilingual English &amp; Chinese UI**: defaults to English (`locale: "en"`), and supports switching to Chinese or OS-locale auto-detection at any time via `/orchestrator config lang en|zh|auto`, `PI_ORCHESTRATOR_LANG`, or `Ctrl+L` inside the role picker.
  - **Dual-Column Fuzzy Picker** (`/orchestrator`): per-column live fuzzy filtering (blocking `Enter` save while either column has an active zero-match filter), thinking-level cycling (`Tab`), live capability &amp; pricing strips, shared window indicator, `Ctrl+X` role swap, `Ctrl+L` live language toggle, and mouse support.
  - **Live Workflow Inspector** (`workflow.ts`): real-time stage stepper (`Plan ── Execute ── Review` / `规划 ── 执行 ── 验收`), live model-phase feedback (`waiting` → `generating` with elapsed time), nested tool activity, live token/context budget, and expanded (`Ctrl+O`) acceptance criteria matrix plus per-role token, cost, and **input cache hit rate** (`cacheRead / (input + cacheRead + cacheWrite)`) breakdown.
  - **Persistent Footer Status**: displays the active role pairing and thinking levels in the Pi status bar.
- **Resilient Execution**:
  - **Bounded Concurrent Reads**: independent built-in read-only tool batches (`read`, `grep`, `find`, `ls`) execute concurrently (up to 4) and commit evidence in deterministic call order.
  - Multi-step dynamic window shrinking on confirmed context-overflow errors.
  - **Graceful Steering**: a dispatched side-effecting operation that is interrupted is recorded once as **outcome unknown**. If the tool passed a path or URL as its target, the next plan gets the exact value, not the shortened display label. The operation is not replayed automatically.
  - **No-Progress Guards**: identical reads count as repeats if any complete matching copy is still in the outgoing context. Identical tool failures across consecutive batches without new evidence or observed workspace changes first prompt a change of approach; continued identical failures close the stage with a report or blocker. These guards add no total call or time limit.
  - **Crash / Retry Guard**: records branch checkpoints via `pi.appendEntry` to prevent blind replay of interrupted side effects.
- **Custom &amp; MCP Tool Support**: Executor inherits host-enabled tools (excluding `orchestrate_run`), while Planner/Reviewer automatically get read-only tools plus any custom/MCP tools annotated with `readOnlyHint: true`.

---

## Interactive TUI

### Dual-Column Role Picker

Run `/orchestrator` (or pick `orchestrator` in `/model` for the first time) to configure both models side by side:

<div align="center">
<img src="docs/assets/tui-picker.svg" alt="Pi Orchestrator Dual-Column Role Picker" width="92%" />
</div>

| Shortcut / Action | Behavior |
| --- | --- |
| `←` / `→` | Switch focus between **Orchestrator Model** (left) and **Executor Model** (right) |
| Type characters | Fuzzy-filter models in the active column (`Backspace` deletes, `Ctrl+U` clears) |
| `↑` / `↓` / `PageUp` / `PageDown` | Navigate models in the active column (mouse wheel &amp; click also supported) |
| `Tab` | Cycle thinking level for the selected model (`off`, `minimal`, `low`, `medium`, `high`, …) |
| `Ctrl+X` | Swap Planner and Executor models (re-validates thinking levels) |
| `Ctrl+L` | Live-toggle UI language between English and Chinese (`en` ↔ `zh`) |
| `Enter` | Save both roles to `orchestrator.json` and activate `orchestrator` (blocked while either column has an active zero-match filter) |
| `Esc` | Clear active column filter if non-empty; otherwise cancel without saving |

### Live Workflow &amp; Expanded Audit View

The collapsed workflow shows up to three recent stages, the active tool or model phase, and elapsed time during long waits. Press `Ctrl+O` (the default tool-expand shortcut) for the full timeline, tool durations, acceptance criteria and per-role usage.

<div align="center">
<img src="docs/assets/tui-workflow.svg" alt="Pi Orchestrator Workflow View" width="92%" />
</div>

---

## Quick Start

### 1. Installation

Requires **Pi Coding Agent `1.6.1+`** and **Node.js `22+`**. Install from GitHub with the following command.

```sh
pi install git:github.com/Ethanzhou09/pi-Orchestrator
```

> For local development from a cloned repository, run `pi install "$PWD"` in the repo root.

If Pi is already running, reload extensions with `/reload`.

#### Updating

```sh
# Update all installed Pi extensions
pi update --extensions

# Or update only Pi Orchestrator
pi update --extension git:github.com/Ethanzhou09/pi-Orchestrator
```

Updates preserve your saved settings. To use the current defaults of three repair rounds and no task deadline, run `/orchestrator config repair 3 timeout 0`.

### 2. Select Models &amp; Run

1. Open Pi and switch to the virtual model via `/model orchestrator` (or run `/orchestrator`).
2. Pick your **Orchestrator Model** (e.g., `anthropic/claude-opus-4-6` or `deepseek/deepseek-v4-pro`) and **Executor Model** (e.g., `deepseek/deepseek-flash`), then press `Enter`.
3. Chat normally — e.g. *"Fix the empty-list edge case in `paginate.ts`, add a regression test, and run it."*

### Slash Commands

| Command | Description |
| --- | --- |
| `/orchestrator` | Open the dual-column role picker (TUI) or step-by-step selector (RPC) |
| `/orchestrator <planner> <executor>` | Directly bind two `provider/model` IDs (e.g. `/orchestrator deepseek/deepseek-v4-pro deepseek/deepseek-flash`) |
| `/orchestrator status` | Show active state, roles, thinking levels, shared context window, repair/timeout settings, and last task token, cost, and input cache hit rate breakdown |
| `/orchestrator swap` | Swap the configured Planner and Executor models |
| `/orchestrator config` | Interactively adjust `locale` (`auto`/`zh`/`en`), `maxRepairRounds` (`0–5`), and `deadlineSeconds` (`0` = unlimited, `1–3600`) |
| `/orchestrator config repair <n> timeout <s> lang <l>` | Update repair rounds, timeout (`0` disables the limit), and/or UI language inline |

> Tab autocomplete is supported for subcommands (`status`, `swap`, `config`) and available `provider/model` names.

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
| [`src/commands.ts`](src/commands.ts) | `/orchestrator` slash-command parsing, subcommand routing (`status`, `swap`, `config`), autocomplete, and role selection |
| [`src/provider.ts`](src/provider.ts) | Local stream adapter and pairing of each orchestration call with its result |
| [`src/task-input.ts`](src/task-input.ts) | Public conversation snapshot and exact targets or commands from interrupted operations |
| [`src/run.ts`](src/run.ts) | Task lifecycle, handoffs, repair rounds, planner continuity, and terminal results |
| [`src/stage-config.ts`](src/stage-config.ts) | Role model, tool permissions, instructions, and planner completion rules for each stage |
| [`src/stage-runner.ts`](src/stage-runner.ts) | Model and tool calls within one stage, private transcript, and completion validation |
| [`src/stage-loop-guard.ts`](src/stage-loop-guard.ts) | Detects consecutive batches of repeated reads, command-page lookups, or identical tool failures |
| [`src/model-call.ts`](src/model-call.ts) | Model requests, stream phase updates, retry waits and per-attempt usage and timing |
| [`src/workflow-state.ts`](src/workflow-state.ts) | Pure workflow state types, `Usage` &amp; input cache-hit aggregation (`summarizeInputCacheHit` / `summarizeTotalsCacheHit`), `SteerAbortError`, and deterministic stage-chip state resolution |
| [`src/criteria.ts`](src/criteria.ts) | Lightweight criterion matching (`findCriterionCheck`), keyword extraction, and pass/evidence display resolution |
| [`src/host-tools.ts`](src/host-tools.ts) | Built-in and annotated read-only tools, tool targets, and display labels |
| [`src/evidence.ts`](src/evidence.ts) | Host tool dispatch, concurrent reads, recorded results, and workspace revisions |
| [`src/evidence-checks.ts`](src/evidence-checks.ts) | Evidence citations for direct answers and reviews, including receipts for required commands |
| [`src/retry.ts`](src/retry.ts) | Transient stream/exception classification and bounded backoff retry helper (`callModelWithRetry`) |
| [`src/workspace.ts`](src/workspace.ts) | Abortable Git-root-aware `workspaceFingerprint` (with large-repo circuit-breaker and non-Git fallback) plus targeted file snapshots for detecting tool side effects |
| [`src/context.ts`](src/context.ts) | Per-role token estimation, prefix-stable `StageContextState`, high-water batch compaction, `intactEvidenceIds` tracking, and overflow shrinking |
| [`src/contracts.ts`](src/contracts.ts) | TypeBox schemas for `answer_directly`, `submit_plan`, `submit_work`, and `finish_review` |
| [`src/profile.ts`](src/profile.ts) | Pure candidate model resolution (zero locale side effects), role swapping/validation, config version guards, atomic `orchestrator.json` persistence, and settings updates |
| [`src/picker.ts`](src/picker.ts) | Interactive dual-column TUI picker with fuzzy search, zero-match save guard, thinking-level toggle, capability badges, `Ctrl+X` swap, `Ctrl+L` language toggle, and mouse support |
| [`src/workflow.ts`](src/workflow.ts) | Responsive TUI renderer (`workflowCallView` &amp; `workflowView`) with O(1) collapsed counts, live model-phase status, nested tool logs, criteria matrix, and usage/cost/cache-hit breakdown |
| [`src/i18n.ts`](src/i18n.ts) | Automatic system locale detection and bilingual Chinese/English UI message catalogs |
| [`src/format.ts`](src/format.ts) | Shared formatting and clipping helpers for tokens, USD costs, durations, short model IDs, and bounded text |

---

## Testing &amp; Documentation

Install the local test dependencies, then run the combined suite (`test/unit.test.mjs`, `test/long-run.test.mjs`, and `test/orchestrator.test.mjs`). Integration tests spawn real `pi` CLI processes in isolated directories with offline fixture providers and Expect PTY scripts:

```sh
npm install
npm test
```

The test suite covers:
- Long-run regressions: repeated failures versus productive exploration, steering after a file is written, bounded transcript retention and re-reading evicted evidence, and exact required-command verification
- Unit tests (`test/unit.test.mjs`): stage-state transitions, criterion matching &amp; revision checks, `EvidenceLedger` mutation/throw/null-fingerprint soundness, bounded concurrent read batches, large repeated-read folding, abortable Git-root &amp; non-Git fingerprinting, transient retry logic, format helpers, and input cache-hit calculations
- Direct answers (`direct`, `direct-image`), read-only codebase analysis (`architecture`, `project-analysis`), clarification &amp; read/grep loop termination (`missing-file-clarify`, `read-loop`, `grep-loop`)
- Full Plan → Execute → Review cycles (`success`, `en-success`), repair rework (`repair`), shell-based mutations (`shell-mutation`), large evidence/review outputs (`many-evidence-review`, `long-review`), historical image turns (`historical-image`), host tool blocking (`denied`, `en-denied`), and `--mode print`
- Transient `429` retry recovery (`transient-retry`), planning errors (`plan-error`), non-consecutive format corrections (`non-consecutive-corrections`), per-role context window budgeting (`windows`, `oversize`), legacy `maxModelCalls` migration (`legacy-call-limit`), profile purity &amp; prefix-stable `StageContextState`, and expanded/collapsed cache-hit UI rendering
- Interactive PTY TUI picker navigation, fuzzy filtering, `Esc` filter clear, zero-match `Enter` guard, `Ctrl+X` swap, `Ctrl+L` live language toggle, and live workflow rendering (`interactive.exp`, `interactive-picker.exp`, `interactive-picker-empty.exp`, `interactive-en.exp`)
- RPC role selection, `/orchestrator swap`, `/orchestrator config`, `/orchestrator status`, mid-run `steer` interruption, and live extension reload upgrade

For deeper architectural specifications and verification logs, see:
- [Design Document (`docs/orchestrator/design.md`)](docs/orchestrator/design.md)
- [Verification &amp; Benchmarks (`docs/orchestrator/verification.md`)](docs/orchestrator/verification.md)

---

## License

[MIT](LICENSE)
