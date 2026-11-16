# Moving Daemon to zgx: handoff

This folder is the shared notes of the move from GPUI to zgx, Zeron's Luau interface in `apps/zgx`. Several sessions on several accounts work from it, so it is split by who edits what: this page is short and always true as of now; everything else is a file per topic (index at the end). Section numbers used in these notes (4.4, 5.6, R8, Q11) are kept; the index says which file holds each. Finished briefs, builders' handovers and closed findings were deleted on 2026-11-15 (session 17, the user's word); they are in git history, and `status-log.md` names them.

## Handoff prompt (paste this, or just point a new session at this file)

> You are continuing Daemon's move from GPUI to zgx. Read `AGENTS.md`, the index of `MEMORY.md`, then `docs/zgx/HANDOFF.md` whole. Then read only the files its "Do next" step names.
>
> **State as of 2026-11-16, session 22 (an Opus planning session).**
>
> - **Code: the worktree `.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`, nothing pushed.** Upstream Zeron v0.3.4 is merged there; all implementation happens there. These notes live on `daemon/workstream-parity` in the main checkout.
> - **Built and committed on zgx:** B1 zgx on Daemon's engine, B2 plugin plumbing, the mirror (deviation 114), B3 autonomy chip (`5823e68d`), B4 to B6 the Automations page, proxy and Workstreams row (`fe2d7034`), B9 background processes in Zeron's task list (`f6ea2c10`, row 132), B8 test engine's keeper off 37643 (`67aee8d7`), B7 Droid's status line (`70d36d8e`, row 43), B10 wallpaper in chats (`d87a3508`), B11 shared-folder reader, listeners, Listener card and data flow (`920af4fe`, row 126), B13 the engine accepts only its own daemon (`39ad63fc`, row 133), B12 the Ledger's Migration tab (`a393ad77`, row 134) and its Factory gaps (`6cfb738b`, rows 135 and 136, row 82 narrowed), the data flow's faces lifted above the pane as Factory's (`f9f694ef`, session 20's edit, with row 132 settled and row 137 added); **B14 spec review** (session 22): B14a `4add3969` (rules `src/droid_spec.rs`, the driver sending `ProposeMission` as a review, the review out of the composer, the transcript card, Escape off while a review waits, proxy `spec.rs`), B14b `bc6cc5be` (the Plan tab `plan_pane.luau`/`plan_bar.luau`, Mission kind, `panel.close_tab`, answered cards read from the run journal), B14c `6c7da645` (selection and marks hooks, comment cards under their paragraph, composer focus, pictures); rows 138 to 150.
> - **Seen in the app (session 19's in-app check, runs 1 to 3, `briefs/R19-in-app-check.md`):** every item passes: B7 (retry and compacting lines), B9, B10, B11's card, flow and tooltips, B12's tab, bugs A and E. Fixes from it: the GitHub mark (`f605c71a`), Zeron's transcript crash on a waiting prompt's status line (`05ac6593`, upstream has it too). B12's gaps (`6cfb738b`) and the flow's new face colours (`f9f694ef`) are not seen in the app yet.
> - **Tests after B14c (`6c7da645`), rerun by session 22:** plugins::droid 100, i18n_tests 4, plugins::grants 8, markdown 3 (builders: surfaces 6, examples_tests 73, chat:: 82, droid_spec 12, engine droid_review 3). The v2 guard is blessed (row 139). Known failures in the whole suite: ten upstream Windows-only tests (left, noted, not reported: the user); `chat::tests::a_reload_moves_nothing` can fail under load and passes alone.
> - **The user's rules for this round (`decisions.md`):** build every brief whose research is ticked, test it, commit it on the worktree branch without waiting for the user's own try; drive the app only at the very end, with one Haiku 5.5 in-app check at high effort (memory `in-app-check-by-haiku`); stop and ask the user only when you cannot go on without them.
> - **Progress:** research 9 of 15 worklist rows ticked (`findings/5-ledger-and-worklist.md` 5.1; 5.23 and 5.24 reviewed by session 22: 5.23 right as written, 5.24's behaviour right with three zgx line refs corrected). Every question of 5.23 and 5.24 is answered (`decisions.md`, "Session 22's questions"). B14 is built; B15 is being built. Still unresearched, not to start until the user says: roster, listeners/Ledger/PRs/settings, shared folder, missions and Mission Control (the largest), models and defaults, worktrees and branches (about 24,600 GPUI lines together).

## Do next, in this order

1. **Finish B15** (`briefs/B15-session-actions.md`, parts a to c, with the user's answers and the deviation rows each adds). B15a's builder was running when session 22 ended or may still be: its progress and handoff are in the brief's "Status", "B15a in progress"; the worktree's `git status` shows its edits. If it's gone, hand the rest to a new Opus 5.5 builder at high effort from the brief (it repeats none of that reading). Review each diff, rerun the targeted tests, commit on the worktree branch, merge the keep-file into `reference/` (start `reference/zgx-droid-session-actions.md`). Then B15b (rewind), B15c (Copy as Markdown, palette search, silent folder trust).
2. **Small fixes, no research needed:** none open in code. For the next in-app check: "Open listener agent" opened a session other than the seeded listener in run 3 (the bridge matches the chat by exact session id, `automations_bridge.rs` `open_session`, so the wrong id comes from upstream: the listener's runs, or serve.ts's compaction mode); the TRIAGE tooltip drew at the pane's top left in run 2 (a headless hover can't see tooltips: check it on screen); B12's gaps (pin, PR pills, Markdown tooltip, chips).
3. **The next in-app check** (Haiku 5.5, high effort, after B15): the method in `briefs/R19-in-app-check.md` and `briefs/B6-in-app-check.md`; launch only with `zgx-test.ps1` (-DryRun, launch, -Check), the installed Daemon closed on the user's word. Cover: B14's spec review end to end (a spec in Spec mode: card, the Plan tab opening, comments, Keep iterating, Approve in this chat and in a new chat; a mission proposal; an answered card reopening read-only), B15's actions, B12's gaps (pin, PR pills, Markdown tooltip, chips), the flow's face colours (`f9f694ef`), the retry line's faintness, "Open listener agent" with compaction off. serve.ts triggers: `MODEL_RETRY`, `BACKGROUND_PROCESS`, `SERVE_COMPACT_EVERY_TURN=1`; it may need triggers for `ExitSpecMode` and `ProposeMission`. Seed with session 19's `r19_seed.ts` pattern. Check every claim against its screenshot.
4. **Research left, NOT to be started until the user says so** (the user, 2026-11-16, session 20, asked whether to research the roster or models next: "Not until i say so") (`research.md`, the R8 worklist in 5.1): the roster (5.22's "Not read" list), missions, shared folder, models and defaults, worktrees and branches, the rest of the listeners row; the checks that need a running app (5.8 folder trust, 5.2 where "before `#sidebar`" lands, 5.7 a dialog from a row menu, 5.6 Markdown selection in a plugin tab); the loops pill's short read (5.16, may be covered by 5.24); R13, the mockups, which need the user.
5. Open with the user, low priority: the OpenCode Go ring (5.10). Shortfall 2 (no way to reopen a closed window) waits for packaging.

## Waiting on the user

- **B8's optional guard: ANSWERED, yes** (the user, 2026-11-15, session 17; `decisions.md`). Being built as B13.
- **B12's questions: ANSWERED** (the user, 2026-11-16, session 19; `decisions.md`): keep (1) the state words from the plugin's locales and (6) Zeron's text styles (deviation rows to add); build Factory's way (2) Now pinned to the tab's top until a scroll or click (the Migration tab only: the user doesn't want the transcript's prompt pinning), (3) the assignment tooltip in Markdown, (4) the PR icon beside PR links, (5) shield-check and map-arrow-right on the chips (narrows row 82). Built by session 19 (`6cfb738b`). Question 7 was settled by review. Also from B12: a plugin can't open another plugin's tab (`open_tab`, `src/plugins/mod.rs:2452`), so PR links stay web links (row 134).
- **B11's read-bound point: ANSWERED** (the user, 2026-11-16, session 19): row 130 covers the shared-folder reads (`cc01a048`). B11's look choices are judged from the in-app check: the flow sits in a raised surface (Factory's `Occ` is a bare column of height 320), the faces' tones are the builder's pick from Zeron's surface tokens, and Triage's label box is a second click target; the Listener card's buttons are Zeron's ghost ones where Factory's are Secondary, small.
- **Create with Droid's default model** (open since B6 part d): Factory takes a new session's model from the organization's managed settings on Factory's servers (`E1`: `managedSettings.member`, `sessionDefaultSettings.model`, R:913440), not from the local Droid. What Daemon uses instead (the local Droid's `settings.json`, or the first model as now) needs research, then the user's word.
- **Look notes from the in-app check: the user left them to the session** (2026-11-16, session 20: "you already know my preferences ... make this deciiosn urself"). Decided: the flow's faces lifted to Factory's three steps above the pane (`f9f694ef`; look at them in the next in-app check); Continue in chat keeps adding to a draft already in the composer (row 137: Factory drops the prompt silently, a flaw); the retry line's faintness on the wallpaper is left as Zeron's turn foot draws it (no change made; look again in the next check).
- **B9's stop message: ANSWERED, none** (the user, 2026-11-16, session 20: "do i really need to see it?"; the desktop app, the spec over the TUI, posts none). Row 132 settled (`f9f694ef`).
- **B7's host hop, to confirm:** the plugin hands its worded line to the host (`droid_turn_word`, the window's `chat.turn_word`), which Zeron's turn foot reads; a plugin can only add or replace nodes, so it can't swap the working word only while the line applies. No zh-Hans words for the two lines (English shows).
- **B10's look choices,** built as defaults (art behind chats; title bar keeps its own look; no art while split; switch on by default): the user judges them from the in-app check's screenshots. Zeron's v2 layout template has its own wallpaper rule, so there the art stays a new chat's.
- **Reported only, frozen GPUI:** the GPUI shell would now show Droid's background processes twice (composer tray and strip popup). Not touched.
- Later pieces at the composer (loops pill, lead cards, origin line): ask with a mockup.
- An empty Design-canvas artifact (https://claude.ai/artifact/6x7TUKw73y1NpbcENSR19u) was made before the user asked for plain HTML; delete it only on the user's word.

## The builder (rewritten each time it reports)

**As of 2026-11-16 (session 23): a fresh Opus 5.5 builder on B15a** (session 23's subagent; session 22's died with its session after the harness half: proto, `app_commands.rs`, store note/take, `mod.rs` fns, engine arms, all uncommitted and untested, listed in the brief's "Status"), editing the worktree directly, committing nothing, keeping its handoff in `briefs/B15-session-actions.md` "Status". B14 is done (a `4add3969`, b `bc6cc5be`, c `6c7da645`). Leftover from B14a's builder, which was launched in a worktree of its own by mistake: `.claude/worktrees/agent-a2e76eba1ccf9128e` and branch `b14a-zgx-spec-review` (merged; the harness had it locked): remove both once unlocked.

## How the user wants the work done

- **Build only on ticked-off research** (2026-11-15). A piece is briefed and built only when its row in the R8 worklist (`findings/5-ledger-and-worklist.md`) or its step in `research.md` is ticked. If it isn't, it is researched first, on a Fable session, and built after.
- **Research is done by Opus, never by Fable** (the user, 2026-11-16, session 21: "use opus for research only"; memory `research-on-fable-build-on-opus`, rewritten). Session 20 handed 5.23 and 5.24 to two Fable subagents and hit its 5-hour limit within nine minutes. Whatever model the planning session is, a research step goes to an Opus 5.5 subagent at high effort; so does a build. The planning session reviews, writes briefs and keeps these notes.
- **Implementation goes to an Opus 5.5 subagent at high effort; the planning session reviews the diff** and does not write the code itself (a three-line fix is the exception). A subagent dies with the session that started it, so don't start one near a limit. Every brief points its subagent at `briefs/README.md`, "Every brief".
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
| `findings/5.23-spec-review-on-zgx.md` | Spec review on zgx: Factory's behaviour, GPUI's, what zgx has and lacks, the design (R1, R2, P1, P2, C1, hooks H1 to H6), questions Q1 to Q6 (§6); reviewed and ticked (session 22) | Research |
| `findings/5.24-session-actions-on-zgx.md` | Session actions on zgx (rewind, compress, handoff, context, copy as Markdown, folder trust, create skill, search, stop, loops…), what the proxy adds, the hooks, questions Q1 to Q11 at its end; reviewed and ticked (session 22) | Research |
| `reference/zgx-droid-spec-review.md` | Spec review on zgx: where the pieces are and what B14a, B14b and B14c built | From 5.23's keep-file |
| `findings/5.20-ledger-progress-on-zgx.md` | The Ledger's progress report as a Migration tab (B12's source) | Research |
| `briefs/README.md` | How a brief is handed over; **"Every brief": the rules every subagent follows** | The planning session |
| `briefs/B15-session-actions.md` | B15 session actions in three parts (a: proxy actions and commands, context dialog; b: rewind; c: copy as Markdown, search, folder trust); its "Status" holds the running builder's handoff | The planning session |
| `briefs/B14-spec-review.md` | B14 spec review in three parts (a: rules, proxy, question, card; b: the Plan tab; c: comments), with the user's session 22 answers | The planning session |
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
| `reference/zgx-droid-ledger.md` | B12: the Ledger's rules, the proxy's `progress` shape, the Migration tab | From B12's keep-file |
| `reference/fresh.ts` | Lists notes under `docs/zgx` whose sources changed since `checked` | — |

New findings go in a new file under `findings/` (next number 5.25) with a row here. If a fact in any file looks stale, check it against the code or `upstream/main` and correct it in place.
