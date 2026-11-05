# Factory parity audit (2026-11-03)

Branch `daemon/droid` at `8267de04`. Read-only pass: nothing in Daemon or Droid was changed or built.

Sources read:
- Session A, this account: "Factory Droid daemon/Zeron porting" (`c318487a…jsonl`, 21 turns).
- Session B, other account: "Factory Droid/Zeron porting" (`989bf430…jsonl`, 9 turns).
- `references/droid-port-review.md`, `references/factory-deviations.md`, `GLOSSARY.md`, `docs/design/harness-mode.md`.
- Factory desktop 1.1.0 RE: `factory-re/extracted/pretty/renderer-index.js` (R), `main-initLifecycle-Coh4Gd7d.js` (M), `i18n-en.js` (I).
- Our driver `crates/harness/src/droid/` and Droid source `droid/`.

Labels: **Verified** = I read both sides' code. **Needs a live check** = the code says so, but I haven't run it.

---

## 0. What the two sessions did

**Session A** (backend phase; it hit the session limit just after the release build):
- Wrote the review (`droid-port-review.md`) and the `factory-re` study. You picked Factory desktop over the Droid CLI, the daemon client, the detached daemon (row 1), and PR 1131's main wins.
- Switched Daemon to a `droid daemon` client, removed the exec fallback, and added Factory's 3-restart policy.
- Removed five exec-only Droid patches. Added option A, the airgap `missions_v2_tui` rule (row 10).
- Moved Automations onto the daemon: list, actions, history, and Run now's backend spec. Moved the roster's live status, and subagents as daemon sessions.
- Took 1131's model-cache rule and install routes. Added retraction (by text match), and made the Mission slider drag (compiles, but nobody has looked at it in the app).
- Commits: `cc1bf54b`, `d393c2c6`.

**Session B:**
- Retraction now removes the message by its id (`53b31738`).
- The saved message replaces a damaged stream, and history replay keeps messages apart (`1fa83230`).
- Merged upstream, then built and installed a release, and deleted the old `.bak` builds.
- Listed what's left, including three visible differences from Factory it found but did not fix.

Nothing is pushed. `Cargo.lock` has an uncommitted change that predates both sessions.

---

## 1. Where Daemon differs from Factory and Factory is better

Ranked by how much you'd notice. "New" marks the items this pass found; the rest came from the sessions and I re-checked them.

### 1a. Asking you things

| # | Daemon | Factory | Verdict |
|---|---|---|---|
| 1 | **New. Permission prompts are yes/no.** `yes` is always `proceed_once` (`permission.rs:86`). | Shows Droid's full option list: Allow once, **Allow always**, always for this file, **Edit the command first** (`proceed_edit`), always for this MCP tool or server, report a Droid Shield false positive. It trims to one-time options only when asked to (`yeu`, R:870592; option enum R:77825-77840). | **Factory is better.** You re-approve the same command every time, and you can't edit a command or report a false positive. Verified. |
| 2 | **New. A spec is approved without you seeing it in Full access.** `permission.rs:67` answers `proceed_auto_run_high` on its own. In other modes you get a yes/no "Approve plan" card that shows only the plan's title. | A spec review: read the spec, comment on lines, then **Approve Spec** or **Keep iterating**. You pick the autonomy level to build at, or **build it in a new session** (`proceed_new_session_*`, `spec_handoff_session_created`) (I:144-199, R:77832-77835, 314517). | **Factory is better by a wide margin.** Spec mode exists so you approve before anything changes. PR 1131's "plan as markdown outside the fold", which you approved, was never built. Verified. |
| 3 | **Agents' questions show in the lead's chat** (row 6), and the composer only latches a question that sits in the latest assistant message (`composer.rs:706-724`). | The question belongs to the agent: its roster row says "Has 1 question for you", the lead shows "1 waiting · View Agent", and you answer it in the agent's own view. | **Factory is better.** Still open; it's planned for the UI phase. Verified. |
| 4 | **New. `ask_user_resolved` is ignored.** Only `permission_resolved` closes a card (`session.rs:1029`). | Handled per session (R:100465 plus the pending-request store). | **Factory is better.** If a question is answered elsewhere, times out, or ends with the turn, Daemon's card stays up and answering it goes nowhere. Needs a live check for how often this happens. |

