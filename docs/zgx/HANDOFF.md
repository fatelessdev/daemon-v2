# Moving Daemon to zgx: handoff

This folder is the shared notes of the move from GPUI to zgx, Zeron's Luau interface in `apps/zgx`. Several sessions on several accounts work from it, so it is split by who edits what: this page is short and always true as of now; everything else is a file per topic. It replaced the single file `docs/zgx-migration.md` on 2026-11-14 (session 5); the section numbers used all over these notes (4.4, 5.6, 6a, R8, Q11) are kept, and the index below says which file holds each.

## Handoff prompt (paste this, or just point a new session at this file)

> You are continuing Daemon's move from GPUI to zgx. Read `AGENTS.md`, the index of `MEMORY.md`, then `docs/zgx/HANDOFF.md` whole. Then read only the files its "Do next" step names; the index says where everything else is. Earlier sessions' findings are in those files, so don't re-derive them.
>
> **State as session 8 left it (2026-11-15, about 03:00 UTC):** the mirror is done and committed in the worktree, the turn's duration last (`8e90800f`). Brief B2 is built and **uncommitted** there, not yet seen in the app. One thing waits on the user (stopping the old test zgx and engine). Carry on at "Do next", step 3. Implementation goes to an Opus 5.5 subagent at high effort and you review; stop at 90% of the 5-hour limit and bring this page up to date before you do.

## Where it stands (2026-11-14, about 20:15 UTC, session 7 stopped at 81%)

