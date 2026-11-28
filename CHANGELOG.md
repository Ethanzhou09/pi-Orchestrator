# Changelog

All notable changes to **Pi Orchestrator** are documented in this file.

## [Unreleased]

### Changed
- Increase the default `maxRepairRounds` from 1 to 3. Saved profiles with an explicit value keep that limit.
- **Task deadline defaults to unlimited (`src/settings.ts`, `src/deadline.ts`, `src/extension.ts`)**: `deadlineSeconds: 0` (the new default) skips the task timer so long exploratory runs are not cut off; positive values `1–3600` still abort with `Task timed out`. `/orchestrator config timeout 0` disables the limit, status/config labels report "unlimited" instead of `0s`, and manual cancel plus steering still interrupt the run. Existing positive settings continue to apply until changed.
- **Blank interactive input keeps the stored setting (`src/commands.ts`, `src/settings.ts`)**: the interactive `/orchestrator config` prompt now parses numeric answers with `parseInteractiveNumber`, so an empty or whitespace-only timeout answer keeps the current deadline instead of coercing `""` to `0` and silently disabling the limit; only an explicit `0` does. Non-integer input still raises the validation error.

### Fixed
- Verify reusable planner file reads against their pre-dispatch revision, refresh search and listing evidence across turns, and keep evidence IDs distinct after delegated work.
- Honor configured model retry counts and server retry delays. Keep failed attempts in call metrics and deliver completed replies even if the profile changes during review.
- Show tool elapsed time and retry waits in the selected language. Keep the active stage visible on narrow terminals and preserve the full timeline in the expanded view.
- Enforce the 24-item limit for plan steps and criteria, show saved settings before model selection, and detect changes to file permissions and symlinks, and detect empty-directory changes in non-Git workspaces.
- Stop consecutive identical tool failures without adding a total time or tool-call limit. Read-loop checks use any intact copy of the matching result, even when the window has room for only one short copy.
- Record dispatched side-effecting tools once, with an unknown outcome on interruption; give the next steering turn exact paths and URLs separately from shortened display labels.
- Keep an incremental stage transcript and release compacted or evicted payloads, including old images, without dropping the latest call/result exchange.
- Require exact, current-revision successful shell receipts for bound commands without treating quoted UI labels as commands.
- Stop repeated reads of the same already-visible interrupted-command slice from looping the plan stage forever under an unlimited deadline: a first idle repeat warns, a sustained one collapses the stage to completion tools. Distinct pages and slices that packing already dropped stay allowed, so recovering a long interrupted shell script still works. Lookup slices never become workspace evidence.
- Keep rejected reply drafts out of every TUI/Activity update when a valid-looking answer gains another tool call or the stream fails, while still reporting the model phase and the validated final reply.

## [0.1.1] - 2026-11-28

### Fixed
- **Workspace-state revision invalidation (`src/run.ts`)**: detect actual workspace mutations before/after non-read-only tools (`bash`, `powershell`, custom/MCP tools) using Git/directory-walk fingerprinting; increment `revision` on mutation so pre-mutation checks cannot pass review and mutating commands cannot self-verify without a fresh check.
- **Direct reply when all read-only probes fail (`src/run.ts`, `src/contracts.ts`)**: distinguish successful workspace conclusions from failed read-only probes so the Planner can directly report missing files/gaps or ask for clarification when every read attempt fails.
- **Historical image degradation (`src/run.ts`, `src/context.ts`)**: validate image capability only against the current turn and tool-returned images, and degrade earlier historical images to text placeholders for text-only models so past image turns no longer block subsequent pure-text tasks.
- **Bounded review evidence budget (`src/context.ts`, `src/run.ts`)**: replace unbounded evidence lists in the mandatory review handoff with criterion-aware evidence prioritization and budget-bounded `[Current-revision valid evidence: ...]` indexing so long tasks with constrained reviewer windows do not overflow before review begins.

### Documentation
- Synced `docs/orchestrator/design.md` with actual `src/provider.ts` snapshotting, `src/contracts.ts` schemas, and workspace fingerprinting behavior.

## [0.1.0] - 2026-11-28

### Added
- **Dual-model orchestration virtual model (`orchestrator`)**: plan & review with an architect model (`Orchestrator Model`) and execute edits, commands, and tests with a fast model (`Executor Model`), delivering a single clean reply in the main Pi session.
- **Direct answer & read-only analysis path**: answer conversational prompts and codebase inquiries directly via `answer_directly` with read-only evidence IDs and zero executor calls.
- **Evidence & revision verification ledger**: bind tool outputs to `E1..En` and file-mutation revisions (`rev`), requiring valid current-revision evidence for every criterion `C1..Cn` on `accept` and supporting automated repair rounds (`maxRepairRounds`).
- **Interactive TUI**:
  - Dual-column role picker (`/orchestrator`) with independent fuzzy filtering, shared context-window badge, thinking-level cycling (`Tab`), capability/pricing strip, `Ctrl+X` role swap, `Ctrl+L` live language toggle, and mouse support.
  - Responsive live workflow inspector (`workflow.ts`) with stage stepper, nested tool calls, expanded acceptance criteria matrix, and per-role token & cost breakdown.
  - Persistent status bar indicator for the active model pairing and thinking levels.
- **Bilingual English & Chinese UI (`src/i18n.ts`)**: defaults to English (`locale: "en"`), supports Chinese (`"zh"`), OS-locale detection (`"auto"`), `PI_ORCHESTRATOR_LANG`, `/orchestrator config lang`, and `Ctrl+L` live switching.
- **Resilience & custom/MCP tools**: exponential backoff retry for transient `429`/`5xx` errors, two-step context overflow compaction, graceful mid-run `steer` interruption (`steered` status), generalized read-loop guard (`read`/`grep`/`find`/`ls`), branch checkpointing, and `readOnlyHint: true` support for custom/MCP tools.
- **Slash commands & completions**: `/orchestrator status`, `/orchestrator swap`, `/orchestrator config [repair|timeout|lang]`, and Tab argument completions.
