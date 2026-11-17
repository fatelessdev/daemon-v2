---
title: B18a keep — Droid wake turns, the chat's `/` list, the headless R26 checks
kind: builder's notes (not a finding)
checked: 39677086
sources:
  - crates/harness/src/droid/session.rs
  - crates/harness/src/droid/chat_commands.rs
  - crates/harness/src/droid/app_commands.rs
  - crates/harness/src/droid/mod.rs
  - crates/harness/src/droid/thread.rs
  - crates/harness/src/droid/store.rs
  - crates/harness/src/lib.rs
  - crates/engine/src/chat_commands.rs
  - crates/engine/src/registry.rs
  - crates/engine/src/rpc.rs
  - crates/engine/src/droid_review.rs
  - crates/doc/src/parts.rs
  - apps/zgx/src/droid_spec.rs
  - apps/zgx/ui/screens/chat/invocations.luau
  - .claude/skills/verify-droid-harness/wider/r26_engine.rs
  - crates/engine/src/droid_session.rs
  - apps/zeron/src/engine_commands.rs
  - apps/zeron/src/background.rs
  - crates/rpc/src/server.rs
---

Part of the zgx move's notes (`docs/zgx/HANDOFF.md`). `checked` is the worktree commit the code was read against; B18a's own edits sit uncommitted on top of it.

## Wake turns (R26 items 7 and 10)

- A turn Droid starts that the run didn't send (background work ending, or a message sent beside the run: the Plan tab's comments go by `DroidSessionAction` `queueMessage` → `store.rs` `queue_message`) reaches the Runner as `droid_working_state_changed` while not active: the wake branch in `session.rs` `notification` (search "A wake:").
- That branch must call `self.turn.note_wake()` (`lib.rs` `TurnControl::note_wake`, upstream's "the runtime started a turn nobody sent"; Claude's driver and muse do it). Without it the engine's parked gate (`engine/src/sessions.rs`, the `turn.woke()` arm and "parked session: post-turn input request auto-declined") drops `SessionStarted` and auto-declines the turn's questions, so a second spec review was cancelled at once.
- Test: `session.rs` `background_tests::a_turn_droid_starts_on_its_own_tells_the_host_it_woke`.

## The first review card read "Failed" (fixed by B18e, `28a0aba9`: the result read on demand)