- **Branches.** Upstream Zeron v0.3.4 is merged on branch `claude/zgx-upstream-merge-349f10`, in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`. All implementation happens there. These notes live on `daemon/workstream-parity` in the main checkout and are edited there. Nothing is pushed.
- **What works.** zgx builds and runs on Windows on Daemon's engine, signed in to the user's Zeron account; a Droid chat works in zgx's stock chat and from the phone. Brief B1 is done and committed (`962b2be3`, `126449b2`, `a38c73e3`, `5864c9ed`). Droid's wire id is `acp.daemon-droid` (`zeron_proto::DROID_SLUG`); a Droid chat's messages are mirrored into its synced doc (`crates/engine/src/droid_mirror.rs`, deviation 114).
- **Committed in the worktree (session 7), the worktree clean:** mirror rounds 1 to 3 as `81f3f812` (the user agreed the real-Droid run stands in for an in-app try, Q14); the parked-run change as `0d27cd33` (Q13; it and the stamp change it forced are in `briefs/mirror.md`, "Session 7"); Droid's mark in zgx as `e35596c4`, seen through zgx's inspector in the model picker (Droid tab and model row), a new chat's composer chip, the "Droid → Codex" delegation label and a Droid chat's sidebar row.
- **Checks after these commits (session 7):** `check-load-race.ts` and `check-reconnect.ts` all rows matched (java and the jar are in `C:\Users\dashi\tools\tla`); `confirm.ps1` 37 and 2 pass; engine `droid_mirror` 18, harness `droid::store` 23, `droid_return` 1; the mirror's real-Droid journeys pass (the subagent's run).
- **Processes.** Droid's daemon on 37643 (PID 15364) is the user's: never touch it. The isolated Droid for tests (`bun serve.ts` PID 16184, `droid daemon --port 23913` PID 18480) is still up from session 6. The test engine stopped itself at 19:06 UTC when its exe was renamed aside for a build ("the app is gone", see `briefs/mirror.md`, "Session 7"); session 7 rebuilt `target\debug\zeron-engine.exe` and relaunches zgx on it (the zgx env vars are in `briefs/B1-zgx-on-daemons-engine.md` line 19, plus `ZERON_DROID_DAEMON_PORT=23913`). zgx runs with `--inspect`; session 6's `zi.py` (in session 7's scratchpad too) drives it over `%LOCALAPPDATA%\zgx-inspect`.
- **Session 8 (2026-11-15, from about 01:15 UTC):** a Haiku summary of session 7's transcript agreed with this page, nothing was stale. Session 6's `serve.ts` (16184, Droid 18480) and the test zgx and engine (20812, 23676) are still up: this session was not permitted to stop processes, so a second, fresh `serve.ts` runs beside them on port 31800. The user's own Droid daemon on 37643 is now PID 19596 (restarted about 20:31 UTC on the 14th, not by a session).
- **The user's standing decisions:** Daemon is Droid's only client (no design for Factory's app or the CLI touching a session); research runs in parallel with builds and subagents; the pinned message is skipped on zgx; the queue and archiving a working chat stay Zeron's; Droid's four autonomy levels go in Zeron's own access chip through a small hook; Lagoon's scene and theme are dropped. All of them, with the user's words, are in `decisions.md`.

## Waiting on the user

One thing (session 8): leave to stop the old test zgx and its engine (PIDs 20812 and 23676, started by session 7), or the user ends them in Task Manager. Without it a rebuilt engine and zgx can't be put in their place, so B2's page and "Worked for" can't be looked at. Q13 and Q14 were answered in session 7 (`decisions.md`).

## The subagent (rewritten each time it reports)

**As of 2026-11-15 about 03:00 UTC: NO subagent is running.** Session 8's Opus subagent built brief B2; it is **uncommitted in the worktree** (7 upstream files with 27 lines added, plus new files; `git status` there lists them) and stays so until the page has been seen in the app. The planning model read the upstream hunks, the plugin's Luau and `bridge.rs`; `apps/zgx/src/plugins/droid.rs` is still to read line by line. Everything about it, the gaps against the GPUI section included, is in `briefs/B2-plugin-plumbing.md`, "Session 8". The step before it is closed: the turn's duration is reviewed and committed as `8e90800f` (engine `droid_mirror` 21, `droid_return` 1, real-Droid journeys 1, 3 and 8 pass on it; findings in `briefs/mirror.md`, "Session 8, later"). Not done: "Worked for" was not looked at in a zgx window, because the running test engine is the old build and this session may not stop it; the doc field is what journey 1 asserts, and zgx's drawing of it is upstream's own. The fresh `serve.ts` (port 31800, daemon PID 11944) is up.

**If a later session starts a subagent and this paragraph says RUNNING when you arrive, it died with that session.** Run `git status` and `git diff --stat` in the worktree; run the targeted tests (`cargo test --locked -p zeron-harness --lib droid::store`, `-p zeron-engine --lib droid_mirror`, `-p zeron-engine --test droid_return`, with `RUST_MIN_STACK=8388608`, from PowerShell with vcvars64 loaded); fix or revert what doesn't compile; hand the rest to a new Opus 5.5 subagent. The real-Droid run: start `bun .claude/skills/verify-droid-harness/wider/serve.ts` in the worktree with `DROID_EXECUTABLE` = the main checkout's `droid\dist\droid.exe`, set the four variables it prints, then `pwsh -File .claude\skills\verify-droid-routing-formal\confirm\confirm-wider.ps1 -RealDroid` (about 5 minutes warm). A running engine locks `target\debug\zeron-engine.exe`: rename the exe aside before a build that links it.

## Do next, in this order

1. Done in session 8: the two flaky `engine_on_real_droid.rs` tests are fixed and `confirm-wider.ps1 -RealDroid` passed whole on a fresh `serve.ts` (`briefs/mirror.md`, "Session 8").
2. Done in session 8: the turn's duration is committed (`8e90800f`). The queued message's place is left as it is, with the reason in `briefs/mirror.md` ("Session 8, later"). Owed, when a zgx on a fresh engine build next runs: look at "Worked for" on a finished Droid turn.
3. **Brief B2: see it, close its gaps, commit.** It is built and uncommitted (`briefs/B2-plugin-plumbing.md`, "Session 8"). (a) Stop the old test zgx and engine (PIDs 20812, 23676; session 8 was not permitted to, so the user does it or allows it), rebuild the engine and zgx, launch zgx on the `serve.ts` Droid and look at the "Workstreams" page with a workstream started through `WS_SPAWN_RUNNER`; look at "Worked for" on a finished Droid turn in the same run. (b) Read `droid.rs` and settle the listed gaps against the GPUI section: mirror it, or ask the user where the page should differ. (c) Commit. Then its follow-ups: check every plugin placement in the running app (R7 in `research.md`: some selectors silently draw nothing, `#session-header` among them) and add a `when` to `zeron.menu` (5.8).
4. **Research left** (`research.md` has the list; `findings/5-ledger-and-worklist.md` the R8 worklist): R8's unread groups (Software Factory's screens; agent groups and lead cards in zgx's transcript; the missions sidebar piece and progress view) and its second pass against Factory's code as each piece is built; R4's remainder; R3b (low priority); the four checks that need a running app (5.8 folder trust, 5.2 where "before `#sidebar`" lands, 5.7 a dialog from a row menu, 5.6 Markdown selection in a plugin tab); then R13, the mockups, which need the user.
5. Open with the user, low priority: the OpenCode Go ring (5.10). Shortfall 2 (no way to reopen a closed window) waits for packaging.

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
