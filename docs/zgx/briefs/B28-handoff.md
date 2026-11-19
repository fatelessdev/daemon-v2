# B28 handoff (stopped at the user's request, 2026-11-19)

Worktree `C:\Users\dashi\Documents\daemon-v2\.claude\worktrees\b28`, branch `b28-loops-and-section` (cut from `daemon/droid` at `fed744da`). Scratch notes: `C:\Users\dashi\AppData\Local\Temp\claude\4994893827df6bfc\2350c379-376d-452e-bd18-cd0869d51453\scratchpad\b28-notes.md`; test helper `b28-test.ps1` beside it (sets vcvars, runs `cargo test --locked --bin zeron-zgx $env:B28_ARGS` in `apps/zgx`).

## Commits

None. Nothing has been compiled or run yet, so nothing is green. The first `--no-run` build of the new target was stopped before it finished.

## B28a, the loops pill: written, never compiled or run (uncommitted)

The files:
- **New `apps/zgx/src/plugins/droid/loops.rs`**: a copy of the frozen `crates/ui/src/harness/loops.rs` rules. Its unit tests were not copied (the brief allows one test). It also has:
  - `published(loops, stale, busy) -> Option<Json>`, which gives `{ pill = { summary, running?, tone, pulsing }, count, stale, rows = [{ id, title, prompt, status = { key, cadence, next?, error? }, fires, tone, text_tone, paused, running, busy }] }`, or none when there is no loop.
  - `busy_of(asked) -> Option<(chat, cron)>` for `session_act` with pauseLoop, resumeLoop or stopLoop.
  - The split of words follows Factory: `chat.loopIndicator` strings are worded in the plugin's locales; `Pyl`'s summary, `Wdo`'s cadence and `qdo`'s clock are English in Rust, as Factory writes them in code.
