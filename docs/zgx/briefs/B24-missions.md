# B24: Missions and Mission Control on zgx (session 35, not started)

## Where it stands (2026-11-18, session 35's B24 builder, stopped at the user's request)

**Steps done:** none committed. Worktree HEAD is still `4e4ddd7c`.

**Step in progress: 1 (B24a). It is uncommitted and not finished.** Files in the zgx worktree (`git status`):
- New `apps/zgx/src/plugins/droid/mission.rs` holds the pure rules and the step's property test. New `mission_watch.rs` holds `Missions<W>`: one watch per orchestrator chat, with tries and AGAIN as in roster.rs, resuming (`_Vd`), unread (`Gni`), `published` and `locks`. New `mission_bridge.rs` holds `droid_watch_mission`, the `WatchMission` start/heard/ended, the ops `mission_settings`/`mission_pause`/`mission_resume` through `ask()`, and sets `chat.droid_locks` in `droid_mission_locks`.
- Modified files:
  - `droid.rs`: the new mods; `Chat` gained `parent` and `worker`; `Proxy.missions`; `showing()`; `published()["mission"]`; `Asked::Mission`; op routing; module doc.
  - `droid/automations_bridge.rs`: dispatches `Asked::Mission`.
  - `droid/bridge.rs`: action `droid_watch_mission`; `droid_publish` calls `droid_mission_locks`.
  - `grants.rs`: `droid_watch_mission` added to `OWN_ACTIONS`.
  - `ui/screens/chat/droid_words.luau`: `hold` also returns `chat.droid_locks[chat]`.
- Untracked `apps/zgx/proptest-regressions/plugins/droid/mission.txt` is the red run's failing case. Keep it with the test.

**Test state:** `mission::tests::sessions_sit_under_their_milestones_and_the_lock_is_factorys` (proptest, 400 cases) was seen **red** on a variant using GPUI's rules (ids only from `worker_session_ids`/`worker_states`, lock only on Running). It failed on a worker that only the log names (`{}` vs `{"w1"}`). The real code is restored. **Green has not been run yet.** Nothing has been compiled since the `call`→`ask` rename, but the build before it compiled everything, so expect few errors.

Next: run `cargo test --locked --bin zeron-zgx -- plugins::droid` from `apps/zgx`, in PowerShell with the vcvars64 environment loaded, `RUST_MIN_STACK=8388608` and `ZERON_DROID_DAEMON_PORT=9`. Then fix what fails, review the diff, add the deviation rows and commit.

**Still to do in step 1:**
- Add the deviation rows to the worktree's `references/factory-deviations.md`; none are added yet. The module doc of mission.rs cites "rows 183-185" as placeholders: change them to the real next row numbers. The rows:
  - (a) run times on log entries and Sessions rows;
  - (b) the handoff card data;
  - (c) the per-mission skip switches (`mission_settings`);
  - the TUI views that were dropped.
- Check that `published` isn't too heavy to rebuild on every `droid_publish`. It runs `sessions()` several times per mission, which is fine for tens of workers.

**What's left, in order:**
1. Finish step 1.
2. B24b: the Missions page.
3. B24c: the Mission tab.
4. B24d: workers in place, the Sessions tab, the handoff card, the hook edits.
5. B24e: Mission mode, onboarding, the readiness buttons.
6. B24f: the header, pause/resume, the way back, the sidebar mark.

Each step as the Order list below says.

**What the next builder must know:**

- **Factory's lock differs from GPUI's and from 5.27's test wording.**
  - `dYd` (R:864261) holds the orchestrator's Send while `gre = isMissionRunning || state === OrchestratorTurn` (R:878472). `isMissionRunning` is `state === Running` (R:908080). So the lock also holds on Orchestrator turn, not on Running alone.
  - A worker or validator is held once `lYd` is true: `workerState.completedAt` is set, or its feature is Completed or Cancelled.
  - Built as Factory's (mission.rs `lock`).

