---
title: A workstream's listeners and shared folder on zgx (the reader B12 builds on, the published shape, the card and flow)
kind: builder's notes (not a finding)
checked: a393ad77c65c1d53269758614fddf174bca66236
sources:
  - apps/zgx/src/plugins/droid.rs
  - apps/zgx/src/plugins/droid/shared_folder.rs
  - apps/zgx/src/plugins/droid/listeners.rs
  - apps/zgx/src/plugins/droid/listener_flow.rs
  - apps/zgx/src/plugins/droid/listeners_bridge.rs
  - apps/zgx/src/plugins/droid/bridge.rs
  - apps/zgx/src/plugins/droid/automations.rs
  - apps/zgx/src/plugins/droid/automations/schedule.rs
  - apps/zgx/src/plugins/droid/page_tests.rs
  - apps/zgx/src/plugins/grants.rs
  - apps/zgx/plugins-builtin/droid/droid.luau
  - apps/zgx/plugins-builtin/droid/auto_pane.luau
  - apps/zgx/plugins-builtin/droid/auto_flow.luau
  - apps/zgx/plugins-builtin/droid/auto_page.luau
  - apps/zgx/plugins-builtin/droid/locales/en.json
  - apps/zgx/ui/droid_automations_pane_fixture.luau
  - apps/zgx/src/plugins/droid/page_tests_b19b.rs
  - apps/zgx/ui/droid_automations_pane_window_fixture.luau
---

Written by B11's builders (2026-11-15). What a later builder needs from B11: the shared-folder reader (B12 builds the Ledger's reader on it), what the proxy publishes for listeners, the SDK call, the pane's card and flow, and what was found on the way.

# A workstream's listeners on zgx

## The chain, end to end

