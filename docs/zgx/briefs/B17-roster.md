# B17: a workstream's roster on zgx (four parts: a, b, c, d)

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Follow `briefs/README.md`, "Every brief". Opus 5.5 at high effort, one part per builder. Code in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`, edited directly (no worktree of your own). **Do not commit**; the planning session reviews and commits. Never touch the Droid daemon on port 37643, the user's droid.exe or the installed Daemon. Launch no zgx window: unit tests, the headless page tests in `plugins::droid` and the headless Droid harness (`.claude/skills/verify-droid-harness/`) only.

Written by session 27 (2026-11-17) from `findings/5.22-roster-on-zgx.md` and its section "The user's answers" (session 26). The research row is ticked (HANDOFF: "B17a to B17d may be written and built"). B17e (the Subagents tab) is dropped (Q9: Zeron's dock only).

**Lead** = a workstream's main session, the orchestrator; **agent** = a session the lead spawned (`GLOSSARY.md`).

## Sources, read first

- `findings/5.22-roster-on-zgx.md` whole: section 1 (Factory's roster with its renderer lines), 2 (GPUI's departures), 3 (what zgx has), 4 (where each piece goes), 5 (what the proxy adds), 6 (hooks H1 to H4), and **"The user's answers"**, which override the recommendations in section 8 where they differ (Q1 split, Q2 dock only, Q8 the waiting line, Q9 no Subagents tab, Q10 Zeron's session row, Q11 no header).
- `findings/5.11-agent-groups-and-lead-cards.md` (the lead's agent folds and lead cards; 5.11's four hooks in `src/chat.rs`).
- The frozen GPUI reference: `crates/ui/src/harness/roster.rs` (rules and tests), `harness/children.rs`, `harness/lead_cards.rs`, `mission_v2_view.rs`.
- References: `reference/zgx-droid-proxy.md`, `reference/zgx-plugin-ui.md`, `reference/zgx-droid-listeners.md` (the `droid_watch_listeners` counting B17a copies), `reference/zgx-droid-session-watch.md` (B7's host hop, H4's model). Run `bun docs/zgx/reference/fresh.ts --rev claude/zgx-upstream-merge-349f10` first and check what it lists as stale.
- Factory: `references/re/factory-map.md`, the unzipped `references/re/factory-re/` (`AGENTS.md`).
- The user's mockups: https://claude.ai/artifact/22Jm4NhRYBA8kJ7CDAdohx ("Roster on zgx"; read it with the Artifact tool's `read` if you have it, else ask the planning session).

## Rules for every part

Cite Factory's line or the user's answer for each behaviour. New files and small hooks over rewrites; every hook in a Zeron file is a few lines, filled from the Droid plugin. Re-bless the v2 guard (`ZERON_V2_BLESS=1 cargo test --bin zeron-zgx zeron_v2_is_in_step`) only after touching a Zeron UI file that has a v2 copy, and say so. Build env: vcvars64, `mbx`, `RUST_MIN_STACK=8388608`, cargo from PowerShell, scratch scripts named `b17<x>-*` with no `param()` block. Tests: new tests for each rule (red before, green after where it is a change), `plugins::droid` and `i18n_tests` in one call from `apps/zgx` (`cargo test --locked --bin zeron-zgx -- plugins::droid i18n_tests`), the crate tests you touch, GPUI still compiles (`cargo check -p zeron-ui` or the GPUI crate's name). Don't hand back before the tests have run. Deviation rows go in the worktree's `references/factory-deviations.md` in the same change, for the decided departures named below (rewrite rows 24, 48, 59 and 126's held part as the answers say).

Another builder may hold the cargo lock: wait, don't kill anything. A `cargo mutants` run in `C:\Users\dashi\Documents\daemon-v2-test-cleanup` is not yours.

## B17a: the roster's rules and the proxy (Rust, no UI)

5.22 section 7's B17a, with the answers built in:
- `apps/zgx/src/plugins/droid/roster.rs` from GPUI's `harness/roster.rs` and its tests (groups, sorts, spawns, lines, unread), with section 2's corrections; `lead_cards.rs`'s two rules beside it (5.11).
- Section 5 items 1 to 7: `droid_watch_roster` counted per plugin and workstream (15 s listing pace while shown; `WatchMission` held on the lead's chat, retried every 2 s); `changedAtMs` kept with each status; the lead's spawns and working state sent on `WatchMission`'s stream by a Daemon function in a Daemon file (5.22 §5.3); the unread mark in the proxy's memory by Factory's rule (Q4; rewrite row 24); the published `roster[workstream]` shape (§5.5); `roster_open` calling `OpenDroidChild` with the lead's chat as parent (listed in `grants.rs` `OWN_ACTIONS`); the session → name accessor for `chat.rs`.
- Q7: listing plus pending spawns, re-read on sight of an unlisted live agent. Q8: the waiting line from the listing's counts ("Needs your approval" / "Has N questions for you") until the live request arrives; deviation row.
- No `MissionCommand`, no rename (Q3).
- Touches the engine's `crates/engine/src/rpc.rs` (`mission_stream` ~2905): wait until B18a is committed (the planning session tells you), or keep your edit there to a call into your own new file.
- Ends with the published shape written into your keep-file for B17b to C.

## B17b: the Agents tab (plugin)

The look (decided by session 27, `decisions.md`, no mockup): Zeron's sidebar pieces, `ds/session_row` `Header`, `Fold` and `Row`, the Idle window as the Idle header's trail, the waiting count as a badge on the tab chip. The work: 5.22 section 7's B17b with Q5 (folds and the Idle window per lead in `zeron.store`, last 50) and Q10 (each row is Zeron's `ds/session_row` with the agent's activity after its name). The flow's Agents click and the listener filter chip close deviation 126's held part for Agents. Headless page tests as B12's.

## B17c: agents as child chats (hooks)

After B17a. Q1: a roster click opens the agent's child chat in a **split pane beside the lead's chat** and focuses it; another agent's click swaps that pane (one agent pane; shift-click or a drag adds a second); an open split's agent pane is reused. H1 keeps the lead's panel (the roster) on every pane of the workstream (`ui/screens/panel/state.luau:65` `M.key`, through a shared `zeron.panel_owner` the plugin fills). Q2: H2's dock half only (`ui/screens/chat/lanes.luau:160` leaves `agent` and `worker` children out of the Running tab and the panel Home's side chats); the sidebar's count is left alone. H3 (the panel on show) and Q6's auto-open (Factory's rule, moving the panel's tab only, never the centre). H4 (the composer's placeholder for agents and leads). The attention card and activity line at `#chat-composer` (5.11). Q11: no "Back to workstream" header. Deviation rows: the split (Factory opens a centre tab), the dock leaving agents out.

