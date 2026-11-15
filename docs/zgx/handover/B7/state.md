# B7 state (2026-11-15, the B7 builder, second session: built, uncommitted)

Brief: `docs/zgx/briefs/B7-session-watch-and-status-line.md`. Worktree: `.claude\worktrees\zgx-upstream-merge-349f10`. The consolidated notes for later builders: `B7-keep.md` beside this file (the whole chain, file by file). The reading notes (`B7-notes.md`) and the build helper (`cargo.ps1`) were deleted at the end: what mattered is in the keep-file and this file.

## Done

- Placement as the user decided (2026-11-15): Droid's status line replaces the turn's working word, through a hook in Zeron's turn foot filled from the Droid plugin. Nothing placed at `#chat-composer`.
- Item 2: `StatusLine` moved to `crates/proto/src/droid_status_line.rs` (plus `key()`, `attempt()`); GPUI file and its `mod` line deleted; `crates/ui/src/shell/droid_session.rs` imports it from proto.
- Item 1: the session watch in the proxy (`apps/zgx/src/plugins/droid/session_watch.rs` pure, `session_watch_bridge.rs` bridge), published as `plugin.<id>.droid.sessions[chat] = { status = { key, attempt?, spins }? }`.
- The plugin's piece and the hook: `plugins-builtin/droid/status_line.luau` (node of nothing at `hook:chat.transcript`), `droid.session(chat)` and `droid.turn_word(...)` in `droid.luau`, locale words in `locales/en.json`; host action `droid_turn_word` sets the window's `chat.turn_word`; `ui/screens/chat/turn_glue.luau` passes it as `instead`, `turn_state.luau` puts it where the working word would be.
- Deviation row 43 extended (zgx, the retry line, the user's 2026-11-15 decision).

## Files changed (worktree, uncommitted)

New: `crates/proto/src/droid_status_line.rs`, `apps/zgx/src/plugins/droid/session_watch.rs`, `apps/zgx/src/plugins/droid/session_watch_bridge.rs`, `apps/zgx/plugins-builtin/droid/status_line.luau`, `apps/zgx/ui/droid_status_line_fixture.luau`.
Deleted: `crates/ui/src/harness/status_line.rs`.
Edited (Daemon's): `crates/proto/src/lib.rs`, `crates/ui/src/harness/mod.rs`, `crates/ui/src/shell/droid_session.rs`, `apps/zgx/src/plugins/droid.rs`, `apps/zgx/src/plugins/droid/bridge.rs`, `apps/zgx/src/plugins/droid/page_tests.rs`, `apps/zgx/src/plugins/grants.rs` (`OWN_ACTIONS`), `apps/zgx/plugins-builtin/droid/{droid.luau,init.luau,locales/en.json}`, `references/factory-deviations.md` (row 43 only).
Edited (Zeron's files, a hook each): `apps/zgx/ui/screens/chat/turn_state.luau` (`Turn.instead`; `M.of` wraps the old body, renamed `judged`), `apps/zgx/ui/screens/chat/turn_glue.luau` (reads `chat.turn_word`, one field passed).

## Tests

- `cargo check --locked -p zeron-ui`: clean.
- `cargo test --locked --bin zeron-zgx plugins::droid` (apps/zgx): 51 passed, 0 failed (42 before; 8 new unit tests in `session_watch.rs`, 1 new page test `the_status_line_stands_in_its_own_chats_working_word`; one existing assertion in `droid.rs` tests gained `"sessions": {}`).
- `cargo test --locked -p zeron-proto droid_status_line`: 1 passed.
- Luau `ui/tests` can't run here (`zgx test ui` isn't installed); none written for the hook. The page test drives the real `TurnGlue`/`TurnState` instead.

## For the in-app check (not done: no zgx launched)

- Open a Droid chat on the main chat page; start a long turn that makes Droid compact on its own (auto-compaction near the context limit). While compacting, the reply's foot (where "Working…" and its clock sit, or the waiting line under a prompt whose reply hasn't begun) reads, in the working word's muted small type with the working ring: "Compressing session history. The session will continue automatically when done." It goes back to the working word when compaction ends.
- A model retry (rate limit or overload while the turn runs) reads "Retrying the model request (attempt N)..." without the ring, back to the working word once the session moves on.
- A non-Droid chat, and a second chat beside it, show no such line. An Interrupted or Cloud machine line still wins over it.
- A manual `/compress` shows nothing new: Droid's daemon reports `compacting_conversation` only for automatic compactions (row 43).
- Lane tabs (side chats, subagent lanes) don't get the line: the plugin's node sits at `hook:chat.transcript`, which only the main chat page has. GPUI showed it for the selected chat only.

## Open

- zh-Hans words for the two lines aren't in `locales/zh-Hans.json` (English shows); Factory's Chinese, if any, wasn't looked up.