- **`apps/zgx/src/plugins/droid.rs`**: adds `mod loops;`.
- **`apps/zgx/src/plugins/droid/session_watch.rs`**:
  - `Watched.busy: BTreeSet<String>`.
  - New `Sessions::loop_busy(chat, cron, on) -> bool` (whether what's published moved).
  - `entry()` publishes `loops` from `state.loops` and `state.loops_stale`.
  - The module doc is updated.
- **`apps/zgx/src/plugins/droid/automations_bridge.rs`** `droid_answer`: marks the loop busy and publishes before the call, and clears it after the answer (beside the automations `pausing` code).
- **New `apps/zgx/plugins-builtin/droid/loops.luau`**:
  - Placed `after` `hook:chat.composer.head` (reads the chat the way `lead_cards.luau` does).
  - Shown only while `droid.session(chat)().loops` exists.
  - The pill is a secondary sm `Button` with a `Badge.Dot`; its label is "Scheduled loops: {label}".
  - The list is a `ui.popover` (Glass menu, `side=top, align=end`, w 340): an upper-cased header with the count or "Couldn't refresh", `Menu.Rule`, then rows in a `ui.scroll` at most 6×44 tall.
  - Rows are drawn again on a string digest of the rows. Each row has IconButtons (`droid-loop-pause|resume|stop-<id>`), and the Pause glyph is two bars drawn by hand (Zeron's icon set has no pause).
  - A failure shows the toast "Failed to update loop: {why}".
- **`apps/zgx/plugins-builtin/droid/init.luau`**: adds `require("./loops")(zeron, droid)` after `session_commands`.
- **`apps/zgx/plugins-builtin/droid/locales/en.json`**: a new `loops` block, Factory's words from I:12439-12456 plus `update_failed` from I:2963.
- **`apps/zgx/ui/droid_status_line_fixture.luau`**: a `chat.composer.head` div inside each chat's hooked column.
- **`apps/zgx/src/plugins/droid/page_tests.rs`**: `the_status_line_stands_in_its_own_chats_working_word` is extended.
  - It adds a `droid_call` async stub (stopLoop is answered with Err "Cron not found").
  - It adds a final section that drives the real `Sessions` (show, heard with two loops, `published`). It checks the pill's label "Scheduled loops: 2 loops active · every 5m", opens the list, and checks the rows ("every 2h · paused · ran 3×", live first).
  - It then presses Pause and checks that `droid_call` gets `{op: session_act, chat: chat-a, action: {kind: pauseLoop, cronId: cron-a}}`. It plays the bridge with `busy_of` + `loop_busy`, checks that the row's buttons are disabled and then enabled again, and checks that Stop's refusal is toasted.

**Next step:**
1. Build (`$env:B28_ARGS='--no-run'`, in the background: the target is new).
2. Run red with `require("./loops")` removed from `init.luau`. The Luau is read from disk at test time, so this needs no rebuild.
3. Restore it and fix until green. Unverified guesses that may need fixing:
   - Does a ds `Button` take a function `label`?
   - Does `Text` take `tooltip` and `truncate`?
   - Does `ui.scroll` take `h`?
   - Do the popover's build and `role = "region"` behave as expected?
   - Do the tree strings match the assertions?
   - Is the `asked(&window).len() == 1` assumption right? Other pieces now at `chat.composer.head` (`lead_cards`, `mission_mode`) might call `droid_call` first. If so, filter by `op == "session_act"`.
4. Commit naming Factory's source (`Kyl` R:451886-452140, `qyl` R:451632-451880, `Btu` R:873933-874010, placement R:880080-880096). No deviation row is needed.

**Factory, as read for A:**
- Placement: in the composer's `bannerContent`, `justify: flex-end`, `mb: sm`, shown when `zs.loops.length > 0` (R:880076-880096).
- Error: `onError` is `za = showError(err, "Failed to update loop")` (R:875121; `activeSession.errors.failedToUpdateLoop` I:2963). So the toast uses Factory's words, **not GPUI's "Droid: {error}"**, which the brief named. Factory wins.
- Busy: `Btu`'s `p` adds the id to `pendingLoopIds`, then removes it in `finally` and refetches (R:873984-874000).
- Actions: `updateCron` with `paused` or `active`; `deleteCron` (R:874001-874009). `held` is mapped to `paused` (`Rtu` R:873930).

## B28b, the Workstreams section: not started (only read)

**The two open reads, settled from Factory's code:**
1. **No "Show N more".** The `missionV2Sessions` list (`$`, R:1058135-1058146) is every lead (`Q` without the agents in `R`), sorted by `updatedAt` descending, with no slice. It is passed whole (R:1058396 → `missionSessions`). Show-more is drawn only for a Recent group (5.32: `rs && Qd`, R:637370-637381). So GPUI's `SHOWN` cap is dropped, with no deviation row.
2. **The lead's row shows the team's state, not the lead's own.**
   - Each lead's `workingState` is replaced by `sGe(lead.workingState, children's workingStates)` and its `status` is recomputed by `Vwt` (R:1058137-1058144).
   - `sGe` (R:200016-200023):
     - any child in `WaitingForToolConfirmation` wins;
     - otherwise, if the lead is idle or has no state, the first child that isn't idle;
     - otherwise the lead's own state.
   - `Vwt` (R:1057957-1057965): waiting gives Waiting, not idle gives InProgress, idle falls back to its time.
   - The row component takes this rolled-up session (`li(qn)`, R:636818-636880; `metadata: gc = n.get(sessionId)` is `sidebarMetadata`, R:636838 / R:1064331).
   - Before reusing the proxy's `corner` (`droid.rs:964-983`), check it against `sGe`. That is a different rule from the roster's `rLo` order. If it differs, the host should compute `sGe` for the lead's sidebar row.

**Other Factory facts for B (from 5.32, not re-read):**
- Section order Lessons, Pinned, Missions/Workstreams, Recent (`ksn` R:503820); title `Wmo` R:503821-503826.
- The section shows only once the list is known (`Lo` R:639349-639351).
- Section render R:637441-637453.
- Add action "New Workstream" (`qc` R:637037-637043); empty state R:637342-637351.
- Section menu `Zc` R:637045-637085.
- The row's `missionSymbol` is `Gl.get(sessionId)`, with `onMissionSymbolChange` and `onOpenMissionSettings` (R:636866-636880).

**Next step:** follow 5.32 section B items 1-7 (engine/host filing in `apps/zgx/src/sessions.rs`; the hook in `ui/ds/sidebar.luau` near its `Places`/`Section` :139-147 and its drawing :2767/:2846-2886; the symbol on the row; retire the plugin page row and close row 116; one headless sidebar test, red first). Nothing was read in `ds/sidebar.luau` or `sessions.rs` yet.

## Tests

None run. No red or green yet for either piece. The wide run (`plugins::droid i18n chat:: plugins::grants agent_split shell`) has not been run.

## Deviation rows

None touched. B will rewrite and close row 116, and add a row if "Hide section" maps to Zeron's fold.

## Builds

My one background build (`--no-run`) is stopped. The cargo and rustc processes still running on this machine build `C:\Users\dashi\Documents\daemon-v2\apps\zgx\target` (`a_launched_leads_chat_runs_where_its_session_works`). They belong to the other builder in the main checkout and were left alone.
