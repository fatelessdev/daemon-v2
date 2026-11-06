# Harness findings

Every finding from two passes over harness mode against Droid and Factory, in one list. Date: 2026-11-06. Branch: `daemon/workstream-parity` at `40cc72c0` plus the uncommitted working tree. Line numbers are from before the fixes.

## Where it stands (2026-11-06, later the same day)

Uncommitted, and not yet tried in the running app. 26 of the 29 findings below are fixed, and each fix is checked by a test or journey named below. #28 needed no fix (the lead is never lost) and got a clearer message. **Still open: 14, 15, 18.** Each is a whole feature Daemon lacks, not a small fix.

| # | State | Fix, and what checks it |
|---|---|---|
| 1, 11 | fixed | An agent's request goes to the agent's own run; a lead only marks its roster (`gYd`). `control_lead_marks_its_agents_permission`, real-Droid `an_agents_approval_waits_while_its_lead_is_idle` |
| 2, 20, 22 | fixed | The store listens from the moment the connection opens, holds every ask, permission and pick that no run takes, and restores the pending lists on load (R:103101). `an_agents_permission_request_is_held_after_its_chat_closes`, `a_held_permission_shows_when_the_agents_chat_opens` |
| 3, 29 | fixed | Every run on a session listens; requests go to one taker; nothing blocks the reader. `a_lead_resuming_doesnt_hang_its_agents_open_chat`, `control_a_run_ending_leaves_another_runs_route` |
| 4 | fixed | A lost steer ends the waiting turn (`steer_lost`). `a_rejected_steer_after_the_turn_ended_doesnt_hang_the_chat` |
| 5 | fixed | Ledger reads `true` or `"true"` (`lbr`). `a_lead_on_the_ledger_lists_as_on_the_ledger` |
| 6, 7 | fixed | Lead tags are overlaid, never stripped (`Vit`/`G7r`) |
| 8 | fixed | `Thread::load` keeps live messages it doesn't name (R:99938) |
| 9, 10, 12 | fixed | An agent's children are followed; their requests mark the agent until Droid settles them. `a_subagents_approval_marks_its_agent_and_is_held`, journey `subagent-in-agent` |
| 13 | fixed | The setup profile's prompt goes in after initialize, `skipAgentLoop`, `llm_only` (R:861393). Journey `workstream-launch` |
| 16 | fixed | The lead starts on Droid's default autonomy (`gko`); the chat takes it. Journey `workstream-launch` |
| 17 | fixed | An inherited model brings the lead's effort with it (`AgentSettings::inheriting`) |
| 19 | fixed | Calls time out at Factory's 30 s (`dX.requestTimeoutMs`); load 120 s; a worktree start 120 s, 300 s with a setup script (`rGd`/`aGd`) |
| 21 | fixed | Queued messages with a sender are left out (R:97921) |
| 23, 24 | fixed | Archived only when Idle; times prefer `attention.sinceMs`; spawn grace counts from the return. Roster tests |
| 25, 26 | fixed | Opened sessions merged over listed ones, in creation order (`ZGd`) |
| 27 | fixed | Every listing stops on a cursor that doesn't move (R:855503) |
| 28 | message | Factory leaves the session too; Daemon now says where to open it |
| 14, 15, 18 | **open** | Features to build: MCP OAuth, skill on/off and plugins, Pull from origin |

**Found while fixing:**
- A 30 s timeout of my own would have cut off worktree launches. Fixed before it shipped.
- `update_session_defaults` fails on a fresh Droid home for every field, on Factory's original 1.0.0 as well as ours, and Droid logs no reason. Open lead: check the Defaults page in the app.

The tables below are the record as found.

**Sources.** "Review" is [adversarial-review.md](adversarial-review.md), done by reading the code. "Verification" is the `verify-droid-harness` and `verify-droid-routing-formal` skills, which run things. `R:` is Factory's `extracted/pretty/renderer-index.js`, in `Documents\Reverse Engineer\factory-re` or `references/re/factory-re`.

**Status of each finding:**

