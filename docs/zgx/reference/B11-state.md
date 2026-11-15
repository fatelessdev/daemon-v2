---
title: B11 handover state (listeners in the proxy; the pane's Listener card and data flow)
kind: builder's handover (not a finding)
checked: d87a3508 (worktree .claude/worktrees/zgx-upstream-merge-349f10, plus uncommitted B11 work below)
sources:
  - apps/zgx/src/plugins/droid.rs
  - apps/zgx/src/plugins/droid/shared_folder.rs
  - apps/zgx/src/plugins/droid/listeners.rs
  - apps/zgx/src/plugins/droid/listener_flow.rs
  - apps/zgx/src/plugins/droid/listeners_bridge.rs
  - apps/zgx/src/plugins/droid/bridge.rs
  - apps/zgx/src/plugins/droid/automations.rs
  - apps/zgx/src/plugins/droid/automations/schedule.rs
  - apps/zgx/src/plugins/grants.rs
  - apps/zgx/plugins-builtin/droid/droid.luau
  - apps/zgx/plugins-builtin/droid/locales/en.json
---

Written by B11's builder (2026-11-15), stopped at the user's request mid-brief. Nothing is committed. Raw reading notes, with every Factory line read: `B11-notes.md` beside this file.

**Another builder (B13) is editing the same worktree at the same time:** `crates/harness/src/droid/daemon.rs` and deviation row 133 are theirs, not B11's. Don't touch them, and don't take them for B11 work.

## Status by brief item

1. **Shared-folder reader:** done and unit-tested (`shared_folder.rs`). Pure state; the bridge (`listeners_bridge.rs`) spawns and publishes.
2. **Listener rules in Rust:** done (`listeners.rs`), GPUI tests carried over, plus one test for `Fru`. `roster::Source` is carried into the same file (`Source`, with `glyph()`). `agent_of_pull_request` was not carried (not in the brief's list, and nothing reads it yet).
3. **Published:** done in `droid.rs`, test `a_shown_workstream_publishes_its_listeners_and_marks_their_automations`.
4. **Listener card:** NOT STARTED (`auto_pane.luau`).
5. **Data flow:** geometry done (`listener_flow.rs` + `shapes()`, tested). The Luau drawing (`auto_flow.luau`) is NOT STARTED.
6. **Row 126:** NOT DONE. The text to write is below.
7. **`Fru` next run:** done, following Factory (see Findings).
8. **Connector glyphs:** looked up (see Findings). No icons added.
- **Page test:** NOT STARTED (needs a new fixture, see the next steps).
- **SDK `droid.listeners`:** done in `droid.luau`, but no page draws with it yet, so it is untested.
- **Locale strings:** added to `locales/en.json` under `listener.*` (unused until the card and the flow exist).

## Files changed (worktree)

**Daemon's own (new):**
- `apps/zgx/src/plugins/droid/shared_folder.rs`: `Folders`, `Pace` (`Shown` 15 s, `Background` 60 s), `Document`, `Picks`, `ReadTry`, `Start`, `Listed`, `LIST`/`READ` method names. 4 tests.
- `apps/zgx/src/plugins/droid/listeners.rs`: the GPUI rules plus `Source`, `Stage::key()`, `automations_by_session(rows, now)` per Factory's `Fru`. 8 tests.
- `apps/zgx/src/plugins/droid/listener_flow.rs`: the GPUI geometry minus `dashes` (the canvas strokes `dash = {9, 6}` itself), plus `shapes(&[DataSource]) -> Json`. 6 tests (5 carried, 1 new).
- `apps/zgx/src/plugins/droid/listeners_bridge.rs`: `droid_watch_listeners`, `droid_listeners_listed`, the folder loop, list and read, each bounded at `automations::READ_BOUND`.

**Daemon's own (edited):**
- `droid.rs`: mods; Proxy fields `listening` and `folders`; `published()` adds `listeners` and marks rows with `listener`; `showing()` includes the plugins in `listening`; `listen`, `read_listeners`, `listeners(now)`, `configs`; `LISTENERS`, `listener_config`; one test; the expected JSON in `the_page_waits_…` now has `"listeners": {}`.
- `droid/automations.rs`: `Automations::rows()` (6 lines).
- `droid/automations/schedule.rs`: `until_next` (Factory's `oyr`/`PPi`) and test `the_next_run_is_worked_out_as_factorys_ppi_does`.
- `droid/bridge.rs`: registers `droid_watch_listeners`; `droid_listed` calls `droid_listeners_listed()` after publishing.
- `plugins-builtin/droid/droid.luau`: `droid.listeners(workstream | fn)`, counted per workstream like `session(chat)`, telling `droid_watch_listeners {workstream, on}`; documented in the header.
- `plugins-builtin/droid/locales/en.json`: `listener.{title, data_sources, no_data_sources, open_agent, flow.{label, connected, stage.<integrations|intake|signals|worker|prs>.{label, detail}}}`, Factory's words (`gMu`, `pMu`, `aFu` in i18n-en.js 11102, 11101, 15781).

**Zeron's file (small hook):** `apps/zgx/src/plugins/grants.rs` line 80: `"droid_watch_listeners"` added to `OWN_ACTIONS`.

## Test status

- Last run: `cargo test --locked --bin zeron-zgx plugins::droid` gave **69 passed, 2 failed** (the baseline was 51).
- Both failures are fixed in source but **not re-run**:
  - `the_page_waits_…`: `published()` indexed `automations["rows"]` on a null `automations` and created an object. It now uses `get_mut("rows").and_then(Json::as_array_mut)`.
  - The new listeners test padded an agent title that the badge rule doesn't trim. Test data fixed.
- No warnings from B11's files; the warnings in the build are pre-existing, elsewhere.
- The Luau changes (`droid.luau`, `en.json`) have not been exercised by any test. The locale keys aren't used yet, so `i18n_tests` wasn't run.

## Findings worth keeping

- **Item 7, next run:** Factory's `Fru` (R:896524-896551) is `nextRunAt ?? (paused ? undefined : jru(schedule, now))`, with id `uuid ?? id`, sorted by `localeCompare`. The GPUI rule (listeners.rs:127) differed twice:
  - it dropped `nextRunAt` when the automation was paused;
  - it had no fallback to the next time from the schedule.
  Followed Factory. `jru` → `oyr` → `PPi` (R:161172-161241) is ported as `schedule::until_next`: `daily`/`weekly`/`monthly` at 09:00 UTC (Monday's for weekly, the 1st's for monthly); for a cron, a minute after now onwards, up to `4*365+2` days ahead, and when both day fields are restricted, either matches. Only the marks read the next run, and they aren't drawn yet.
- **Item 8, glyphs:** zgx's icon set (`ui/ds/icon_svgs.luau`) has no connector logos (it has `bell`, `bot`, `folder`). The only bundled connector mark is `ui/assets/icons/github-mark.svg`, which `ds/github_block.luau:75` draws with `ui.svg { src = "assets/icons/github-mark.svg", tint = "currentColor" }`. Deviation 82 carries over: `Source::glyph()` is "github" for GitHub, else "bell". Whether a plugin's `ui.svg` resolves that src is unverified.
- **Factory gates (new, mirrored):**
  - Badges are computed only while the workstream's Agents, PRs or Automations tab shows (`pcu`'s `enabled` = `Pf`, R:904545-904561); otherwise the map is empty (`hcu`).
  - The configs' folder is polled at `fk.Background` (60 s) only while some agent has a `listenerId` (`gcu`), otherwise not at all (`pcu` R:901965-901990; `E8e` R:738254).
  - So the listeners ask `Pace::Background`. The brief's "15 s while shown" is the Files tab's own pace (`Pace::Shown`), for B12.
- **Factory's flow already leaves stages unselectable when their handler isn't given:** `Occ` R:566129 builds `selectableNodeIds` from the handlers given, and the pane passes `onShowAgents`/`onShowPullRequests` only when it has them (R:883887-883893). So leaving the Agents and PRs clicks out matches a state Factory itself has. `shapes()` publishes `opens` true for intake (Triage) only.
- **Card layout (Factory `Ncc` R:566276):**
  - a row of title ("Listener") and name (tertiary, truncated);
  - the description (secondary, pre-line);
  - "Data sources" label, then the sources (glyph, label, config label tertiary truncated) or "No data sources configured" (tertiary);
  - buttons only if a handler exists (Factory: Secondary Sm with the Bot icon; the brief asks for Zeron's ghost buttons).
  - In the Overview it comes first, before the sections and events (gap 24, R:883650). The Dashboard is a column with gap 16: `[Occ, stats]` (R:883700-883716).
- **Flow tooltip (GPUI, deviation 85):** the stage's detail; for Integrations with sources, `"{detail}\n\nConnected integrations:\n• A\n• B"`. GPUI's label text is uppercase, 10 pt medium, full ink when it opens and muted when it doesn't, in a box with a border and a raised surface.
- **GPUI colours → zgx tokens to choose:** top = surface_raised, left = surface_card, right = surface, outline and slot = border, wall = surface, connector = text_muted at 0.72 alpha, grid = border at 0.14 alpha. For alpha on a token, read `ui.theme.get("<token>")` (a `#rrggbbaa` string) inside `draw` and rewrite its alpha.
- **zgx canvas API** (zgx-script `canvas.rs`): `ui.canvas { draw = function(c, w, h) }`, `ui.path():move(x, y):line(x, y):close()`, `c:fill(path, paint)`, `c:stroke(path, paint, width, { dash = {9, 6}, join, cap })`. Colours are `"$token"` or `"#rrggbbaa"`. Hit areas: `ui.div { absolute = true, left, top, w, h, tooltip = string }` inside a `relative = true` box.

## Open questions for the user

- **Read bound on the new reads:** the shared-folder listing and reads use the proxy's `READ_BOUND` (60 s), the same bound deviations 129/130 put on the automations and workstreams reads. No new deviation row was added (the brief asks for none). The planning session should decide whether rows 129/130 cover it or a row is needed.
- **Button look:** Factory's card buttons are `Secondary`, size Sm; the brief says Zeron's ghost buttons, as the GPUI app drew them. Follow the brief unless the user says otherwise.

## Row 126: new text to write (surgical: replace only row 126's cells)

| 126 | In a workstream's Automations tab on zgx, the Listener card and the listener's data flow above the dashboard are drawn (`auto_pane.luau`, `auto_flow.luau`; the proxy publishes the badges and the laid-out flow). "Open skills" and the flow's Agents and PRs clicks are left out until zgx has the shared folder tab, the roster tab and the PRs tab (findings 5.17, "What the card and the flow can do"); the flow's Agents and PRs stages draw but aren't selectable, as Factory leaves a stage whose handler isn't given (`selectableNodeIds`, R:566156-566160). | The card `Ncc` (R:566276; shown when the automation's `targetSessionId` has a badge, R:883881-883885) with name, description, data sources, "Open listener agent" and "Open skills" (with a folder); the flow `Occ` (R:883707) whose Triage opens the listener agent, Agents filters the roster and PRs filters the PRs tab. | A button that does nothing isn't drawn; those three wait for their tabs. | **user** (2026-11-15: "do what you like"; the session's choice is to build it, since nothing of a Factory feature is dropped); session 16 build, B11 | card and flow built; Open skills, Agents and PRs held until their tabs |

Write the state cell to match what has actually been built by the time the row is written.

## Exact next steps

1. Re-run `pwsh -NoProfile -ExecutionPolicy Bypass -File C:\Users\dashi\AppData\Local\Temp\claude\f4444dd1f2385d75\5eabe282-7553-4b7b-837c-b305af67f55d\scratchpad\cargo-at.ps1 C:\Users\dashi\Documents\daemon-v2\.claude\worktrees\zgx-upstream-merge-349f10\apps\zgx test --locked --bin zeron-zgx plugins::droid`, filtered to `test result|FAILED|panicked|^error`. Expect 71 passed. (If the scratchpad helper is gone: load vcvars64, set `RUST_MIN_STACK=8388608` and `ZERON_DROID_DAEMON_PORT=9`, then run cargo in `apps/zgx`.)
2. Write `apps/zgx/plugins-builtin/droid/auto_flow.luau`:
   - `return function(zeron, droid, P) -> { View = function(listener, session) }`.
   - Draw `listener.flow` on `ui.canvas { w = flow.width, h = flow.height, draw = ... }`:
     - grid lines 0.75 wide in the border token at 0.14 alpha;
     - connectors 1.5 wide with `dash = {9, 6}` in `$text.secondary` at 0.72 alpha;
     - then each node's `draw` ops in order: tones top/left/right/wall to surface tokens, outline/slot to the border.
   - Over the canvas, in a `relative` box: each node's `hit` as an absolute `ui.div` with its tooltip. Words: `zeron.s("listener.flow.stage.<stage>.detail")`; for integrations with a non-empty `flow.integrations`, append `"\n\n" .. zeron.s("listener.flow.connected") .. "\n• A\n• B"`.
   - When `opens` (Triage only): `cursor = "pointer"`, `role = "button"`, `label = zeron.s("listener.flow.stage.intake.label")`, `on_click = function() P.go_to_session(session, listener.title or listener.name) end`.
   - Label boxes from `node.label`: the uppercase `zeron.s("listener.flow.stage.<stage>.label")`, caption size, border, `$surface.raised`.
   - Marks from `flow.marks`: absolute at x, y, size; "github" → `ui.svg { src = "assets/icons/github-mark.svg", tint = "currentColor", w = size, h = size }`, else `Icon { name = "bell", size }`.
   - Wrap it in `ui.scroll` (horizontal) inside a `Surface { kind = "raised" }`, with `label = zeron.s("listener.flow.label", { name = listener.name })`.
3. In `auto_pane.luau`:
   - `Pane.View`: `local listeners = droid.listeners(function() return team_id(teams(), props.chat) end)`, where `team_id` is the row whose `chat == props.chat`, giving its `id`. Pass `listeners` to `detail(row, back, listeners)`.
   - In `overview(row, editing)`: when `row.listener` is set and `listeners()[row.listener]` exists, add the card first, inside a `ui.presence` keyed on the badge's name, description, sources and folder. The card is a `Surface` or `settings.Group`:
     - a row: `Text listener.title` (label) and the name (caption, tertiary, truncated);
     - the description (body, secondary, wrap);
     - "Data sources" (label, tertiary), then each source as glyph + label + detail (tertiary) or `no_data_sources`;
     - `Button { id = "droid-pane-open-listener-agent", tone = "ghost", size = "sm", Icon "bot", zeron.t("listener.open_agent"), on_click = P.go_to_session(row.listener, badge.title or badge.name) }`.
     - No "Open skills" button.
   - In `dashboard(row)`: on the same condition, put `Flow.View(badge, row.listener)` above the stats (column gap `$space.4`).
   - `auto_page.luau`: require `./auto_flow` and pass it to `auto_pane`.
4. Fixture `apps/zgx/ui/droid_automations_pane_fixture.luau`: a copy of `droid_automations_fixture.luau`, but with `provide = { tab = { kind = "droid-automations", data = { chat = "c-lead" } } }` and a slot `class = "plugin-tab plugin-droid"` (zeron.luau 501-519 places tabs at `.plugin-tab.plugin-<id>`).
5. Page test in `page_tests.rs` (helper `page_in`; add `droid_watch_listeners` to the heard actions there):
   - Publish `workstreams = [{ id = "lead", chat = "c-lead", sessions = {"lead", "l1"}, ... }]`, automations from a real `Automations` list (as `the_automations_page_walks_every_screen` does), whose row has `target_session_id` "l1" and `listener` "l1", and `listeners = { lead = { l1 = { name, description, sources, title, flow = listener_flow::shapes(..) } } }`.
   - `droid_rule` answered by `super::call` plus `filtered`; `droid_call` answering `Asked::Session` with `{chat = "c-9"}`; stub `zeron.open`.
   - Click the row, assert the card's texts, click "Open listener agent", assert `droid_call` got `{op = "automation_open_session", session = "l1"}` and `zeron.open` got `{session = "c-9"}`.
   - Open the Dashboard tab and assert the flow (`role:button "Triage"`, or `#droid-pane-flow`).
   - Then publish without `listener` and assert neither the card nor the flow draws.
6. Run `plugins::droid` (it must stay ≥ 51 plus the new ones) and `i18n_tests` (the app's locales are untouched, but run it if unsure).
7. Write row 126 (text above) with an Edit on that row alone in the worktree's `references/factory-deviations.md`. Row 133 belongs to B13.
8. Write the keep-file `docs/zgx/reference/B11-keep.md` (front matter `checked` + `sources`):
   - the reader's interface for B12: `Folders::read_only(reader, &HashMap<space, Pace>, picks)` → `Vec<Start>`, `documents(space)`, `text(space, &doc)`, `truncated(space)`; the bridge's `droid_folders_start` (make it `pub(super)` for B12's reader); B12 adds its own `read_only("ledger", …)` with `Pace::Shown` while the tab shows, and calls it after each listing as `droid_listeners_listed` does;
   - the published shape;
   - the SDK call;
   - item 7 and item 8.
   Then delete this state file and `B11-notes.md` once folded in.
9. Notes for the later in-app check (no app was launched): open a lead's chat, press A on the panel's empty page to open the Automations tab, and pick an automation whose target is a listener agent. Expected:
   - the Overview starts with the Listener card;
   - the Dashboard shows the isometric flow above the stats; Triage opens the listener agent's chat; hovering a stage shows its detail;
   - a listener with a `listeners/<slug>/listener.json` in the shared folder shows its config's name, description and sources (within 60 s of the tab opening).