### 1b. What the transcript shows

| # | Daemon | Factory | Verdict |
|---|---|---|---|
| 5 | **Tool cards appear only once the message is saved**: `tool_call` is only recorded (`session.rs:982`). | `TOOL_CALL` draws the card at once, inside a placeholder assistant message if needed (R:100368-100410). | **Factory is better.** You see what's about to run while it streams. Now that retraction works by message id, drawing early is safe. Found by session B. |
| 6 | **New. Live tool progress is ignored** (`tool_progress_update`). | It goes into the tool card as it arrives (R:100362): Execute's terminal output with its exit code, and a subagent's steps (`droid-sdk-core/.../schemas/cli.ts:58-75`). | **Factory is better.** A long command shows nothing until it finishes. Verified. |
| 7 | **Retry notice:** after 3 attempts, a permanent error line is written into the chat (`session.rs:1039-1063`). | A passing status (`setLlmRetryStatus`, R:100468), cleared by the next real event (`FHs`, R:99353). | **Factory is better.** The chat isn't left with "still retrying" lines once the reply arrives. Found by session B. |
| 8 | **Compaction:** `session_compacted` is ignored, and there's no manual compact. | Hides messages before the compaction boundary (`setUiRenderCutoff`, R:100212); `daemon.compact_session` exists. | **Factory is better.** Found by session B. |
| 9 | **New. Hook runs aren't shown** (`hook_execution_started` / `_completed`). | Shown as hook entries in the transcript (R:100418-100450). | **Factory is better.** Verified. |
| 10 | Session B's redraw puts a corrected message at the end of the reply instead of in its place. | `upsertMessage` swaps it in place. | Small. Needs a deviations row. |

### 1c. Settings and modes

| # | Daemon | Factory | Verdict |
|---|---|---|---|
| 11 | **New. Autonomy Medium can't be reached.** Zeron's 3 access modes map to Off, Low and High (`session.rs:286-290`). | Autonomy Off / Low / Medium / High (Ctrl+L), with Spec as its own toggle (I:7510-7517). | **Factory is better.** This is the "Zeron primitive doesn't fit" case `AGENTS.md` names. Verified. |
| 12 | **New. No spec-mode model.** | Each session has a Spec Mode Model and there's a default (`specModeModelId`, I:8187, 8335). | **Factory is better.** It's a missing feature as much as a difference. |
| 13 | **New. Droid's slash commands aren't in the composer.** The Droid driver never sends `AvailableCommands`, though the ACP, opencode and pi drivers do. | `daemon.list_commands`: custom commands and skills such as `/review`, `/readiness-report` and `/wiki`. | **Factory is better.** Verified. |
| 14 | Mission orchestrator: keeps the chat's model (your decision, 2026-10-31, in memory). | Switches to `missionOrchestratorModel`. | Your call, already made. **It has no deviations row.** |

### 1d. The connection to Droid's daemon

