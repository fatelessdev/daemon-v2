# Moving Daemon to zgx: handoff

This folder is the shared notes of the move from GPUI to zgx, Zeron's Luau interface in `apps/zgx`. Several sessions on several accounts work from it, so it is split by who edits what: this page is short and always true as of now; everything else is a file per topic. It replaced the single file `docs/zgx-migration.md` on 2026-11-14 (session 5); the section numbers used all over these notes (4.4, 5.6, 6a, R8, Q11) are kept, and the index below says which file holds each.

## Handoff prompt (paste this, or just point a new session at this file)

> You are continuing Daemon's move from GPUI to zgx. Read `AGENTS.md`, the index of `MEMORY.md`, then `docs/zgx/HANDOFF.md` whole. Then read only the files its "Do next" step names; the index says where everything else is. Earlier sessions' findings are in those files, so don't re-derive them.
>
> **State as session 6 left it (2026-11-14, about 19:00 UTC):** mirror rounds 1 to 3 are reviewed and every test passes, real-Droid journeys included; they sit uncommitted in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`, waiting on two answers from the user (see "Waiting on the user"). Read "Where it stands" for whether a build or the icon check was still in flight, then carry on at "Do next". Implementation goes to an Opus 5.5 subagent at high effort and you review; stop at 90% of the 5-hour limit and bring this page up to date before you do.

## Where it stands (2026-11-14, about 19:00 UTC, session 6 at work)

- **Branches.** Upstream Zeron v0.3.4 is merged on branch `claude/zgx-upstream-merge-349f10`, in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`. All implementation happens there. These notes live on `daemon/workstream-parity` in the main checkout and are edited there. Nothing is pushed.
- **What works.** zgx builds and runs on Windows on Daemon's engine, signed in to the user's Zeron account; a Droid chat works in zgx's stock chat and from the phone. Brief B1 is done and committed (`962b2be3`, `126449b2`, `a38c73e3`, `5864c9ed`). Droid's wire id is `acp.daemon-droid` (`zeron_proto::DROID_SLUG`); a Droid chat's messages are mirrored into its synced doc (`crates/engine/src/droid_mirror.rs`, deviation 114).
- **Uncommitted in the worktree, two things:**
  1. Mirror rounds 1 to 3, **reviewed and tested** (session 6: the whole diff read and judged sound; harness `droid::store` 23, engine `droid_mirror` 17, `droid_return` 1; `confirm-wider.ps1 -RealDroid` whole: 8 wider, 2 engine, 6 mirror runs, all pass). The review, four small notes and the nudge table are in `briefs/mirror.md` under "Session 6". The real-Droid test file lives only in the gitignored skill folder, now in both checkouts.
  2. Droid's mark in zgx (three small touches by the planning model): `apps/zgx/ui/assets/icons/droid-mark.svg` (new), one arm in `apps/zgx/src/agents.rs` `mark()`, `droid` in `apps/zgx/ui/ds/mark.luau`. **Session 6 started the engine and zgx dev builds at about 18:50 UTC to look at it; if no line below says it was seen, it was not.**
- **Processes.** The old test engine (PID 9208) is gone. Droid's daemon on 37643 (PID 15364) is the user's: never touch it. Session 6 runs an isolated Droid for tests (`serve.ts`, a `bun` process and `droid/dist/droid.exe daemon --port 23913`); if they are still there when you arrive, they are leftovers and may be ended.
- **The user's standing decisions:** Daemon is Droid's only client (no design for Factory's app or the CLI touching a session); research runs in parallel with builds and subagents; the pinned message is skipped on zgx; the queue and archiving a working chat stay Zeron's; Droid's four autonomy levels go in Zeron's own access chip through a small hook; Lagoon's scene and theme are dropped. All of them, with the user's words, are in `decisions.md`.

## Waiting on the user (asked by session 6; answers go in `decisions.md`)

1. **A parked run and the mirror.** After a turn run by this engine, Zeron keeps the run parked up to 30 minutes, and the mirror's keeper (the task that copies one chat) stays for as long as a run holds the chat: the session stays loaded and the doc is read every 5 s. Lean: a run parked between turns should not count, only a run in a turn (`briefs/mirror.md`, "Session 6").
2. **Whether the real-Droid test run stands in for the user's in-app try**, so the worktree's mirror work can be committed (memory `test-it-yourself`, `commit-after-in-app-test`).

## The subagent (rewritten each time it reports)

**As of 2026-11-14 19:00 UTC: NO subagent is running, and none is owed a review.** Rounds 2 and 3 were reported by session 5's Opus subagent and reviewed by session 6. Its full report is in the transcript `~\.claude\projects\C--Users-dashi-Documents-daemon-v23b3add7-b221-4dfe-acbd-1a94de7cb570\subagentsgent-a3d890b12d5a3beda.jsonl` (the input of its last tool call); what matters from it is in `briefs/mirror.md`.

**If a later session starts a subagent and this paragraph says RUNNING when you arrive, it died with that session.** Run `git status` and `git diff --stat` in the worktree; run the targeted tests (`cargo test --locked -p zeron-harness --lib droid::store`, `-p zeron-engine --lib droid_mirror`, `-p zeron-engine --test droid_return`, with `RUST_MIN_STACK=8388608`, from PowerShell with vcvars64 loaded); fix or revert what doesn't compile; hand the rest to a new Opus 5.5 subagent. The real-Droid run: start `bun .claude/skills/verify-droid-harness/wider/serve.ts` in the worktree with `DROID_EXECUTABLE` = the main checkout's `droid\dist\droid.exe`, set the four variables it prints, then `pwsh -File .claude\skillserify-droid-routing-formal\confirm\confirm-wider.ps1 -RealDroid` (about 5 minutes warm). A running engine locks `target\debug\zeron-engine.exe`: rename the exe aside before a build that links it.

## Do next, in this order

1. **Get the two answers above**, then: build the parked-run change if the user wants it (a subagent, with a journey for it), and commit the worktree's mirror work once the user agrees to the commit.
2. **Look at Droid's icon in zgx** in the model picker, the composer chip and the sidebar row, if "Where it stands" doesn't say it was seen.
3. Run the rest of `verify-droid-routing-formal` (`check-load-race.ts`, `check-reconnect.ts`, `confirm.ps1`: the subagent ran them, session 6 did not) and the `verify-droid-harness` journeys.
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
