# R39 fixes: handoff (session 42, final)

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. The brief: fix R39's bugs A-D (`R39-in-app-check.md`, Result). Evidence: `.claude/skills/verify-droid-harness/evidence/20261119T124224Z-r39-in-app/`.

| Bug | State | Commit |
|---|---|---|
| A "Interrupted" on a waiting agent | **Fixed**, red then green | `9a67d6ed` |
| B agent fold inside Zeron's work group | **Not a bug** (Zeron's compact mode, a setting) | none |
| C Mission details tab not reopened after a relaunch | **Fixed**, red then green (session 42, after R40); the trace removed | `2e454282` |
| D no mission header right after acceptance | **Unconfirmed** | none |

## A: a waiting agent's chat read "Interrupted". FIXED `9a67d6ed`

- **Cause.** View Agent opens the agent in a split beside its lead (`agents_tab.luau` `open_agent` → `ui/screens/shell/agent_split.luau`; shot 13 shows the two panes). In a split the chat page isn't made (`ui/screens/shell/page.luau` ~303-307, `ui.show(not grouped, view)`). Every pane is a `LaneTab` with `split = true` (`page.luau` ~1612-1626). The only elements with `hook = "chat.transcript"` and `"chat.transcript.head"` were on the chat page (`ui/screens/chat/session.luau` ~261-272), so in a split no plugin place existed.
- **What that broke.** The Droid status line (`plugins-builtin/droid/status_line.luau`, at `hook:chat.transcript`) was never placed for the agent. Nothing told the turn foot that Droid was waiting, so `turn_glue.luau` read `live = false`, and after 15 s the turn rule said "Interrupted". The same loss hit every plugin place in any split: the Plan tab's opener, typed-command results, the files link, and the mission header.
- **Why R35's test passed.** Its fixture (`ui/droid_status_line_fixture.luau`) builds the hook by hand, as session.luau does, and never goes through a split.
- **Fix.** In `ui/screens/chat/lane_tab.luau`, the body column carries `hook = "chat.transcript"`, with a first child `ui.div { hook = "chat.transcript.head" }`, only when the lane is a split pane (`split`). The session is already provided there. A panel's side chat gets no hook, since it isn't a page. In a split the page isn't made, so no chat is placed twice. This is a small hook in Zeron's file. The words stay Factory's (`Svl` R:446657, `xla` R:317070, I:13096), so no deviation row.
- **Test.** `agent_split_tests::a_roster_click_opens_the_agent_beside_its_lead_with_the_leads_panel` (real shell, real split) now loads a plugin (`PLACES`) that places a node at each hook, reading its session. After the roster opens g1 beside a3, the panes hold `transcript-a3`, `transcript-g1`, `transcript.head-a3` and `transcript.head-g1`, once each.
  - Red without the fix: `left: []`. Green with it.
  - The status line's page test still passes.
  - The shell fixture's chat page shows only "loading" (`#chat-session-loading`), so the test can't check the page case. It checks only the split, which is the bug.
- `split_tests` has 7 failures **with and without** this change (the same 7, checked with the change stashed): `a_divider_bounces…`, `a_side_giving_way…`, `a_dragged_sidebar_edge…`, `a_dragged_edge_reflows…`, `the_side_opened_wins…`, `resizing_split_panes_costs…`, `what_is_being_read_stands_still…`. They were already failing, and only the sidebar one is in the wide run's filters.

## B: the agent fold inside "Worked for 1s". NOT A BUG

- **Factory.** `m0l` (R:441815-441906) turns a turn's tool group into items, and each is pushed as its own message-stack row (R:445151-445230). The agent fold is `mission-agent-group` (`Rz` R:441656), drawn by `NZt` with `defaultOpen: true`. Factory has no fold over a whole turn's work: it groups only runs of exploration ("Explored …", `toolSummary` I:11888-11920) and tasks.
- **Zeron.** "Worked for 1s" is Zeron's **compact transcript**, a Settings → General switch (`prefs.compact_transcript`, `ui/screens/settings/prefs.luau:42`, off by default). It folds a finished reply's whole work, every tool row and thought, into one group (`apps/zgx/src/chat.rs` `compact_blocks` ~4933). Opened, the group holds the reply's ordinary blocks, including Factory's fold.
- Shot 16 shows the fold reading right inside: "Started 1 agent / New agent Asker". The test data folder has compact mode on from earlier runs. With it off, `blocks_of` draws the fold as its own row (B17d, `chat::tests::a_leads_agent_tools_fold_as_factorys_runs`).
- Unchanged. For the next check: either turn compact mode off first, or expect the fold inside "Worked for".

## C: Mission details tab not reopened after a relaunch. FIXED `2e454282`

### The cause and the fix (session 42, after R40)