| # | Daemon | Factory | Verdict |
|---|---|---|---|
| 15 | **New. A stale daemon keeps serving.** Daemon reuses whatever answers `/health` on 37643 (`daemon.rs:93-94`). After a new Droid build is installed, the old daemon runs old code until someone kills it, as session A had to by hand. | Kills any Factory daemon it finds on its port, then starts its own child (`XH`, M:23273-23300, 23585-23660), so it always runs its bundled Droid. | **Factory is better at this.** Keeping the daemon detached is your decision (row 1). The fix that fits it: compare the daemon's version with the installed exe and restart it when they differ. |
| 16 | **New. Fewer reasons when the daemon won't start.** Daemon has one: "in use by another application". | Three: another app, a zombie socket ("reboot required"), or an old daemon it can't kill (M:23610-23650). | Factory is better. Small. |
| 17 | **New. The daemon starts without `--droid-path` and logs to nowhere** (`daemon.rs:118-126`). | Passes `--droid-path <its exe>`, and logs to `desktop-droid.log`. | **Factory is better.** Without `--droid-path`, the daemon finds the Droid for its child processes through `resolveDroidCommand` (`handler.ts:511`), which could pick a different Droid on PATH. With no log, there's nothing to read when it fails. Needs a live check of which Droid the children run. |
| 18 | **New. Unloaded sessions go unnoticed.** `session_inactivity`, `session_process_exited`, `session_closed` and `session_unsubscribed` are ignored. The daemon unloads a session after 30 idle minutes (`droid-registry.ts:107, 1802`). | Marks the session not loaded and reloads it on your next message ("Session was paused. Reconnecting on next interaction...", I:12039; R:100138-100180). | **Factory is better.** A chat left open more than 30 minutes is likely to fail on the next message. Needs a live check. |
| 19 | **New. Some things still read Droid's files.** The readiness gate reads Droid's settings and state files (`readiness.rs:1-6`). The Automations and Workstreams lists fall back to disk when the daemon is down (`automations.rs:33`, `mod.rs:70`). | The renderer has no file access: readiness is `inspect_mission_readiness` / `acknowledge_mission_readiness_warning`, and when the daemon is down the lists are simply unavailable. | **Factory's way.** `AGENTS.md` rules out file reads, and you already removed the same fallback for chats. |
| 20 | **New. Renaming or archiving a Droid chat stays in Daemon.** The driver calls `rename_session` only for agents and never calls `archive_session`. | A rename or archive goes to the daemon. | Factory is better. Droid's session list (the roster, `droid --resume`) keeps stale titles and unarchived sessions. I haven't checked whether the engine calls these somewhere else. |
| 21 | **New. The driver is still an exec driver under a translation layer.** `daemon_client.rs` renames `droid.*` calls to `daemon.*`. `session.rs:852-861` rewraps agent frames into the removed relay's `mission_worker_notification` shape. It still sends `forwardMissionWorkerNotifications` (`session.rs:393, 436`), which no longer exists in our Droid since `cc1bf54b`. | Speaks the daemon protocol natively (`daemon-sdk` `DaemonSessionController`). | **Factory is better.** You don't see this today, but it's the "patch around a misfit" `AGENTS.md` warns about, and it's why items 4, 6, 8, 9 and 18 were easy to miss. |

### 1e. Paperwork

- **New. A design doc still states the old rule.** `docs/design/harness-mode.md:26-29` says "Zeron's pattern wins; Factory's app fills only gaps", which your 2026-11-03 rule replaced. A later session reading it would build the wrong way.
- **`factory-deviations.md` is missing rows** for items 2, 5, 7, 8, 10, 11, 14, 19 and 21. `AGENTS.md` requires a row in the change that introduced each difference.

---

## 2. What's left to build for parity

Factory's renderer uses **154** `daemon.*` methods. Daemon uses about **20**. Grouped by feature, with Zeron's own equivalent named where one exists:

**Workstreams**
- New Workstream form: machine, folder, worktree or branch, setup steps shown where the composer goes; uses `list_managed_worktrees` and worktree setup profiles.
- Sidebar section.
- Agents open in their own view.
- Lead-chat cards: waiting, working, and folded "Started 2 of 3 agents" lines.
- Archive an agent; rename or archive a workstream.
- Optimistic "New agent" rows and the unread dot.
- Workstream Defaults: orchestrator and agent model and reasoning, compaction budget.
- PRs panel, and per-workstream Automations.
- Listeners and shared context spaces (blocked under airgap; row 10).

**Missions (1.0)**
- Your look-check.
- ~~"Set as mission default".~~ Done 2026-11-05: Factory's desktop has it as Settings rows and the model menu's gear (deviation 75).
- ~~The readiness gate's R/F actions.~~ Done 2026-11-05 (deviation 74).
- Readiness moved onto `inspect_mission_readiness`.

**Automations**
- A create and edit form: schedule, prompt, model and privacy (`create_` / `update_automation_*` / `rename_` / `fork_automation`, `get_automation_visual`, `apply_automation_config`).
- A run-history page, with each run opening as a session you can continue.
- A live "running" state.
- The Run now button switched to the new engine call.

**Session crons**
- `list_` / `create_` / `update_` / `delete_cron`, `hold_` / `resume_session_crons`. Not in Daemon at all.

**Sessions**
- Fork (`fork_session`), rewind (`get_rewind_info` / `execute_rewind`), compact.
- Session search.
- Archive and unarchive synced with Droid.
- A queued-message list you can edit or cancel (`resolve_queued_user_message`).

**Spec mode**
- The spec review, the spec model, and building it in a new session.

**Permissions**
- The full option set, including edit-before-run.

