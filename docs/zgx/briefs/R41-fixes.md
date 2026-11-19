# R41's fixes (session 43)

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Follow `briefs/README.md`, "Every brief". Read `AGENTS.md`, the index of `MEMORY.md`, `docs/zgx/HANDOFF.md` (the top and "How the user wants the work done", "Know before building"), then `briefs/R41-in-app-check.md` whole (its Result and "For the next session" are the bug reports), and `briefs/R39-fixes-handoff.md` (C, the attention card, D).

Two builders run at once, on different checkouts. Each touches only its own files and commits only them (`git add <paths>`, never `git add -A`). Name scratch scripts after your part (`r41a-*`, `r41b-*`).

## Rules for both

- Factory is the spec (AGENTS.md "Factory is the spec"): where a fix chooses behaviour (a header state, a default mode), find Factory's code first (`references/re/factory-re/`, `references/re/factory-map.md`, then `droid/`) and name it in the commit. Where Factory has no answer, stop and say so in your report; don't invent.
- Testing rules (AGENTS.md): each fix gets the one test that would have caught it, red on the unfixed code, then green. No sleeps, no reruns-until-green.
- Builds: PowerShell with vcvars64 loaded, `RUST_MIN_STACK=8388608`; zgx tests from `apps/zgx`: `cargo test --locked --bin zeron-zgx <filters>`. Before handing back, run the wide run `plugins::droid i18n chat:: plugins::grants agent_split shell sidebar sessions palette` (408 passed, 2 known failures at HEAD: `a_tab_carried_near_an_end_of_its_strip_scrolls_it`, `a_dragged_sidebar_edge_builds_no_list`). Don't hand back before your tests have run.
- You may run a real Droid headless (`bun .claude/skills/verify-droid-harness/drive.ts`, `serve.ts`, the `wider/` scripts) to reproduce. Don't drive zgx's UI with screenshots; the planning session runs the Haiku recheck after you. Never touch port 37643 (the user's Droid).
- Every deviation from Factory gets its row in `references/factory-deviations.md` in the same commit. Commit messages say how the change was verified and end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Keep "Status" below up to date every ~10 minutes (your part's line only). Check `mcp__ccd_session_mgmt__get_usage`; if the 5-hour window passes 85%, stop, write Status and hand back.

## Part A (main checkout `C:\Users\dashi\Documents\daemon-v2`, branch `daemon/droid`)

1. **A seeded lead never shows in the sidebar's Workstreams section, nor in the palette** (R41 item 2). Repro in R41's notes: `r26_seed.ts 7042 <W>`, launch, wake the lead (`b5_wake_lead.ts`, scripted `WS_SPAWN_RUNNER`). R40's lead did show. Find out which it is: zgx doesn't pick up a workstream Droid creates or lists after the engine starts (the listing asked once? `apps/zgx/src/plugins/droid.rs` `workstreams()` ~893 and whoever feeds it `listing`), or the rig's seed isn't a workstream Daemon lists (then fix the seed). Also judge candidate 2 in `R39-fixes-handoff.md` (a lead's session matched to the *first* chat holding it), since the attention card reads `workstream_of` for the shown chat. Fix the real cause; Factory's desktop app is the spec for when its workstream list refreshes.
2. **Rig:** fix `b5_wake_lead.ts`'s import path (it pointed at a removed worktree; find the file under `.claude/skills/verify-droid-harness/`, git-ignored). Make R41 item 5's loops check possible: the loops proof session (`r26_droid.ts <P> loops <W>`) must be a chat the app lists, or say how the checker opens it.
3. **Design lint** at `apps/zgx/plugins-builtin/droid/lead_cards.luau:129` (`pb = 6`, `gap = 6`): use the spacing tokens zgx's lint asks for.
4. **Tests for the timer fixes** of `d33cc56f` that were left untested: the Agents tab (`lead_cards.luau` ~104-108) and the files link (`files_link.luau` ~80-89), each opening after a burst of frames (see how `page_tests_b24` tests C's `mission_tab.luau` fix). If a page test can't publish two frames before the next one, extend the fixture rather than give up; if that's truly impossible, say why.

Your files: `apps/zgx/src/plugins/droid.rs` and its tests, `lead_cards.luau`, `agents_tab.luau`, `files_link.luau`, the sidebar's Workstreams section, the rig scripts. Not the mission files (Part B's).

## Part B (worktree `C:\Users\dashi\Documents\daemon-v2\.claude\worktrees\r41b`, branch `r41b`, cut from `daemon/droid` HEAD)

Work only in that worktree. It builds cold the first time; let it.

1. **C, worse than R40:** after a relaunch, an accepted mission's chat shows **no Mission details tab and no mission header** (R41 shot 23; R40 still had the header). Repro in R41's notes. First check whether the chat opened is the orchestrator's (the header is placed at `chat.transcript.head`, so no header means the plugin sees no mission in that chat at all); then the opener (`mission_tab.luau`, fixed for a burst in `2e454282`). The path on load: `hydrate_droid_mission`, `crates/engine/src/sessions.rs` ~5510-5526, the plugin's `mission_watch` (`reference/zgx-droid-missions.md`; check it's fresh). A test that relaunches (a fresh engine/proxy over the saved chat) and asserts the mission is seen.
2. **The mission header stays "AWAITING INPUT" after Approve Mission** (R41 item 5; the title updates). Find Factory's header states and what moves them after acceptance, and mirror them (`mission_header.luau`).
3. **A new chat starts with Mission mode on** (the Access chip read "Low Autonomy Mission"). Check Factory's default mode for a new session and what Daemon's B24e (`6f4c32e3`, hook `chat.composer.modes`, `chat_modes.luau`, `mission_mode.luau`) does; fix it to Factory's.

Your files: the mission files (`mission_*.luau`, `apps/zgx/src/**/mission*.rs`, `crates/engine` and `crates/harness` mission paths), `chat_modes.luau`, the composer's modes. Not Part A's.

When done, commit on `r41b` and report; the planning session merges it into `daemon/droid` and removes the worktree.

## Status

- A: done (session 43). Item 1: not the app (the listing refreshes; Droid lists and finds the seeded lead); the section draws only leads a chat holds (B28b) and the seed makes none: rig fixed, palette word printed; open question on Factory listing unheld leads in the report. Item 2: rig fixed (git-ignored). Item 3 `84336e84`, item 4 `0ec3bff2` (files link untestable, see commit), keep-file `d8e8ebb9` (`briefs/r41a-keep.md`). Wide run 408 passed, 2 known.
- B: **done** on r41b (`d498ed9f`, `04f8cd8a`, keep-file `dc8317c6` `briefs/R41b-keep.md`); wide run 409 passed, 2 known failures. 1 FIXED `d498ed9f`: `droid.luau` `per_team` armed its tell with `ui.after(0)` inside the caller's effect and marked the ask first, so a burst of publishes dropped it for good and `droid_watch_mission` was never sent (C's class); red/green in page_tests_b24's header test. The same helper backs the roster's watch (`droid.roster(workstream_of(...))`), so A's attention card may share it. **Part A: `droid.luau` `per_team` changed in r41b; please leave it.** 2 not a bug: Factory's live header also reads AWAITING INPUT after Approve (store state null until `mission_state_changed`, `j0d` R:712990; Droid sends none at acceptance). 3 FIXED `04f8cd8a`: the new-chat page recalled `missionMode`; Factory never recalls Mission (`czd` R:846018); red/green. Not checked in the app. **Follow-up (main checkout, the user's "match Factory on reopen"):** a shown mission chat is read again from Droid through `load_session` (engine `WatchMission` → `reload_droid_mission`, R:103381-103393), `26417de4`; red/green in `zeron-engine` `a_reopened_mission_chat_reads_droids_mission`. Both keep-files (A's and B's) merged into `reference/` (missions, workstreams, plugin-ui) and deleted.
