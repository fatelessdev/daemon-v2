# B10 handover (wallpaper in chats)

Builder: Opus 5.5 subagent, resumed 2026-11-15 after the user's yes to the one-line upstream test edit. Worktree `.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`, on `fe2d7034`. **Built and tested; nothing committed** (the planning session reviews and commits). The lasting notes are in `B10-keep.md` beside this file.

## Brief items

| Item | State |
|---|---|
| 1. Hook in `page.luau` (`shown`) | done: one `require` + the `shown` line |
| 2. Defaults: `art.showing` stays a new chat's; no art in a split; Parallax follow stays `home()`; plugin pages no art | done (built as defaults, for the in-app check to show) |
| 3. The switch row in `settings/appearance.luau` | done: search entry + row after `effect`, hidden while no wallpaper is chosen, default on |
| 4. `#chat-session` and what's inside it: opaque backgrounds | checked, none page-wide (file:line in `B10-keep.md`) |
| 5. Every Luau property exists in zgx | checked: only `ui.persist`, `:get()`, and props already used by neighbouring rows (`row`, `later`, `ds.Switch { value, label }`, `ui.t`) |
| Tests | `cargo test --locked --bin zeron-zgx` (dev): `chat_wallpaper` 5/5, `wallpaper` 6 passed + 1 ignored, `i18n_tests` 4/4, `plugins::droid` 51/51 (baseline 42; B7 adds tests). The split test fails when the split guard is removed (mutation check) |
| Keep-file | `B10-keep.md` |

## Files changed (worktree)

Zeron's files:
- `apps/zgx/ui/screens/shell/page.luau`: line 25 `local chat_wallpaper = require(...)`; the `ds.Wallpaper` `shown` (~251-253) now `(home() or chat_wallpaper.in_chat(in_session, grouped)) and not on_plugin()` with a two-line comment.
- `apps/zgx/ui/screens/settings/appearance.luau`: line 11 require; search-index entry ~46-47; the row ~636-645.
- `apps/zgx/ui/locales/en.json`, `zh-Hans.json`: `settings.appearance.wallpaper_in_chats.{label, terms, description}` (English in both).
- `apps/zgx/ui/tests/wallpaper.test.luau` ~102-104: `app:set_state("shell_wallpaper_in_chats", false)` with a comment (the user's yes, 2026-11-15).
- `apps/zgx/src/main.rs`: `#[cfg(test)] mod chat_wallpaper_tests;` after `mod fit_tests;`.

Daemon's files (new):
- `apps/zgx/ui/screens/shell/chat_wallpaper.luau`
- `apps/zgx/src/chat_wallpaper_tests.rs`

## For the in-app check

Choose a picture in Settings → Appearance → New chat (Wallpaper: Image).
1. Settings → Appearance → New chat: a row "Wallpaper in chats", "Keep the new-chat wallpaper behind conversations too.", switch on, under Effect. With Wallpaper None the row is gone. With a plugin's wallpaper (e.g. Parallax scenes on) it shows too.
2. Open any chat from the sidebar: the picture (with its effect) stays behind the transcript, fading toward the foot as on a new chat. Look at message text, user bubbles, code blocks and tool cards over a busy picture, light and dark.
3. In that chat the title bar and the composer's footer keep their plain look (not the new chat's over-art glass): default 2.
4. Turn the switch off: an open chat shows no art; a new chat still does.
5. Split two chats (drag a sidebar chat onto the page's right edge): no art while split; back to one chat, the art returns.
6. A plugin's page (any sidebar plugin page): no art.
7. With a Parallax scene as the wallpaper, open a chat: the scene stays still behind it (it follows the pointer only on a new chat).

## Open for the planning session

- Zeron v2's layout template (`ui/templates/zeron-v2/screens/shell/page.luau:116-118`) has its own `shown`: there the art stays a new chat's. Not in the brief; left alone.
- Behind a chat zgx shows whatever a new chat shows (your picture, or a plugin's art) in the page's full frame. The GPUI app drew only the picture, in the new-chat hero's frame. No deviation row was added: the brief and 5.19 say this feature has no Factory spec and so no row.