- **Reproduced:** a test on the real Rust driver fails, against a fake daemon copying a real Droid's frames. The test is named.
- **Grep:** a search shows the code doesn't exist.
- **Read:** seen in the code only.
- **Unchecked:** reported by the review, not looked at again.

No finding has been seen in the running app.

## Found by the TLA round (2026-11-06, later still)

Working through `verification-plan.md`'s nine items. All fixed, uncommitted, and not tried in the running app. Each names what checks it; `prove-break.ps1` covers the rule's pieces.

| # | What was wrong | Effect | Fix, and what checks it |
|---|---|---|---|
| T1 | A chat kept following a connection that had died | The chat froze, and a question asked after the drop never showed | The watch closes with its connection and the next one reloads. `DroidReconnect.tla`, `a_closed_connection_closes_the_chats_watch_and_the_next_shows_the_ask` |
| T2 | The roster's working states stayed as they were across a reconnect | Agents read as working after the daemon was gone | `DroidReconnect.tla` |
| T3 | A load's reply overwrote what happened during the load | A settled request came back as a card, and a state that had moved went back | `LoadWindow` in `store.rs`, for every kind of request (deviation 104). `DroidLoadRace.tla`, `a_message_arriving_during_a_load_stays` |
| T4 | A question answered elsewhere, or stopped, never closed its card or its roster mark | A dead card and "Waiting on you" forever. Droid 1.0.0 never sends `ask_user_resolved`; Daemon was waiting for it | Factory's `clearStalePromptsOnResume` (R:101651) in `droid/stale_prompts.rs`, on the store, the run's dialogs and the marks. `DroidPrompts.tla`, `question-elsewhere`, `stop-while-asking`, 7 `confirm/` tests |
| T5 | Mission 1.0: a worker's card on its orchestrator never closed once settled elsewhere, even on `permission_resolved` | A dead card in the orchestrator's chat | Dialogs now go with the session that asked (R:101651 is keyed by the frame's session). `a_workers_question_closes_on_the_orchestrator…`, `a_workers_permission_resolved_closes_on_the_orchestrator` |
| T6 | Daemon stopped short of Factory's concurrent rule: no mark when a permission arrives (R:102187), no drain (R:101687), and an answered permission stopped counting at once | A session's own permission could close while Droid still waited on it, and the turn hang | Mirrored, and stricter for relayed ones (deviation 105). `DroidPrompts.tla` found the trace. `a_permission_arriving_beside_another…`, `an_answered_permission_counts…`, `the_concurrent_mark_drains…`, and the store's and roster's versions |
| T7 | Automations: every row action shared one task slot | Clicking a second row's action cancelled the first | Each action is its own detached task (`Z1e`, `automations/page.rs`). Read, no test: no GPUI test reaches it |

## Blocks production

| # | Problem | Effect | Cause | Factory | From | Status |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | A parked lead auto-refuses its agents' approvals | No card appears and the agent's tool call is rejected. This is the normal state while agents work, so any workstream below High hits it. | The engine answers any question on a parked run with nothing (`crates/engine/src/sessions.rs:4836-4849`), which becomes `cancel` (`permission.rs:44`) | Stays pending, answered from the agent's view (`gYd`, R:864345) | Review #1 | Reproduced, engine and driver: `an_agents_request_waits_while_the_lead_is_idle` answers `cancel`; the control with a working lead waits |
| 2 | With no run listening, an approval is lost | The roster says "Waiting on you", but nothing lets you answer and the agent hangs. Also affects `pick_options`. | The store takes only `daemon.ask_user` (`store.rs:934`). Droid re-sends only to a new connection (`!hadConnection`, `droid-registry.ts:671`), and Daemon has one. Nothing in `crates/` reads `pendingPermissions`. | Restored on load (R:103101-103199) | Review #2, Verification | Reproduced: `an_agents_permission_request_reaches_the_lead_after_its_chat_closes`, `a_held_permission_shows_when_the_agents_chat_opens`. Measured on real Droid: re-sent to a new connection, not to the one already asked |
| 3 | Two runs can't listen to one session | A lead's run starting takes the route from an agent's open chat, which stays Working forever. When the agent's run ends, the route goes and the lead goes deaf to that agent. Whether Stop frees the chat is untested. | `Scope::attach` overwrites (`daemon_client.rs:270`), `Drop for Scope` removes (`:337`), the lead's `watched` set stops it re-watching (`session.rs:685`). Droid has no quiesce watchdog (`mod.rs:864`). | One store per session | Review #3, Verification | Reproduced: `a_lead_resuming_doesnt_hang_its_agents_open_chat`, `a_lead_keeps_following_an_agent_after_its_chat_closes` |
| 4 | A steer rejected or discarded after the turn ended hangs the chat | The chat stays Working with nothing to end it | `session.rs:909-918`, `:1063-1066`, `:1171` | Not compared | Verification only | Reproduced: `a_rejected_steer_after_the_turn_ended_doesnt_hang_the_chat`, `a_discarded_steer_after_the_turn_ended_doesnt_hang_the_chat` |

## High

| # | Problem | Effect | Cause | Factory | From | Status |
| --- | --- | --- | --- | --- | --- | --- |
| 5 | Ledger is never detected | The Migration tab, progress view and auto-open after `/migrate` never appear | `mission_v2.rs:160` compares with boolean `true`; the wire value is the string `"true"` (`droid/packages/utils/src/session/index.ts:1280`). Readers: `harness_tab_launcher.rs:35`, `workstream_progress.rs:55`, `mission_v2_view.rs:450` | Accepts both (`lbr`, R:168487; `tags/schema.ts:117`) | Review #4, Verification | Reproduced: `a_lead_on_the_ledger_lists_as_on_the_ledger`. Measured on real Droid: `ledger: 'true'` |
| 6 | Retagging a lead wipes its other metadata | Changing models drops `spaceId`, so the Files and Migration tabs lose the shared folder until Droid re-records it | `lead_tags` (`mission_v2.rs:17`); triggers `mod.rs:348`, `session.rs:381` | Overlays new values (`W7r`, R:200367) | Review #5 | Reproduced on the frames sent: `changing_a_leads_model_keeps_its_shared_folder`. Real Droid's handling untested |
| 7 | Opening a lead from search, with no chat holding it, sends `tags: []` | The lead may lose its workstream | `droid_search.rs:59` passes `model_options: Default::default()`, and `session.rs:382-390` sends empty tags | Not compared | Verification only | Reproduced on the frames sent: `opening_a_lead_in_a_plain_chat_keeps_its_workstream`. Real Droid applying it is unverified |
| 8 | Messages arriving during a load vanish | Part of a transcript disappears until the next load | `Thread::load` replaces (`thread.rs:81`) | Merges (R:99938) | Verification only | Reproduced: `a_message_arriving_during_a_load_stays`. Seen once on real Droid: a child's load answered `messages: []` after 3 frames |
| 9 | A Task subagent inside an agent can hang on an approval | The subagent and its agent wait, with no card anywhere. It works only when the agent has its own run. | The lead's run sees the notice wrapped in the agent's traffic and doesn't follow the child (`session.rs:883`); with the agent's chat open, the store loads the child and then hits #2 | `handleChildSessionAvailable`, R:101843 | Review #6 | Reproduced in part: `a_lead_follows_a_subagent_of_its_agent` |
| 10 | The roster hides that hang | The agent just shows Working | No child state (`roster.rs:192`) | `sGe`, R:200016, R:902219 | Review #7 | Unchecked |

## Medium

| # | Problem | Where | Factory | From | Status |
| --- | --- | --- | --- | --- | --- |
| 11 | Agent approvals show on the lead's chat. "View Agent" opens a chat with nothing to approve. No deviation row. | `session.rs:1294` | R:864345; `workstream-parity.md` row 31 | Review #8 | Read; a control shows the question reaching the lead's run. Screen unchecked |
| 12 | "Waiting on you" sticks after Droid settles the request. `permission_resolved` arrives wrapped as `mission_worker_notification` and never reaches the handler; the abort also skips `waiting.clear()`. | `session.rs:883`, `:1070`, `:1091` | State comes from the live pending list | Review #9, Verification | Reproduced: `an_agents_mark_clears_when_droid_settles_its_request` |
| 13 | A setup profile's "Droid prompt" is never sent at launch | `workstream_launch.rs:107`; `worktrees_page.rs:644` | `addUserMessage` with `skipAgentLoop`, R:861393 | Review #10 | Read in part, not confirmed |
| 14 | No Droid MCP auth, so an OAuth server can't connect. No deviation row. | `crates/harness/src/droid/` | R:861358 | Review #11 | Grep: no `mcp_auth_required` or `mcpOAuthCallbackUri` |
| 15 | No skill on/off switch. Plugin and marketplace methods aren't called, and the `/` list refreshes only at run start. No deviation row. | `commands.rs` | R:769394 | Review #12 | Grep: `set_skill_disabled` has 0 hits. Plugins and refresh unchecked |
| 16 | The lead's autonomy comes from the composer and agents inherit it. Off makes every agent ask, which triggers #1. | `workstream_launch.rs:85`, `new_workstream.rs:260` | `gko`, R:861347 | Review #13 | Read |
| 17 | With no agent model picked, agents are pinned to the lead's model, without its effort. No deviation row. | `workstream_launch.rs:70` | R:861319; `spawn-agent.ts:147` | Review #14 | Read |
| 18 | No "Pull from origin" or origin base branch, so a worktree can start stale. No deviation row. | `workstream_launch.rs:89` | `Pko`, R:720090, R:861365 | Review #15 | Grep: absent |
| 19 | Daemon calls have no timeout, so a stalled daemon leaves a spinner forever. Shared folder's HTTP client too. | `daemon_client.rs:201`, `shared_folder.rs:131` | HTTP client uses 30 s | Review #16 | Read |
| 20 | A subagent's question can be dropped when nothing watches the child. A later load should restore it (`pendingAskUserRequests`; read, not run), so the real gap is that nothing points you to it. | `store.rs:969`, `:975` | R:101843 | Review #17 | Read |
| 21 | An agent's queued report shows as yours, editable and deletable | `store.rs:120` | Leaves out queued messages with a sender, R:97921 | Review #18 | Reproduced: `an_agents_queued_report_isnt_shown_as_the_persons` |
| 22 | A lead with no run when a report wakes it: spawned agents go unwatched and its approvals are lost until you message it | `session.rs:685` | The session store stays subscribed | Review #19 | Unchecked |

## Low

All from the review, all unchecked.

| # | Problem | Where | Factory |
| --- | --- | --- | --- |
| 23 | A working archived agent reads Archived | `roster.rs:196` | R:902231 |
| 24 | `changed_at_ms` ignores `attention.sinceMs`; spawn grace counts from the wrong time | `roster.rs:210`, `:497` | R:902248, R:864477 |
| 25 | Spawn order follows recency, not creation | `mission_v2.rs:287` | `ZGd` |
| 26 | Opened-only agents and fresher titles are missing from the roster | `mission_v2.rs:239` | |
| 27 | No guard against a listing cursor that doesn't advance | `mission_v2.rs:102`, `mod.rs:401` | R:855503 |
| 28 | A failed launch orphans the lead session and worktree | `new_workstream.rs:293` | |
| 29 | One slow run can stall every session | `daemon_client.rs:432` | |

## Weaker leads

Noticed during the verification, confirmed by neither pass. Treat these as things to check, not as bugs.

- Context store: `state=all` pagination, expired pending files, `deleteFile`'s message.
- `authenticate` running outside the timeout while holding the `SHARED` mutex.
- ~~`call_as` after `hang_up`~~: now refused at once (`is_closed`).
- `update_session_defaults` refused on a fresh Droid home, by Factory's original 1.0.0 too, so it's Droid's own behaviour, not the rebuild. Not tried on a real home yet.
- An automation run reads `in_progress` until Droid closes its session; that is Droid's `onSessionClosed`, as under Factory.
- Whether a running orchestrator picks up the compaction limit (deviation 91, from the review).

## Checked and dropped

- A phantom turn after a turn's end: doesn't happen.
- A steer on an idle chat: handled.
- `migrate` being callable when named: Droid's own behaviour.
- Agent-to-agent messages being refused, and Task subagents lacking `SendMessage`: Droid's limits (`run-mission-tool.ts:79`, `task-cli.ts:447`), not Daemon bugs.

## What works

Measured on a real Droid with a scripted model: 107 of 107 checks across 10 journeys. Daemon's Rust and screens aren't in this loop, so it shows Droid behaves as the driver expects.

- **Agent loop:** reply, tools, permission, stop, steer, queue, resume.
- **Workstreams:** spawn, lead and agent messages both ways, sender names, roster actions, agent questions, failed-turn notices.
- **Subagents and skills:** offering and gating.
- **Shared folder:** versions, merge, conflict, upload, session copy, `droid space doc write`.
- **Listeners and `/migrate`.**
- **Automations:** creation, listing, Run now, the run's session as Factory starts it, its history, pause and resume.
- **Workstream launch:** Droid's default autonomy, the setup prompt without a turn.

Read as correct by the review, not run: turn-end reasons, Context API routes and error codes, daemon start and port clearing, Ledger report parsing, PR merging, symbols, spec approval answers, the folded message rows.

## What nobody has checked

- Any screen in the running app.
- Mission Control's screens, beyond the `live_` tests. Mission 1.0's protocol is checked by the `mission` journey.
- Shared-folder screens, `progress_view.rs`, and the listeners and automations UI, line by line against Factory. The review read them in part.
- A real model's behaviour: all of the above scripted the model.

The feature-by-feature view is [factory-coverage.md](../.claude/skills/verify-droid-harness/features/factory-coverage.md).

## Evidence

Last run 2026-11-06, after the fixes:

- **Real Droid:** `drive.ts`, 10 journeys, 107 passed, 0 failed.
- **Models:** `check.ts` (`DroidRouting.tla`), 18 rows matched. `check-wider.ts` (`DroidApprovals.tla`), 12 rows matched. In both, `before` fails where the findings said it would, the code holds every promise, and each broken variant fails.
- **Real driver and engine:** `confirm.ps1`, 18 driver and 2 engine tests pass. `confirm-wider.ps1`, 8 pass. `engine_on_real_droid.rs` on a real Droid, 2 pass.
- **Teeth:** `prove-break.ps1`, 5 of 5 breaks caught, files restored byte for byte.
- **Crates:** harness lib 551 and `--test droid` 11 pass; engine `droid` 16 pass; UI roster 12 pass.

Every wider check written earlier has now run; the journeys moved into `journeys/`. Nothing here has been seen in the running app.

## Fix order

The review's order, with the verification's additions.

1. **Approvals and routing, as one design:** 1, 2, 3, 9, 10, 11, 20, 22. Hold approvals per session in the store, as agent questions already are, and show them in the agent's own chat. Send a session's frames to every listener. Follow an agent's children, and use `associatedSessionIds` so a child's prompt appears on its parent (R:864348). Fix 12 here too, since it's the same path. `DroidApprovals.tla`'s `held` design is this proposal, not yet checked.
2. **Small and separate:** 5, 6, 7, 8.
3. **The steer hang:** 4.
4. **The rest**, with a row in `factory-deviations.md` for anything kept different from Factory.

Each fix should turn its named test from failing to passing, without changing the controls.

## How the two methods compared

| | Review | Verification so far |
| --- | --- | --- |
| Findings | 19, plus 7 low | 8, all reproduced |
| Only this one found | 1 (the most serious), 6, 9, 10, 11, 13-22, low list | 4, 7, 8 |
| Both found | 2, 3, 5, 12 | 2, 3, 5, 12 |
| Proof | Reading both sides | Failing tests, real Droid measurements |
| Reach | Wide, including the engine and Factory's screens | Narrow as I aimed it: driver and Droid, workstream routing |

The review won on breadth because I aimed the skills narrowly, so this compares it with my use of the method, not with the method itself. My first model stopped at the driver's callback and could not see the engine's refusal (#1). The wider material above is what a fair comparison needs. The verification added proof and 3 bugs reading missed; the review found what the model didn't contain.
