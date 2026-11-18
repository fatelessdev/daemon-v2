# B24: Missions and Mission Control on zgx (session 35, not started)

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
