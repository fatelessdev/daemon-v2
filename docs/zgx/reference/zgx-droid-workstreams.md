---
title: The sidebar's Workstreams section on zgx (B28b, hook W1)
kind: builder's notes (not a finding)
checked: e2c791d99d7c7d3e8e1d3fedeabba17b6698c8d4
sources:
  - apps/zgx/src/plugins/droid.rs
  - apps/zgx/src/plugins/grants.rs
  - apps/zgx/ui/ds/sidebar.luau
  - apps/zgx/ui/screens/shell/droid_workstreams.luau
  - apps/zgx/ui/screens/shell/sidebar.luau
  - apps/zgx/plugins-builtin/droid/workstreams_section.luau
  - apps/zgx/plugins-builtin/droid/new_workstream.luau
  - apps/zgx/docs/plugins.md
---

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. From B28's keep-file (B28b `e2c791d9`, merged `f4432f7a`). Factory sources are named in each file's head comment and the commit messages; research in findings 5.32 B. The proxy's listing and re-read are in `zgx-droid-roster.md` ("Where each piece is", `bridge.rs`).

## Where each piece is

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

- `page_tests_b22.rs` `a_workstreams_lead_is_listed_in_its_section_and_its_plus_opens_new_workstream` checks B28b with the real shell sidebar. Fixture: `ui/droid_workstreams_section_fixture.luau`. It checks the section's order, the lead out of its project, the symbol, the "Working" roll-up, and the "+" opening the dialog.
- `droid.rs` `a_leads_team_waits_over_working_over_idle` checks the `team` rule.
- `ui/droid_new_workstream_fixture.luau` mounts the dialog at `#titlebar-actions`, with an opener button calling `droid_workstreams.new_workstream`.

## Open

- Seen in the app: R39 passed the section, its "+", its fold and the team state. R41: a lead seeded by the rig never showed in it (R41 fixes, part A).
- A lead with no symbol keeps its harness mark. Factory's row for a symbol-less mission was not decoded.
- Whether Factory's section "+" is always shown or only on hover was not decoded. Zeron's hover corner is used.
