# Moving Daemon to zgx: handoff

This folder is the shared notes of the move from GPUI to zgx, Zeron's Luau interface in `apps/zgx`. Several sessions on several accounts work from it, so it is split by who edits what: this page is short and always true as of now; everything else is a file per topic. It replaced the single file `docs/zgx-migration.md` on 2026-11-14 (session 5); the section numbers used all over these notes (4.4, 5.6, 6a, R8, Q11) are kept, and the index below says which file holds each.

## Handoff prompt (paste this, or just point a new session at this file)

> You are continuing Daemon's move from GPUI to zgx. Read `AGENTS.md`, the index of `MEMORY.md`, then `docs/zgx/HANDOFF.md` whole. Then read only the files its "Do next" step names; the index says where everything else is. Earlier sessions' findings are in those files, so don't re-derive them.
>
> **State as session 11 left it (2026-11-15, about 05:15 UTC, early in a 5-hour window that resets 09:30 UTC):** the engine and zgx are rebuilt and current with the branch; "Worked for" was seen in zgx on a fresh build and reads 21s on a `RUN_COMMAND` turn (done). **This is an Opus session, so it builds and does no research (the user's rule, memory `research-on-fable-build-on-opus`).** It wrote 5.14 (automations, Software Factory) and a first look 5.15 (missions) before that rule; both are marked as Opus research; the user let 5.14 stand (B4 is built on it), and 5.15's group stays unticked. Brief B3 (Droid's autonomy levels in Zeron's access chip, the user's decision) is with an Opus 5.5 subagent: see "The subagent". Carry on at "Do next". Implementation goes to an Opus 5.5 subagent at high effort and you review; stop at 90% of the 5-hour limit and bring this page up to date before you do.

## Where it stands (2026-11-15, about 05:15 UTC, session 11)

- **Branches.** Upstream Zeron v0.3.4 is merged on branch `claude/zgx-upstream-merge-349f10`, in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`. All implementation happens there. These notes live on `daemon/workstream-parity` in the main checkout and are edited there. Nothing is pushed.
- **What works.** zgx builds and runs on Windows on Daemon's engine, signed in to the user's Zeron account; a Droid chat works in zgx's stock chat and from the phone. Brief B1 is done and committed (`962b2be3`, `126449b2`, `a38c73e3`, `5864c9ed`). Droid's wire id is `acp.daemon-droid` (`zeron_proto::DROID_SLUG`); a Droid chat's messages are mirrored into its synced doc (`crates/engine/src/droid_mirror.rs`, deviation 114).
- **Committed in the worktree (session 7), the worktree clean:** mirror rounds 1 to 3 as `81f3f812` (the user agreed the real-Droid run stands in for an in-app try, Q14); the parked-run change as `0d27cd33` (Q13; it and the stamp change it forced are in `briefs/mirror.md`, "Session 7"); Droid's mark in zgx as `e35596c4`, seen through zgx's inspector in the model picker (Droid tab and model row), a new chat's composer chip, the "Droid → Codex" delegation label and a Droid chat's sidebar row.
- **Checks after these commits (session 7):** `check-load-race.ts` and `check-reconnect.ts` all rows matched (java and the jar are in `C:\Users\dashi\tools\tla`); `confirm.ps1` 37 and 2 pass; engine `droid_mirror` 18, harness `droid::store` 23, `droid_return` 1; the mirror's real-Droid journeys pass (the subagent's run).
- **Processes.** Droid's daemon on 37643 (PID 15364) is the user's: never touch it. The isolated Droid for tests (`bun serve.ts` PID 16184, `droid daemon --port 23913` PID 18480) is still up from session 6. The test engine stopped itself at 19:06 UTC when its exe was renamed aside for a build ("the app is gone", see `briefs/mirror.md`, "Session 7"); session 7 rebuilt `target\debug\zeron-engine.exe` and relaunches zgx on it (the zgx env vars are in `briefs/B1-zgx-on-daemons-engine.md` line 19, plus `ZERON_DROID_DAEMON_PORT=23913`). zgx runs with `--inspect`; session 6's `zi.py` (in session 7's scratchpad too) drives it over `%LOCALAPPDATA%\zgx-inspect`.
- **Session 8 (2026-11-15, from about 01:15 UTC):** a Haiku summary of session 7's transcript agreed with this page, nothing was stale. Session 6's `serve.ts` (16184, Droid 18480) and the test zgx and engine (20812, 23676) are still up: this session was not permitted to stop processes, so a second, fresh `serve.ts` runs beside them on port 31800. The user's own Droid daemon on 37643 is now PID 19596 (restarted about 20:31 UTC on the 14th, not by a session).
- **Session 9 (2026-11-15, about 03:25 to 03:50 UTC, started at about 85% of the 5-hour window, which resets at 06:20 UTC):** a Haiku summary of session 8's transcript agreed with this page. The user allowed stopping the old test zgx and engine (20812, 23676) and they are stopped: `target\debug\zeron-engine.exe` and `apps\zgx\target\debug\zeron-zgx.exe` are no longer locked, so both can be rebuilt in place. Still up: session 6's `serve.ts` pair (bun 16184, Droid 18480, port 23913) and session 8's Droid for tests (11944, `serve.ts` on port 31800); the user's own Droid daemon is still 19596. No research was done and no code was changed; the worktree's `git status` is what session 8 left.
- **Session 10 (2026-11-15, about 03:40 to 04:10 UTC, 58% of the 5-hour window at the end, which resets 08:40 UTC):** B2's gaps closed by a subagent, reviewed, seen in zgx and committed (`ee377ecb`); engine and zgx rebuilt in place (`target\debug\zeron-engine.exe`, `apps\zgx\target\debug\zeron-zgx.exe`, both current with that commit). Session 10 started and stopped its own zgx, engine and `serve.ts`; nothing of its own is left running. Still up, not this session's: the `serve.ts` pairs on 23913 (bun 16184, Droid 18480) and 31800 (bun 20396, Droid 11944, broken as said in "Do next"). The user's own Droid daemon is now PID 15540, restarted at 03:55 UTC by the installed Daemon's engine (`zeron.exe engine`, PID 17232), not by a session: the installed Daemon is running, so mind the one-app-at-a-time rule below (the test zgx was given its own Droid port, so they did not meet).
- **Session 10, later (to about 04:30 UTC, 5-hour window resets 08:40 UTC):** the follow-ups committed (`1a377555`); the skill's new files are in both checkouts' `.claude/skills/verify-droid-harness/` (the folder is ignored by git, `.gitignore:16`, so they are not in any commit). zgx's exe is one commit behind (`menus.luau` and the SDK are scripts, read at launch; `mod.rs` and `plugin_menus.rs` need a rebuild before the `only` field reaches a running app). Session 10 stopped its second zgx, engine and `serve.ts` (port 30139) too. **Hard rule for the test zgx (the user asked, 2026-11-15, that the installed Daemon never be disturbed): never launch it without `ZERON_DROID_DAEMON_PORT` set to a `serve.ts` Droid's port, its own `ZERON_ZGX_ENGINE_DATA`, and `FACTORY_HOME_OVERRIDE`; without the port the test engine takes over the user's Droid daemon on 37643. The skill's check and its launch recipe refuse without it.**
- **Session 11 (2026-11-15, from about 04:55 UTC, an Opus 5.5 session):** rebuilt the engine and zgx (both current with `62f47c39`); saw "Worked for 21s" on a Droid `RUN_COMMAND` turn in a test zgx (fresh `serve.ts` on 12046, both stopped since). Wrote `findings/5.14` and `5.15` (committed `83454bf3` and with this page), then the user moved Opus sessions to building only. Wrote `briefs/B3-autonomy-chip.md` and handed it to a subagent. Not this session's and still up: `serve.ts` pairs on 23913 (bun 16184, Droid 18480) and 31800 (bun 20396, Droid 11944), a `droid exec` (21968) with an `engine mcp` child (21620) from the worktree's exe; the installed Daemon (`zeron.exe` 17232 and others).
- **The user's standing decisions:** Daemon is Droid's only client (no design for Factory's app or the CLI touching a session); research is done by Fable sessions and building by Opus sessions (2026-11-15, memory `research-on-fable-build-on-opus`); the pinned message is skipped on zgx; the queue and archiving a working chat stay Zeron's; Droid's four autonomy levels go in Zeron's own access chip through a small hook; Lagoon's scene and theme are dropped. All of them, with the user's words, are in `decisions.md`.

## Waiting on the user

- **Commit B4 on its unit tests?** Nothing draws automations yet, so there's no in-app check until a page exists.
- **Deviation 117:** the autonomy chip's icon is the nearest Zeron mode's, where Factory draws a bar meter.
- **Deviation 120:** Shift+Tab doesn't toggle Spec (zgx's composer has no Plan key); Factory's does.
- **Phone screens:** Zeron's iOS and Android apps are native (Swift and Kotlin on a Rust mobile core) and run no plugins, so the Droid pages and panels are desktop-only; a Droid chat itself already works on the phone. Asked whether phone screens go on the plan (session 11).
- **R13 mockups:** who makes them (a Sonnet 5.5 subagent here, or another session), starting with Automations.

## The subagent (rewritten each time it reports)

**As of 2026-11-15 about 06:50 UTC: NO subagent is running.** B3 is committed (`5823e68d`; `briefs/B3-autonomy-chip.md`, "Result"). B4 is built and reviewed, **uncommitted** in the worktree (`briefs/B4-proxy-automations.md`, "Result"; its files are all of the worktree's `git status`, including `apps/zgx/Cargo.toml` and `Cargo.lock`): waiting on the user's word to commit it on its unit tests, since no page draws it yet to check in zgx.

**If a later session starts a subagent and this paragraph says RUNNING when you arrive, it died with that session.** Run `git status` and `git diff --stat` in the worktree; run the targeted tests (`cargo test --locked -p zeron-harness --lib droid::store`, `-p zeron-engine --lib droid_mirror`, `-p zeron-engine --test droid_return`, with `RUST_MIN_STACK=8388608`, from PowerShell with vcvars64 loaded); fix or revert what doesn't compile; hand the rest to a new Opus 5.5 subagent. The real-Droid run: start `bun .claude/skills/verify-droid-harness/wider/serve.ts` in the worktree with `DROID_EXECUTABLE` = the main checkout's `droid\dist\droid.exe`, set the four variables it prints, then `pwsh -File .claude\skills\verify-droid-routing-formal\confirm\confirm-wider.ps1 -RealDroid` (about 5 minutes warm). A running engine locks `target\debug\zeron-engine.exe`: rename the exe aside before a build that links it.

## Do next, in this order

1. Done: everything before B3 (B0, B1, B2 and its follow-ups, the mirror, "Worked for", seen in zgx in session 11). History in `status-log.md` and the briefs.
2. **B3 done (`5823e68d`); B4 built, its commit waiting on the user.** B3: Droid's autonomy levels in Zeron's access chip (`briefs/B3-autonomy-chip.md`): with the subagent. When it reports: review the diff, see the chip in zgx on a `serve.ts` Droid, commit, write the result into the brief.
3. **Next builds that need no mockup, and only where the research is ticked** (Phase 2, the proxy in `apps/zgx/src/plugins/droid.rs`, whose header lists what is not wired yet): a session's live state, missions (5.15), the actions. Write each as a brief from the findings and hand it to a subagent. Pages and panels that Zeron doesn't have wait for the mockups (R13) and the user's pick (AGENTS.md: show a mockup, let them decide).
4. **For a Fable session, not an Opus one:** the research left (`research.md`, the R8 worklist in `findings/5-ledger-and-worklist.md`), the four checks that need a running app (5.8 folder trust, 5.2 where "before `#sidebar`" lands, 5.7 a dialog from a row menu, 5.6 Markdown selection in a plugin tab), and R13, the mockups, which need the user.
5. Open with the user, low priority: the OpenCode Go ring (5.10). Shortfall 2 (no way to reopen a closed window) waits for packaging.

## How the user wants the work done

- **Build only on ticked-off research** (2026-11-15). A piece is briefed and built only when its row in the R8 worklist (`findings/5-ledger-and-worklist.md`) or its step in `research.md` is ticked. If it isn't, it is researched first, on a Fable session, and built after. Check the tick before writing any brief.
- **Research on Fable sessions, building on Opus sessions** (2026-11-15). An Opus session does no research: it builds from the findings and briefs, and while a build runs it reviews, tests or writes the next brief.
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
| `findings/5.11-agent-groups-and-lead-cards.md` | 5.11: the lead's agent tool folds (hooks in `chat.rs`) and lead cards (plugin at `#chat-composer`); the dock overlap to decide | Research |
| `findings/5.12-menu-items-have-no-condition.md` | 5.12: `zeron.menu` has no `when`; the three-line hook that gives it one | Research |
| `findings/5.13-mission-sidebar-and-progress-view.md` | 5.13: a first look (headers only) at the mission sidebar's rules and the Ledger progress view | Research |
| `findings/5.14-automations-and-software-factory.md` | 5.14 (Opus-written; let stand by the user): the automations area piece by piece (rules to the proxy, drawing to a plugin page and a panel tab), `VISUAL.html` in a plugin web view on every platform, Software Factory left out (it needs Factory's servers) | Research |
| `briefs/README.md` | 6a's opening: how a brief is handed over | — |
| `briefs/B0-merge.md` | B0, its state and result (done) | — |
| `briefs/B1-zgx-on-daemons-engine.md` | B1, its progress, shortfalls, session 3 (done) | — |
| `briefs/mirror.md` | The mirror's design (shortfall 1), session 4's follow-ups, rounds 2 and 3 | The planning session, after each subagent report |
| `findings/5.15-missions-and-mission-control.md` | 5.15: a first look (headers) at Mission Control, the Missions page, onboarding, the mission header; zgx has nothing for missions | Research (Opus-written; its row stays unticked) |
| `briefs/B3-autonomy-chip.md` | B3: Droid's autonomy levels in Zeron's access chip | The planning session |
| `briefs/B4-proxy-automations.md` | B4: automations in the Droid proxy (data, rules, actions; no page) | The planning session |
| `briefs/B2-plugin-plumbing.md` | B2 in full; "Session 8" what was built; "Session 9" the review of `droid.rs` and the brief for closing its gaps (not built) | The planning session |

New findings go in a new file under `findings/` (next number 5.16) with a row here, not into a growing old one. Two sessions should never be appending to the same file at once, except `status-log.md`, where each adds one dated line at the end.

If a fact in any file looks stale, check it against the code or `upstream/main` and correct it in place.