- **The drop was in the opener, before the host.** `mission_tab.luau`'s opener set `opened = true`, then deferred the open with `ui.after(0)` inside its `ui.effect`. zgx gives a timer made in a running effect to that effect and drops it before the effect runs again (zgx `crates/zgx/src/reactive.rs` `Runtime::own`: "dropped before that effect runs again"; `crates/zgx-script/src/node.rs` `ui.after`: timers "live as long as what made them"). At launch the mission's frames come in a burst, so the effect ran again (and returned early, `opened` set) before the next frame: the timer was dropped and the tab never asked for. Hence R40: the log line once at launch, no tab, a closed panel. Right after approval the next frame came later, so the timer fired.
- **The fix:** the open is marked inside the timer (`if opened then return end; opened = true; M.tab(...)`), so each run re-arms it until a frame passes. The host, `screens/plugins`' `run` and `screens/panel` were not the drop (the probes in the deleted `r39c-probe.patch` showed the panel keeps a tab asked early).
- **Test:** `page_tests_b24`'s mission tab test now sets a ready frame and a moved frame before the next frame. Red on the old opener ("opened once: []", the log line printed), green on the fix.
- **The same flaw elsewhere, FIXED `d33cc56f`** (each guard set inside its timer; the Plan tab test in `page_tests.rs` red then green; lead_cards and files_link untested, no page test publishes two frames before their next frame; wide run 408 passed, 2 known failed): a deferred open made inside an effect, its guard set before the timer fires: `plan_pane.luau` ~433-447 (`announced[x.request] = true`, then `ui.after(0, panel.open_tab …)`: a `reviews()` change in the same frame drops the Plan tab's open), `lead_cards.luau` ~104-108 (Q6's Agents tab auto-open: `seen` updated, then `ui.after(0, agents_tab)`), `files_link.luau` ~80-89 (`seen = link.n`, then the open).

### Before the fix (kept for the record)

- **Not A's cause.** Shots 35-37 show the mission chat alone on its page, not in a split. The header (`hook:chat.transcript.head`) came back after the relaunch (36). The panel was closed after the relaunch (36), and opened by hand it showed its home (37), with no tab strip. So the Mission details tab was never added to the chat's panel state. (A tab added while the panel was closed would have shown when it opened.)
- **Read, no gap found.**
  - The opener (`mission_tab.luau` ~359-395, at `hook:chat.composer.head`) reads the composer's provided `session_id` (a computed). It is built again as the session changes (`zeron.luau` ~426-480 `Guard`: states naming one thing rebuild).
  - `zeron.context("panel")` is `{ session = <chat> }` (`zeron.luau` ~262-275, 308-330).
  - `open_tab` is checked by the host (`src/plugins/mod.rs` ~2612, "panel.tabs"), then a `panel_tab` request (`fn request` ~1941; `ui/screens/plugins/init.luau` ~301-385, `done` is a plain state, not kept).
  - That calls `Panel.open_plugin_tab` (`ui/screens/panel/init.luau` ~562-601) → `state.key` (`state.luau` ~83, `chat:<lead_of>`) → `state.open`, then `view.set_files(true)` (`ui/screens/shell/view.luau` ~79).
  - Panel state isn't kept across launches (`state.luau:56`, `view.luau` `shell_panel_open`), and nothing restores it later.
  - `plugin_tab_close.luau` closes only by key.
  - The headless test `page_tests_b24` (opens once, on ready) passes.
- **Also seen:** in R39 the tab didn't show right after acceptance either (35: panel closed, no tab). In R37, on the same flow, the header and the tab both showed (R37 06b).
- **Trace `964d0bec`.** The opener prints `droid: mission: opening Mission details of <orch> from <chat>` as it decides to open. Nothing else changed.
- **Next check.** After the relaunch, open the mission chat, then look in the test zgx's stderr and stdout for that line.
  - No line: the opener never fired. Then look at `mission_of` / `mission_watch` "ready" on the composer's session, versus the header's session on the page.
  - A line but no tab: the request was lost between `plugin.droid.open_tab` and `state.open`.
  - The fastest repro after that is a headless test on `shell_fixture.luau` with the real Droid plugin's opener.

### C after R40 (session 42, stopped near the context limit; not fixed)

- **R40 narrowed it** (`R40-in-app-check.md` Result; evidence `20261119T134846Z-r40-in-app/`, `checks.md` lines 75-93, shots 43-45):
  - Right after approval the tab opened by itself (43).
  - After the relaunch, the opener's line fired once at launch, before any click (stderr line 36, `… of e692e389… from e692e389…`).
  - Yet the panel was closed, and opened by hand it showed its home with no tab (45).
  - So the request is lost after the plugin asks: somewhere between `plugin.droid.open_tab` and the panel's state, or the tab is added and lost afterwards.