- **Sessions (`Edt` R:718131, `FZu` R:1053770).**
  - The ids are `workerSessionIds`, the `workerStates` keys, every feature's `workerSessionIds`, then the progress log's (except `worker_failed`'s, `Evd`). The orchestrator's own session is left out.
  - They are numbered in `kvd` order, which is the same order as proto `worker_sessions`. mission.rs passes the widened id list to `zeron_proto::mission::worker_sessions` through a cloned snapshot.
  - Groups: first `eLo`'s milestones (Unassigned included, numbered with them), then milestones that only a session names (index size+1). Sorted by index, then name.
  - `VZu` draws Unassigned first with no heading, and the others as "Milestone {index}: {dft(name)}". The filter `UZu` drops empty groups.
  - GPUI's `worker_rows` misses workers that only a feature or the log names.

- **Titles.** `cft` turns dashes into spaces and puts the first letter up. `dft` puts every word's first letter up and splits on `-` only (GPUI also split on `_`).

- **Progress log (`kKd` R:862762).**
  - All entries, newest first. Factory does not drop `worker_selected_feature`; GPUI did.
  - Words are `L5u`, i18n-en.js:1866:
    - "Mission accepted", "Mission paused", "Mission resumed"
    - "Run started" or "Run started: m"
    - "Handoff items dismissed"
    - "<role> started|selected|completed|paused <target>"
    - "<role> failed[: reason] <target>"
    - when the model was substituted: "(<from> blocked by org policy, using <to>)"
  - Role is `IVd`: milestone validation reads Validator; the root's entries read Orchestrator; otherwise Validator when the feature's skill is a validator skill, else Worker. The number comes from `wVd`/`Rpn`.
  - Target is `xVd`: `cft`, or `dft` for milestone validation.
  - Implemented in mission.rs `log_row`.

- **Pause and Resume.**
  - Pause is `QueueCommand {chatId, command:{kind:"interrupt"}}`.
  - Resume is `DroidSessionAction` `queueMessage` with "[resume the mission]". It uses spec.rs `session_action` + `message`, as spec_bridge.rs `send_feedback` does.
  - "Resuming" shows until the newest log entry changes.

- **Published shape**, at `plugin.droid.droid.mission[orchestratorChat]`:
  - `state`: loading, none or ready.
  - `header`: `{state, word, tone, title, folder, done, total, milestones, active_ms, active_from, resuming, can_pause, can_resume, tokens}`.
  - `models`: `{worker{model,effort}, validator{…}, skip_scrutiny, skip_user_testing}`.
  - `features`: `[ {milestone, heading, done, total, features[{id,title,status,word}]} ]`.
  - `feature`: `{[id]={title, milestone, status, word, description, preconditions, expected, fulfills, workers[{session,label,title,run_ms,run_from,done}]}}`.
  - `log`: `[{text, worker, at, run_ms, tone}]`.
  - `sessions`: `{orchestrator{line,awaiting}, groups[{milestone, heading?, sessions[{session, role, label, name, title, feature, line, working, unread, run_ms, run_from, done}]}]}`.
  - `lock`.
  - `workers`: `{[session]={title, label, lock, handoff?{summary,left_undone,issues[{severity,blocking,text,fix}],label,name,run_ms}}}`.
  - Times are Unix ms. The `*_from` anchors tick in Luau.

- **`mission_settings`.** The op is `mission_settings { chat, patch {worker_model, worker_effort, validator_model, validator_effort, skip_scrutiny, skip_user_testing} }`. It sends `MissionCommand::Settings` with only the fields given. The engine answers `{sent}`; false means no running session.

- **Mockups** (`https://claude.ai/artifact/D3EmtYWaKYFr9zmfir46iJ`):
  - Log row: "21m · 9m run" on the right.
  - Handoff card: "Handoff · Worker #3 · Retry backoff · Done in 9m 02s", the summary, "Left undone · …", "Issues found · …".
  - Sessions row: "Worker #4 · Delta upload" plus a line.
  - Worker title: "Offline sync › Worker #4: Delta upload".
  - Model rows are inline pickers, followed by "Skip scrutiny" and "Skip user testing" switches with an "Experimental" badge.
  - Composer chip: "Auto · Mission".
  - Sidebar row: a flag and "Mission · 5/12 features".
  - `mission::run_time` uses the TUI's `format_duration_compact`, which gives "9m 2s", not the mockup's "9m 02s".

- **Factory's extracted bundle** is unzipped in the main checkout: `references/re/factory-re/extracted/pretty/renderer-index.js` and `i18n-en.js`.

- **Pitfalls hit.**
  - A `pub fn call` in a droid submodule clashes with the imported `super::super::call`; it was renamed `ask`.
  - droid.rs and bridge.rs are CRLF: edit by normalising to LF and writing back CRLF. grants.rs is LF.
  - A helper script that runs cargo with vcvars loaded must not use `param()`.

**Open questions for the user:** none yet. One decision was taken without asking, because it follows Factory: the orchestrator's lock also holds on Orchestrator turn (GPUI and 5.27's test wording said Running only).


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
