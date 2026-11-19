---
title: The loops pill and the sidebar's Workstreams section on zgx (B28a, B28b)
kind: builder's notes (B28's keep-file, not a finding)
checked: e2c791d99d7c7d3e8e1d3fedeabba17b6698c8d4
sources:
  - apps/zgx/src/plugins/droid/loops.rs
  - apps/zgx/src/plugins/droid/session_watch.rs
  - apps/zgx/src/plugins/droid/automations_bridge.rs
  - apps/zgx/plugins-builtin/droid/loops.luau
  - apps/zgx/src/plugins/droid.rs
  - apps/zgx/src/plugins/grants.rs
  - apps/zgx/ui/ds/sidebar.luau
  - apps/zgx/ui/screens/shell/droid_workstreams.luau
  - apps/zgx/ui/screens/shell/sidebar.luau
  - apps/zgx/plugins-builtin/droid/workstreams_section.luau
  - apps/zgx/plugins-builtin/droid/new_workstream.luau
---

# B28: what was built, and where

Commits on `b28-loops-and-section`: `bc374114` (B28a), `e2c791d9` (B28b). Factory sources are named in each file's head comment and in the commit messages.

## B28a, the loops pill (findings 5.16, 5.32 A)

- **Rules:** `src/plugins/droid/loops.rs`, the frozen GPUI `crates/ui/src/harness/loops.rs` carried over. `published(loops, stale, busy)` gives `{ pill = { summary, running?, tone, pulsing }, count, stale, rows }`. `busy_of(asked)` names the `(chat, cron)` that a `session_act` pauseLoop/resumeLoop/stopLoop holds busy.
- **Publishing:** `session_watch.rs` `entry()` adds `loops` to `sessions[chat]`. `Sessions::loop_busy(chat, cron, on)` holds a row busy (Factory's `pendingLoopIds`). `automations_bridge.rs` `droid_answer` sets it before the call and clears it after, beside the automations' `pausing`.
- **Drawing:** `plugins-builtin/droid/loops.luau`, placed `after` `hook:chat.composer.head`. It draws the pill (a secondary sm Button) and its popover list; the rows are redrawn on a string digest. A refused action shows the toast "Failed to update loop: {why}".
  - Lists use `role = "group"`: zgx has no `region` role.
- **Words:** the `loops.*` block in `plugins-builtin/droid/locales/en.json`.

## B28b, the Workstreams section (findings 5.32 B; hook W1)

- **Zeron's sidebar, hook W1 (`ui/ds/sidebar.luau`):**
  - Type `Made = { id, title, sessions, add? }`; props `made` (Live) and `on_made(id)`.
  - `made_now`/`made_in` sit beside `placed_in`. A session held by a made section wins over pinned and your sections, and `place()` ignores it.
  - The section is built in `build_shape` after Pinned (item kinds `made`, `made_empty`, place "regular", so nothing drops into it). `made_title` and `made_empty` sit before `group_head`.
  - `section()` takes an optional `trail` and `hovered` (the "+").
  - The rail has `made:` tiles, drawn like your sections'.
  - `Session.symbol` is drawn in `agent()`'s place (`.session-symbol`).
  - Hook state must stay plain data: zgx state can't hold functions, so the "+" is `on_made`, not a callback inside `made`.
- **The app's side:** `ui/screens/shell/droid_workstreams.luau` reads `sidebar.droid_workstreams` while the droid plugin is on and exposes:
  - `sections` (a computed);
  - `status(chat, own)`, the `sGe` roll-up: `team == "waiting"` gives "input"; else the lead's own state when it isn't idle (nil, done, failed, woke and limited count as idle); else `team == "working"` gives "working";
  - `symbol(chat)`;
  - `new_workstream()`, which bumps `sidebar.droid_new_workstream`.
  - `ui/screens/shell/sidebar.luau` uses them (status, symbol, `made`, `on_made`).
- **The proxy:** `droid.rs` `workstreams()` rows carry `team` (`fn team`, the agents' part of `sGe`) and `symbol` (the listing's). The roster-order `corner` and the rows' `state` are gone.
- **The plugin:** `plugins-builtin/droid/workstreams_section.luau`, placed at `#titlebar-actions`:
  - it holds `droid.workstreams()`;
  - it writes `sidebar.droid_workstreams` (`{ title, add, rows = { { chat, symbol = glyph, team } } }`, nil until the list is known);
  - it mounts `new_workstream.Dialog()` and opens it when asked.
  - `new_workstream.glyph(symbol)` maps Factory's symbols to Zeron glyphs.
  - Discard now opens "home".
- **Grants:** `grants.rs` adds `SHARED_WRITE` `sidebar.droid_workstreams` (the `droid` permission's `SELECTION`) and `SHARED_READ` `sidebar.droid_new_workstream`.
- **Retired:** the plugin's Workstreams page, its `row`/`open`, the `page.workstreams`, `workstreams.agents` and `workstreams.state.*` words, and `ui/droid_workstreams_fixture.luau` with its two page tests.
- **Docs:** `apps/zgx/docs/plugins.md`, section "The sidebar's Workstreams section (Daemon, hook W1)".
- **Deviations:** row 116 is closed; row 217 is added (Zeron's section title, with no menu and no "Beta").

## Tests

- `page_tests.rs` `the_status_line_stands_in_its_own_chats_working_word` checks B28a's pill, list, busy row and refused Stop. Fixture: `ui/droid_status_line_fixture.luau`, which has a `chat.composer.head` div.
- `page_tests_b22.rs` `a_workstreams_lead_is_listed_in_its_section_and_its_plus_opens_new_workstream` checks B28b with the real shell sidebar. Fixture: `ui/droid_workstreams_section_fixture.luau`. It checks the section's order, the lead out of its project, the symbol, the "Working" roll-up, and the "+" opening the dialog.
- `droid.rs` `a_leads_team_waits_over_working_over_idle` checks the `team` rule.
- `ui/droid_new_workstream_fixture.luau` mounts the dialog at `#titlebar-actions`, with an opener button calling `droid_workstreams.new_workstream`.

## Not done or not verified

- Neither piece has been seen in the running app. The in-app items for the next check are in findings 5.32 ("After section A/B is built").
- A lead with no symbol keeps its harness mark. Factory's row for a symbol-less mission was not decoded.
- Whether Factory's section "+" is always shown or only on hover was not decoded. Zeron's hover corner is used.
