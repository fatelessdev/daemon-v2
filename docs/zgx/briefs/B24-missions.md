# B24: Missions and Mission Control on zgx (session 35, not started)

## Where it stands (2026-11-18, session 37's B24 builder, B24 done)

**Committed on `claude/zgx-upstream-merge-349f10` (zgx worktree, nothing pushed):**
- `843f1297` B24a, `260c6f2b` B24b, `68af12a7` B24c, `28199235` B24d (rows 184-190).
- `6f4c32e3` B24e: Mission mode, its onboarding, the readiness report buttons and the transcript's words for them, New Mission (rows 191, 192; row 44 closed on zgx). Tests: two page tests (red with the hook out, green); suites 219 passed; `chat:: composer transcript popups` 135 passed.
- `dddde3bb` B24f: the mission header over the orchestrator's and workers' chats (`chat.transcript.head`), Pause/Resume/Resuming, the worker's way back, the sidebar mark at `.session-title` (rows 193, 194). Test: one page test (red with the header's require out, green); `plugins::droid i18n plugins::grants agent_split` 220 passed.
- `b24-keep.md` refreshed (B24e and B24f pieces, Zeron files touched, lessons, tests).

**Not done / not checked:** nothing seen in the running app. New Mission has no test. The transcript's `chat.prompt_lines` rendering is not tested directly. DISCONNECTED is not built (row 60). Row 194's Factory column: whether Factory's app-wide session row marks a mission chat was not traced.

**For the planning session to check:** the report buttons use Factory's labels ("Run agent readiness report" / "Fix agent readiness report"), not "Run report" / "Fix"; New Mission picks Droid's first listed model when the new chat's model isn't Droid's (until B26a's default); the sidebar mark watches each mission orchestrator row's mission; the mark sits at `.session-title`, not `.session-row`.

**B24e, what the next builder must know:** a place `after` a hook is a sibling, so it reads what's provided *above* the hook (the modes are provided on `#chat-composer`, `screens/chat/chat_modes.luau`); a table provided to a plugin arrives as a copy and a provided state read only, and a function can't cross, so a plugin asks a mode of a new chat through the window shared `chat.mode_asked` (`grants.rs` SHARED_WRITE, "compose"); `ds/switch` needs a real `ui.state`; a plugin's write to a window shared as it loads is lost (do it in `ui.after(0, …)`); the access popover stays mounted hidden after a modal (test with `shown`, not `find`).

**B24e findings so far (session 36):**
- HM1 works as 5.27 designed it (correcting an earlier note): `zeron.luau`'s `unwrap` only calls `:get()` on the provided value itself, so `provide = { modes = { options = <State>, plan = <State>, ... } }` (a plain table) reaches the plugin with its States writable. The hook goes in the access Dropdown's `extra` beside `plan_row` (`ui/ds/composer.luau` line 401, `extra` at about 1470); the screen composer (`ui/screens/chat/composer.luau`, props at about 1236) hands `modes` = options, plan, `new_chat`, the model's harness (`AccessLevels.harness_of(model:get())`) and the folder (`where.plan().cwd`). Still to check in the test: that a place reaches a node inside the Dropdown's popover.
- Factory's behaviour, decoded (renderer-index.js): Mission is selected on a new session only (`YHd({ enabled: ke && !Te })` R:851744). The dialog `ZOd` (R:791262) opens by `KHd` (R:845373): Mission selected, not dismissed for this machine+folder, and (onboarding never seen, or the gate not Ok). Body: the onboarding lists (`showOnboarding: !go`, `go` = persisted `has-seen-mission-onboarding` `Dyd` R:719250) and, when the gate isn't Ok, "Repository not agent-ready" + the warning. Footer: Cancel, Run/Fix agent readiness report, then "Continue" or "Proceed anyway" when the gate isn't Ok, disabled while the gate is evaluated (`XE`). Continue (`$l` R:851772): dismiss for that folder (in memory), set has-seen, acknowledge the warning. Cancel: interaction mode back to Auto (Mission off; Factory also goes to the sessions list). Mission is an `interactionMode` beside Auto/Spec, so it excludes Plan. Words: `w5u` R:986679.
- Factory's Run/Fix report buttons do not send `/readiness-report`: Run calls `refreshReport(repoUrl, true)` (`Gdn`), Fix navigates to `/analytics/readiness/$repoId` (R:853493-853506), both web analytics features. Left out for the planning session to decide.
- Readiness buttons: not built, left for the planning session. Droid resolves `/readiness-report` / `/readiness-fix` in `droid/src/commands/readiness-report.ts` (`resolveReadinessReportPrompt` returns `{handled, shouldRunAgent: true, messageText: prompt}` plus UserOnly system notifications), so the chat would show the whole expanded prompt as the user's message. A readable line needs no Droid patch but a Zeron transcript display hook, which overlaps row 151 (the user's reminder).
- The Rust side exists: `crates/harness/src/droid/readiness.rs` `MissionEntry` / `mission_entry_at`, engine RPC `methods::MISSION_ENTRY` (`crates/engine/src/rpc.rs:4132`).