- Not item 7. A Droid chat's transcript (`engine/src/droid_transcript.rs`) is Droid's thread (`harness/src/droid/thread.rs` `result`), folded with the doc's `fold_event_into_parts`, which never keeps a tool's output (`crates/doc/src/parts.rs`, the `ToolResult` fold: "Tool OUTPUTS never enter the doc") nor its input (`sanitize_tool_call`).
- zgx's card (`apps/zgx/src/droid_spec.rs` `row`) reads `part["output"]` for Droid's refusal; it is never there, and the refused call has `isError`, so `spec_state` gives Failed. The same holds for a mission proposal sent back.
- Titles and plans come back on demand through `ReadReviewInput` (`engine/src/droid_review.rs`, deviation 140), which reads the run journal; that journal has the result too (`RunJournal::tool_exchange`).
- Two ways to fix, each a decision: keep the output on the two review tools' parts in `thread.rs` (no Luau change; widens what row 140 lets leave the host), or have `ReadReviewInput` also answer the result or the card state and let the plugin's card use it (a Luau change, B18b's files).

## A chat's `/` list (R26 item 3)

- zgx asks `ListCommands {harness, chatId}` each time `/` opens, showing the last list meanwhile (`ui/screens/chat/invocations.luau` `M.load`; host side `apps/zgx/src/completion.rs`).
- Engine: `rpc.rs` `LIST_COMMANDS` with a `chatId` builds `zeron_harness::ChatCommands` (`engine/src/chat_commands.rs` `for_chat`: the chat's session on that harness, and its config's run options with dispatch's child stamp) and calls `registry.discover_chat_commands` → `Harness::chat_commands` (`harness/src/lib.rs`; default = `commands_for(cwd)`, so other harnesses are unchanged). No `chatId`: `discover_commands` as upstream.
- Droid: `harness/src/droid/chat_commands.rs`. Order: the list the session's run last advertised (written in `Runner::advertise_commands`, kept while the process lives); else the session loaded through `store::watch` (the window's own load, no turn) and asked `daemon.list_commands` / `daemon.list_skills` with its `sessionId`, kept; `/` waits `MENU_WAIT` (3 s), a slower answer is kept for the next `/`; a session that won't load, or no session yet: Factory's rows (`app_commands::rows`) as `Offer::of(options, lead, false)` offers them.
- `app_commands::Offer::of` is the one rule for what's offered (`Runner::offer` uses it too).
- Droid's `list_commands` needs the session loaded in Droid's daemon (`droid-request-handler.ts` `handleListCommands`, "No active session found"). Factory waits for readiness first (`Lfn`, `cun(…, {timeoutMs: 3e4})`, R:769157-769420).
- Gap: before a run has advertised, a Mission 1.0 chat whose mission holds `/create-skill` still lists it (the store keeps no mission state). Deviation 163.
- Tests: `droid::chat_commands::tests::*`, `engine` `chat_commands::tests::*`, `crates/engine/tests/droid_chat_commands.rs`.

## Headless R26 checks

- `.claude/skills/verify-droid-harness/wider/r26_engine.rs` + `.ps1 -Port <serve.ts port> -Work <work> [-Only <test>]`. Copy-in breaks other builders' engine tests while it doesn't compile: compile once with `cargo test -p zeron-engine --test r26_engine --no-run` and remove the copy before running the `.ps1` (it refuses an existing copy).
- serve.ts needs a Droid build: the worktree has none; `DROID_EXECUTABLE=<main checkout>/droid/dist/droid.exe`.
- A Droid chat's `WatchDocMessages` first frame is `{ reset: [entries…] }`; tool parts carry `call.name`, `isError`, `resolved`, no input or output.
- Windows: `rich_composer_delivery`'s `projectless_catalogs…` needs `HOME` set (it reads `std::env::var("HOME")`); unrelated to Daemon.

## The engine's stack, and measuring a call's (B19a)

- **What overflowed (R26's "plugins unloaded", R27's empty skill-creation chat).** An IPC call runs `crates/rpc/src/server.rs` `handle_request` → `HeadlessRpc::handle` (`crates/engine/src/lib.rs`) → `EngineRpc::handle` (`crates/engine/src/rpc.rs`, the giant match). At opt-level 0 that match's poll frame alone is ~1.5 MiB; `DroidSessionAction` polling `droid_session::act` inside it reached ~2 MiB, past a Tokio worker's default 2 MiB, and the engine died with `STATUS_STACK_OVERFLOW`. The engine's stderr is `Stdio::null()` (`apps/zgx/src/engine/manager.rs`), so the signs are only zgx's "engine: connection ended (… 10054)" then "engine: started", a new `zeron-engine.log`, and Droid's "WebSocket closed abnormally" (1006). Cargo tests hide it: they run with `RUST_MIN_STACK=8388608`.
- **The fixes.** `droid_session::act` runs the action on a task of its own (`AbortOnDropHandle` over `tokio::spawn`), so its stack starts at a worker's top (`06d05ba6`). And the engine's workers now get 8 MiB (`apps/zeron/src/engine_commands.rs` `engine_runtime`, used by `background.rs` and the headless engine; `6204792f`, the user's pick), which covers the Droid arms nobody measured.
- **Measuring.** `r26_engine.rs` `measured(run)` paints 24 MiB below the current frame (one `MaybeUninit` array; a recursive per-page paint breaks on return addresses), runs `run`, finds the lowest changed byte. `Rig::served(method, params)` polls `rpc_service().handle` through `Handle::block_on` on a 32 MiB thread inside it, prints `stack <method> <kind>: N KiB`, and fails above `STACK_BUDGET` (2048 − 256 KiB). The test body runs on a 64 MiB thread with its own runtime (`B19A_WORKER_STACK` sets the workers' stack); a `#[tokio::test]` body would overflow for reasons the engine never meets.
