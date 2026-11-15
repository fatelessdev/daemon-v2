# B10: the new chat's wallpaper behind open chats too

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`.

Written by session 16 (2026-11-15) from `findings/5.19-extras-and-wallpaper-in-chats.md`, "Wallpaper in chats" (worklist row "Extras", ticked). Read that section whole first. For one Opus 5.5 subagent at high effort, following `briefs/README.md`, "Every brief". Work in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`, on top of what is there; commit nothing. Other builders work in the same worktree at the same time, and you must not edit their files:
- B7: `apps/zgx/src/plugins/droid*`, `plugins-builtin/droid/`, `crates/proto`.
- B8: `crates/harness/src/droid/daemon.rs`, `.claude/skills/verify-droid-harness/`.
- B9: `crates/harness/src/droid/session.rs`, `references/factory-deviations.md`.

Your files: `apps/zgx/ui/screens/shell/page.luau`, `apps/zgx/ui/screens/settings/appearance.luau`, and where Zeron keeps its appearance settings' keys and defaults (find it from `appearance.luau`).

**Launch no zgx, no engine and no Droid daemon, and touch no running process.** The look is checked later, at the round's end, by the in-app check. You build and run the ordinary tests.

## What to build

This is Daemon's own feature (the GPUI app's `crates/ui/src/chat_wallpaper.rs`). Stock Zeron and Factory have neither, so there is no Factory spec and no deviation row. On zgx it is not a layer to draw but a condition to widen.

1. **The hook in `page.luau`.** `shown` (`page.luau:249-251`, `home() and not on_plugin()`) becomes "a new chat, or an open chat while the switch is on". Keep the edit to Zeron's lines as small as a hook: one condition read from a small helper, not a rewrite.
2. **Choices the finding leaves to a look.** Build these defaults, and say in your report that they are defaults the in-app check is to show:
   - **(2) `art.showing` stays a new chat's.** The title bar in a chat keeps its own look, so only `shown` widens.
   - **(3) In a split, no art.** `page.luau:185-194` places the card over the focused pane; leave the art out while split, so it doesn't jump from pane to pane.
   - **(4) A plugin's Parallax scene** follows the pointer only while `home()` (`page.luau:181-183`). Leave that as it is, so a scene holds still behind a chat.
   - **Plugin pages** (`on_plugin()`) still show no art.
3. **The switch.** A row in `appearance.luau`'s new-chat wallpaper section, beside its other rows (the `effect` row at ~627), stored as Zeron stores its other appearance settings. Default on.
   - Label: "Wallpaper in chats".
   - Line: "Keep the new-chat wallpaper behind conversations too."
   - Both are the GPUI app's words; read `chat_wallpaper.rs` and its settings row to confirm them.
   - Words go through Zeron's own i18n if `appearance.luau`'s rows do; follow how its neighbours do it.
   - When no wallpaper is chosen the row does nothing; show it disabled or hidden the way that section treats its other rows.
4. **Check before you rely on it:** that `#chat-session` and what sits inside it (the transcript list, message rows, the composer's dock) set no opaque background of their own, or the art won't show through (5.19's "Not verified"). If something does, report it with file and line rather than change Zeron's chat screen.
5. Every Luau property you use must exist in zgx's code (an unknown one breaks the screen at runtime): check each against `apps/zgx/ui`.

## Tests

- Whatever headless test zgx has for the shell page or settings (look under `apps/zgx/src` for page tests that render `page.luau` or `appearance.luau`). Add one if a near pattern exists: the wallpaper is drawn on a chat when the switch is on, not when it is off, not while split, not on a plugin page.
- `cargo test --locked --bin zeron-zgx` filtered to the tests you touch, plus `plugins::droid`, which must stay at its count. From PowerShell with vcvars64 loaded (`MEMORY.md` [[build-env-windows]]). If cargo waits on a lock, another builder holds it; wait.

## Report

What changed, file by file (the exact upstream lines edited). The tests and counts. What item 4 found. The defaults built for the in-app check to show. The keep-file (`B10-keep.md`) per "Every brief" step 6.

## Result

(To be filled from the builder's report.)
