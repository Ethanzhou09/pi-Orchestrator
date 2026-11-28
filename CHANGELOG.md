# Changelog

All notable changes to **Pi Orchestrator** are documented in this file.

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
