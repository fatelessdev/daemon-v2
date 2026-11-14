# Moving Daemon to zgx: handoff

This folder is the shared notes of the move from GPUI to zgx, Zeron's Luau interface in `apps/zgx`. Several sessions on several accounts work from it, so it is split by who edits what: this page is short and always true as of now; everything else is a file per topic. It replaced the single file `docs/zgx-migration.md` on 2026-11-14 (session 5); the section numbers used all over these notes (4.4, 5.6, 6a, R8, Q11) are kept, and the index below says which file holds each.

## Handoff prompt (paste this, or just point a new session at this file)

> You are continuing Daemon's move from GPUI to zgx. Read `AGENTS.md`, the index of `MEMORY.md`, then `docs/zgx/HANDOFF.md` whole. Then read only the files its "Do next" step names; the index says where everything else is. Earlier sessions' findings are in those files, so don't re-derive them.
>
> **State as session 5 left it (2026-11-14 19:05 UTC):** nothing is running. The worktree `.claude\worktrees\zgx-upstream-merge-349f10` holds uncommitted, unreviewed work: mirror rounds 1 to 3 (an Opus subagent finished them and reported; the targeted tests pass) and an unbuilt fix for Droid's icon in zgx. Your first job is "Do next" step 1: review that diff, re-run the tests and the real-Droid journeys, copy four skill files out of the worktree, and ask the user the parked-run question, then whether the test run stands in for their in-app try so the worktree can be committed. Step 2 is building zgx to look at the icon. Implementation goes to an Opus 5.5 subagent at high effort and you review; stop at 90% of the 5-hour limit and bring this page up to date before you do.

## Where it stands (2026-11-14 19:05 UTC: session 5 stopped at its usage limit; no session or subagent is running)

