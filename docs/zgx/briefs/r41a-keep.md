---
title: Droid-made sessions in the app, deferred opens in effects, the design lint in page tests (R41 fixes, part A)
kind: builder's notes (not a finding)
checked: 22c9e108c7f6ffaf00b400484cf10386b91a6325
sources:
  - apps/zgx/src/plugins/droid.rs
  - apps/zgx/src/plugins/droid/bridge.rs
  - apps/zgx/src/plugins/droid/automations_bridge.rs
  - apps/zgx/src/plugins/droid/session_search.rs
  - apps/zgx/plugins-builtin/droid/workstreams_section.luau
  - apps/zgx/plugins-builtin/droid/session_search.luau
  - apps/zgx/plugins-builtin/droid/lead_cards.luau
  - apps/zgx/plugins-builtin/droid/files_link.luau
  - apps/zgx/ui/screens/shell/droid_workstreams.luau
  - apps/zgx/ui/screens/shell/palette_finds.luau
  - apps/zgx/src/plugins/droid/page_tests_b17b.rs
---

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`.

# A session Droid made, in the app

- **When the workstreams are read** (`src/plugins/droid/bridge.rs`): while anything holds `droid_watch` (the sidebar's Workstreams section does, from `workstreams_section.luau` at `#titlebar-actions`, so always while the window shows), the listing (`ListMissionsV2`) is read on each showing (`droid_held`), every `REFRESH` (30 s; `PACE` while a roster shows: `droid_refresh`), when the window comes to the front (`droid_follow`), and when a broadcast names a session not listed (`Heard::Unlisted` → `droid_list`). A lead Droid makes after launch is listed within one of those.
- **Which leads the section shows:** `droid.rs` `workstreams()` (~893) makes a row for every listed lead, its `chat` the first chat on this device whose `harnessSessionId` is the lead. `workstreams_section.luau` and `ui/screens/shell/droid_workstreams.luau` keep only rows with a `chat` (Zeron's sidebar rows are chat ids). So a lead no chat holds (one made straight on Droid, as the rig's seed makes it) is listed by the proxy but drawn nowhere.
- **How such a session gets a chat:** the palette. Droid's content search (`session_search.rs`, `SearchDroidSessions` → `daemon.search_sessions`, which matches titles too) gives rows under "In Sessions", drawn after Zeron's own finds and files (`palette_finds.luau`). Choosing one (`session_search.luau` → `droid.search_open` → `automations_bridge.rs` `open_session`) opens the chat that holds it, else makes one and binds it with `Bound::Run` (no `mission_v2` option, as the GPUI shell's `open_droid_search_hit`). After that the lead is in the section.
- `droid.workstream.open` / `Proxy::opening` / `Opening::Resume` (`automations_bridge.rs` ~63-66, which resumes an unheld lead with `Bound::Lead`) have no caller since B28b retired the Workstreams page.
- The rig's helpers print the palette word: `wider/r26_seed.ts` and `wider/b5_wake_lead.ts` print `find Runner<stamp>` (the lead's wake message); `wider/r26_droid.ts loops` renames its session `Loops proof <stamp>` and prints `find <title>`. A chat made from the palette has the app's own id, never the session's.

# A deferred open inside an effect

- zgx drops a timer made in a running effect before that effect runs again (zgx `reactive.rs` `Runtime::own`). An opener that sets its guard and then `ui.after(0, open)` loses the open when a second change reaches the effect before the next frame. Pattern now used (`mission_tab.luau`, `plan_pane.luau`, `lead_cards.luau`): keep the open pending and mark it done inside the timer, so each run re-arms it.
- `ScriptHost`'s `Shared::set` ignores a value equal to the one it holds, so an effect re-runs only on a real change. `files_link.luau`'s effect reads only `chat.droid_link`, and every claim (`ui/screens/chat/droid_links.luau` ~101) bumps its `n`: a re-run with the same link can't happen, and a second claim for another chat in the same frame drops the first chat's timer with or without the guard moved into it.
- **Testing a burst:** set the published value twice before `app.frames(..)` (the host's `shared(...).set` runs the plugin's effects at once). Examples: `page_tests_b24` (mission tab: a ready frame and a moved frame), `page_tests.rs` (the Plan tab), `page_tests_b17b` Agents test's last section (Q6's auto-open: the spawn, then the spawn renamed).

# The design lint in a page test

- Turn it on from Rust before the scripts build: `host.design_lint(zgx_script::DesignLint::Warn)` (zgx-script `lib.rs` ~3182); read what it found with `app.host.warnings()` (each line holds "design lint"). Fixtures that call `ui.theme.strict("warn")` do the same from Luau. `page_tests_b17b`'s `page()` turns it on and its `ok()` asserts none, so the Agents tab, the lead's cards and the files link are linted.
- The lint's scale: `$space.1`..`$space.8` (4, 8, 12, 16, 24, 32, 48, 64); half-steps for controls only: `$zeron.space.hair` (2), `tight` (6), `snug` (10) (`ui/ds/tokens.luau:34`, `apps/zgx/README.md` "The design system's rules").
