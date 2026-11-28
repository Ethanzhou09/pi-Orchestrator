# Changelog

All notable changes to **Pi Orchestrator** are documented in this file.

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
