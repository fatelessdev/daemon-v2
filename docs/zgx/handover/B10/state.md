# B10 handover (wallpaper in chats), stopped by the coordinator 2026-11-15

Builder: Opus 5.5 subagent. Worktree `.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`.

## State

**Nothing has been edited in the worktree.** No build, no test was started. The time went on reading; this file holds what that reading found, so a fresh session doesn't redo it. There was no scratchpad notes file yet; this file replaces it (nothing to copy).

## Brief items

| Item | State |
|---|---|
| 1. Hook in `page.luau` (`shown`) | not done; design below |
| 2. Defaults (art.showing stays a new chat's; no art in a split; Parallax follow stays `home()`; plugin pages no art) | not done; design below |
| 3. The switch row in `settings/appearance.luau` | not done; design below |
| 4. Check `#chat-session` and what's inside it for opaque backgrounds | **not checked** |
| 5. Check every Luau property against `apps/zgx/ui` | not done (nothing written) |
| Tests | not written, not run |
| Keep-file | not written |

## Facts read (worktree, as committed; `git status` shows only B8's `daemon.rs` modified)

- `apps/zgx/ui/screens/shell/page.luau`
  - `home()` 91-93 (`route.chat:get().name == "home"`), `in_session()` 94-96 (`== "session"`), `on_plugin()` 99-101 (`route.current:get().name == "plugin"`).
  - `grouped()` 142-147: `#members >= 2` (a split).
  - Pointer follow for a plugin's wallpaper: 181-183, `home() and string.find(appearance.showing:peek(), "^plugin:")`. Leave as is (default 4).
  - `art.showing` effect: 235-240, `on = home() and not on_plugin() and appearance.showing:get() ~= "none"`. Leave as is (default 2).
  - `ds.Wallpaper { shown = function() return home() and not on_plugin() end }`: 247-251. **This is the one condition to widen.**
- `apps/zgx/ui/screens/shell/art.luau`: only `showing = ui.state("shell_art_showing", false)`.
- `apps/zgx/ui/ds/wallpaper.luau`: `shown` drives the wrapper's opacity 1/0 (218-220) and `layer_on` (244); a picture's layer stays built while hidden (181-185), a plugin's art is torn down when not shown. The art box has id `wallpaper-layer` (233).
- **Where Zeron keeps its appearance settings' keys and defaults:** `apps/zgx/ui/screens/shell/appearance.luau` 54-58, `ui.persist("shell_wallpaper", "none")`, `ui.persist("shell_wallpaper_image", nil)`, `ui.persist("shell_wallpaper_effect", "dither")`, `..._plugin`, `..._plugin_effect`. `M.showing` 109-118 ("none" | "image" | "plugin:<id>"); `M.provider` 95-106.
- `apps/zgx/ui/screens/settings/appearance.luau`
  - Search index 26-45 (one entry a row: `{ key, title = ui.t(...label), section = ui.t("settings.appearance.new_chat"), terms = ui.t(...terms) }`; the new-chat rows at 42-44).
  - `row(key, props)` 47-49; `later(on, node)` 53-55 (a row that comes and goes, its own rule over it).
  - Switch rows: `ds.Switch { value = <state>, label = ui.t(...) }`, e.g. glass 366-370, accented 372-376.
  - New chat section 513-637: `wallpaper` row 523-577, `wallpaper_image` 579-622 and `effect` 625-633 both inside `later(function() return appearance.provider:get() == nil and appearance.wallpaper:get() == "image" end, ...)`. A row with nothing to act on is hidden through `later`, not disabled.
- Locales: `apps/zgx/ui/locales/en.json` and `zh-Hans.json` (only these two), `settings.appearance.wallpaper` 1305-1334 and `.effect` 1335-1358 in en.json. `apps/zgx/src/i18n_tests.rs` 214-239 fails if a `ui.t("key")` is missing from en.json or if the two files' keys differ. Precedent (B3, commit 5823e68d): Daemon's keys added to both files, English text in zh-Hans too.
- GPUI wording confirmed, `crates/ui/src/chat_wallpaper.rs` 178 "Wallpaper in chats", 183 "Keep the new-chat wallpaper behind conversations too."; search terms `crates/ui/src/settings/search.rs` 110-111 "background image behind conversation transcript". Default on: `chat_wallpaper.rs` 34-40.
- New `.luau` files under `apps/zgx/ui` resolve as `@app/...` (`ui/.luaurc`; the ui folder ships whole, `src/main.rs` ~1333-1352).

## Tests found

- **An upstream test that the default-on switch will break:** `apps/zgx/ui/tests/wallpaper.test.luau`, test "wallpaper: a new chat's picture stays built while a session shows, and is back at once" (~96-121): after `app:command("shell.session_1")` it expects the layer `hidden`. With the switch on, the art shows in the session. Fix: one line in that test, `app:set_state("shell_wallpaper_in_chats", false)` (with a comment that it pins stock Zeron's new-chat-only case), or ask.
- Luau tests (`ui/tests/*.test.luau`) run from cargo through `zgx_script::test_runner::run(&ui, Some("<name prefix>"), ...)`, as `src/composer_layout_tests.rs` 5-15 does (filter = substring of the test name, `test_runner.rs` 125). There is no `zgx` CLI on PATH.
- Test app methods (luau): `mount, resize, frames, set_state, state, command, has, count, tree, wait, drag, click, error` (`~/.cargo/git/checkouts/zgx-d8dd6e15d8b4009f/d391ea7/crates/zgx-script/src/test_runner.rs` 497-813). A tree line ends in ` hidden` when the node doesn't show (`driver.rs` 361, 950).
- `ui/shell_fixture.luau`: sets wallpaper "none" (154-155); command `fixture.wallpaper` (158-166) chooses a picture; `shell.session_1` opens a session; `shell.new_chat` a new chat.
- Making a split headless: Rust `src/split_tests.rs` `mount` 42-52, `open` 54-57, `split_right` 126-129 (drags a sidebar row onto the page's right edge), `panes` 68-70. There is no luau command for a split.
- Test modules are declared in `apps/zgx/src/main.rs` 77-144 (`#[cfg(test)] mod <name>_tests;`).

## Design (not built)

1. New Daemon file `apps/zgx/ui/screens/shell/chat_wallpaper.luau`: `M.on = ui.persist("shell_wallpaper_in_chats", true)` (stored as Zeron's appearance keys are) and `M.in_chat(in_session, grouped): boolean` = `M.on:get() and in_session() and not grouped()`. Keeps `screens/shell/appearance.luau` untouched (alternative: put the persist line there; the brief allows either).
2. `page.luau`: one `require` line near 24, and 250 becomes `return (home() or chat_wallpaper.in_chat(in_session, grouped)) and not on_plugin()`. Nothing else (181-183, 235-240 untouched: defaults 2 and 4).
3. `settings/appearance.luau`: require the new module; a search-index entry after 44 (`key = "wallpaper_in_chats"`, section new_chat); a `later(function() return appearance.showing:get() ~= "none" end, row("wallpaper_in_chats", { label, description, control = ds.Switch { value = chat_wallpaper.on, label } }))` after the `effect` row (633). Hidden while no wallpaper is chosen (image or a plugin's).
4. Locales: `settings.appearance.wallpaper_in_chats.{label, description, terms}` in en.json and zh-Hans.json (English in both, as B3).
5. Tests: a luau test file `ui/tests/chat_wallpaper.test.luau` ("wallpaper in chats: ..."; on: a session shows the layer not hidden; off: hidden; a plugin page: hidden) plus a Rust file `src/chat_wallpaper_tests.rs` (runs that filter, and the split case by drag as split_tests does), declared in main.rs (two lines). Patch the upstream wallpaper test as above. Then run `cargo test --locked --bin zeron-zgx` filtered to `chat_wallpaper`, `wallpaper`, `i18n_tests`, and `plugins::droid` (must keep its count).

## Open questions

- Is editing the upstream test `wallpaper.test.luau` (one `set_state` line) acceptable, given the default-on switch changes what it pinned? The alternative is the switch defaulting off, which the brief rules out.
- New module vs a persist line in `screens/shell/appearance.luau`: the design above picks the new module (less upstream edit).

## Next steps

1. Do brief item 4 first: read `screens/chat/session.luau` ~196-212 (`#chat-session`) and the transcript list, message rows and composer dock it holds, for any `bg =`; report file:line, don't change them.
2. Build the design above (items 1-3, locales), check each Luau prop against `apps/zgx/ui` (all used ones appear in `settings/appearance.luau` and `page.luau` already).
3. Write the tests, build from PowerShell with vcvars64 (`C:\Program\VC\Auxiliary\Build\vcvars64.bat`), run the filters above, report counts.
4. Write `B10-keep.md` per `briefs/README.md` step 6.
