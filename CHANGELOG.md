# Changelog

All notable changes to **Pi Orchestrator** are documented in this file.

## [Unreleased]

### Added
- Show live task steps and tracked file changes. Press `Alt+R` or run `/orchestrator diff` to review the latest task. Saved receipts retain file names and line counts.
- Let the Planner ask for clarification in the terminal and RPC. The terminal supports multiple selections. RPC presents one choice per question and an option for custom text. Plan approval remains separate.
- Open settings and task history in interactive terminal panels. In the model picker, `Ctrl+S` copies the selected model to the other role.
- Keep the folded terminal view to five live rows and two result rows. Conversations leave only the reply. Prioritize failed checks, confirmed file changes and test summaries, with the full timeline behind Pi's expand shortcut.
- Track foreground and background workers independently in the terminal. Keep outstanding targets in a stable order, distinguish staged drafts from confirmed writes, and attribute the latest Executor context sample to its worker.
- Run optional workers in isolated sessions, with background read batches, exclusive live work and private drafts for disjoint text files. The Planner decides how many workers to start. All independent assignments in a batch start together. Pi read batches retain native scheduling.
- Request a fresh independent review, including a review-only path with no automatic edits. Track routes, worker counts and worker IDs in progress, receipts and local reports.
- Report P50, P95 and sample sizes for first activity, first public text, longest silence and active time. Separate direct answers from delegated tasks and exclude manual approval waits. Track Planner reuse, rebuilds, read grouping, Executor truncation by window and recovery in local branch statistics.
- Show tokens per accepted task in `/orchestrator stats pairs`, counting unsuccessful attempts and public delivery. Add offline checks for dependency cycles, orchestration complexity, request grouping and progress payload size.
- Show live plan, edit and review counts, pending read targets, and recent actions in the workflow. Keep a short, sanitized tool log visible while the next model call runs. Indicate file checks, waiting, preparation and writing during the final reply in the terminal and RPC.
- Stream one assistant reply in TUI, JSON and RPC by default. After a direct answer passes validation or engineering work passes review, a separate Planner request with no tools forwards the provider's actual text deltas. This adds a call and can increase cost and time to first text. Plain print, plans and incomplete work skip it.
- Use `/orchestrator config stream off`, `--orchestrator-stream off` or `"streamFinal": false` to deliver the validated answer verbatim. This keeps the earlier optional `answer_directly` preview. Existing profiles default to on.
- Track delivery status, first text latency, delta count and Planner usage on the current branch. Reuse the saved final reply on replay. Discard interrupted drafts and prevent retries after text starts. Check cited file versions before and after generation.
- Forward bounded, sanitized progress snapshots from Bash, test, build, custom and MCP tools.
- Show Planner and Executor context usage, estimates, last request input/output, branch totals and reasons for compaction or rebuilding in the workflow and `/orchestrator status`.
- Exercise the public SDK payload before HTTP, ten engineering turns, streaming RPC and JSON, native summaries, and benchmarks for 100,000 tool updates and 10,000 assistant deltas.
- Inspect the most recent task with `/orchestrator audit` or earlier tasks with `audit 2` and higher numbers. See the original model pairing, mode, approval, acceptance evidence, required command outcomes, key workspace operations and blockers without calling a model.
- Show first-pass acceptance, results after repairs, average time excluding approval waits and final command outcomes in `/orchestrator stats`.
- Compare the original Planner and Executor combinations with `/orchestrator stats pairs`. Cost per accepted task includes unsuccessful delegated work and is shown only when pricing is complete.
- Record `commandChecks`, `failureReason` and `operations[].workspaceEffect` when applicable. Keep masked cancellation labels on the current branch when Pi discards a tool result.
- Select a workflow with `/orchestrator config mode auto|ask|plan|reviewed` or the process-only `--orchestrator-mode` flag. Direct answers skip approval.
- In `ask` mode, inspect a scrollable plan in the terminal or answer Pi's RPC confirmation. Declining or running without a dialog returns a `planned` receipt with zero Executor calls. Approval covers this task and its repair rounds. File reads are rechecked before handoff.
- Track approval decisions and wait time separately from task outcomes and model timings in local branch statistics. In `ask` and `plan`, session compaction uses the Planner.
- Look up commands with `/orchestrator help`, inspect an active task with `/orchestrator status` and summarize completed requests on the current conversation branch with `/orchestrator stats`. All three work locally.
- Show stage timings, slow read progress, shell exit codes, retries and costs reported so far. Preserve filenames on narrow terminals and the original pairing in historical cards.
- Indicate when model inputs have been shortened. Explain the active input budget and reply allowance when the request cannot fit, including after overflow retries.
- Add `npm run typecheck` for strict TypeScript checks and `npm run benchmark` for offline progress serialization, workspace fingerprints, expanded terminal redraws and long conversations.

