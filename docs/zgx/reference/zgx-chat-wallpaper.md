---
title: zgx wallpaper in chats (B10) reference
kind: builder's notes (not a finding)
checked: d87a3508a07168df69aaf1205f0c20175709182d
sources:
  - apps/zgx/ui/screens/shell/chat_wallpaper.luau
  - apps/zgx/ui/screens/shell/page.luau
  - apps/zgx/ui/screens/shell/appearance.luau
  - apps/zgx/ui/screens/shell/art.luau
  - apps/zgx/ui/screens/settings/appearance.luau
  - apps/zgx/ui/ds/wallpaper.luau
  - apps/zgx/ui/screens/chat/session.luau
  - apps/zgx/ui/ds/transcript.luau
  - apps/zgx/ui/shell_fixture.luau
  - apps/zgx/ui/tests/wallpaper.test.luau
  - apps/zgx/ui/templates/zeron-v2/screens/shell/page.luau
  - apps/zgx/src/chat_wallpaper_tests.rs
  - apps/zgx/src/split_tests.rs
---

# Wallpaper in chats on zgx: where it lives and how it's tested

`checked` is the worktree commit the reading was done on; B10's own edits sit uncommitted on top of it (the planning session commits them).

## The pieces

- **Daemon module** `ui/screens/shell/chat_wallpaper.luau`: `on = ui.persist("shell_wallpaper_in_chats", true)`, `in_chat(in_session, grouped)` = `on and in_session() and not grouped()`. GPUI original: `crates/ui/src/chat_wallpaper.rs` (default on 34-40, words 178/183, search terms `settings/search.rs` 110-111).
- **Hook in Zeron's `page.luau`**: one `require` (line 25) and the `ds.Wallpaper { shown = ... }` line (~253): `(home() or chat_wallpaper.in_chat(in_session, grouped)) and not on_plugin()`. In the same file and untouched on purpose: `art.showing` effect (~235-240, the title bar's and composer footer's "over art" look stays a new chat's), the pointer follow for a plugin's scene (~181-183, `home()` only), the card placed over the focused pane in a split (~185-194).
- **Switch** in Zeron's `settings/appearance.luau`: search-index entry (~46-47) and a `later(showing ~= "none", row("wallpaper_in_chats", ...))` after the `effect` row (~636-645). `later` hides a row with nothing to act on (that section's way; nothing there is disabled).
- **Words**: `settings.appearance.wallpaper_in_chats.{label, terms, description}` in `ui/locales/en.json` and `zh-Hans.json` (English in both, B3's precedent; `src/i18n_tests.rs` requires the key sets to match).
- **Zeron v2's own page** `ui/templates/zeron-v2/screens/shell/page.luau:116-118` has its own `shown` and no hook: in the v2 layout the art stays a new chat's.

## Where Zeron's wallpaper is

- `ds/wallpaper.luau`: `shown` drives the wrapper's opacity 1/0 (~218-220) and `layer_on` (~244); a picture's layer stays built while hidden, a plugin's art is torn down; the art box is `#wallpaper-layer` (~233).
- `screens/shell/appearance.luau` 54-58: Zeron's appearance keys (`ui.persist("shell_wallpaper", ...)` and kin); `showing` 109-118 ("none" | "image" | "plugin:<id>").

## Backgrounds inside an open chat (B10 item 4)

No page-wide fill: `#chat-session` (`screens/chat/session.luau:200-358`), its transcript columns, and the transcript list (`ds/transcript.luau` ~2040-2066: only `fade`, an edge fade in zgx's compositor, `compose_style.rs` `edge_fade`). Fills of their own, as on any page: user bubble `$zeron.prose.bubble.bg` (`ds/user_message.luau:193, 343`), code blocks `$zeron.prose.code.bg` (`ds/markdown.luau:1135`), activity code wash `$zeron.code.wash` (`ds/activity.luau:214`), the find bar `$surface.overlay` (`screens/chat/find.luau:205`), an EmptyState's icon well (`ds/empty_state.luau:43`). The composer is the same component a new chat shows over the art.

## Testing it headless

- `src/chat_wallpaper_tests.rs`: Rust `TestApp` on `ui/shell_fixture.luau` with its own storage dir; `fixture.wallpaper` chooses a picture (needn't draw); `shell.session_1`, `shell.new_chat`, `plugin_page` are fixture commands; `app.shown("#wallpaper-layer")` reads whether the art shows; a split is made by dragging a sidebar row onto the page's right edge (copied from `split_tests.rs` `split_right`, whose helpers are private); Settings → Appearance via `settings_stub.sign_in`, `shell.settings`, click `#settings-nav >> role:tab "Appearance"`; state via `app.host.set_state` / `app.host.states()`.
- Luau tests under `ui/tests/` run from cargo only through `zgx_script::test_runner::run(&ui, Some(<test-name substring>), ...)`; `wallpaper.test.luau` had no cargo runner before B10 (B10's file runs its session test).
- Working copies are CRLF (`core.autocrlf=true`), and `wallpaper.test.luau` has mixed endings: edit by line, keeping each line's ending.