- **Ruled out headless** (both green on today's code, so neither is the bug; kept as `docs/zgx/briefs/r39c-probe.patch`, not committed as tests):
  1. `Panel.open_plugin_tab("a3", …)` on the shell fixture at launch, with the route at home, then a3 opened and the panel opened: the tab is there.
  2. Launch, open a3, close; relaunch with the same storage (a3 restored); at frame 1 the same call; then the panel opened: the tab is there.
  So `screens/panel` (`open_plugin_tab`, `state.key`/`state.open`) keeps a tab asked before the chat's page or panel exists, at least on the fixture's timings.
- **Left to check, in order:**
  1. The host half at launch: `src/plugins/mod.rs` `open_tab` (~2612, `self.item(plugin)`, `may("panel.tabs")`, `surfaces::tab`) → `fn request` (~1941) → `ui/screens/plugins/init.luau` ~434-449 (`done` is a plain `ui.state`, not kept across runs; zgx `persist.rs`) → `run` → `pcall(require, "@app/screens/panel")` (~382; a failure there is silent). A one-line `print` in that `pcall`'s failure branch, and in `open_plugin_tab` when `state.key` gives nil, would show which.
  2. Whether the panel's key moves after launch: `state.luau` `lead_of` (~70) reads `sessions.now.children`. If the mission chat is listed there as an `agent` or `worker` child once the sessions load, a tab opened under `chat:<id>` would later be looked up under `chat:<parent>`.
  3. Whether a later launch step resets the panel: `front.ps1`'s fit (`ui/screens/shell/fit.luau`), or a script reload (`templates/.live`) remaking `screens/panel/state.luau`.
  - The fastest proof is a page test in `src/plugins/` with the real Droid plugin and the real host (`page_tests_b24`'s `page_in`), asking the opener before `screens/panel` has been required.
- **The log line** (`964d0bec`) stays until C is fixed. Zeron's own openers don't log, so remove it with the fix.

## R40 item 2: the lead's attention card didn't draw. NOT FOUND (diagnosed from code and evidence only)

- **What R40 saw** (`checks.md` lines 37-47, shot 15): after WS_SPAWN_ASKER, Droid had Asker in `waiting_for_tool_confirmation`, and the lead's sidebar row had the question mark. `#droid-lead-cards` was there (660x6, empty) for over 2 minutes: so `lead_cards.luau`'s node was placed at `chat.composer.head`, but both `card()` and `line()` were nil. Both read `droid.roster(workstream_of(teams, lead))` (`agents_tab.luau` ~105): the plugin had no ready roster for the shown chat's workstream.
- **Ruled out:**
  - `9a67d6ed` (R39 A, the only plugin-place change between R39 and R40): it adds hooks to a split's panes only; the lead wasn't in a split.
  - `964d0bec`: a print.
  - The card's own code: unchanged since R35/R39 drew it (`git log` on `lead_cards.luau/.rs`, `roster*.rs`, `agents_tab.luau`, `droid.luau`).
  - C's flaw: the card is a `ui.show` on `card()`, not a deferred open.
- **Candidates, not confirmed:**
  1. **Bug E in the same frames.** The "duplicate virtual list child key" banner was up from shot 12 on, before item 2 (15). R39 drew the card without it. Fixed since in `bdae131a`.
  2. **The chat shown isn't the one the lead's row is matched to.** `droid.rs` `workstreams()` (~897) maps a lead's Droid session to the *first* chat holding it (`chats.iter().find`). The rig's "Release train" was seeded many times, and the inspector opened the lead through ⌘K. If two chats hold one Droid session, `workstream_of` gives nil for the other, and so do the card and the line, while the sidebar's mark (from the session's status) still shows.
- **Next check (R41):** spawn Asker from the lead opened through its Workstreams row. If the card is still missing, read `plugin.droid.droid`'s `workstreams` (the row's `chat`) against the shown chat's id.

## D: no mission header right after acceptance. UNCONFIRMED

- Seen once (shot 35, taken right after the inspector's click). Its `find` searched for "awaiting approval", "Resuming" and "Pause". The header in the AWAITING INPUT state contains none of those words, so only the picture counts.
- **The path.** Droid's `mission_*` notifications become `AgentEvent::Mission` (`crates/harness/src/droid/mission.rs` header). The engine writes them into the chat doc (`crates/engine/src/sessions.rs` ~5510-5526), and the plugin's `mission_watch` is ready on that doc. `hydrate_droid_mission` is only for a chat bound to a mission started elsewhere (R38's handoff, bug 3). Nothing on that path waits for a reload. R37 saw the header right after acceptance on the same flow.
- The test engine's log has no mission lines (the driver doesn't log them).
- Not changed. **Next check:** after Approve Mission, wait about 5 s before the shot. If the header still doesn't show, and the opener's trace line is missing too, C and D share a cause: the mission isn't "ready" in the live session.

## Builds and runs

- Wide run `plugins::droid i18n chat:: plugins::grants agent_split shell sidebar sessions palette`: 408 passed, 2 failed (the two known).
- After C's fix (`2e454282`): the same wide run, 408 passed, 2 failed (the two known: `a_tab_carried_near_an_end_of_its_strip_scrolls_it`, `a_dragged_sidebar_edge_builds_no_list`). Both binaries rebuilt (no non-test Rust changed: each build was already current).
- Rebuilt for the next in-app check: `apps/zgx` `cargo build --locked --bin zeron-zgx`, and the root `cargo build --locked -p zeron --bin zeron-engine` (no engine source changed).