## B17d: the lead's agent folds

5.11's four hooks in `src/chat.rs`, rules in a Daemon file, agent names from B17a's accessor. Unchanged by session 26's answers.

## Report (each part)

The files changed and why, each behaviour's Factory line or the user's answer, deviation rows added or rewritten, each test's result, what is left, and the keep-file (`briefs/keep/B17<x>-keep.md`).

## Status

- 2026-11-17, session 27: brief written. Nothing started.
- 2026-11-17, session 31: **B17a committed** `6b3cf909` (the roster's Rust side: rules, proxy, bridge, engine frames; rows 24, 48, 59, 99 noted, 166 added). Notes in `reference/zgx-droid-roster.md`. Next: B17b, starting with the `droid.roster(workstream)` SDK wrapper.
- 2026-11-17, session 32: **B17b committed** `f1e1ec3c` (the Agents tab; rows 169 to 171, 126 updated). Notes in `reference/zgx-droid-roster.md` ("B17b, the Agents tab"). B17d started: `apps/zgx/src/droid_agent_group.rs` (rules from GPUI `agent_group.rs`, reading zgx parts; a thread-local `Peers` the bridge is to fill) written, not yet wired into `chat.rs` nor tested. Next: B17c, or finish B17d first.
- 2026-11-17, session 32: **B17d committed** `92463991` (row 172; test `a_leads_agent_tools_fold_as_factorys_runs`). Next: B17c.
- 2026-11-17, session 32: **B17c in part**: H2 `ea59c091` (row 173), H1 and the split `d5e90189` (row 174), H4 `74b00b1b`. Left: H3, the attention card and activity line, the auto-open.
- 2026-11-18, session 32: lead cards `12f57239`, H3 `ae6f1e39`. B17c left: the auto-open (Q6).
- 2026-11-18, session 32: the auto-open `6250d11a` (row 176). **B17 done.**
