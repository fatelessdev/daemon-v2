# Moving Daemon to zgx: handoff

This folder is the shared notes of the move from GPUI to zgx, Zeron's Luau interface in `apps/zgx`. Several sessions on several accounts work from it, so it is split by who edits what: this page is short and always true as of now; everything else is a file per topic (index at the end). Section numbers used in these notes (4.4, 5.6, R8, Q11) are kept; the index says which file holds each. Finished briefs, builders' handovers and closed findings were deleted on 2026-11-15 (session 17, the user's word); they are in git history, and `status-log.md` names them.

## Handoff prompt (paste this, or just point a new session at this file)

> You are continuing Daemon's move from GPUI to zgx. Read `AGENTS.md`, the index of `MEMORY.md`, then `docs/zgx/HANDOFF.md` whole. Then read only the files its "Do next" step names.
>
> **State as of 2026-11-19, session 43: R41's findings fixed headless (`briefs/R41-fixes.md`); R42, their in-app recheck, is running or done (`briefs/R42-in-app-check.md`, read its Result).**
>
> - **Fixed in session 43** (two Opus builders, reviewed; wide run 409 passed, the 2 known failures):
>   - R41 A: the seeded lead was a rig gap, not an app bug (the section lists only leads a chat holds; the user kept that, **deviation 218**). The rig prints `find` words; `wider/b5_wake_lead.ts` fixed; the loops proof is named and findable. `84336e84` the lead cards' lint; `0ec3bff2` the Agents-tab burst test (the files link can't be tested: no input tells the versions apart).
>   - R41 B (merged `37cc069b`): `d498ed9f` the mission watch's ask survived no burst (C: no header, no tab after a relaunch); `04f8cd8a` a new chat never starts in Mission (Factory `czd`); the header's AWAITING INPUT after Approve is Factory's too (Droid sends no state on accept). `26417de4` a reopened mission chat reads Droid's mission (`load_session`, the user's "Match Factory on reopen").
>   - Notes: B28's keep-file merged (`reference/zgx-droid-workstreams.md`, loops in `zgx-droid-session-watch.md`); R41's keep-files merged (`c6d629a2`). B27's was already merged in session 41.
>   - Left to Zeron (`decisions.md`, session 43): the palette keeping its query, the lint at `updates.luau:861`.
> - **The user's decision (session 43): retire GPUI with upstream.** Upstream deleted `crates/ui` (`fee8cfa1`); the merge takes that, so Daemon's frozen GPUI harness mode goes too (git history keeps it). No more GPUI Daemon installs until zgx is packaged.
>
> **Next:**
> 1. **R43, a short in-app recheck** (Haiku): R42 item 2 (New Mission, then New chat: no Mission; fixed `e95ffc0e`), item 5 (no `plugins-builtin/droid` design lint; `loops.luau` fixed `8aaad7a1`), and **R41 item 2 for real**: make the lead through **New Workstream in the app** (the palette binds a Droid-made session as a plain chat, never a lead: R42 item 1), then `WS_SPAWN_ASKER` from its Workstreams row: the attention card, the Agents tab by itself, View Agent, A's waiting words. Take R42's rig notes: run `zgx-test.ps1` launch with output to a file or in the background (it holds stdout); after a relaunch the last chat comes back active; Escape twice closes the palette.
> 2. **The upstream Zeron merge** (168 commits, `upstream/main` `c5f65ea0`). Dry run (`git merge-tree`): 15 content conflicts (Cargo.lock; zgx `chat.rs`, `main.rs`, `plugins/preview.rs`; ds `activity`, `composer` (4), `transcript`; screens/chat `composer` (2), `lane_tab`, `session`; `templates/zeron-v2/.base.json`; engine `sessions.rs` (2), `titles.rs`; harness `lib.rs`; rpc `lib.rs`), 35 modify/delete in `crates/ui` (take the deletion), 125 "file location" (Daemon files added under `crates/ui`, which git wants to move to `assets/` or `crates/mobile/`: drop them all; zgx uses none of Daemon's `crates/ui` icons). Only `apps/zeron` links `zeron-ui`. Same change: rewrite AGENTS.md's "Native, not a wrapper" GPUI paragraph (load the `writing-for-agents` skill first), memories `install-new-builds` and any naming `crates/ui/src/harness` as the reference. Check upstream for overlaps with Daemon's pieces (AGENTS.md "Overlaps"): idle agents stopped after 30 s/2 min (Droid leads and agents?), the new Auto access mode vs Daemon's autonomy chip, the background band for commands left running vs B9, plugins loaded with the window at a relaunch.
> 3. Then the never-ticked items left in "Do next" and the backlogs.
>
> **Earlier in session 42:**
>
> - **Done in session 42** (two Opus builders in parallel, both reviewed):
>   - **B28 merged** into `daemon/droid` (`f4432f7a`): `bc374114` the loops pill (B28a), `e2c791d9` the sidebar's Workstreams section after Pinned (B28b, hook W1 in `ui/ds/sidebar.luau`; the old Workstreams page retired; row 116 closed, row 217 added). The keep-file is `briefs/B28-handoff.md` (merge it into `reference/`). Its worktree and branch are removed.
>   - **R38's fixes settled** (`briefs/R38-fixes-handoff.md`): bug 6 fixed (`453c16ad`, the palette lists each id once). Bug 2 is not a Daemon bug: the test window filled the whole monitor, so the approval bar sat under the taskbar; `front.ps1` (git-ignored) now fits the window to the work area, not yet run. Bug 3: no gap found in the code, so it goes to the in-app check.
>   - **Open for the user:** row 217. The Workstreams section has Zeron's title (it folds), with no Factory "…" menu (Hide section, New section). That was the builder's call, not the user's. **Decided: the user kept Zeron's fold (session 42); row 217 updated.**
> - **R39 ran** (the round's in-app check, `briefs/R39-in-app-check.md`, Result checked against the shots). PASS: the Workstreams section, its "+", its fold, the team's state, the handoff, Mission mode, the header after a reload. **Bugs to fix:**
>   - (A) a waiting agent's chat reads "Interrupted";
>   - (B) B17d's fold hides in Zeron's work group;
>   - (C) the Mission details tab doesn't reopen after a relaunch;
>   - (D) maybe: no mission header until a reload.
>
>   **Rig fixes:**
>   - `front.ps1` parks the cursor in the screen's corner, which shows the user's auto-hidden taskbar over the composer's chip row and the panel's foot. That alone was R38's bug 2 and R39's BLOCKED 6a-c.
>   - `MAKE_LOOPS`: Droid didn't offer the scripted model its Loop tool.
>   - The seed's folder isn't a project for New Workstream.
>
>   Then rerun the BLOCKED items (2 loops, 5 worktree lead and palette, 6a-c).
>
> - **R40 ran (session 42; `briefs/R40-in-app-check.md`, Result checked against shots 12, 15, 45).**
>   - **Pass:** the loops pill, the worktree lead and its archive guard, the picker gear, the cache row, Approve Mission, and the header after approval and after a relaunch. B and D are not bugs.
>   - **E FIXED `bdae131a`** (session 42; the shell sidebar listed one chat twice when the host's frame named it twice; red/green; wide run 408, 2 known). Reviewed.
>   - **C FIXED `2e454282`** (session 42, reviewed). `mission_tab.luau` set its `opened` guard before its `ui.after(0)` timer fired. zgx drops a timer made in an effect when the effect runs again, so at launch the mission's burst of frames dropped it. Now the guard is set inside the timer. Red/green in `page_tests_b24`; wide run 408, 2 known.
>     - **Same flaw, fixed in `d33cc56f`:** `plan_pane.luau` ~433-447, `lead_cards.luau` ~104-108, `files_link.luau` ~80-89. Each guard set inside its timer; the Plan tab tested red then green, the other two untested (no page test publishes two frames before their next frame).
>     - **Attention card (R40 item 2):** no cause found (`R39-fixes-handoff.md`). Suspect `droid.rs` `workstreams()` (~897) matching a lead's session to the first chat that holds it. R41 opens the lead from its Workstreams row.
>   - (Older:) C narrowed, not fixed (`38d546fd`, `briefs/R39-fixes-handoff.md` C, probe tests `briefs/r39c-probe.patch`): the panel keeps a tab asked for early; suspect the host's silent `pcall` at launch, the panel key moving once sessions load, or a later reset.
>   - **Next, after C:** the attention card that didn't draw in R40 item 2 (not E's cause, per its builder), then a short recheck: the crash gone (open a Droid session from the palette's find), A's waiting words, bug 6's restore, C after a relaunch, the loops pill after a relaunch.
>   - **Was next (kept for history):**
>     - (E) the duplicate-key crash, back after `453c16ad`: two pinned "Spec desk" chats, then the palette;
>     - (C) the Mission details tab after a relaunch: the opener fires at launch, but the tab isn't added;
>     - then recheck A (the attention card didn't draw, maybe E's crash) and bug 6's restore.
> - Older, R39's fixes (done: A `9a67d6ed`; B not a bug; C log line `964d0bec`; D not reproduced): `briefs/R39-fixes-handoff.md`.
>   - Bug A's cause is found. A chat opened beside its lead (a split) gets no `chat.transcript`/`chat.transcript.head` hooks: they live only on the chat page, not in `lane_tab.luau`. So every Droid plugin place is missing in a split: the status line (hence "Interrupted"), the mission header, the Plan opener.
>   - Its fix is in `briefs/r39fix-wip.patch` (applies cleanly). It's untested: write the red test, then apply.
>   - B, C and D are not started. C and D may share A's cause.
>   - The rig builder (front.ps1, the Loop tool for `MAKE_LOOPS`, the seed folder as a project) was still running at this point. Its notes go into the R39 brief's "Rig changes for R40".
> - **Older next steps (R39 has run them):** the round's in-app check (Haiku), with these items:
>   - B28's pill and section, and 5.32's "after A/B" items;
>   - R38 bug 2 with the fitted window: Approve Mission, then the mission starts;
>   - bug 3: an accepted mission's tab after a relaunch;
>   - bug 1: R38 items 1a and 4;
>   - R38's BLOCKED items 6, 7, 8, 9.3, 9.4b;
>   - R35 items 1c and 4;
>   - B17d's folds.
>
>   Then fix what it finds, then the housekeeping:
>   - merge `briefs/b27-keep.md` and `B28-handoff.md` into `reference/`;
>   - the upstream Zeron merge.
>
> **Session 41's state, older:**
>
> - **One branch now (the user, session 41):** everything is on `daemon/droid` in the main checkout `C:\Users\dashi\Documents\daemon-v2` (merges `2b428fdd`, `4112f0f2`). The zgx worktree, `daemon/workstream-parity`, `claude/*` and the `daemon-v2-droid-carry` checkout are gone; only `droid/upstream` is kept. **Wherever older notes say "the zgx worktree" or "the zgx branch", read the main checkout and `daemon/droid`.** Memory `one-branch`. Nothing pushed (`daemon/droid` is about 1,580 commits ahead of origin). An empty folder `.claude\worktrees\zgx-upstream-merge-349f10` is left, held open by some process: delete it when it lets go.
> - **Done in session 41:** B27's keep-file is `reference/zgx-droid-worktrees.md`; hook A1 is in `apps/zgx/docs/plugins.md`; **R35's three fixes** (`8f993387` waiting words and liveness, `36b6b708` the stuck "Sending…", `850e331c` row 216), headless only (335 passed); **R38** ran (`briefs/R38-in-app-check.md`, Result); the testing policy is on `daemon/droid` with fast-check (`b3050dcc`); **the new `droid.exe` (row 199's validator and worker fallback) is installed** in `~/bin` and the user's Droid on 37643 was restarted from it (pid 26896, the user's word); the side threads are one backlog, `references/backlog.md`; evidence older than R37 deleted.
> - **Stopped on the user's word (session 41), each with a handoff:**
>   - **R38's fixes** (`briefs/R38-fixes-handoff.md`, notes `briefs/r38fix-notes.md`): bug 1 FIXED `0f5128e4` (a worktree lead's chat now runs in its worktree, Factory R:861381; test red then green; reviewed). Bug 2 (a proposal can't be accepted) diagnosed in part: hypothesis, the approval bar is drawn below the panel's visible area (`ui/screens/panel/init.luau:1405-1412`, no `min_h=0`); next a page test of the Plan tab in the real panel. Bug 3 (Mission tab after reload) follows bug 2. Bugs 4 and 5 are not bugs (the picker opens folded; "Include origin branches" lives in "Origin sync settings", as Factory's). Bug 6 (palette duplicate key) not reproduced. The wide test run was not done.
>   - **B28** (the loops pill and the Workstreams sidebar section, from `findings/5.32-unticked-rows.md`): WIP commit `c941e899` on branch `b28-loops-and-section`, worktree `.claude\worktrees\b28` (kept on purpose: the one exception to memory `one-branch` until B28 is built). B28a written, never compiled; B28b not started, its two open reads settled. Handoff `docs/zgx/briefs/B28-handoff.md` in that worktree.
> - **Next:** resume B28 in its worktree (build, red/green, commit, then merge into `daemon/droid` and remove the worktree and branch); R38 bug 2; the wide zgx test run; then the next round's in-app check (R38's BLOCKED items 6, 7, 8, 9.3, 9.4b; R35 items 1c and 4; the archive guard again; 5.32's in-app items).
> - **Known:** 6 `zeron-harness` `workstream_launch` tests fail on HEAD (their mock daemon doesn't answer `daemon.check_folder_trust`); 7 `split_tests` likewise. Most `reference/` files are listed stale by `fresh.ts` (only `zgx-droid-worktrees.md` is fresh): check before relying on one.
> - Read "Session 41" below first.

Session 35's state, older: **B23 is built, tested headless and committed on zgx (`6d11809a`): New Workstream and Workstream settings in Zeron's form, every confirmed bug fixed, the lead's cards on a new composer hook (`chat.composer.head`), the handoff link in the transcript's flow. R35 passed it in the app (one path bug fixed, `8997886e`). The user then chose what to build next (`decisions.md`, session 35): full Mission Control, models and defaults (Custom Models asked again), full worktrees and branches, the two leftovers; not the PRs tab. The four research agents (5.27 to 5.30) died with the first account's 5-hour limit, were resumed on another account from their files and transcripts, and finished. The user answered every question (`decisions.md`, session 35's three sections; layout choices on HTML mockups, picked on UI/UX alone) and said "build them all": briefs `B24-missions.md`, `B26-models-and-defaults.md`, `B27-worktrees-and-branches.md` are written; B24 was started and stopped mid step 1 (uncommitted work in the zgx worktree; "Do next" 00).** Before that: B17f (the automation hover card), B22a and B22b (New Workstream and its launch in the lead's chat) and B22d (Workstream settings under a "Daemon" Settings heading) are built and committed on the zgx branch. The round's in-app check R33 ran (`briefs/R33-in-app-check.md`, its result in `status-log.md` and the evidence folder `20261118T071305Z-r33-in-app`) and found four bugs. **Session 34 fixed three (`49defac1`, `b118d0ed`) and ran R34: the roster's automation card and the settings' model pass in the app; the auto-open still fails, and R34 showed why it's bigger: the Droid plugin's `lead_cards` draws nothing in the live app (no attention card either). Next: "Do next" step 0.**
>
> - **Repository right now:**
>   - zgx code: worktree `.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`, last code commit `6d11809a` (B23), clean, nothing pushed. All implementation happens there. Its builds (`target\debug\zeron-engine.exe`, `apps\zgx\target\debug\zeron-zgx.exe`) are current: zgx rebuilt for `6d11809a` (session 35); the engine unchanged since `6fb097d7`; a Luau change needs no rebuild, a Rust change does.
>   - Notes (this folder): the main checkout `C:\Users\dashi\Documents\daemon-v2`, branch `daemon/workstream-parity`, clean, nothing pushed. Deviation rows live in the zgx worktree's `references/factory-deviations.md` (rows up to 183); `decisions.md` holds the user's answers.
>   - Nothing of session 33 is running: the R33 checker stopped its zgx, engine and `serve.ts`. Port 37643 is the user's own Droid (pid 25092 at the end); never touch it. The installed Daemon was closed at the end; check before any in-app run.
>   - Upstream Zeron v0.3.7 is merged on the zgx branch (session 26). The old merge worktree `zgx-merge-037` is gone.
> - **Building and testing (learned in session 32):**
>   - Engine binary: `cargo build --locked -p zeron --bin zeron-engine` from the worktree root. `-p zeron-engine` builds only the library; that stale binary caused R30's false B21 FAIL.
>   - zgx: `cargo build --locked --bin zeron-zgx` from `apps/zgx`.
>   - Run cargo from PowerShell with vcvars64 loaded and `RUST_MIN_STACK=8388608`. Targeted zgx tests in one call: `cargo test --locked --bin zeron-zgx -- i18n plugins::droid` (197 passed at `e3d2f232`); add `chat:: plugins::grants agent_split_tests` when a change touches them.
>   - In-app checks: a Haiku 5.5 subagent at high effort, briefed like `briefs/R32-in-app-check.md` (it builds on R26, R28 and the last check), launched only through the worktree's `.claude/skills/verify-droid-harness/scripts/zgx-test.ps1` (`-DryRun`, launch, `-Check`). The script now refuses an engine or zgx older than its Rust sources. The planning session checks the key screenshots itself.
>   - These notes are CRLF: edit by normalising to LF and writing back CRLF; stage HANDOFF.md with `git -c core.autocrlf=false add`.
> - **The user's rules for this round (`decisions.md`):** build every brief whose research is ticked, test it, commit it on the worktree branch without waiting for the user's own try; one Haiku in-app check at the end of a round (memory `in-app-check-by-haiku`); stop and ask only when you can't go on without the user. The user wants speed: diagnose with a tight loop, don't linger.
> - **Built and committed on zgx (all sessions):** B1 to B15 (engine, plugins, autonomy chip, Automations page, status line, background tasks, wallpaper, listeners and data flow, the Ledger's Migration tab, spec review, session actions, rewind, copy/search/trust), B16 (Shared files: explorer, open file, downloads and adding, file links), B17a to B17d (roster rules, the Agents tab, agents as child chats beside their lead, the lead's agent folds), B18 and B19 (in-app check fixes), B21 (proposal results). Commit ids and rows are in `status-log.md` and the sections below.
> - **Progress:** research 10 of 14 worklist groups ticked (`findings/5-ledger-and-worklist.md` 5.1). Researched but not yet built: B17f and the workstream basics (New Workstream dialog, setup steps in the composer's place, the lead's row menu, the hover-card roster); with them about 61% of Droid's features (by GPUI lines) are on zgx. Still unresearched, held until the user says: missions and Mission Control (~7,900 lines, the largest), models and defaults (~4,000), worktrees and branches (~2,700), the workstream PRs tab and workstream settings (~1,200).
> - **Session 25's side track (not zgx):** the testing policy is merged on both branches (AGENTS.md "Testing rules"; mutation testing dropped). The paused test cleanup is described in "Testing policy and test cleanup" below; don't resume it unasked.

## Session 41 (2026-11-19; Opus planning session) — read this first

- The user: "Do 1 2 3 4" (B27's notes, the rebuild, the round's in-app check, R35's fixes), "in parallel ... only two subagents at once"; then install the Droid fix, put the testing policy on `daemon/droid`, delete the empty Design-canvas artifact (not on this account: the link answers "not found" here; it's on another of the user's accounts), consolidate every branch and worktree into one "without losing any other extra work", one backlog for the side threads, delete old evidence and `%TEMP%\x`, and do the never-ticked research rows next.
- Parallel lanes that worked: the R35 builder in a short-lived worktree while the Haiku check ran on the main one (two agents at once, the user's cap). The builder took about 18 minutes; R38 about 45.
- R38's checker slip: a Cancel click made a stray "New session" workstream in the test data (`%USERPROFILE%\.daemon-zgx-test`); harmless.

## Session 40 (2026-11-19; Opus planning session, one 5-hour window) — read this first

- The user: "read the handoff and get started and complete the work", then "build B27f ... stop at 95%". One Opus 5.5 builder (resumed twice: once after a network error, once for B27f) built B27b's finish through B27f: about 85% of the window for all five steps (B27e alone ~16%). The planning session reviewed the engine and harness diffs and hook A1, and carried the Droid fix to `daemon/droid` in its own checkout (cheap: ~3%).
- The user asked whether B27c-f could run in parallel. Answer: two lanes (c, and d→e→f, each needing the one before), the second in its own worktree with a cold build; overtaken when the one builder finished. Next time a round has independent lanes, offer it at the start.
- Learned: `daemon/droid` has no fast-check, so Droid property tests written on the zgx branch can't run there until the testing policy is merged into it (the user's call).

## Session 39 (2026-11-19; Opus planning session, one 5-hour window)

- Row 199 traced (an unsaved validator ran `getFirstAllowedModel()` under airgap), then fixed in Droid with the worker after the user's "Yes, same as validator" (`decisions.md`, session 39).
- The B26 builder (fresh Opus 5.5, ~56% of the window for B26h, the validator, B26i, Q11; ~3% more for the worker) and the B27 builder (~9% for B27a; it stopped at 73% rather than leave B27b half-built). Both reviewed.
- The rig's save refusal solved by the planning session itself (bisecting `settings.json` on the real exe: ~5% of the window).
- The user asked what can run beside a builder: only the Droid carry-over to `daemon/droid` (other checkout, cheap); the in-app check, R35's fixes and the upstream merge all need the zgx worktree to themselves.

## Session 37 (2026-11-18; Opus)

- **B24e and B24f committed** by a fresh Opus 5.5 builder (about 40% of a Pro 5-hour window for both plus the fix round):
  - `6f4c32e3` B24e: Mission mode under Plan in the access chip (hook `chat.composer.modes` in `ui/ds/composer.luau`; the modes read through `ui/screens/chat/chat_modes.luau`, asked through the shared `chat.mode_asked`), Factory's onboarding (`KHd`/`ZOd`/`$l`), the readiness buttons (Factory's labels; they open a new Droid chat sent `/readiness-report` or `/readiness-fix`), New Mission, transcript hook `chat.prompt_lines`. Rows 191, 192; row 44 closed on zgx.
  - `dddde3bb` B24f: `plugins-builtin/droid/mission_header.luau`, the header at `chat.transcript.head` (Pause, Resume, Resuming until the log moves; a worker's title leads back), the sidebar mark at `.session-title`. Rows 193, 194.
  - Tests red then green; `plugins::droid i18n plugins::grants agent_split` 220 passed, `chat:: composer transcript popups` 135. Nothing seen in the app.
- **Review found the readiness line's real path** (`decisions.md`, session 37): Droid stores the expanded prompt wrapped whole in `<system-reminder>`, so Daemon drops it as Factory does and the echo goes once Droid answers; Droid's notice "Starting agent readiness evaluation for: …" then stands as a person's message (Factory's `xYi`/`EYi` too). Confirmed live (evidence `2026-11-18T17-30-55-118Z-b24-readiness`). Row 192 rewritten `66168077`. Gap noted: `/readiness-report` typed into an existing chat may fold its notice into the previous turn (the buttons always open a new chat).
- **Decided from the code** (`decisions.md`, session 37): B26a's default model is the local Droid's (its `modelId`, else the first custom model); row 158 accepted.
- **B24's test gaps closed** by a fresh test writer (`bdcaf7ee`: New Mission lands in Mission mode on Droid's first model; the transcript draws the plugin's words and Copy keeps `/readiness-report`). Cheaper next time: send follow-up work back to the builder that holds the context (the user's point). DISCONNECTED in the header not built (row 60 stands).
- **B26a** `b40a6c85` (the B26 builder, paused after it on the planning session's word): the harness marks Droid's default (`catalog::models(result, default_id)`, `discover_models` reads `daemon.get_default_settings`); the engine re-lists Droid's catalog after a default-model or custom-model save (`relist_droid`, Factory's `NDo`). Test: the journey `default-model` (`drive.ts`, real Droid; red then green; journey files are git-ignored on disk). Rows 125, 195. Learned: zgx's composer re-reads a catalog only on `chat.catalog` or `crate::chat::accounts_changed("", "acp.daemon-droid")`, so B26b/B26e's saves must call it; the rig's Droid refuses every `daemon.update_session_defaults` (since 2026-11-14, cause unknown, under `SettingsManager.updateLevelSettings`), so B26b/B26d's save-and-read-back journeys can't pass on the rig until that's understood. Notes `reference/zgx-droid-models-and-defaults.md` (was `briefs/b26-keep.md`).
- **R37, the in-app check of B24 and B26a:** two tries refused at launch, rightly: `zgx-test.ps1` compares file times, and first B26's uncommitted engine edits, then the test writer's restored red-run files, were newer than the binaries. **Lesson: run an in-app check only with no agent editing the worktree, binaries built after the last edit; an agent that restores files after a red run updates their times.** For the third try the planning session confirmed the tree clean at `b40a6c85` (cargo had nothing to build; the newer files were test-only or Luau read at launch, identical to HEAD) and touched `zeron-zgx.exe`.

## Session 36 (2026-11-18; Opus)

- **Done:**
  - `4e4ddd7c` reviewed: correct.
  - B24a to B24d committed by one resumed Opus builder (rows 184-190; `plugins::droid i18n plugins::grants agent_split` 217 passed; nothing seen in the app).
  - R35's three bugs diagnosed, `findings/5.31-r35-bugs.md`, with each one's decision at its end:
    - (a) the turn foot shows Factory's waiting words;
    - (b) the stuck "Sending…" is fixed, and the `/handoff` bubble stays;
    - (c) Zeron's two-step Enter is kept; its deviation row comes with the fixes.
- **B24e, uncommitted** in the zgx worktree. These files build and pass:
  - hook HM1 `chat.composer.modes` in `ui/ds/composer.luau`;
  - `ui/screens/chat/composer.luau`;
  - both `ui/locales`;
  - `mission_bridge.rs` `mission_entry`;
  - `droid.luau`;
  - the new `mission_mode.luau`;
  - `init.luau`;
  - the plugin's `en.json`.

  **Left:**
  1. The page test, red first. It also proves a `zeron.place` reaches inside the Dropdown's popover.
  2. New Mission turning Mission mode on.
  3. The deviation row.
  4. The readiness buttons: Droid's `/readiness-report` and `/readiness-fix` with a readable line (the user's Q9). Factory's buttons are web analytics, so they're left out (no-factory-account-concepts).

  **Then B24f:** the header with pause/resume and the way back, and the sidebar mark.
- **The user's decisions** (`decisions.md`, session 36):
  - The PRs tab is held, not dropped.
  - Never-ticked research rows come after this round. For each: does it need implementation, was it researched, research only if not, then build or adjust.
  - Look choices are never asked.
  - Row 151 is a reminder.
  - Code-answerable calls are decided, not asked (memory `decide-from-code-dont-ask`). B26a's default model and row 158 are the planning session's to settle.
  - The lint banner is left to Zeron. Daemon's own findings (one is in `session_commands.luau`) are fixed at the next upstream merge. Upstream is 161 commits ahead (`b1064c1b`).
  - The test cleanup and the backlogs come last.
- **Budget, on a Pro 5-hour window:**
  - The builder did about 15% per step.
  - The read-only diagnosis agent cost about 15-20%.
  - Resuming a builder that already holds the context (SendMessage) is cheaper than a fresh one.
  - Tell a builder to rewrite "Where it stands" every ~10 minutes and to stop itself near the limit (it can call `get_usage`).
- **Not yet done:**
  - Merge `briefs/b24-keep.md` into `reference/`. It was last refreshed at B24d; refresh it after B24f.
  - 7 `split_tests` fail on HEAD from before B24 (`inset_split_trees`).

## Session 34 (2026-11-18; Opus) — read this first

- **After R34 (later in session 34):** the user disliked both new screens ("i wanted the options and features in zeron's form factor") and the bugs each change left. The same question went to Gemini 4 Carbon, Hydrogen and Argon (through agy) and an Opus 5.5 subagent, each isolated; an Opus 5.5 judge at high (Fable 5.2 failed on credits) checked them blind: `briefs/screens-rebuild-verdict.md`. The user: "yes fix all the bugs". Work in progress: `briefs/B23-screens-rebuild.md`. The root cause of the left-behind bugs: the fixtures didn't copy their hosts (the composer's dock and box were inverted, Settings had no centring shell), and `shown()` checks only opacity; B23's tests use `bounds()` and fixtures copied from `ui/screens`.
- **The user:** have Haiku read session 33's last messages, then read this file and carry on. Session 33 had hit its limit before writing the handoff; session 34 wrote it (`66648781` on the notes branch), then fixed R33's bugs (a), (b), (d) on zgx (`49defac1`, `b118d0ed`). Bug (c) is left for R34 (see "Do next" 0).
- **Tests run:** `page_tests_b22` (its fixture now lays the transcript out as the chat page does: red on the old placement, green on the hook), `page_tests_b17b` (the B17f test asserts the tab's automations watch: red, then green), the new property test `workstream_settings::tests::a_fields_value_is_among_its_choices` (red, then green); zgx `plugins:: chat:: i18n template` 545 passed. Nothing seen in the app yet.
- **Learned:** a plugin node placed `before`/`after` an element lands as its sibling (zgx `lower.rs` `hooked_children`); inside a boxed `ui.presence` (a one-cell grid) siblings stack, and the later one takes the clicks. The SDK wraps every placed node in a `ui.div` (`zeron.luau` `Guard`), so a plugin can't give that sibling `z`.

## Session 33 (2026-11-18; Opus) — read this first

- **The user asked for** B17f, the workstream basics, the small in-app items and R26's low-priority notes (not the lint banner); then "continue with B22d", "dont worry about the usage limit ... just continue", "Yes, run it" (R33) and "write the handoff". The session hit the 5-hour limit before writing it; session 34 wrote it from the transcript.
- **B17f** `ffc83527`: the roster's automation mark opens Factory's hover card (`o1o`); row 170.
- **Research 5.26** (`findings/5.26-workstream-basics-on-zgx.md`): the user took all eleven recommendations (`decisions.md`).
- **B22a and B22b** `9eae83f8`: New Workstream, the launch shown in the lead's chat, hook C1, silent trust for the lead's folder (in `crates/harness`, so the engine must be rebuilt); rows 178 to 182. **B22d** `6fb097d7`: Workstream settings under "Daemon" in Settings (hook S1), the leads' row-menu "Settings"; row 183. B22c and B22e not built (5.26: the hover-card roster is not Factory's).
- **Traced, not bugs:** the "Agent 681df045" listener name (Factory's `Tcu` fallback; the seed now gives it a turn), the palette's placeholder, a /handoff chat's title, the context breakdown's missing Skills tab (`status-log.md`).
- **R33** (Haiku): PASS 1, 2b, 3b, 3c, 4, 5, 5c, 7, 7a, 7c; FAIL 3a and 6; 2a/2c/2d pass only after the Automations page was visited; BLOCKED 5a, 5b, 7b. The bugs are "Do next" step 0.

## Session 32 (2026-11-17 to 18; Opus) — read this first

- **The user: "read the handoff and continue the work ... until 5h usage hit 90%, then write the handoff"**, then B16c to B16e, an in-app check, diagnosing its bugs, and a re-check. Built by the session itself; only the in-app checks ran on Haiku subagents.
- **B17b committed** `f1e1ec3c`: the Agents tab (`plugins-builtin/droid/agents_tab.luau`), the SDK wrapper (`droid.roster`, `droid.roster_open`), the home row (letter G, first of Droid's rows), the waiting badge on the tab's chip, the flow's Agents click with the listener filter (row 126's held part closed for Agents). A hook in Zeron's `ui/screens/panel/init.luau`: the chip provides `plugin_tab`, its end slot has `class = "panel-tab-end"` (v2 guard re-blessed). Rows 169 (tab, letter, badge), 170 (Zeron's row; the automation mark's tooltip-and-click in place of Factory's hover card), 171 (a typed letter only focuses the composer). Test: `page_tests_b17b` (real proxy); `page_tests.rs`'s flow test changed on purpose (Agents now clicks). zgx `plugins::droid i18n_tests plugins::grants` 202 passed. Notes: `reference/zgx-droid-roster.md`, "B17b, the Agents tab".
- **B17d committed** `92463991`: a lead's agent tool runs fold as Factory's. Rules in `apps/zgx/src/droid_agent_group.rs` (from GPUI `agent_group.rs`); four hooks in `src/chat.rs` (`blocks_of`'s split by `run_class`, the line from `summary`, a block field `open`, `tool_row`'s `unknown` arm from `row`); two ds hooks (`ds/transcript.luau` passes `open`, `ds/activity.luau` takes an `open` prop: open while live or `open`); names from `Proxy::peers` (roster_proxy.rs), set by `bridge.rs`'s `droid_publish`. Row 172 (a lone, unfolded call is a one-call group with Zeron's line; a built row keeps its name until its part changes). Test `chat::tests::a_leads_agent_tools_fold_as_factorys_runs`; zgx `chat:: plugins::droid` 275 passed. No v2 copies of the ds files.
- **B17c, three parts committed** (rows 173, 174):
  - `ea59c091` H2: `ui/screens/chat/lanes.luau` `M.side` leaves `agent`/`worker` children out of the dock's Running tray and the panel Home's side chats. Test `chat::tests::the_tray_leaves_a_droid_leads_agents_to_the_roster`.
  - `d5e90189` H1 and the split: `ui/screens/shell/agent_split.luau` (Daemon) opens an agent beside its lead (swap, shift-click adds, focus if already there), reached by `zeron.open { session, beside, add }`; hooks: `panel/state.luau` `M.key` (an agent's chat takes its lead's panel key), `shell/route.luau` `chat_of` and `shell/split.luau` `known` (both now see `agent` child chats, which are listed only under `children`). The swap closes the old pane with `ui.after(0)`: split's computeds catch up with a drop only after the handler. Test `agent_split_tests` (shell fixture's `droid_agents`, `open_agent_g1`…).
  - `74b00b1b` H4: `ui/screens/chat/droid_words.luau`; lead chats published by the bridge as the window shared `chat.droid_leads` (`Proxy::lead_chats`); hooks in composer.luau and lane_tab.luau and their v2 copies (guard blessed). Test `chat::tests::a_droid_lead_and_its_agents_are_messaged_in_factorys_words`.
  - `12f57239` the lead's attention card and activity line: `plugins-builtin/droid/lead_cards.luau`, placed before `#chat-composer-dock` (Zeron's ds/banner); `agents_tab.luau` exports `open_agent` and `workstream_of`. Test: `page_tests_b17b` (its fixture gains the composer's frame). Row 175, closed by H3.
  - `ae6f1e39` H3: `ui/screens/panel/panel_shown.luau` publishes `zeron.panel_shown`; `zeron.panel_shown()` in the SDK (every copy re-copied: `sdk_copies_match_canonical`); `grants.rs` `SHARED_READ`. The line hides under the lead's Agents tab (no test of the hiding itself: the B17b roster has no working agent).
- **Pitfalls met:** a shared read by plugins must be in `grants.rs` `SHARED_READ`; the SDK has a copy in every plugin, kept byte-equal; `tooltip` takes a string or a node, not a function; `ui.show(cond, node)` takes a node; a context is gone in a click (read it as the place builds); Rust strings written through these Python edits got real newlines once (Bash unescapes `\n`): use `chr(92)`.
- **B16c committed** `9805a8e8`: the open file (`files_open.luau`, ds/file_viewer's `start`/`actions`/`own` props, `host_pictures` in bridge.rs since zgx refuses a plugin's images from outside its folder). Rows 81, 88, 177.
- **B16d committed** `7b9b4383`: adding and downloading (`files_transfers.rs`, `files_transfers_bridge.rs`, `files_bars.luau`, ds/file_tree `readonly`). Rows 86, 87. Not run against a real daemon.
- **B16e committed** `7f12752e`: file links into the folder (`ui/screens/chat/droid_links.luau`, hooks in session.luau and both lane_tab.luau, `chat.droid_spaces` from the bridge, `Link.follow()`). No row.
- **R30, the in-app check** (Haiku 5.5): B16b to B16e and B17b/c pass. The empty-tree bug was fixed (`d3fff3dd`). Not yet seen in the app: B17d (the folds) and the roster's auto-open (the seed has no spawn).
- **R30's two bugs, diagnosed** (the user: "Yes, diagnose them"): B21's in-app FAIL was the app's engine, built before B21 by a wrong cargo target; no code change. Escape: a click on the file's body took the focus out of the open file (`6de8c7bc`).
- **R31, a short in-app check** (Haiku 5.5, `briefs/R31-in-app-check.md`): B21 passes in the app; Escape passes after a body click and with the tree shown. One more case failed (Escape straight after opening from the list row: the row that had the focus went with the list), fixed by `e3d2f232` (the open file takes the focus as it opens).
- **R32** (`briefs/R32-in-app-check.md`): the `e3d2f232` fix holds in the app (opened from the row at 0, 1 and 3 s, and from the tree). B16b's and B17b's calls asked and answered (`decisions.md`; rows 167 to 171 updated in `f34a4f84`). The user saw Factory's automation hover card beside Daemon's tooltip and chose Factory's: B17f.
- **Dropped:** a headless B21 card test (`page_tests_b19d`) written while diagnosing; it never caught a real bug. The engine loop `r30_the_proposal_reads_accepted_when_its_card_first_asks` stays in the git-ignored `.claude/skills/verify-droid-harness/wider/r26_engine.rs`.

## Session 31 (2026-11-17; Opus) — read this first

- **The user: "read the handoff and finish the work"** (session 30's two stopped builders, B16b and B17a, uncommitted in the zgx worktree). Done by this session itself, no subagents.
- **B17a committed** `6b3cf909` after its green run (zgx `plugins::droid i18n_tests` 189 passed, the one failure B16b's; engine 17; `zeron-ui` checks). Its keep-file is now `reference/zgx-droid-roster.md`. Left: the `droid.roster(workstream)` SDK wrapper, B17b's first step.
- **B16b finished and committed** `bfd88186`: the missing `page_tests_b16b.rs` written (the tab with the real `Proxy` behind it, and the home row plus Migration's chips). Running it found five bugs in the builder's Luau, all fixed: the panel opener read `zeron.context("panel")` outside a place's build (Open skills and Migration's chips did nothing), a double click read `on_click`'s event (zgx counts clicks on `on_press`), `role = "navigation"` is no zgx role (script error), grid tiles took a line each (their menu wrapper was `w_full`), and the view buttons reused the list's and grid's ids. The `data_table` `on_row(r, e)` change was reverted as unneeded. Deviation rows 167 (Q2, the separate row, letter D) and 168 (Q5 time words, the sort chip, the prose link chip) added; 126 and 134 updated; the list's Modified column widened to 104 so its header keeps one line (row 168). B16b's notes are in `reference/zgx-droid-shared-files.md`.
- **B21 committed** `c192c060` (the user: "Yes, start B21"). R28/R29 B2's cause: Droid saves a waiting call with the placeholder result `__TOOL_RESULT_PENDING__`, and `Thread::result` took it for the real one. So a proposal loaded while waiting read answered with no `accepted`, and the real result changed nothing the card watched. Fixed as Factory's rows do (`Y6e`, R:344756). Harness test red/green; live check on a serve.ts Droid passes. Notes in `reference/zgx-droid-spec-review.md` (B21 section).
- **Not seen in the app:** B16b, B17a and B21 are tested headless only.

## Do next, in this order

00. **Session 37 (continued into a second 5-hour window, 2026-11-19) ended with B24 and B26a-g done** on zgx: `46096c46` (B22d harness-id fix, confirmed in R37c), `73d70392` B26b, `fb0bec82` (B24's lint findings), `2b117f92` B26c, `a5eca5c5` B26d, `84250116` B26e, `a923a90d` B26f; rows 196-202; `plugins::droid i18n plugins::grants agent_split` 237 passed; nothing seen in the app; every save journey skipped (the rig's Droid refuses `daemon.update_session_defaults`, cause unknown, `reference/zgx-droid-models-and-defaults.md`). Next: (1) and (2) **DONE in session 39**: row 199 checked and made real in Droid (`ab8d5d9c`), B26h `abb11b40`, B26i `3dcd7f0b`, Q11 row `30ee9d9e` ("The builder" below). (3) **SOLVED (session 39):** the rig's Droid refused every `update_session_defaults` because the rig's `lib.ts` wrote `trustedFolders` as a list; Droid's schema is a record `{ [path]: { trustedAt } }` (`packages/common/src/settings/schema.ts:1697`) and a save re-reads `settings.json` strictly. `lib.ts` (git-ignored, zgx worktree and main checkout) now writes the record; `session-defaults` passes with both saves, and the other 15 journeys pass (not `default-model`). Save journeys can now run for real. (4) B27. (5) The round's in-app check, R37's leftovers with it (readiness buttons, Pause/Resume on a running mission, reload, B26a's picker) and B26b-f's pages; only with a clean worktree and binaries built after the last edit. (6) R35's fixes. Known: 7 `split_tests` fail on HEAD before B24 too. The older items below are history.
   - **(a) Discard took no click: FIXED** `49defac1`. The chat page's `ui.presence` is boxed, a one-cell grid (zgx `lower.rs` `presence`), so a node placed beside `hook:chat.transcript` stacks under the hooked column (`before`) or falls below the view (`after`). New small hook in Zeron's `ui/screens/chat/session.luau`: `chat.transcript.head`, an empty div first in the hooked column; the launch view is placed `after` it, in the transcript's flow. **Known, not fixed:** session_commands.luau's handoff "continues" note is placed `before` `hook:chat.transcript` too, so its link likely takes no click; move it to the new hook (check it in R34 first).
   - **(b) The automation mark was empty until the Automations page opened: FIXED** `49defac1`. Factory's roster runs the automations query itself (`acu` R:901627, `kun` refetched every 60 s); the Agents tab now holds `droid.automations()` while it shows.
   - **(d) Settings' pickers read "Choose…": FIXED** `b118d0ed`. Factory keeps a current value the list lacks first, by its id (`Sx` R:797473 via `rH`/`k5`), and offers Medium when a model names no efforts. The folder line's mixed slashes are the project's stored path (Zeron's space, likely the seed's), shown verbatim; not the dialog's bug.
   - **(c) The Agents tab didn't open by itself: NOT FIXED, needs the live app.** R33 hid the panel with Ctrl+R (the Agents tab stayed in the strip), sent `WS_SPAWN_ASKER`; the spawn settled in 1 s; nothing opened in 60 s, though Asker sat under "Waiting on you". Headless, the plugin's rule fires for both a pending spawn and a new waiting agent (a throwaway variant of `page_tests_b17b`'s auto-open passed), and `Panel.open_plugin_tab` activates a found tab and shows the panel (`set_files(true)`). So the break is live-only: the effect not firing (suppressed by a `files` tab shown earlier? the plugin reloaded after Asker was already waiting?) or `open_tab` refused on the host (`mod.rs` `open_tab`, `surfaces::tab`). R34 must capture the test zgx's stderr (`zeron-zgx: plugin droid: …` lines) and `plugin_status` around the send.
   - **R34 ran** (`briefs/R34-in-app-check.md`, evidence `20261118T090653Z-r34-in-app`, checked against its screenshots): **PASS** 1a-1c (the automation card on a fresh launch, before Automations was ever opened: `49defac1` confirmed) and 4 (Orchestrator model reads `custom:scripted-0`: `b118d0ed` confirmed; reasoning "Choose…" as the lead sets none, Factory's empty value too). **FAIL** 2a and 2b (no auto-open with the panel hidden, nor with the Agents tab closed) and 5 (the handoff's "continues" link takes no click: `#transcript` lies over it, as predicted). **BLOCKED** 3 (the Windows folder picker of "Add new project" wouldn't take the path from the checker, so Discard wasn't reached; fix verified headless only).
   - **Next, (c) for real:** R34's 30 s screenshot shows Asker waiting yet **no attention card over the lead's message box** and no "Started 1 agent" fold; R33's screenshot with the panel open had no card either. So the whole of `lead_cards.luau` (placed `before = "#chat-composer-dock"`) draws nothing live, though its headless test passes; the auto-open lives in it. The live template is a current copy of `ui/` (checked), and zgx's stderr has no `plugin droid` lines. Diagnose first with zgx's contributions report (`zgx-script` `contributions()`: each plugin place, its target and how many elements it applies at; reachable through the inspector or the agent `plugin_status`): does `#chat-composer-dock` match 0 live? Then fix and test with a fixture laid out as the real composer.
   - **Then (e), the handoff "continues" note:** move `session_commands.luau`'s note from `before` `hook:chat.transcript` to `after` `hook:chat.transcript.head` (as `49defac1` did for the launch view), with a test that clicks the link in a fixture laid out as the chat page.
   - The test script `zgx-test.ps1` (git-ignored) now counts a socket on 37643 with remote port 0 in any state as the listener: R34's first run stopped on a false FAIL when Windows showed the user's Droid listener as FIN_WAIT_1.
   - Then: row 181's open part (the "ready" line, the cards' buttons); the two shell tests that already failed before session 33 (`shell_tests::a_tab_carried_near_an_end_of_its_strip_scrolls_it`, `split_tests::a_dragged_sidebar_edge_builds_no_list`: "no state named screens/shell/split.luau::inset_split_trees").
1. **B17f: DONE, session 33 (`ffc83527`)**; its clicks inside the card wait for the next in-app check. Was: **B17f, the roster's automation hover card** (the user's pick, 2026-11-18; deviation row 170 open). The name B17e was the dropped Subagents tab, so this is B17f. Factory: the mark opens a hover card (`jH` R:453953: opens as the pointer enters, closes 100 ms after it leaves, a click pins it open) holding `o1o` (R:507821): the automation's name with an Active/Paused badge, its description, `pFl` (R:507645, schedule and next run), `gFl` (R:507700, the event that started a listener's agent), then "Open automation" (Repeat icon) and the filter "Show only this automation's agents" (ListFilter icon). Words in `mju` (I:14825). zgx: a node's `tooltip = HoverCard.Card {…}` with `tooltip_interactive = true` (`ui/ds/hover_card.luau`; `findings/5.22-roster-on-zgx.md` lines 50 and 112). Build it in `plugins-builtin/droid/agents_tab.luau`; Open automation goes to the Automations page with that automation; keep the click-to-filter. Extend `page_tests_b17b` (red without the card). Then close row 170's open part in the zgx worktree's `references/factory-deviations.md`, and list B17f for the next in-app check.
2. **Brief the workstream basics** (5.2's first pass: re-read Factory's code for each piece first, as 5.2 says): the New Workstream dialog, the setup steps in the composer's place, the lead's row menu, the hover-card roster.
3. **After B24, B26, B27, their in-app check and the bugs: the research rows never ticked** (5.16 the loops pill, the running-app checks 5.2/5.6/5.7/5.8, R13). For each one, in this order (the user, session 36):
   1. Does it need implementation at all? It may be built already, or need none.
   2. If it does, was it researched and just not ticked?
   3. Research it only if it wasn't.
   4. Then build it, or adjust what's built to the research.

   **Then** the workstream PRs tab when the user says so, and last the paused test cleanup and the other backlogs.
4. **Small leftovers for the next in-app check:** B21 after a reload, B17d's folds and the roster's auto-open (type `WS_SPAWN_ASKER` in the lead's chat: serve.ts spawns Asker), B17f's card clicks. The "Agent 681df045" listener: traced (session 33), Factory's fallback name; the seed now gives the listener a turn.
5. R26's notes: three traced in session 33 and found to be Factory's or Zeron's own behaviour (`status-log.md`); the "zgx lint: 24 findings" banner is left to Zeron. At the next upstream merge, take Zeron's fix if there is one, and fix any finding that sits in Daemon's own files: the one known by name, `session_commands.luau:70:16`, is in Daemon's Droid plugin. Low priority: the OpenCode Go ring (5.10). Shortfall 2 (no way to reopen a closed window) waits for packaging. Known unrelated test failure: `plugins::templates::tests::plugins_templates_bad_and_taken_ids_are_refused` fails on this laptop because `%TEMP%\x\serve.js` exists. `images::tests::only_absolute_paths_are_files_here` fails on Windows (`/tmp/x.png` isn't absolute there), untouched by Daemon.

## Waiting on the user

Cut down on 2026-11-18, session 36 (the user's decisions, `decisions.md`). The older items are in git history.

- **Reminders the user will take up later; don't ask:**
  - Row 151: a typed `/compress`, `/handoff` or `/create-skill` stays in the chat as the person's message.
  - The workstream PRs tab (held, not dropped).
- **Look choices: never asked.** The user says what they want changed, a bit at a time.
- **Decided by the planning session from Factory's code; don't ask:**
  - Create-with-Droid's default model (B26a).
  - Row 158 (how Droid's session hits read in ⌘K).
  - Other calls the code can answer, the same way.
- An empty Design-canvas artifact (https://claude.ai/artifact/6x7TUKw73y1NpbcENSR19u) is still there. Delete it only on the user's word.

## The builder (rewritten each time it reports)

**As of 2026-11-19, end of session 40: no builder runs. B27 is done (a-f, last `afd92939`); its keep-file `briefs/b27-keep.md` (B27a-f) waits to be merged into `reference/`.** Before it: The B26 builder (fresh Opus 5.5 at high; about 56% of a Pro 5-hour window for all three) committed on zgx: `abb11b40` B26h (Set defaults for {mode} Mode, hook M1; the WIP squashed in), `ab8d5d9c` the validator fix (Droid's built-in level names no validator; an unsaved one runs the orchestrator's model in `SettingsService` and is reported so by daemon-core; zgx's display fallback removed), `3dcd7f0b` B26i (cache-hit row in the context ring's card, hook K1, `apps/zgx/src/cache_row.rs`), `30ee9d9e` the Script mode row (Q11). Rows 75, 139, 199 rewritten; 203, 204 added. Tests: zgx 369 passed in its widest run; Droid `bun test` 21. Reviewed by the planning session (the validator diff read in full). Its keep-file is now `reference/zgx-droid-models-and-defaults.md`.

- **Not verified:** nothing driven in the app; the validator change not run on a real Droid (needs a `droid.exe` built from `ab8d5d9c`; the user's installed Droid gets it only when merged into `daemon/droid` and installed); no test of `chat.rs` handing the cache figures to `composer.luau`.
- **Found:** a real Droid answers `management.*.source` "builtin" for an unsaved setting, not null. **Then, the user's word (session 39, `decisions.md`):** the mission worker's unsaved model falls back to the orchestrator's too: `7fbe2616` (Droid's built-in Opus 5.5 worker removed; `getMissionWorkerModel` and daemon-core as the validator's; the Missions page's worker row shows Droid's answer; row 199 covers both). Droid `bun test` 21, zgx 238 passed; reviewed. Not run on a real Droid.

## How the user wants the work done

- **Build only on ticked-off research** (2026-11-15). A piece is briefed and built only when its row in the R8 worklist (`findings/5-ledger-and-worklist.md`) or its step in `research.md` is ticked. If it isn't, it is researched first, on a Fable session, and built after.
- **Research is done by Opus, never by Fable** (the user, 2026-11-16, session 21: "use opus for research only"; memory `research-on-fable-build-on-opus`, rewritten). Session 20 handed 5.23 and 5.24 to two Fable subagents and hit its 5-hour limit within nine minutes. Whatever model the planning session is, a research step goes to an Opus 5.5 subagent at high effort; so does a build. The planning session reviews, writes briefs and keeps these notes.
- **Big implementation goes to an Opus 5.5 subagent at high effort; the planning session reviews the diff.** Small to medium tasks the planning session already has context for are done in the main session (the user, session 42; memory `small-tasks-in-main-session`). Once more than half the 5-hour window is used, run one subagent at a time (memory `one-subagent-when-low`). A subagent dies with the session that started it, so don't start one near a limit. Every brief points its subagent at `briefs/README.md`, "Every brief".
- **Reading survives compaction; notes are kept fresh.** Never tell a subagent to read less or build sooner. At the end a builder writes one keep-file; the planning session merges it into `reference/` (maps not copies, one file per topic, front matter `checked` + `sources`). Run `fresh.ts` before a brief that points at a reference, after each upstream merge, and at the end of each session.
- **Tests are run; the app is not driven by hand** (2026-11-15): run the ordinary tests after a build (targeted cargo tests, the headless page tests in `plugins::droid`, check scripts), output kept short. Driving zgx's UI and screenshots only when asked, or in the round's Haiku in-app check.
- **Update these notes after every finished step**, before starting the next; sessions end without warning and the user moves between accounts. This page is rewritten, not appended to; `status-log.md` gets one dated line per step. Commit the notes freely.
- **The weekly and Fable limits are not watched any more** (the user, 2026-11-16, session 21: "dont worry about the fable and wekly limit usage"); the 93% weekly stop of session 18 is lifted.
- **Stop at 90% of the 5-hour usage limit** (`mcp__ccd_session_mgmt__get_usage`). At 90%, start nothing new: bring this page and `status-log.md` up to date, commit, tell the user.
- Factory is the spec for Droid's behaviour; anything that departs from it or from a recorded decision is asked first (AGENTS.md).
- **The user's Droid daemon on 37643 is never touched.** A test zgx runs only through `scripts/zgx-test.ps1` (its own data folder `%USERPROFILE%\.daemon-zgx-test`, engine port 27871, a `serve.ts` Droid port). While both apps exist, run only one of the test zgx and the installed Daemon: their engines share 37643's daemon and each restarts the one it didn't start (memory `test-zgx-apart-from-installed-daemon`).
- **The user tests as little by hand as possible** (memory `test-it-yourself`).
- Builds: one at a time where they share a target, long ones in the background, never a whole suite after a small fix (memory `build-env-windows`, the `rust-build-cache` skill). Run cargo from PowerShell with vcvars64 loaded, `RUST_MIN_STACK=8388608`; a PowerShell helper script must not have a `param()` block (it swallows cargo's `-p`). The engine exe is built by `cargo build --locked -p zeron --bin zeron-engine`; a running engine locks it.
- Say things in plain words. Explain terms like "lead" (a workstream's main session; `GLOSSARY.md`) the first time. The user says "plugin" and "template" interchangeably; they are different (2.1, 2.2), so work out which is meant and say so.
- Upstream is fetched; read it with `git show upstream/main:<path>`. Keep tool output short.

## Know before building (session 22)

- **A builder edits the zgx worktree directly.** Don't launch it with `isolation: "worktree"`: B14a got a worktree of its own whose tools refused the zgx path.
- **Tell each builder not to hand back before its tests have run** (B14b once did, with every test unrun), and to name its scratch scripts after its brief (B14c overwrote another's `t.ps1`).
- zgx tests run from `apps/zgx`: `cargo test --locked --bin zeron-zgx <filter>` (`zeron-zgx` isn't a root workspace package); the engine's from the root, `cargo test -p zeron-engine --lib <filter>`.
- Pitfalls the builders hit: `tools/i18n.py merge --locales <plugin>` empties `ui/ds/locale_en.luau` (run `i18n.py fallback` after) and needs an fcntl stub on Windows; a Luau statement starting with `(` after another line is "Ambiguous syntax" and kills the whole panel; a Python `\0` escape once wrote raw NUL bytes into a `.luau` (git saw it as binary); `@ds/button`'s tooltip takes a string or node, never a function.
- These notes are CRLF: a scripted multi-line edit must normalise to LF and write back CRLF, or it silently misses.
- Under the v2 template Daemon's hooks do nothing (row 139, the user's choice): there the Plan tab can't close itself and has no card opener.
- The frozen GPUI mode now shows a mission proposal as an ordinary question with Droid's labels (the driver changed under it). Not reported by the user, so left.
- The usage tool reads the account this session runs on; take the user's word on a reset when they switch accounts.

## Testing policy and test cleanup

The testing policy is on `daemon/droid` (AGENTS.md "Testing rules"; proptest and fast-check). The paused test cleanup is a side thread in `references/backlog.md`; its worktree and branch are gone, and its old notes are in this file's git history (before session 41).

## Index: which file holds what, and who writes to it

| File | Holds | Written by |
|---|---|---|
| `HANDOFF.md` | This page | Every session, rewritten at each step |
| `status-log.md` | The dated history, newest last | Every session, append only |
| `decisions.md` | The user's answers (Q1 to Q12 and later) and what is still open | Whoever asks the user something |
| `research.md` | The research steps R1 to R13, ticked as done, with R7, R9 and R12's findings | Research sessions |
| `plan.md` | The phases | Rarely |
| `findings/2-zgx.md` | What zgx is; 2.1 plugins, 2.2 templates, 2.3 host to scripts | Research |
| `findings/4-shape-and-placement.md` | Plugin or mode; **4.4 the placement rule**; 4.5 consent; 4.6 ACP; 4.7 zgx's chat; 4.8 engine and sign-in; 4.9 shell | Research |
| `findings/5-ledger-and-worklist.md` | The divergence ledger; **5.1 the R8 worklist** (tick rows here) | Research |
| `findings/5.2-5.5-workstreams-and-rust-rules.md` | 5.2 workstreams; 5.3 roster and agents; **5.4 rules stay in Rust**; 5.5 listeners, Ledger, PRs, lead pieces | Research |
| `findings/5.6-5.10-chat-actions-pages-models.md` | 5.6 queue, pinned, PRs, shared folder, branch, spec review; 5.7 session actions; 5.8 menus, settings, autonomy; 5.9 commands, keys, pages; 5.10 models | Research |
| `findings/5.11-agent-groups-and-lead-cards.md` | The lead's agent tool folds and lead cards; the dock overlap to decide | Research |
| `findings/5.12-menu-items-have-no-condition.md` | `zeron.menu` has no `when`; the three-line hook | Research |
| `findings/5.13-mission-sidebar-and-progress-view.md` | A first look at the mission sidebar and the Ledger progress view | Research |
| `findings/5.15-missions-and-mission-control.md` | A first look at Mission Control, the Missions page, onboarding, the mission header (row unticked) | Research |
| `findings/5.16-session-state-and-the-proxy.md` | A Droid session's live state field by field, the proxy's watch and actions; the loops pill | Research |
| `findings/5.17-listeners-on-zgx.md` | A workstream's listeners on zgx (B11's source) | Research |
| `findings/5.22-roster-on-zgx.md` | The roster on zgx (the Agents tab, agents as child chats, the Subagents tab): Factory's roster read from the renderer, GPUI's departures, the proxy's additions, hooks H1 to H4, briefs B17a to B17e proposed, questions Q1 to Q11 (session 26) | Research |
| `findings/5.23-spec-review-on-zgx.md` | Spec review on zgx: Factory's behaviour, GPUI's, what zgx has and lacks, the design (R1, R2, P1, P2, C1, hooks H1 to H6), questions Q1 to Q6 (§6); reviewed and ticked (session 22) | Research |
| `findings/5.24-session-actions-on-zgx.md` | Session actions on zgx (rewind, compress, handoff, context, copy as Markdown, folder trust, create skill, search, stop, loops…), what the proxy adds, the hooks, questions Q1 to Q11 at its end; reviewed and ticked (session 22) | Research |
| `reference/zgx-droid-session-actions.md` | Session actions on zgx (B15): the typed commands' flow, the proxy ops, the chat-making helper, the ring hook, the plugin modules | From B15a's keep-file |
| `reference/zgx-droid-spec-review.md` | Spec review on zgx: where the pieces are and what B14a, B14b and B14c built | From 5.23's keep-file |
| `findings/5.25-shared-folder-on-zgx.md` | The shared folder on zgx: Factory's Files tab mapped, GPUI's rules to carry, zgx's `files_pane`/`file_viewer`, briefs B16a to B16e proposed, questions Q1 to Q14 (session 26) | Research |
| `findings/5.26-workstream-basics-on-zgx.md` | The workstream basics on zgx: the New Workstream dialog (Factory's `Kef`/`dKd`/`uKd` read again, what machine choice drops, GPUI's departures, what the branch field needs from the held worktrees research), the launch shown in the chat (steps, locked composer, failure and Discard), the lead's row menu (only Settings is new) and Workstream settings on a "Daemon" Settings page (hook S1), the hover-card roster (Factory has none; not built), hooks C1 and S1, proxy ops, briefs B22a to B22e, questions Q1 to Q11 (session 33) | Research |
| `findings/5.27-missions-on-zgx.md` | Missions outside Mission Control's views: the Missions page, the mission panel, the sessions list, header and pause/resume, Mission mode and onboarding, the engine and proxy, hooks, briefs B24a-f, questions (session 35; answered, see `decisions.md`) | Research |
| `findings/5.28-mission-control-views-on-zgx.md` | Mission Control's views: what Factory's desktop has against the TUI's eight views; the user's pick folds the extras into one panel, so its B25 briefs shrink to B24's extras (session 35) | Research |
| `findings/5.29-models-and-defaults-on-zgx.md` | Models and defaults: Droid's default model, Session Defaults, Missions and Workstream defaults pages, Custom Models, the Go allowance, the cache row, hooks M1 and K1, briefs B26a-i (session 35) | Research |
| `findings/5.30-worktrees-and-branches-on-zgx.md` | Worktrees and branches: the branch field, checkout switching and its dialogs, origin sync, Settings › Worktrees and setup profiles, managed worktrees and the archive guard (hook A1), briefs B27a-f (session 35) | Research |
| `findings/5.20-ledger-progress-on-zgx.md` | The Ledger's progress report as a Migration tab (B12's source) | Research |
| `briefs/README.md` | How a brief is handed over; **"Every brief": the rules every subagent follows** | The planning session |
| `briefs/B24-missions.md`, `B26-models-and-defaults.md`, `B27-worktrees-and-branches.md` | The session-35 build round: each points at its findings file and lists the user's overrides; not started | The planning session |
| `briefs/B16-shared-folder.md` | B16 the Shared files tab, parts a to e (a built, `56356959`); its "Status" | The planning session |
| `briefs/B17-roster.md` | B17 the roster (the Agents tab, agents as child chats), parts a to d | The planning session |
| `briefs/B18-r26-fixes.md` | B18, R26's fixes, parts a to e, all built | The planning session |
| `briefs/R26-in-app-check.md` to `briefs/R32-in-app-check.md` | The Haiku in-app checks: R26's Rules, Paths, Start, End and items (every later one builds on them; R28 adds the capture helpers), and each one's checked Result. R32 is the newest and the shortest template | The planning session |
| `briefs/B15-session-actions.md` | B15 session actions in three parts (a: proxy actions and commands, context dialog; b: rewind; c: copy as Markdown, search, folder trust); its "Status" holds the running builder's handoff | The planning session |
| `briefs/B14-spec-review.md` | B14 spec review in three parts (a: rules, proxy, question, card; b: the Plan tab; c: comments), with the user's session 22 answers | The planning session |
| `briefs/B13-engine-accepts-only-its-daemon.md` | B13 (the user's yes, session 17): after its first check the engine still checks that 37643's daemon is the one it spawned, and closes a stray | The planning session |
| `briefs/B6-in-app-check.md` | The in-app check's method and evidence rules (run 1 of B5/B6); the template for the round's final check | The planning session |
| `reference/README.md` | The rules for builders' references | The planning session |
| `reference/zgx-plugin-ui.md` | zgx's `ds` components, plugin SDK, page layouts; timers inside effects, burst tests, the design lint and a relaunch in page tests (R41) | From keep-files |
| `reference/zgx-droid-proxy.md` | The Droid proxy's read code, actions, published shape | From keep-files |
| `reference/zgx-droid-session-watch.md` | B7: the session watch, `chat.turn_word`, the turn foot hook, `OWN_ACTIONS`; B28a's loops pill | From B7's keep-file |
| `reference/droid-background-tasks.md` | B9: Zeron's task-list surface and Droid's driver pieces | From B9's keep-file |
| `reference/zgx-chat-wallpaper.md` | B10: wallpaper in chats, headless test recipes | From B10's keep-file |
| `reference/zgx-plugin-snapshots.md` | B18d: who writes and sweeps `.loaded`, the 60 s start rule, the windowless-engine gap | From B18d's keep-file |
| `reference/zgx-droid-shared-files.md` | B16a and B16b: the Shared files tab, its proxy side (rules, reader, asks, published shape) and the plugin's tab, keys and openers | From B16a's and B16b's notes |
| `reference/zgx-droid-models-and-defaults.md` | B26: Droid's model catalog and default mark, the defaults pages' frame, Custom Models and its editor, the Go allowance, Set defaults (hook M1), the validator fallback, the cache row (hook K1), testing on a real Droid | From B26's keep-file |
| `reference/zgx-droid-missions.md` | B24: missions' rules, watch, bridge, pages, tabs, Mission mode, header, the hooks it added; R41: the header's state, the reload from Droid on show, Mission never recalled on a new chat, reading the test zgx's docs | From B24's keep-file |
| `reference/zgx-droid-roster.md` | B17a: the roster's rules, proxy, bridge and engine frames; what B17b to B17d call | From B17a's keep-file |
| `reference/zgx-droid-workstreams.md` | B28b: the sidebar's Workstreams section (hook W1), its plugin, the app's side, the proxy's rows; R41 A: when leads are listed, which are drawn, the palette's way in | From B28's keep-file |
| `reference/zgx-droid-commands-and-wakes.md` | B18a: wake turns and `note_wake`, the Failed card's cause, the `/` list from engine to driver (`Offer::of`), how to run the headless R26 checks | From B18a's keep-file |
| `reference/zgx-test-launch.md` | B8: the engine's keeper guard and the test zgx launch script | From B8's keep-file |
| `reference/zgx-in-app-capture.md` | B19c: how a test zgx's popups are windows of their own on Windows, why captures missed them, the capture helpers' home | From B19c's keep-file |
| `reference/zgx-droid-listeners.md` | B11: the shared-folder reader (B12 builds on it), the listeners' published shape, the SDK call, the card and flow, canvas facts, the in-app check's steps | From B11's keep-file |
| `reference/zgx-droid-ledger.md` | B12: the Ledger's rules, the proxy's `progress` shape, the Migration tab | From B12's keep-file |
| `reference/fresh.ts` | Lists notes under `docs/zgx` whose sources changed since `checked` | — |

New findings go in a new file under `findings/` (next number 5.31) with a row here. If a fact in any file looks stale, check it against the code or `upstream/main` and correct it in place.