### Changed
- Retire the `workers` setting. Older profiles ignore `maxWorkers` and drop it on the next save without changing other settings.
- **Upgrade behavior**　Existing `auto` profiles now let the Planner use Pi tools directly, delegate or request review. Select `reviewed` for mandatory delegation and review of engineering actions. The `ask` and `plan` permission boundaries remain in place.
- Accept verified local writes and exact command results without an extra model review. Simple operations can request a host-generated receipt. Accepted work retains exact streaming and file freshness checks.
- Keep the system prompt and approved answer for exact engineering delivery. Omit the conversation from this additional request. Direct answers may still use the public conversation to expand explanations.
- Encourage both roles to group independent reads. Publish completed read batches with the next waiting snapshot before provider I/O. Preserve tool starts, slow progress, mutation boundaries and the complete ordered receipt.
- Separate stage scheduling, failure recovery, tool dispatch, task progress, status rendering, receipt validation, usage and host billing. Internal callers now pass one named request to `prepareRoleRequest`.
- Share a continuous planning and review transcript while keeping the Executor isolated. Restore accepted work from receipts still visible on the active Pi branch. Preserve long reports, answers and reads when the model window allows.
- Use Pi's settings, token estimates, output clamp, compaction threshold and cut point. When earlier Planner decisions would be lost at that threshold, try one metered Pi summary. Keep the physical window unchanged during overflow recovery.
- Let Pi schedule consecutive read-only tool calls without the extension's four-call limit. Keep evidence in request order and wait for reads to finish before writes or shell commands.
- Reuse token totals, message references and intact evidence IDs as a stage grows. Rebuild the index on compaction and keep prior requests independent. Add a 192K-token benchmark.
- Adapt the picker to narrow terminals. Support exact pasted IDs, Home/End, reverse thinking-level cycling with Shift+Tab, and per-role filters that move with the selected model.
- Keep the latest 32 operations in live JSON/RPC updates, with `operationOffset` and complete per-stage counts. After a full stage transition, `handoffReduced` marks updates with abbreviated messages and criteria. Final results and the interactive TUI retain all records.
- Reuse stable file digests within a task and rendered rows during redraws. Align the declared Node.js minimum with Pi’s `22.19.0` requirement.
- Increase the default `maxRepairRounds` from 1 to 3. Saved profiles with an explicit value keep that limit.
- **Task deadline defaults to unlimited (`src/settings.ts`, `src/deadline.ts`, `src/extension.ts`)**: `deadlineSeconds: 0` (the new default) skips the task timer so long exploratory runs are not cut off; positive values `1–3600` still abort with `Task timed out`. `/orchestrator config timeout 0` disables the limit, status/config labels report "unlimited" instead of `0s`, and manual cancel plus steering still interrupt the run. Existing positive settings continue to apply until changed.
- **Blank interactive input keeps the stored setting (`src/commands.ts`, `src/settings.ts`)**: the interactive `/orchestrator config` prompt now parses numeric answers with `parseInteractiveNumber`, so an empty or whitespace-only timeout answer keeps the current deadline instead of coercing `""` to `0` and silently disabling the limit; only an explicit `0` does. Non-integer input still raises the validation error.

