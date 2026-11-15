# B7: a Droid session's live state in the proxy, and the status line above the composer

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`.

Written by session 13 (2026-11-15, a Fable session) from `findings/5.16-session-state-and-the-proxy.md` (worklist row "Session store and driver glue", ticked) and 5.8's status-line paragraph. Handed out by session 16 (2026-11-15), after B6 part b landed. For one Opus 5.5 subagent at high effort, following `briefs/README.md`, "Every brief". Work in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`, on top of what is uncommitted there; commit nothing. Other builders work in the same worktree at the same time: B8 in `crates/harness/src/droid/daemon.rs` and `.claude/skills/verify-droid-harness/`, B9 in `crates/harness/src/droid/session.rs` (and maybe `mod.rs`, `store.rs`); don't edit those. **Tests are run** (`cargo test --locked --bin zeron-zgx plugins::droid` in `apps/zgx`, from PowerShell with vcvars64 loaded; 42 pass before you start). **Launch no zgx, no engine and no Droid daemon, and touch no running process.** Put the moved `StatusLine` type in a new file of its own in the proto crate (beside `droid_session.rs`), and keep the frozen GPUI harness compiling against it (`cargo check --locked -p zeron-ui`); change nothing else there.

## What to build

1. **The session watch in the proxy** (5.16, "The proxy's shape"):
   - A plugin shows a chat's Droid state by its chat id: `droid.session(chat)` in `droid.luau`, counted per chat the way `shown("droid_watch_automations")` counts the automations' readers, so the window holds one watch per chat however many nodes read it, and lets it go when none does.
   - The proxy finds the chat's Droid session and device (`sessions::with_chats`: `harnessSessionId`, `deviceId`, and that the chat's harness is Droid; a chat that isn't Droid's, or has no session yet, publishes nothing and is looked at again when the chat's row changes) and subscribes `WatchDroidSession { sessionId, targetDeviceId? }` as the GPUI app does (`crates/ui/src/shell/droid_session.rs:65-180`): `targetDeviceId` only for a chat another device hosts; a failed or ended watch is tried again every 2 s while a plugin still shows the chat.
   - Published, shaped in Rust (5.4): `plugin.<id>.droid.sessions[chat] = { status = { text, spins }? }`. Leave room for `loops` and `returned` (5.16), not built here.
   - The state and its rules are pure and unit-tested in a file of their own beside `automations.rs` (which chats are watched, what a frame publishes, when a watch is let go); the bridge only spawns and publishes, as `automations_bridge.rs` does.
2. **The status line:** `status` is `StatusLine::of(state)` with its words and spinner rule (`crates/ui/src/harness/status_line.rs`, Factory's active-session status, R:878660-878705: compacting first, then a model retry while the session works). `status_line.rs` reads only `zeron_proto::droid_session::DroidSessionState`; zgx can't depend on the GPUI crate, so move the type to where both can use it (the proto crate beside `Autonomy`, or the harness crate) and leave the GPUI file using it from there. One copy, not two.
3. **Placement, decided by the user (2026-11-15), replacing what follows in this item where they differ:** the line is not a node at `#chat-composer` (that lands beside the composer, `handover/B7/state.md`). It replaces the working word in zgx's turn foot (`ui/screens/chat/turn_state.luau`) for as long as it applies, as the GPUI app did (`crates/ui/src/shell.rs` 13237-13245): a small hook in Zeron's file, filled from the Droid plugin, so a stock chat is unchanged. Extend deviation row 43 in the same change (it records the working-line placement for compaction on GPUI; add zgx and the retry line, the user's 2026-11-15 decision). Publish `status = { key, attempt?, spins }` and word it from `locales/` with Factory's text, a test pinning the English to `StatusLine::text()`.
3. **The plugin node:** in the Droid plugin, a node placed at `#chat-composer` (as 5.7 and 5.8 say; read how the Git or GitHub plugin places one there and how B5's pieces read `zeron.context("session")`), drawn only on a Droid chat with a status: the text in the muted small style Zeron's own composer notes use, with ds's spinner when `spins`. Words through `locales/` with Factory's text unchanged ("Compressing session history. The session will continue automatically when done.", "Retrying the model request (attempt {n})..."). Read zgx's own working line first (`ui/screens/chat/session.luau`, `turn_state.luau`): 5.8 found it says nothing about compaction or a retry; if that has changed since, stop and report rather than have two lines say the same thing.

## Tests

- The pure state: a non-Droid chat publishes nothing; a compacting frame publishes Factory's words with `spins`; a retry frame only while working; the last reader going lets the watch go; a watch that ends is looked at again while shown.
- A headless page test (`page_tests.rs`): with `plugin.droid.droid.sessions[chat].status` played, the line draws on that chat and not on another.

## Not in this brief

The loops pill, the returned draft, the session actions and the background processes (5.16 says what each still needs). No deviation row is expected: this is Factory's line in Zeron's type. If the builder finds a difference from Factory no row covers, it reports it as a question.

## Result

(To be filled from the builder's report.)
