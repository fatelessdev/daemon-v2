# Moving Daemon to zgx: handoff

This folder is the shared notes of the move from GPUI to zgx, Zeron's Luau interface in `apps/zgx`. Several sessions on several accounts work from it, so it is split by who edits what: this page is short and always true as of now; everything else is a file per topic (index at the end). Section numbers used in these notes (4.4, 5.6, R8, Q11) are kept; the index says which file holds each. Finished briefs, builders' handovers and closed findings were deleted on 2026-11-15 (session 17, the user's word); they are in git history, and `status-log.md` names them.

## Handoff prompt (paste this, or just point a new session at this file)

> You are continuing Daemon's move from GPUI to zgx. Read `AGENTS.md`, the index of `MEMORY.md`, then `docs/zgx/HANDOFF.md` whole. Then read only the files its "Do next" step names.
>
> **State as of 2026-11-15, end of session 18 (a Fable planning session; stopped at 91% of the weekly Fable limit and 87% of the 5-hour limit, the user's stops being 93% and 90%).**
>
> - **Code: the worktree `.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`, nothing pushed.** Upstream Zeron v0.3.4 is merged there; all implementation happens there. These notes live on `daemon/workstream-parity` in the main checkout.
> - **Built and committed on zgx:** B1 zgx on Daemon's engine, B2 plugin plumbing, the mirror (deviation 114), B3 autonomy chip (`5823e68d`), B4 to B6 the Automations page, proxy and Workstreams row (`fe2d7034`), B9 background processes in Zeron's task list (`f6ea2c10`, row 132), B8 test engine's keeper off 37643 (`67aee8d7`), B7 Droid's status line in the turn's working word's place (`70d36d8e`, row 43), B10 wallpaper in chats (`d87a3508`). Tests at session 17 (before B11): harness `droid::` 117, zgx `plugins::droid` 51, `chat_wallpaper` 5, `wallpaper` 6 (+1 ignored), `i18n_tests` 4. B7 to B10 not seen in the app yet.
> - **B11 committed** (`920af4fe`, session 18): the proxy's shared-folder reader and listeners, the Automations tab's Listener card and data flow (row 126); `plugins::droid` 72, `i18n_tests` 4; not seen in the app. B13 committed (`39ad63fc`, row 133). **B12 (the Ledger's Migration tab) is BUILT BUT NOT REVIEWED AND NOT COMMITTED: its code is uncommitted in the worktree** (its builder's count: `plugins::droid` 87, `i18n_tests` 4; row 134 added; report of record `reference/B12-state.md`). Session 18 had no room left to review it, and it has seven questions for the user ("Waiting on the user").
> - **The user's rules for this round (`decisions.md`):** build every brief whose research is ticked, test it, commit it on the worktree branch without waiting for the user's own try; drive the app only at the very end, with one Haiku 5.5 in-app check at high effort (memory `in-app-check-by-haiku`); stop and ask the user only when you cannot go on without them. Session 17: an Opus session only builds, from ticked research; no research on Fable in a building session.
> - **Progress (session 16's estimate):** research about half done (7 of 14 worklist rows ticked); built on zgx about 25%. The unticked rows (roster, missions, shared folder, models, worktrees, spec review, session actions, PRs and settings) need research, on a Fable session, before any brief (`findings/5-ledger-and-worklist.md` 5.1).

## Do next, in this order

1. **Review and commit B12.** Read `reference/B12-state.md` (the builder's report of record) and the worktree's diff (`git status` there: new `ledger.rs`, `progress.rs`, `progress_bridge.rs`, `ledger_pane.luau`, `ui/droid_migration_fixture.luau`; edits to `shared_folder.rs`, `droid.rs`, `bridge.rs`, `grants.rs`, `droid.luau`, `init.luau`, `en.json`, `page_tests.rs`, `references/factory-deviations.md` row 134). Look hardest at what it changed in B11's reader: a failed listing now counts as a change, which also reaches the listeners' card, and two of B11's tests were changed to match. Run `plugins::droid` (the builder's count: 87; 72 before B12) and `i18n_tests` yourself. Put its seven questions to the user before committing the parts they touch, or commit and list them as open, as the round's rule allows (`decisions.md`). Then commit by file, file `B12-keep.md` as a topic reference (set its `checked` to the commit), copy the state file's Factory line map into `references/re/factory-map.md`, and delete `B12-state.md` and the brief.
2. Run `bun docs/zgx/reference/fresh.ts --rev claude/zgx-upstream-merge-349f10`; correct what it lists (`zgx-droid-proxy.md` and `zgx-plugin-ui.md` were stale at session 18: B4 to B11 changed the plugin's files and the proxy since `509b0d59`).
3. **Last, the in-app check** by a Haiku 5.5 subagent at high effort: bugs A and E (fixed in `fe2d7034`), B7's status line, B9's tasks, B10's wallpaper and its default look choices, B11's card and flow (steps in `reference/zgx-droid-listeners.md`; also whether the GitHub mark draws, since a plugin's `ui.svg { src = "assets/icons/github-mark.svg" }` is unverified, and whether "Open listener agent" opens the agent as a child of the lead's chat, 5.22), B12 if built. The method and evidence rules are in `briefs/B6-in-app-check.md`; write a new check brief from it. Launch the test zgx only with `.claude/skills/verify-droid-harness/scripts/zgx-test.ps1` and run its `-Check` right after (`reference/zgx-test-launch.md`). Check every claim against its screenshots.
4. **For a Fable session, not an Opus one:** the research left (`research.md`, the R8 worklist in 5.1; the roster row has a first pass in 5.22, whose "Not read" list is what's left of it), the checks that need a running app (5.8 folder trust, 5.2 where "before `#sidebar`" lands, 5.7 a dialog from a row menu, 5.6 Markdown selection in a plugin tab), the loops pill's short read (5.16), and R13, the mockups, which need the user.
5. Open with the user, low priority: the OpenCode Go ring (5.10). Shortfall 2 (no way to reopen a closed window) waits for packaging.

## Waiting on the user

- **B8's optional guard: ANSWERED, yes** (the user, 2026-11-15, session 17; `decisions.md`). Being built as B13.
- **B12's seven questions (from its builder; each is a place that differs from Factory with no row, nothing built around them):** (1) the brief's `words?` field is dropped: Rust publishes the state key and the plugin words it from its locales, Factory's words; keep? (2) Factory pins the history timeline to its last entry until you scroll or click; not built, no stick-to-the-end option was found on zgx's scroll. (3) An agent's assignment tooltip is plain text; Factory draws Markdown. (4) Pull request links have no PR icon beside them. (5) Row 82 could narrow: zgx has `shield-check` (Factory's promise icon) and `map-arrow-right` (near Factory's Map). (6) Factory's text sizes are mapped onto Zeron's text styles, not copied. (7) A failed shared-folder listing now changes what the listeners' card sees too; wanted? Also from it: a plugin can't open another plugin's tab (`open_tab`, `src/plugins/mod.rs:2452`), so PR links stay web links (row 134).
- **B11, one small point left:** the shared-folder listing and reads use the proxy's 60 s bound, as deviations 129 and 130 describe for the other reads; does that cover them, or a row of their own? (Built as the brief said: Zeron's ghost buttons on the Listener card, where Factory's are Secondary, small; the listeners' configs read every 60 s and only while an agent names a listener, as Factory's `pcu` does, R:901965-901990.) B11's look choices to judge from the in-app check: the flow sits in a raised surface (Factory's `Occ` is a bare column of height 320), the faces' tones are the builder's pick from Zeron's surface tokens, and Triage's label box is a second click target.
- **A model's `default` mark carried to plugins**, so Create with Droid starts on Droid's real default (open since B6 part d).
- **B9's stop message:** Factory's TUI posts "PID N - <label> was stopped" after a kill (`droid/src/app.tsx` 10496-10504); zgx's task list just drops the row. Left out; row 132 says it waits on the user.
- **B7's host hop, to confirm:** the plugin hands its worded line to the host (`droid_turn_word`, the window's `chat.turn_word`), which Zeron's turn foot reads; a plugin can only add or replace nodes, so it can't swap the working word only while the line applies. No zh-Hans words for the two lines (English shows).
- **B10's look choices,** built as defaults (art behind chats; title bar keeps its own look; no art while split; switch on by default): the user judges them from the in-app check's screenshots. Zeron's v2 layout template has its own wallpaper rule, so there the art stays a new chat's.
- **Reported only, frozen GPUI:** the GPUI shell would now show Droid's background processes twice (composer tray and strip popup). Not touched.
- Later pieces at the composer (loops pill, lead cards, origin line): ask with a mockup.
- An empty Design-canvas artifact (https://claude.ai/artifact/6x7TUKw73y1NpbcENSR19u) was made before the user asked for plain HTML; delete it only on the user's word.

## The builder (rewritten each time it reports)

**As of 2026-11-15 (session 18, end): NO builder is running.** B12's builder (an Opus 5.5 subagent at high effort) finished and reported: everything in the brief built, `plugins::droid` 87 passed and `i18n_tests` 4 passed by its own run, nothing committed, no app launched. Its report of record is `reference/B12-state.md`, its keep-file `reference/B12-keep.md`; it deleted its raw notes after folding their Factory line map into the state file. The planning session has not read its diff or re-run its tests. The tab's letter is M; the tab is offered before Automations on a Ledger lead's chat. B11 is committed; its keep-file is `reference/zgx-droid-listeners.md`.

## How the user wants the work done

- **Build only on ticked-off research** (2026-11-15). A piece is briefed and built only when its row in the R8 worklist (`findings/5-ledger-and-worklist.md`) or its step in `research.md` is ticked. If it isn't, it is researched first, on a Fable session, and built after.
- **Research on Fable sessions, building on Opus sessions** (2026-11-15, memory `research-on-fable-build-on-opus`). An Opus session does no research: it builds from the findings and briefs, and while a build runs it reviews, tests or writes the next brief.
- **Implementation goes to an Opus 5.5 subagent at high effort; the planning session reviews the diff** and does not write the code itself (a three-line fix is the exception). A subagent dies with the session that started it, so don't start one near a limit. Every brief points its subagent at `briefs/README.md`, "Every brief".
- **Reading survives compaction; notes are kept fresh.** Never tell a subagent to read less or build sooner. At the end a builder writes one keep-file; the planning session merges it into `reference/` (maps not copies, one file per topic, front matter `checked` + `sources`). Run `fresh.ts` before a brief that points at a reference, after each upstream merge, and at the end of each session.
- **Tests are run; the app is not driven by hand** (2026-11-15): run the ordinary tests after a build (targeted cargo tests, the headless page tests in `plugins::droid`, check scripts), output kept short. Driving zgx's UI and screenshots only when asked, or in the round's Haiku in-app check.
- **Update these notes after every finished step**, before starting the next; sessions end without warning and the user moves between accounts. This page is rewritten, not appended to; `status-log.md` gets one dated line per step. Commit the notes freely.
- **Stop at 93% of the weekly Fable limit** (the user, 2026-11-15, session 18; it was at 88% when 5.22 was written, resetting 2026-11-17 11:00 UTC). A Fable session checks it with `get_usage` before each research step.
- **Stop at 90% of the 5-hour usage limit** (`mcp__ccd_session_mgmt__get_usage`), and watch the weekly limit. At 90%, start nothing new: bring this page and `status-log.md` up to date, commit, tell the user.
- Factory is the spec for Droid's behaviour; anything that departs from it or from a recorded decision is asked first (AGENTS.md).
- **The user's Droid daemon on 37643 is never touched.** A test zgx runs only through `scripts/zgx-test.ps1` (its own data folder `%USERPROFILE%\.daemon-zgx-test`, engine port 27871, a `serve.ts` Droid port). While both apps exist, run only one of the test zgx and the installed Daemon: their engines share 37643's daemon and each restarts the one it didn't start (memory `test-zgx-apart-from-installed-daemon`).
- **The user tests as little by hand as possible** (memory `test-it-yourself`).
- Builds: one at a time where they share a target, long ones in the background, never a whole suite after a small fix (memory `build-env-windows`, the `rust-build-cache` skill). Run cargo from PowerShell with vcvars64 loaded, `RUST_MIN_STACK=8388608`; a PowerShell helper script must not have a `param()` block (it swallows cargo's `-p`). The engine exe is built by `cargo build --locked -p zeron --bin zeron-engine`; a running engine locks it.
- Say things in plain words. Explain terms like "lead" (a workstream's main session; `GLOSSARY.md`) the first time. The user says "plugin" and "template" interchangeably; they are different (2.1, 2.2), so work out which is meant and say so.
- Upstream is fetched; read it with `git show upstream/main:<path>`. Keep tool output short.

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
| `findings/5.22-roster-on-zgx.md` | A first pass on the roster (the Agents tab): its inputs, which the proxy has, what it lacks (`WatchMission`, the lead's spawns, last-opened times); row unticked | Research |
| `findings/5.20-ledger-progress-on-zgx.md` | The Ledger's progress report as a Migration tab (B12's source) | Research |
| `briefs/README.md` | How a brief is handed over; **"Every brief": the rules every subagent follows** | The planning session |
| `briefs/B12-ledger-migration-tab.md` | B12 (after B11): the Ledger's progress report as a workstream's Migration tab | The planning session |
| `briefs/B13-engine-accepts-only-its-daemon.md` | B13 (the user's yes, session 17): after its first check the engine still checks that 37643's daemon is the one it spawned, and closes a stray | The planning session |
| `briefs/B6-in-app-check.md` | The in-app check's method and evidence rules (run 1 of B5/B6); the template for the round's final check | The planning session |
| `reference/README.md` | The rules for builders' references | The planning session |
| `reference/zgx-plugin-ui.md` | zgx's `ds` components, plugin SDK, page layouts | From keep-files |
| `reference/zgx-droid-proxy.md` | The Droid proxy's read code, actions, published shape | From keep-files |
| `reference/zgx-droid-session-watch.md` | B7: the session watch, `chat.turn_word`, the turn foot hook, `OWN_ACTIONS` | From B7's keep-file |
| `reference/droid-background-tasks.md` | B9: Zeron's task-list surface and Droid's driver pieces | From B9's keep-file |
| `reference/zgx-chat-wallpaper.md` | B10: wallpaper in chats, headless test recipes | From B10's keep-file |
| `reference/zgx-test-launch.md` | B8: the engine's keeper guard and the test zgx launch script | From B8's keep-file |
| `reference/zgx-droid-listeners.md` | B11: the shared-folder reader (B12 builds on it), the listeners' published shape, the SDK call, the card and flow, canvas facts, the in-app check's steps | From B11's keep-file |
| `reference/B12-state.md`, `B12-notes.md`, `B12-keep.md` | B12's builder's report of record, raw notes and keep-file. Filed or deleted once B12 is committed | B12's builder |
| `reference/fresh.ts` | Lists notes under `docs/zgx` whose sources changed since `checked` | — |

New findings go in a new file under `findings/` (next number 5.23) with a row here. If a fact in any file looks stale, check it against the code or `upstream/main` and correct it in place.