**Next: B24e, Mission mode and onboarding** (findings 5.27 section 5 and B24e; decisions.md session 35 Q8, Q9):

**Planning session, end of session 36 (overrides the builder's open questions below):** (1) the orchestrator's lock on Orchestrator turn is decided, Factory's `dYd`/`gre`; not a question. (2) The readiness buttons are built as the user chose (decisions.md, session 35, Q9): "Run report" and "Fix" send Droid's own `/readiness-report` and `/readiness-fix`, with a readable line in the chat. Factory's buttons call its web analytics (R:853493-853506), which Daemon has no use for (memory `no-factory-account-concepts`); add that difference to B24e's deviation row. If the readable line needs a Droid patch, stop and ask the planning session.

- Hook HM1 in `ui/ds/composer.luau`: after `plan_row` in the access dropdown's `extra` (about lines 398-428, 1470), a `ui.div { hook = "chat.composer.modes", provide = { modes = { session, options, plan } } }`. The chip's `detail` also says "Mission" when `options.missionMode == "on"` (Factory's `$pa` R:336213). Check first that a place reaches into a Dropdown's popover and that a plugin can write `zeron.context("modes")`.
- The plugin's Mission row is placed there only on a Droid chat that isn't a child chat. Onboarding opens when Mission is switched on (words `w5u` I:1680-1707). It is dismissed per folder for the run. Continue sends `mission_entry { cwd, acknowledge }` (`MissionEntry` → `{ gate? }`). Cancel leaves Mission off.
- Readiness buttons "Run report" / "Fix" send `/readiness-report` / `/readiness-fix`. The chat must show a readable line. First read how Droid draws a deferred command's message. If that needs a Droid patch, stop and ask the planning session.
- New Mission (`init.luau` `mission_mode.new_mission`, now `zeron.open("home")`) must open a new chat with Mission mode on.
- Test: switching Mission on in a folder with a gate shows its warning; Continue sends `acknowledge` and turns Mission on; a second switch in that folder in the same run goes straight in.

**Then B24f, the header and the sidebar:** a header at `hook:chat.transcript.head` on the orchestrator's and its workers' chats (published `header`: word, tone, title, folder, d/t, milestones, active time ticking from `active_from`, tokens). It has Pause (`droid.mission.pause`), Resume / Resuming (`droid.mission.resume`; "resuming" is published until the next log entry), and the way back to the orchestrator from a worker's chat. A sidebar mark, a flag and "Mission · n/m features", through `zeron.place` on `.session-row`. Test: Pause on Running sends `mission_pause`; Resume on Paused shows Resuming until the next log entry. Deviation rows: the header's place, the sidebar mark.

**Then:** write the final report and refresh `b24-keep.md`.

**What the next builder must know:**
- Factory's lock: `dYd` (R:864261) holds the orchestrator's Send while Running or Orchestrator turn (`gre` R:878472), and a worker's once `lYd`. Built that way in mission.rs `lock`. This is an open question for the user: GPUI and 5.27's wording said Running only.
- Build and test: run from PowerShell with vcvars64 loaded, `RUST_MIN_STACK=8388608` and `ZERON_DROID_DAEMON_PORT=9`. From `apps/zgx`: `cargo test --locked --bin zeron-zgx -- plugins::droid i18n plugins::grants agent_split`. In PowerShell, quote `--` (`'--'`). The repo has `core.autocrlf=true`, so working-copy line endings don't change the diff. Git Bash `sed -i` turns CRLF into LF, which is harmless here. A helper script must not have a `param()` block.
- Factory's extracted bundle is unzipped in the main checkout: `references/re/factory-re/extracted/pretty/renderer-index.js` and `i18n-en.js`.

**Open questions for the user:** the orchestrator's lock on Orchestrator turn (above).


Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Follow `briefs/README.md`, "Every brief". The user's go-ahead: "Okay i like them build them all" (2026-11-18).

**Spec, in this order of authority:** (1) `decisions.md`, the two session-35 sections at its end, which **override** the research where they differ; (2) `findings/5.27-missions-on-zgx.md` (sections 1-10, its briefs B24a-f); (3) `findings/5.28-mission-control-views-on-zgx.md` only for the extras below (its B25 briefs are mostly dropped). Mockups: `https://claude.ai/artifact/D3EmtYWaKYFr9zmfir46iJ` (screens 1-7).

**Where:** the zgx worktree `.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`; edit it directly (no `isolation: "worktree"`). Read HANDOFF's "How the user wants the work done" and "Know before building" first.

## What changed from 5.27/5.28 (the user's picks)

- **No Mission Control overlay, view stack, pills or keys.** The Mission panel tab is Factory's panel (`MKd`: Model, Features by milestone, Progress Log) plus three extras: the per-mission **Skip scrutiny / Skip user testing** switches under Model, marked Experimental (5.28's `mission_settings` op, `update_session_settings { missionSettings }`); **run times** on progress-log entries and Sessions rows; and a finished worker's **handoff card at the top of its chat** (`chat.transcript.head`; salientSummary, whatWasLeftUndone, discoveredIssues from the worker's completion entry, 5.28 appendix). No TUI Features/Workers tables, Handoff viewer, model selector view, session viewer, `D` key or Ctrl+T.
- **The Mission tab opens every time** a mission chat (orchestrator or one of its workers) is opened, Factory's rule (not once per run).
- **Sessions:** a "Sessions" panel tab (Factory's `VZu` rows, filter, milestones, unread). **A worker opens in place** of the orchestrator in the chat column (`zeron.open { session }` without `beside`); **Ctrl+click opens it beside** in the split. On a worker's chat the mission's panel and header stay, and the header carries a way back to the orchestrator (Factory's "Orchestrator" row does the same in the list). Hooks: the panel key and the route accept `worker` (two one-word edits); the split's two edits only for Ctrl+click.
- **Feature page** inside the Mission tab (Back returns): Factory's `XWd` content and words, plus the feature's worker sessions.
- **Header** over the chat column at `chat.transcript.head`, on the orchestrator's and its workers' chats.
- **Sidebar mark:** a flag and "Mission · n/m features" on a mission chat's row through `zeron.place` (no hook).
- **Readiness buttons** "Run report" / "Fix" send Droid's `/readiness-report` / `/readiness-fix`; the chat must show a readable line, not the raw command (read how Droid draws a deferred command's message first; ask the planning session if it can't be done without a Droid patch).
- Everything else as 5.27 recommends (Missions page and Mission mode with onboarding as Factory's; inline model pickers; Mission (1.0) beside Workstreams).

## Order (commit each step on the zgx branch once its test is red then green and the diff is reviewed; nothing pushed)

1. **B24a** mission rules and watch (Rust only), as 5.27 section 9, plus the extras' data: run times, handoffs, `mission_settings`.
2. **B24b** the Missions page.
3. **B24c** the Mission tab (auto-open every time; Model with the skip switches; Features with the feature page; Progress Log with run times).
4. **B24d** workers in place, the Sessions tab, the handoff card, the two (plus two) hook edits.
5. **B24e** Mission mode and onboarding (the composer slot after Plan), readiness buttons.
6. **B24f** the header, pause/resume, the way back, the sidebar mark.

Each step: its one high-value test (5.27 names it), red on the old code first; deviation rows in the same change (`references/factory-deviations.md` in the worktree): the extras (skip switches, run times, handoff card), the in-place worker with Ctrl+click split, the feature page in the tab, the header's place, the sidebar mark, and the TUI views dropped. Commit messages say how each step was verified.

## Report

Don't hand back before the tests have run. Name scratch scripts `b24-*`. At the end: the commits, the tests and their results, what's not done, and one `b24-keep.md` (Every brief, 6). If your context nears its limit, update a "Where it stands" section at the top of this file and stop.