- **Branches.** Upstream Zeron v0.3.4 is merged on branch `claude/zgx-upstream-merge-349f10`, in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`. All implementation happens there. These notes live on `daemon/workstream-parity` in the main checkout and are edited there. Nothing is pushed.
- **What works.** zgx builds and runs on Windows on Daemon's engine, signed in to the user's Zeron account; a Droid chat works in zgx's stock chat and from the phone. Brief B1 is done and committed (`962b2be3`, `126449b2`, `a38c73e3`, `5864c9ed`). Droid's wire id is `acp.daemon-droid` (`zeron_proto::DROID_SLUG`); a Droid chat's messages are mirrored into its synced doc (`crates/engine/src/droid_mirror.rs`, deviation 114).
- **Uncommitted in the worktree, three things:**
  1. Mirror round 1 (reviewed, tests passed): the mirror loads a chat's session only while there is something to copy; a chat returning to Droid is not handed Droid's own reply.
  2. Mirror rounds 2 and 3 (NOT reviewed): see "The subagent" below.
  3. Droid's mark in zgx (written by the planning model, NOT built): `apps/zgx/ui/assets/icons/droid-mark.svg` (new), one arm in `apps/zgx/src/agents.rs` `mark()`, `droid` in `apps/zgx/ui/ds/mark.luau`.
- **The user's standing decisions:** Daemon is Droid's only client (no design for Factory's app or the CLI touching a session); research runs in parallel with builds and subagents; the pinned message is skipped on zgx; the queue and archiving a working chat stay Zeron's; Droid's four autonomy levels go in Zeron's own access chip through a small hook; Lagoon's scene and theme are dropped. All of them, with the user's words, are in `decisions.md`.

## The subagent (rewritten each time it reports)

**As of 2026-11-14 19:00 UTC: NO subagent is running. Session 5 STOPPED here at 96% of its 5-hour limit (resets 20:50 UTC), with the review of rounds 2 and 3 only begun.** The Opus 5.5 subagent finished and reported; its report, as it gave it and NOT yet checked by a planning model beyond the diff summary and the two hooks in upstream files:
- The worktree compiles; targeted tests pass (harness `droid::store` 23, engine `droid_mirror` 17, `droid_return` 1); `check-load-race.ts` 6/6, `check-reconnect.ts` 10/10, `confirm.ps1` 37 driver and 2 engine tests. Session 5 re-ran the three targeted commands itself at 18:30 UTC: 23, 17 and 1 passed, as reported.
- Round 2 as built: stamps in `droid-mirror.json` in the data dir (one write 2 s after the first change, private and atomic); the 20-session cache; **one nudge only, after an in-place compress** (`droid_session.rs` ~83; its table of every `DroidSessionAction`, with the Droid line that decided each, is in the report and must be copied into `briefs/mirror.md` from the transcript: `~\.claude\projects\C--Users-dashi-Documents-daemon-v2\f3b3add7-b221-4dfe-acbd-1a94de7cb570` and its `subagents` folder, agent `a3d890b12d5a3beda`); row 114 updated, row 115 is the skipped pinned message. `lib.rs` gained a `#[doc(hidden)]` re-export of two test-visible counters.
- Round 3: all seven journeys pass against an isolated real Droid. The test lives ONLY in the worktree's untracked skill folder: `.claude\skills\verify-droid-routing-formal\confirm\wider\mirror_on_real_droid.rs`, run by `confirm-wider.ps1 -RealDroid` (which copies it into `crates/engine/tests` and removes it after). Journey 3 needed a new scripted move `REPORT_TO <session>` in `verify-droid-harness\wider\serve.ts`, because a finished agent does not wake its lead by itself in Droid; it ran once and was not re-run on the final code.
- **`.claude/` is gitignored, so these skill edits don't travel by git: copy `verify-droid-routing-formal\SKILL.md`, `confirm\confirm-wider.ps1`, `confirm\wider\mirror_on_real_droid.rs` and `verify-droid-harness\wider\serve.ts` from the worktree to the main checkout.**
- **For the user, found by the subagent:** after a turn run by this engine, the run stays parked for up to 30 minutes (`ZERON_SESSION_IDLE_MS`), and round 1's rule keeps the mirror's keeper for as long as a run holds the chat, so the session stays loaded that long. The journeys shorten the timer to get past it. Whether a parked run should count as holding the chat is undecided.
- Two departures from Factory in the cache, written into row 114: every watched session is spared from eviction, not just one active one, so the cache can sit above 20; a cached session whose frames were missed is marked stale and reloads on its next watch.
- It renamed `target\debug\zeron-engine.exe` to `zeron-engine.running-9208.exe` (the user's test engine runs from it); it left no processes of its own.

**If a later session starts a subagent and this paragraph says RUNNING when you arrive, it died with that session.** Run `git status` and `git diff --stat` in the worktree; run the targeted tests (`cargo test --locked -p zeron-harness --lib droid::store`, `-p zeron-engine --lib droid_mirror`, `-p zeron-engine --test droid_return`, `-p zeron-engine --test mirror_on_real_droid`, with `RUST_MIN_STACK=8388608`); fix or revert what doesn't compile; hand the rest to a new Opus 5.5 subagent with `briefs/mirror.md` as its brief. Processes it may have left: a `bun` running `serve.ts` and the `droid.exe` processes that started. Never touch the Droid daemon on port 37643 (PID 15364 on 2026-11-14) or the test engine `zeron-engine.exe` (PID 9208): they are the user's. That engine locks `target\debug\zeron-engine.exe`, so rename the exe aside before a build that links it.

## Do next, in this order

1. **Review the subagent's rounds 2 and 3** (it has reported, see above; the review is not done): read the diff of `droid_mirror.rs` and `store.rs`, re-run the targeted tests and `confirm-wider.ps1 -RealDroid` yourself, copy the four skill files to the main checkout, delete the pointer file `docs/zgx-migration.md`, write what was found into `briefs/mirror.md` and `status-log.md`, and put the parked-run question to the user. Then ask the user once whether the real-Droid test run stands in for their in-app try before the worktree is committed (memory `test-it-yourself`, `commit-after-in-app-test`).
2. **Build zgx and look at Droid's icon** in the model picker, the composer chip and the sidebar row (the fix is unbuilt).
3. Run `verify-droid-routing-formal` (the store's load and eviction changed) and the `verify-droid-harness` journeys, if the subagent didn't.
4. **Mirror, if a small hook does it, else leave and say so:** a message queued mid-turn should sit on the phone where the desktop shows it; mirrored replies should carry the turn's duration.
5. **Brief B2**, the plugin plumbing (`briefs/B2-plugin-plumbing.md`, written in full). Its first follow-ups: check every plugin placement in the running app (R7 in `research.md`: some selectors silently draw nothing, `#session-header` among them) and add a `when` to `zeron.menu` (5.8).
6. **Research left** (`research.md` has the list; `findings/5-ledger-and-worklist.md` the R8 worklist): R8's unread groups (Software Factory's screens; agent groups and lead cards in zgx's transcript; the missions sidebar piece and progress view) and its second pass against Factory's code as each piece is built; R4's remainder; R3b (low priority); the four checks that need a running app (5.8 folder trust, 5.2 where "before `#sidebar`" lands, 5.7 a dialog from a row menu, 5.6 Markdown selection in a plugin tab); then R13, the mockups, which need the user.
7. Open with the user, low priority: the OpenCode Go ring (5.10). Shortfall 2 (no way to reopen a closed window) waits for packaging.

## How the user wants the work done

- **Implementation goes to an Opus 5.5 subagent at high effort; the planning model reviews the result** and does not write the code itself (a three-line fix like the icon is the exception).
- **Update these notes after every finished step**, before starting the next: what was done, what was found, what is half-done and how far. Sessions end without warning and the user moves between accounts. Each kind of note has its file (below); this page's "Where it stands", "The subagent" and "Do next" must be true as of now, and are rewritten, not appended to. Commit the notes freely.
- **Stop at 90% of the 5-hour usage limit.** Check after each step (`mcp__ccd_session_mgmt__get_usage`). At 90%, start nothing new: bring this page and `status-log.md` up to date, commit, tell the user.
- Factory is the spec for Droid's behaviour, and anything that departs from it or from a recorded decision is asked first (AGENTS.md). Harness work is committed only after the user has tried it in the running app or agreed that a test run stands in.
- **The user tests as little by hand as possible** (memory `test-it-yourself`): drive a real Droid, the engine's RPC or zgx yourself first.
- Builds: one at a time, long ones in the background, never a whole test suite after a small fix (memory `build-env-windows`, the `rust-build-cache` skill). A cold build is about 27 minutes, an engine rebuild after one crate changes about 3. Use zgx's dev profile for everyday work.
- While both apps exist, run only one of zgx and the installed Daemon: their engines share Droid's daemon on port 37643 and each restarts the one it didn't start. The test data folder is `%USERPROFILE%\.daemon-zgx-test`, port 27871; the installed Daemon's data and engine are never touched.
- Say things in plain words. Explain terms like "lead" (a workstream's main session, the one chat the user talks to; `GLOSSARY.md`) the first time. The user says "plugin" and "template" interchangeably; they are different (2.1, 2.2), so work out which is meant and say so.
- Upstream is fetched; read it with `git show upstream/main:<path>` without checking it out. Keep tool output short (grep and line ranges, never whole large files).

## Index: which file holds what, and who writes to it

| File | Holds (old section numbers) | Written by |
|---|---|---|
| `HANDOFF.md` | This page | Every session, rewritten at each step |
| `status-log.md` | "Status": the dated history, newest last | Every session, append only |
| `decisions.md` | 8: the user's answers (Q1 to Q12, session 5's) and what is still open | Whoever asks the user something |
| `research.md` | 7: the research steps R1 to R13, ticked as done, with R7, R9 and R12's findings | Research sessions |
| `plan.md` | 6: the phases | Rarely |
| `findings/1-upstream.md` | 1: what changed upstream | — |
| `findings/2-zgx.md` | 2: what zgx is; 2.1 plugins, 2.2 templates, 2.3 host to scripts | Research |
| `findings/3-daemon-today.md` | 3: Daemon's code by layer, merge forecast | — |
| `findings/4-shape-and-placement.md` | 4: plugin or mode; 4.1 to 4.3 plugins and chat; **4.4 the placement rule**; 4.5 consent; 4.6 ACP; 4.7 what zgx's chat has; 4.8 engine and sign-in; 4.9 shell | Research |
| `findings/5-ledger-and-worklist.md` | 5: the divergence ledger; **5.1 the R8 worklist** (tick rows here) | Research |
| `findings/5.2-5.5-workstreams-and-rust-rules.md` | 5.2 workstreams; 5.3 roster and agents; **5.4 rules stay in Rust**; 5.5 listeners, Ledger, PRs, lead pieces | Research |
| `findings/5.6-5.10-chat-actions-pages-models.md` | 5.6 queue, pinned, PRs, shared folder, branch, spec review; 5.7 session actions; 5.8 menus, settings pages, autonomy; 5.9 commands, keys, the pages; 5.10 models and defaults | Research |
| `briefs/README.md` | 6a's opening: how a brief is handed over | — |
| `briefs/B0-merge.md` | B0, its state and result (done) | — |
| `briefs/B1-zgx-on-daemons-engine.md` | B1, its progress, shortfalls, session 3 (done) | — |
| `briefs/mirror.md` | The mirror's design (shortfall 1), session 4's follow-ups, rounds 2 and 3 | The planning session, after each subagent report |
| `briefs/B2-plugin-plumbing.md` | B2 in full (not started) | The planning session |

New findings go in a new file under `findings/` (next number 5.11) with a row here, not into a growing old one. Two sessions should never be appending to the same file at once, except `status-log.md`, where each adds one dated line at the end.

If a fact in any file looks stale, check it against the code or `upstream/main` and correct it in place.
