# B24: Missions and Mission Control on zgx (session 35, not started)

## Where it stands (2026-11-18, session 36's B24 builder, stopped at 80% of the 5-hour limit)

**Committed on `claude/zgx-upstream-merge-349f10` (zgx worktree, nothing pushed):**
- `843f1297` B24a: the mission rules and watch (rows 184-187).
- `260c6f2b` B24b: the Missions page "Mission Control" (row 188, accepted by the planning session).
- `68af12a7` B24c: the Mission tab "Mission details" (row 189).
- `28199235` B24d: workers in place with Ctrl+click beside, the Sessions tab, the handoff card, the four one-word Zeron hooks (row 190).

**Uncommitted: nothing.** Tests after B24d: `plugins::droid i18n plugins::grants agent_split` 217 passed. 7 `split_tests` fail, and they fail on HEAD before B24 too (state `inset_split_trees` not found under that name). Where everything is: `docs/zgx/briefs/b24-keep.md`.

**Next: B24e, Mission mode and onboarding** (findings 5.27 section 5 and B24e; decisions.md session 35 Q8, Q9):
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