### Fixed
- Keep the most recent complete tool result in a small context when Pi has room to reply. This lets an 8K Planner check the effect of an interrupted shell command without repeating it.
- Let `answer_directly` use a current lookup or a host-confirmed command when the workspace scan is inconclusive and there was no file write or detected change. Keep unknown effects in the audit, expire old checks and avoid asking the Planner to test conversational replies.
- Reject stale or unrelated evidence for exact file targets, mismatched bytes, false command successes and missing checks on retry. Keep direct work out of delegated model-pair totals.
- Prevent public generation from changing an accepted review. Forward matching text immediately. On clean divergence, deliver only the missing approved text. Steering during the handoff also cancels the queued request.
- Keep successful required commands current across the former 2,000-path boundary. Scan all reported Git paths in bounded pages. Incomplete snapshots still invalidate evidence.
- Fix startup after `pi install git:github.com/Ethanzhou09/pi-Orchestrator` when Pi does not expose the SDK estimate or output-limit subpaths. Use the matching host SDK when accessible and support standalone binaries through Pi’s root exports.
- Prevent stale usage from collapsing SDK requests to a single output token after repacking. Copy only affected messages for replay and preserve provider billing, cache reads and costs.
- Reject whole truncated or malformed batches. Continue once after `length`, preserving existing evidence and guarding against duplicate actions. Stop after two context overflow retries.
- Revalidate cited local files at delivery, including reads after a write in one batch. Reject stale citations even alongside current evidence.
- Strip unfinished terminal sequences and mask common credential patterns from live output and displayed handoffs.
- Require the latest exact command attempt to pass on the final revision. Send failed or missing command evidence back to the Executor during repairs.
- Discard contradictory command summaries from audit and statistics. When delivering a saved result, check the recorded operations and match it to this task’s start marker before replaying it.
- Preserve interrupted-operation lookups after timeouts and host compaction. Show incomplete or cancelled tasks instead of an older success.
- Detect mixed idle reads and recovery lookups as well as interleaved tool failures without limiting productive calls.
- Keep shell separators visible when masking command previews. Close redundant argument suggestions so a fully typed command submits on Enter.
- Preserve more recent evidence in small windows, including multilingual text and captions from oversized tool images. Keep long worker reports from displacing mandatory instructions and checks.
- Restore a repeated read when compaction would remove its original text. Validate public history once per turn, including attachments.
- Keep temporary model overrides out of saved role swaps. Explain active language overrides and accept a UTF-8 byte order mark in the profile.
- Require a distinct check for every criterion and a cited verification after changes. Treat a nonzero structured shell exit code as a failure even when the host omits its error flag.
- Stop waiting for stalled model streams or built-in reads on cancellation. Deliver configured timeouts in headless runs with no other active handles.
- Include the model and stage in provider failures, suggest recovery steps and mask common credentials in diagnostics, shell previews and URL labels. Interrupted operations retain their original command or destination for recovery.
- Identify the tool that rejected invalid arguments when a model exhausts its correction attempts.
- Skip malformed historical receipts in status and branch totals. Show a short warning when an incomplete record cannot be displayed.
- Verify reusable planner file reads against their pre-dispatch revision, refresh search and listing evidence across turns, and keep evidence IDs distinct after delegated work.
- Honor configured model retry counts and server retry delays. Keep failed attempts in call metrics and deliver completed replies even if the profile changes during review.
- Show tool elapsed time and retry waits in the selected language. Keep the active stage visible on narrow terminals and preserve the full timeline in the expanded view.
- Enforce the 24-item limit for plan steps and criteria, show saved settings before model selection, and detect changes to file permissions and symlinks, and detect empty-directory changes in non-Git workspaces.
- Stop consecutive identical tool failures without adding a total time or tool-call limit. Read-loop checks use any intact copy of the matching result, even when the window has room for only one short copy.
- Record interrupted side effects once with an unknown outcome. Preserve target recovery even if the next planning request has to drop older history. Long paths, URLs and shell commands can be retrieved in slices without replay.
- Keep an incremental stage transcript and release compacted or evicted payloads, including old images, without dropping the latest call/result exchange.
- Require exact, current-revision successful shell receipts for bound commands without treating quoted UI labels as commands.
- Stop repeated reads of the same already-visible interrupted-command slice from looping the plan stage forever under an unlimited deadline: a first idle repeat warns, a sustained one collapses the stage to completion tools. Distinct pages and slices that packing already dropped stay allowed, so recovering a long interrupted shell script still works. Lookup slices never become workspace evidence.
- Keep private model text and unapproved review drafts out of workflow updates. Clear provisional previews on failure, cancellation or a conflicting tool call. Never commit provisional text as a final assistant answer.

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