**The transcript**
- Early tool cards, live tool progress, hooks, the retry status, the compaction cutoff.
- A background-processes list with Kill (`background_processes_changed`, `kill_background_process`).

**MCP, skills and plugins on Droid's side**
- Server list and status, turning servers and tools on or off.
- Sign-in for MCP servers that need it (`mcp_auth_required`, `authenticate_mcp_server`, …).
- Skills on or off, and plugins and marketplaces.
- Today an MCP server that needs sign-in just fails without saying so.

**Slash commands**
- `list_commands` into the composer.

**Models**
- Factory's custom-model and provider screens (`upsert_custom_model`, `test_custom_model`, `*_model_provider`).
- Low priority while you run only proxy models.

**Folder trust**
- `check_folder_trust` / `trust_folder`. I haven't checked whether Daemon asks before running in a new folder.

**Software Factory**
- Needs a local version of Factory's backend first. The biggest piece; it goes last.

**Connectors**
- Factory's gateway. Blocked under airgap.

**Leave as Zeron's** (app-level, not Droid features): git diff, commit, push and PRs, terminals, file browsing, and worktrees outside the workstream form. Zeron has its own, and Factory reaches these through the daemon only because it has no other back end.

---

## 3. The UI plan agreed in session A

You set the order: backend first (done), then UI. The rules: Factory's app is the reference, Zeron's design language throughout, and a custom piece wherever a Zeron one doesn't fit, rather than a patch around the misfit.

What session A found that "change Zeron as little as possible" had cost:
1. Picking Mission or Workstream is buried in the access-mode popover.
2. Agents aren't in the sidebar.
3. Agents aren't real sessions: they reuse the Mission worker-doc machinery, so the composer gets redirected instead, which is part of bug 3.
4. The team is crammed into a side tab, and the lead's chat says nothing about it.
5. Lead and agent models are nearly invisible.
6. Automations is a status table with four buttons.
7. Software Factory doesn't exist in Daemon.
8. The plumbing; that's now done.

What native looks like, as agreed:
- **Starting:** a "New" entry for chat, Mission or Workstream. Workstream gets Factory's form with its live "where it runs" description. The slider stays as a quick switch but moves out of the access popover.
- **Sidebar:** a Workstreams section. Each workstream folds open to its agents, with status dots and a "waiting on you" badge, and one with an agent waiting on you opens itself. Automations and Software Factory get their own entries.
- **Agents:** each opens in its own view, with "Back to workstream: X", "Message this agent…", its questions answered there, and Stop, Rename and Archive.
- **Lead chat:** "N waiting · View Agent", "N agents working", agent actions folded into one line each, and model badges on the lead and each agent. Workstream Defaults go in settings. Show the model Droid is actually running (you chose that over 1131's check).
- **Automations:** a detail page with schedule and prompt editors, a list of runs that open as sessions, and a live running state.
- **Software Factory:** its own area, last.

**This pass adds to the UI work.** These cards and controls aren't in that plan yet:
- the permission card with Droid's full option list (item 1);
- the spec review screen (item 2);
- an autonomy control with all four levels (item 11);
- live tool output in tool cards (item 6);
- the retry status (item 7);
- the hook entries (item 9);
- MCP status and sign-in;
- Droid's slash commands in the `/` popup.

---

## 4. Suggested order (for your review)

1. **Correctness first, all backend:**
   - unloaded-session reload (18), `ask_user_resolved` (4), the stale-daemon version check (15), `--droid-path` plus a daemon log (17);
   - remove the disk fallbacks and move readiness onto the daemon (19);
   - make the driver daemon-native and drop the dead relay shape (21).
2. **Paperwork:** the missing deviations rows, and update `harness-mode.md`.
3. **Ask-you surfaces:** permissions with all options (1), the spec review (2), Autonomy with 4 levels (11), agent questions in the agent's view (3).
4. **Transcript:** early tool cards (5), tool progress (6), retry status (7), compaction (8), hooks (9).
5. **The UI plan in section 3,** one screen at a time.
6. **Missing features in section 2:** automations forms, session crons, fork and rewind, slash commands, MCP, spec model.
7. **Software Factory.**

Each of items 1, 2, 11 and 15 changes behaviour, so each gets its Factory-vs-Daemon comparison and your yes before it's built.
