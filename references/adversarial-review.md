# Adversarial review: harness mode against Droid and Factory

Date: 2026-11-06. Branch: `daemon/workstream-parity`, uncommitted working tree. Line numbers are from that tree and may have moved since.

**Verdict: not ready for production.** Agent approvals are the main problem: depending on the lead's state, they are auto-refused, lost, or shown in the wrong chat. Ledger detection is also broken.

## How this was checked

- Every finding comes from reading both sides. None was reproduced in the running app.
- All tests pass: 77 driver, 123 proto, 144 harness UI, 10 shared folder server. One live-daemon test was skipped. None of them cover the paths below.
- No code was changed by this review.

Source shorthand: `R:` is `references/re/factory-re/extracted/pretty/renderer-index.js` (the Factory desktop app's renderer). `I:` is `i18n-en.js` in the same folder.

## Blocks production

### 1. An agent's approval is auto-refused while its lead is idle

- **Cause:** when the lead's turn has ended, its run is parked. An agent's permission request still goes through that run, and the engine answers any question on a parked run with nothing (`crates/engine/src/sessions.rs:4840`). That empty answer becomes `cancel` (`crates/harness/src/droid/permission.rs:44`).
- **Effect:** you never see a card and the agent's tool call is rejected. This is the normal state while agents work, so any workstream below High autonomy will hit it.
- **Factory:** the request stays pending on the agent and is answered from the agent's own view (`gYd`, R:864345).

### 2. If no run is listening, the approval is lost and the agent hangs

- **Cause:** the store only picks up `daemon.ask_user` requests (`crates/harness/src/droid/store.rs:934`), so `request_permission` and `pick_options` fall through and are dropped.
- **No second chance:** Droid only re-sends when a connection first listens to a session (`!hadConnection`, `droid/packages/daemon-core/src/droid/droid-registry.ts:671`), and Daemon has one shared connection. No Rust code reads `pendingPermissions` from the load answer either.
- **Effect:** the roster says "Waiting on you", but nothing anywhere lets you answer. It can happen once the lead's run ends, which the 30-minute idle reaper or Droid's own inactivity timeout can cause.
- **Factory:** restores these requests on load (R:103115-103199).

### 3. Two runs can't listen to the same session

- **Cause:** `Scope::attach` overwrites the existing route (`crates/harness/src/droid/daemon_client.rs:270`).
- **Effect:** if you message an agent in its own chat and the lead's run then starts, the lead takes over that agent's messages. The agent's run never sees `agent_turn_completed`, and Droid has no quiesce watchdog (`deterministic_turn_end` is true, `crates/harness/src/droid/mod.rs:864`), so that chat stays Working.
- **Opposite order:** when the agent's run ends, the lead stops hearing that agent at all, and its approvals fall into #2.

## High

### 4. Ledger is never detected

- **Cause:** `crates/harness/src/droid/mission_v2.rs:160` checks `metadata.ledger == true`, but the tag value is the string `"true"` (`droid/packages/utils/src/session/index.ts:1280`). Factory's `lbr` accepts both (R:168487).
- **Effect:** the Migration tab, the progress view and the auto-open after `/migrate` never appear, so `/migrate` looks like it did nothing.

### 5. Retagging a lead wipes its other metadata

- **Cause:** `lead_tags` keeps only kind, missionId, symbol and the agent model and effort (`crates/harness/src/droid/mission_v2.rs:17`). `spaceId` and the rest are dropped; Droid restores only `ledger` itself (`keepMissionV2LedgerOn`, `droid/src/services/SessionService.ts:2166`).
- **Trigger:** changing models in Workstream settings (`crates/harness/src/droid/mod.rs:348`), or changing the chat model (`crates/harness/src/droid/session.rs:381`), because the agent model falls back to the chat model.
- **Effect:** the Files and Migration tabs lose the shared folder until Droid re-records it.
- **Factory:** `W7r` overlays the new values instead (R:200367).

### 6. A Task subagent inside an agent can hang on an approval

- **Normal path:** Droid tells the agent's listeners that a child session exists and waits for someone to load it (`droid/packages/daemon-core/src/server/handlers/droid-request-handler.ts:5643`). Factory loads it and shows the prompt (`handleChildSessionAvailable`, R:101843).
- **In Daemon:** the lead's run only sees that notice wrapped inside the agent's traffic, so it never starts watching the child (`crates/harness/src/droid/session.rs:883`).
- **If the agent's chat is open:** the store does load the child, but the request then hits the drop in #2 (`crates/harness/src/droid/store.rs:934`).
- **Effect:** the subagent waits, so its agent waits too, and no card appears anywhere. The one case that works is when the agent has its own run, meaning you've messaged it in its chat.

### 7. The roster hides that hang

Factory marks an agent as waiting when its child is waiting (`sGe`, R:200016, used at R:902219). Daemon's roster has no child state at all (`crates/ui/src/harness/roster.rs:192`), so the agent just shows Working.

## Medium

| # | Problem | Where | Factory |
|---|---|---|---|
| 8 | Agent approvals show on the lead's chat, not the agent's. "View Agent" opens a chat with nothing to approve, and there's no deviation row. | `crates/harness/src/droid/session.rs:1294` | R:864345; `references/workstream-parity.md` row 31 says own chat |
| 9 | "Waiting on you" can stick, because aborting the card skips `waiting.clear()`. | `crates/harness/src/droid/session.rs:1070`, `:1091` | State comes from the live pending list |
| 10 | A setup profile's "Droid prompt" can be edited but is never sent at launch. | `crates/harness/src/droid/workstream_launch.rs:107` | `addUserMessage` with `skipAgentLoop` (R:861393) |
| 11 | Droid MCP auth is missing: `mcp_auth_required` is ignored and no `mcpOAuthCallbackUri` is sent, so an MCP server needing OAuth can't connect. No deviation row. | `crates/harness/src/droid/` | R:861358 |
| 12 | There's no way to turn a skill on or off (`set_skill_disabled` is never called), and the plugin and marketplace methods aren't called either. The `/` list only refreshes at run start. No deviation row. | `crates/harness/src/droid/commands.rs` | R:769394 |
| 13 | The lead's autonomy comes from whatever the composer shows, and agents inherit it. A composer on Off makes every agent ask, which then triggers #1. | `crates/harness/src/droid/workstream_launch.rs:85`, `crates/ui/src/shell/new_workstream.rs:260` | Session defaults (`gko`, R:861347) |
| 14 | With no agent model picked, agents are pinned to the lead's model, without its effort. Factory leaves it unset, so agents use the machine default. No launch deviation row. | `crates/harness/src/droid/workstream_launch.rs:70` | R:861319; `droid/src/tools/executors/client/mission-v2/spawn-agent.ts:147` |
| 15 | New Workstream has no "Pull from origin" or origin base branch, so a worktree can start from a stale local branch. No deviation row. | `crates/harness/src/droid/workstream_launch.rs:89` | `Pko` (R:720090), R:861365 |
| 16 | Daemon calls have no timeout, so a stalled daemon leaves a spinner forever. The shared folder's HTTP client has none either. | `crates/harness/src/droid/daemon_client.rs:201`, `crates/harness/src/droid/shared_folder.rs:131` | The HTTP client uses 30s |
| 17 | A subagent's question can be lost: if nothing is watching the child session, `ask()` drops it, while the agent question path opens a store first (`store.rs:975`). Even when kept, it only shows in the child's own chat, and nothing points you there. | `crates/harness/src/droid/store.rs:969` | R:101843 |
| 18 | Queued agent messages can look like yours. If you open a busy lead with a report queued, it appears in your queue panel, where you can edit or delete it. | `crates/harness/src/droid/store.rs:120` | Leaves out queued messages with a sender (R:97921) |
| 19 | If the lead has no run when a report wakes it, its turn runs with nothing listening. Agents it spawns aren't watched and its own approvals are lost, until you send it a message. | `crates/harness/src/droid/session.rs:685` | The app's session store stays subscribed |

## Low

- **Archived status:** the roster checks Archived before live state, so a working archived agent reads Archived (`crates/ui/src/harness/roster.rs:196`, R:902231).
- **Roster timing:** `changed_at_ms` ignores `attention.sinceMs` (`crates/ui/src/harness/roster.rs:210`, R:902248), and the spawn grace period counts from the wrong time (`crates/ui/src/harness/roster.rs:497`, R:864477).
- **Roster order:** spawn order follows recency, not creation time (`crates/harness/src/droid/mission_v2.rs:287`, `ZGd`).
- **Agents not listed yet:** the roster reads available sessions only, so opened-only agents and fresher titles are missing (`crates/harness/src/droid/mission_v2.rs:239`).
- **Paging:** there's no guard against a listing cursor that doesn't advance, so it could loop forever (`crates/harness/src/droid/mission_v2.rs:102`, `crates/harness/src/droid/mod.rs:401`, R:855503).
- **Failed launch:** if creating or binding the chat fails after launch, the lead session and its worktree are orphaned (`crates/ui/src/shell/new_workstream.rs:293`).
- **Shared connection:** one slow run can stall every session, because the reader awaits each run's queue (`crates/harness/src/droid/daemon_client.rs:432`).

## Agent and subagent conversation

Droid sets these limits, so they aren't Daemon bugs:

- The lead can message any agent, but an agent can only message the lead. Agent-to-agent messages are refused (`droid/src/tools/executors/client/mission-v2/run-mission-tool.ts:79`).
- Task subagents don't get the workstream tag with an identity (`droid/src/tools/executors/client/task-cli.ts:447`), so `SendMessage` refuses them. They report back through their Task result.

What looks correct:

- **Delivery:** Droid delivers messages itself and Daemon doesn't interfere (`droid/src/services/mission-v2/messages.ts:132`). Failed-turn notices to the lead also come from Droid.
- **Waking the lead:** a report starts a new turn while the lead's run is alive (`crates/harness/src/droid/session.rs:1045`), and isn't mistaken for your own steering message.
- **Display:** the folded "Received message from {agent}" row, "From workstream orchestrator", "Sent message back to" (`crates/ui/src/harness/agent_group.rs:159`), and clicking a name to open that session all match Factory.

## Also looked correct

- **Protocol:** turn-end reasons, the Context API routes and error codes, and the daemon start and port-clearing logic.
- **Workstreams:** Ledger report parsing, PR merging, symbol handling, spec approval answers and agent questions.
- **Skills:** which skills and commands are offered in the `/` list.

## Not fully compared

- **Read only partly:** the shared-folder screens (`shared_files_view.rs`, `shared_upload.rs`, `shared_transfers.rs`), `progress_view.rs`, listeners and the automations UI. Their parser logic, tests or deviation rows were checked, not every line against Factory.
- **Still unverified:** whether a running orchestrator picks up the compaction limit (deviation 91).

## Fix order

1. Fix 1, 2, 3, 6, 7, 8, 17 and 19 together, because they're one design problem. Hold approvals per session in the store, the way agent questions already are, and show them in the agent's own chat. Send a session's messages to every run listening to it. Follow an agent's children, and use `associatedSessionIds` so a child's prompt appears on its parent agent, as Factory does (R:864348).
2. Fix 4 and 5, which are small and separate.
3. Work through the rest, adding a row to `references/factory-deviations.md` for anything you decide to keep different from Factory.

## How to test it

- **Agent approvals:** start a workstream at Low autonomy and let the lead end its turn while an agent runs a command needing approval. Today the agent should be refused with no card. After a fix, the agent should show "Waiting on you" and its chat should offer the approval.
- **Subagent approvals:** have an agent launch a Task subagent that runs a command needing approval. Today the roster should stay on Working with no card anywhere. After a fix, the agent should show "Waiting on you" and its chat should offer the approval.
- **Ledger:** run `/migrate` in a workstream. The Migration tab should appear.