1. **Shared folder, pure** (`droid/shared_folder.rs`): `Folders`, one per proxy (`Proxy.folders`), one listing per folder however many readers. Calls `LIST` = `"ListSharedFiles" { spaceId }` → `{ documents, truncated }`, `READ` = `"ReadSharedFile" { spaceId, documentId }` → `{ document, text? }` or not found. A document is read only for an `(id, version)` not yet read and not on its way; a failed or timed-out read is tried again with the next listing; a failed listing keeps the last one. Since B12: a failed listing (or one that hits the bound) returns `moved: true` once, and the next answered one `moved: true` again, so readers republish; `listing(space)` says `Waiting | Failed | Answered` (only the Ledger reads it, for Unavailable; the listeners' card republishes the same content), `settled(space, d)` whether a version has been read, and `Document.updated_at` carries `updatedAt`. Pace: `Pace::Shown` 15 s (the Files tab itself, Factory `fk.Active`), `Pace::Background` 60 s (`fk.Background`); a folder runs at its fastest reader's pace and stops with none (`tick` → `None`).
2. **Listener rules** (`droid/listeners.rs`): the GPUI `harness/listeners.rs` rules with their tests (`config_slug`, `parse_config`, `badges`, `automations_by_session`, `mark`, `distinct_sources`, `next_run_label`, `schedule_line`, `short_title`, `Stage` + `key()`), plus `Source` (from GPUI `roster::Source`, with `glyph()`). `agent_of_pull_request` was not carried (nothing reads it yet).
3. **Flow geometry** (`droid/listener_flow.rs`): GPUI `harness/listener_flow.rs` minus `dashes` (the canvas dashes `{9, 6}` itself), plus `shapes(&[DataSource]) -> Json` (below).
4. **Proxy** (`droid.rs`): `listening` (workstream lead → plugins), `listen(plugin, workstream, on)`, `read_listeners()` (asks `Folders::read_only("listeners", …, listener_config)`), `listeners(now)`, `configs(space)`, `published()` adds `listeners` and marks automation rows.
5. **Bridge** (`droid/listeners_bridge.rs`): action `plugin.<id>.droid_watch_listeners { workstream, on }` (registered in `bridge.rs`, listed in `grants.rs` `OWN_ACTIONS`, a Zeron file: one word added); `droid_listeners_listed()` runs after every workstream listing (`bridge.rs` `droid_listed`); the folder loop, each listing and each read bounded at `automations::READ_BOUND` (60 s).
6. **SDK** (`droid.luau`): `droid.listeners(workstream | fn)`.
7. **Pane** (`auto_pane.luau` + `auto_flow.luau`, wired in `auto_page.luau`): the Listener card in the Overview, the data flow on the Dashboard.

## The reader's interface, for B12 (the Ledger)

- `Folders::read_only(reader: &'static str, wanted: &HashMap<space_id, Pace>, picks: fn(&Document) -> bool) -> Vec<Start>`: reader `reader` now reads exactly `wanted`; folders it no longer wants are let go. Call it again whenever what's wanted may have changed.
- Hand the `Vec<Start>` to `Bridge::droid_folders_start(starts)` (listeners_bridge.rs, `pub(super)`): it lists now and starts each folder's loop as `Start { space, list_now, start_loop }` says. The loop, listings, reads, bounds and publishing are shared; a new reader writes none of them.
- Read back: `documents(space) -> &[Document]` (`id, path, version, retired, file`, the listing's order; empty before a listing answers), `text(space, &doc) -> Option<&str>` (that version's text once read), `truncated(space)`.
- B12's reader, built so (`progress.rs`, `zgx-droid-ledger.md`): its own `read_only("ledger", …)` with `Pace::Shown` while the Migration tab shows (its picks: the report and documents it draws), called after each workstream listing beside `droid_listeners_listed` (or from it), and on the tab's own show/hide action, as `droid_watch_listeners` calls `listen`. `space_id` is the workstream listing's `spaceId` (`ListMissionsV2`).
- Tests: `shared_folder.rs` (4: only new versions read, a failed read retried next listing, pace switches with shown/not shown, a hung call doesn't block the next).

## What's published

`plugin.<id>.droid` gains:

- `listeners = { [workstream lead session] = { [listener session] = Listener } }`, only for workstreams some plugin shows (`droid_watch_listeners`), as Factory computes badges only while the workstream's Agents, PRs or Automations tab shows (`pcu`'s `enabled` = `Pf`, R:904545-904561). A shown workstream with no listener: `{}`.
- `Listener = { name, description?, sources = [{ key, label ("GitHub"), glyph ("github" | "bell"), detail? (the config's own label) }] (each source once, `oOt`), folder? (`listeners/<slug>`), title? (the listener agent's own title, trimmed), flow }`. A workstream with no `spaceId`: names from the automations aimed at it, else the agent's title; no sources, no folder.
- Each automation row aimed at a listener of any shown workstream: `listener = <its session>`.
- `flow` (`listener_flow::shapes`): `{ width, height (320), grid = [[[x,y],[x,y]]…] (floor lines, 0.75 wide, may run past the edges: clip), connectors = [[[x,y],[x,y]]…] (dashed, 1.5 wide), nodes = [{ stage ("integrations" | "intake" | "signals" | "worker" | "prs"), opens (true for intake alone), draw = [{ op ("fill" | "stroke"), tone ("top" | "left" | "right" | "wall" | "outline" | "slot"), points }] in painting order, hit = { x, y, w, h }, label? = { x, y, w, h } (towers and cabinets) }], marks = [{ x, y, size, glyph }] (top left; one bell with no sources), integrations = [label…] }`, every point in the diagram's own points from its top left.
- The configs' folder is listed in the background (60 s) only while a shown workstream has a `spaceId` and some agent with a `listenerId` (Factory `pcu` R:901965-901990, `gcu`); otherwise not at all.

## The SDK call

`droid.listeners(workstream)` in a build function: `workstream` a workstream row's `id` (its lead session) or a function giving it (followed through `ui.effect` as it changes; nil: none). Counts nodes per workstream and tells the host `droid_watch_listeners { workstream, on }` only on none ↔ some. Returns a function reading `{ [listener session] = Listener }`, `{}` while none or not listed. The pane calls it with the row whose `chat` is the tab's chat.

## The pane

- `auto_pane.luau` `Pane.View`: `listener_of(id)` gives the chosen automation's badge and session live (its row's `listener`, then `listeners()[session]`), passed to `detail` → `overview` / `dashboard`. `with_listener(listener, build)` = `ui.show` (has a badge) over `ui.presence` keyed on the badge's session, name, description, folder, title and sources, so the card and the flow come and go and redraw without rebuilding the detail.
- The card (`listener_card`, `#droid-pane-listener`), first in the Overview (Factory `Ncc` R:566276, first at R:883650): a `settings.Group` like the Schedule's beside it; "Listener" (label) + name (caption, tertiary, truncated); description (body, secondary, wrapping); "Data sources" (label, tertiary) then each source (mark 14, label, detail tertiary truncated) or "No data sources configured"; ghost sm button `#droid-pane-open-listener-agent` with the `bot` glyph → `P.go_to_session(session, badge.title or badge.name)` (`automation_open_session` → `Asked::Session` → `{ chat }` → `zeron.open { session }`). No "Open skills".
- The flow (`auto_flow.luau` `Flow.View(listener, session)`, `#droid-pane-flow`), above the stats in a column gap `$space.4` (Factory R:883700-883716): a `Surface { kind = "raised" }` holding a `ui.scroll_x` (fade 16) centring a `relative` box of the diagram's size, `overflow = "hidden"`, with: the `ui.canvas` (clipped to its size); each mark as an absolute `ui.div` (`$text.secondary`); each node's `hit` as an absolute `ui.div` with its tooltip (Triage's alone is `role = "button"`, label "Triage", pointer, click opens the listener agent); each label box (border, `$surface.raised`, `$radius.sm`, uppercase `$font.size.xs` medium, `$text.primary` when it opens else `$text.secondary`, `$hover` under the pointer when it opens). `Flow.glyph(name, size)` draws a source mark for both the card and the flow.
- Tooltips: `listener.flow.stage.<stage>.detail`; Integrations with sources adds `"\n\nConnected integrations:\n• A\n• B"` (GPUI deviation 85's text; Factory `Tcc` R:565745).
- The flow's Surface and scroll, the face colours and the label boxes' look are this build's choice of Zeron pieces (Factory's `Occ` sits in a bare column of height 320, R:566193-566197); the GPUI app drew the flow in a card too. Words: `locales/en.json` `listener.*` (Factory's `gMu` 11102, `pMu` 11101 for Triage and Agents, `aFu` 15781-15852, `dataFlowFor` for the canvas's label).
- Factory `Occ`'s node labels: `intake` "Triage" and `worker` "Agents" come from the pane (`nodeLabels`, R:566164-566179); the others are the flow's own (`aFu`).

## Canvas facts (zgx-script `crates/zgx-script/src/canvas.rs`, cargo checkout `zgx-d8dd6e15d8b4009f/d391ea7`)

- `ui.canvas { draw = function(c, w, h) … end, label }`; `ui.path():move(x, y):line(x, y):close()`, also `:rect(x, y, w, h, r?)`, `:quad`, `:cubic`, `:arc`, `:ellipse`.
- `c:fill(path, paint, "evenodd"?)`, `c:stroke(path, paint, width, { dash = {…}, dash_offset, join, cap, draw })`, `c:line(x1, y1, x2, y2, paint, width, opts)`, `c:rect`, `c:circle`, `c:text(text, x, y, { size, color, weight, align, baseline, font })` (drawn over the shapes, unclipped), `c:measure_text`, `c:clip(path)` … `c:restore()`.
- Colours: `"$token"` (resolved in the canvas's theme while it draws), `"#rrggbb[aa]"`, or `ui.linear(…)`. A token at an alpha: `@ds/visual_ink`'s `ink.hex({ token = "border" | "muted" | …, alpha })` (its colour words only: `text`, `muted`, `faint`, `accent`, `border`, statuses, `chartN`), read inside `draw` so a theme change redraws.
- Zeron's surface tokens are `surface.sunken`, `surface.base`, `surface.raised`, `surface.overlay` (themes.rs `ROLES`); there's no "card" surface. The flow's faces: top raised, left base, right and walls sunken; lines `$border`.
- `ui.svg { code = "<svg…>" }` exists beside `src`.

## Found on the way

- **Item 7, next run:** Factory's `Fru` (R:896520-896551) is `nextRunAt ?? (paused ? undefined : jru(schedule, now))`, id `uuid ?? id`, sorted by `localeCompare`. The GPUI rule (`harness/listeners.rs:127`) dropped `nextRunAt` when paused and had no schedule fallback. Daemon follows Factory: `automations_by_session(rows, now)`; `jru` → `oyr` → `PPi` (R:161172-161241) ported as `schedule::until_next` (`daily`/`weekly`/`monthly` at 09:00 UTC, Monday's and the 1st's; a cron from the next minute on, up to `4*365+2` days, either day field matching when both are restricted). Only the badges' marks read it, and no zgx screen draws them yet.
- **Item 8, glyphs:** zgx's icon set (`ui/ds/icon_svgs.luau`) has no connector logos (it has `bell`, `bot`, `folder`). The one bundled connector mark is `ui/assets/icons/github-mark.svg` (`ds/github_block.luau:75`). Deviation 82 carries over: `Source::glyph()` is "github" for GitHub, else "bell".
- **Factory's own unselectable stages:** `Occ` builds `selectableNodeIds` from the handlers given (R:566156-566163), and the pane passes `onShowAgents` / `onShowPullRequests` only when it has them (R:883887-883893), so the flow's Agents and PRs without a click is a state Factory has (deviation 126).

## Tests

- Last run (2026-11-16, at B12's commit): `plugins::droid` 87 passed (72 after B11, 51 before it), `i18n_tests` 4 passed; B12 changed two of `shared_folder.rs`'s expectations (a failed listing moves once); the build's two warnings are elsewhere (`src/agents.rs:90`, `src/sessions.rs:858`).
- `cargo test --locked --bin zeron-zgx plugins::droid` in `apps/zgx`: `shared_folder.rs` (4), `listeners.rs` (8), `listener_flow.rs` (6), `schedule.rs` `the_next_run_is_worked_out_as_factorys_ppi_does`, `droid.rs` `a_shown_workstream_publishes_its_listeners_and_marks_their_automations`, and `page_tests.rs` `the_automations_tab_draws_a_listeners_card_and_flow` (fixture `ui/droid_automations_pane_fixture.luau`: the tab in a `.plugin-tab.plugin-droid` slot with `provide = { tab = { kind = "droid-automations", data = { chat = "c-lead" } } }`).

## Not yet seen in the app

No zgx was launched. To check in the app: open a lead's chat, press A on the panel's empty page to open the Automations tab, and pick an automation whose target is a listener agent. Expected:

- the Overview starts with the Listener card; "Open listener agent" opens the listener agent's chat;
- the Dashboard shows the isometric flow above the stats; Triage opens the listener agent's chat; hovering a stage shows its detail; Integrations lists the connected sources;
- a listener with a `listeners/<slug>/listener.json` in the shared folder shows its config's name, description and sources within 60 s of the tab opening;
- the GitHub mark draws in the card and on the slab: a plugin's `ui.svg { src = "assets/icons/github-mark.svg" }` resolving is unverified (if it doesn't, the mark is blank; `ui.svg { code = … }` is the way round it);
- the faces read as a solid in light and dark (the surface tokens' choice), and the floor's grid is clipped to the diagram.

## A stage is one hover target (B19b, B19f)

- `auto_flow.luau` `Stage` (a `ui.component`): one `droid-flow-stage droid-flow-<stage>` div at the footprint (`hit`), carrying the tooltip, Triage's role/label/focus/click, and `on_hover`/`on_focus`/`on_blur`. Inside: a clear box over the union of the label box and the footprint (Factory's `$hitX/$hitY/$hitWidth/$hitHeight`, R:565640-565792), then the label row (`.droid-flow-label`, `pointer_events = "none"`), at opacity 0 while the stage is hovered or keyboard-focused (R:564991-565033). The label has no tooltip or click of its own; a click on it reaches the stage through the clear box. `:focus-visible` is approximated as focus that came while the pointer was off the stage.
- Factory's tip anchors to the node's own box (`vcc` R:564928), side top, align center, `sideOffset: 2 * scale` (`zf` R:72526-72552, R:565654-565765). Its `delayDuration: 0` is not copied: zgx's hover delay stays (row 164).
- **Selectors:** the stage `role:button "Triage"` (the others have no role: `.droid-flow-intake` etc.); the label `droid-pane-flow >> "TRIAGE"` or `.droid-flow-label`.
- **Tests:** `page_tests_b19b.rs` `dashboard(w, h)` opens a listener's Dashboard in the window fixture (the flow lands at (772, 250) against R27's measured (774, 247)) and records `droid_call`; helpers `tip_showing`, `rest_away`; tests for the Triage tip's place, the label hiding, and label-to-tower moves keeping one tip. `page_tests.rs` `the_automations_tab_draws_a_listeners_card_and_flow` measures the tip against the footprint.

## The hover look (B19g, `67ad5147`)

- **State lives in the flow.** `Flow.View(listener, session)` returns `FlowView`, a `ui.component` holding `lit = ui.use_state({})` (stage key → true). Each `Stage` calls `props.light(stage, on)` from `on_hover`, `on_focus`, `on_blur` (on = hovered or keyboard-focused). The canvas `draw` reads `lit:get()` and `ui.theme.current:get()`, so it repaints on either.
- **The parts come from the proxy.** `listener_flow.rs` `shapes` tags each draw op with `part`: tower or slab `face` ×3, `edge` ×3, `level` ×3 (towers only); cabinet `rim` ×2, `face` (floor), `slot` ×5, then per wall `face`, `wall_edge`. Its unit test pins the order.
- **Drawing lit** (`paint(c, node, lit)`, Factory's `vcc` R:564991-565033): `face` and `wall_edge` brightened; `edge` and `level` 1.5 wide in `color-mix(border.strong 58%, text.primary)` (premultiplied, the local `mix`); `rim` and `slot` unchanged. Lit stages are painted last (Factory's `z-index: 8`).
- **Brightness on glass** (option B, `decisions.md` session 29): the backdrop grey B is `background` taken opaque with `surface.raised` over it (dark ~26/255, light ~253/255). A colour (grey g, alpha a) reads `B + a(g − B)`; the lit target is `min(1, 1.18 ×` that`)`, drawn as white at `(want − B)/(1 − B)` or black at `(B − want)/B` (`ink_for`). Light-theme faces go about opaque white.
- **The slab's marks:** the mark div's `color` is a function: `$text.secondary` at rest, `ui.raw(<hex>, why)` while `integrations` is lit (a node style refuses a bare `#hex`). Brightened as seen on the slab's top face at rest, drawn over the lit face.
- **Cursor:** a stage that doesn't open takes `cursor = "help"` (R:564925), else `"pointer"`.
- **Still differing from Factory (no rows):** the look switches at once (Factory eases out over 100 ms, R:565035-565110; a canvas command has no transition); it comes on at hover while the tip waits zgx's delay (row 164); tower rings draw at full outline (Factory `[data-node-level] { opacity: 0.72 }`, a resting-look gap).
- **Tests:** `page_tests_b19b.rs` `hovering_triage_lights_its_faces_and_edges_and_rests_after`, `hovering_signals_lights_its_floor_and_walls_not_its_rim_or_slots`, `hovering_the_slab_lights_its_marks`, `a_stage_without_a_click_shows_the_help_cursor` (helpers `drawn`, `stage_ops`, `stage_now`, `seen`, `assert_brightened`).
