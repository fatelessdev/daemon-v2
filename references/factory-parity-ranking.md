# Factory parity gaps, ranked by ease (2026-11-03)

Every known gap between harness mode and the Factory desktop app, easiest first. It builds on `factory-parity-audit.md`, whose item numbers appear in brackets.

**Ease is measured by complexity, not time:** how many modules the change crosses, whether it needs a new primitive, how much upstream Zeron or Droid code it touches, and how hard it is to verify. XS is one module with nothing new. S uses an existing primitive. M needs one new event, part or card. L is a new screen or a change to the architecture. XL is blocked on a back end we don't have. "Zeron has it" means a Zeron primitive already covers most of the gap; "new" means harness mode builds the piece itself (ADR 0003).

---

## Before the list: three seams that change the sizes

These are the deep modules I'd put in place (codebase-design vocabulary). They are why some L items below unlock many S items.

1. **A daemon-native Droid session module** (`crates/harness/src/droid/`, new files).
   - Its interface: open or attach a session, send commands, and receive one typed stream of Factory's session events: messages by id, tool calls and phases, pending requests by session, working state, settings, lifecycle.
   - Hidden behind it: the wire, routing, reload after `session_inactivity`, the daemon version check and restarts.
   - It replaces today's exec driver plus translation layer [21].
   - Items 4, 5, 6, 7, 8, 9 and 18 then become one match arm each, instead of patches threaded through `session.rs`.
2. **Where Factory's session state lives in Daemon.**
   - Factory's renderer keeps a per-session store: messages by id, tool phases, pending permissions and questions by session, hooks, retry status, background processes. Its UI reads from that store.
   - Zeron's equivalent is the engine's doc, fed by `AgentEvent` in `crates/proto`, which is upstream code. Every new kind of thing (live tool output, hooks, retry status, render cutoff) is either another `AgentEvent` variant and doc part, or a harness-mode state of its own, kept beside the doc.
   - Variants in Zeron's proto are the merge-conflict risk. A harness-owned channel is the cleaner seam, but it doesn't sync across devices the way the doc does.
   - **Decided (user, 2026-11-04): option B, the daemon is the store.** As Factory's renderer does (`renderer-index.js:98600-98800`), a harness-owned in-memory store per Droid session is filled only from the daemon (`load_session` on open, then live notifications) and read by a harness transcript view (seam 3). Droid chats stop writing their transcript into Zeron's doc; the doc keeps only what the shell needs (sidebar row, title). No new `AgentEvent` variants or doc parts. Accepted cost: Droid transcripts don't sync across devices through Zeron's doc. Rejected option A was one `AgentEvent::Droid` variant plus a `droid` doc container, like Mission's.
3. **A harness-mode UI tree** (`crates/ui/src/harness/…`, new files): its own sidebar, composer controls, cards and pages, joined to Zeron's shell by small hooks, as `mission_control/` already is. This is where harness mode is free to look unlike Zeron mode.

**One more step 0: a full Factory inventory.** This list comes from the 154 daemon methods, the RE notes and the audit. Nobody has yet walked every screen of Factory's app: onboarding and tips, the Wiki and readiness-report pages, Computers, Remote Control, the Browser and Terminal panels, settings pages. A screen-by-screen parity ledger (REA's `build_reconstruction_obligation_ledger` fits) would make "1:1" checkable rather than remembered. Size M, research only.

---

## Progress

**Tiers XS and S (ranks 1–18) were built on 2026-11-03.** Differences that remain are rows in `factory-deviations.md`.

**Tier M (2026-11-04, under the user's /goal "finish Tier M").** How it's built, so later work doesn't redo it:

- **The store (seam 2, option B).** `crates/harness/src/droid/store.rs` is Factory's per-session renderer store (`renderer-index.js:98600-98800`, the `xo` change kinds) for everything Zeron's doc doesn't model: retry status, compaction cutoff, hooks, live tool output, tool calls still streaming, background processes, queued messages, working state, session settings. It is fed only by Droid's daemon: the shared connection already broadcasts every session notification (`daemon_client.rs` `route`), and a watch reads the current state once with the daemon's own calls. It never goes through `AgentEvent` or the doc.
- **The wire.** `crates/proto/src/droid_session.rs` (new file) carries `DroidSessionState`; the engine serves `WatchDroidSession {chatId}` (`crates/engine/src/droid_session.rs`, a one-line hook in the RPC dispatch).
- **The UI.** `crates/ui/src/harness/` reads it for the selected Droid chat; small hooks put its pieces into Zeron's transcript and composer.
- **Messages** reach the transcript from the store too since rank 36 (seam 1): `WatchDocMessages` serves a Droid chat from `droid/thread.rs`, joined with what its doc still holds (`engine/droid_transcript.rs`).

Progress is ticked in the tables below as each rank lands. For Workstreams as a whole, see `workstream-parity.md`.

That work turned up these gaps, now on the list:

| Rank | Gap | Tier |
|---|---|---|
| 51 | The app's own slash commands in the `/` popup (`/compress`, `/fork`, `/rename`, `/cwd`, `/handoff`, `/context`, `/cost`…; I: `A6u`, `RPu`) | M. **Done** for `/compress` (`/compact`), `/handoff`, `/fork`, `/rename`, `/context`, `/copy`, `/new` (`/clear`), `/model`, `/settings`, `/help` (`harness/commands.rs`); the rest wait (deviation 33). |
| 52 | Mission 1.0 reads from Droid's daemon, not its files | **Done (not yet checked live)**: the missions list is `list_available_sessions` (Missions 1.0 filter; the listing carries state and progress), a mission's state is `load_session`'s `mission`, a session's history is `get_session_messages`; `listing.rs` and the session-file reader are gone. |
| 54 | Mission Control as the desktop app has it (list page, mission header, mission sidebar, Mission tab) | **Done (2026-11-04, brief phase 4)**, swept line by line against `renderer-index.js`; deviations 57-60. |
| 55 | Tile Session: up to four sessions side by side (`R:1050920-1051420`), "Tile Session" / "Remove from Tiles" in the row menu, drag to tile | L, new GPUI primitive. Mockup done; scope waiting on the user (brief phase 3). |
| 53 | ~~Zeron's own archive of a working Droid chat should ask Factory's "Stop and archive" (deviation 26)~~ | S, **done** |

## Tier XS: driver or doc only, no UI

| Rank | Gap | Why it's easy |
|---|---|---|
| 1 | Write the missing `factory-deviations.md` rows [1e] | Paperwork only. **Done** (`93b20b20`). |
| 2 | Stop sending the dead `forwardMissionWorkerNotifications` [21] | Delete two lines. **Done** (`93b20b20`). |
| 3 | Remove the Automations and Workstreams disk fallbacks [19] | Deletion; you've now said no fallbacks. **Done** (`93b20b20`). |
| 4 | Never auto-approve a spec in Full access [2, the stopgap until the review screen exists] | One branch in `permission.rs`. **Done** (`93b20b20`). |
| 5 | Start the daemon with `--droid-path <our exe>` and a log file [17] | Two args and a file handle in `daemon.rs`. **Done** (`93b20b20`). |
| 6 | Close the question card on `ask_user_resolved` [4] | `InputResolved` already exists; mirror `permission_resolved`. **Done** (`93b20b20`). |
| 7 | Run now button → the engine call that builds Factory's run [audit §2] | The backend is done; the UI just calls it. **Done** (`93b20b20`). |

## Tier S: an existing Zeron primitive covers it

| Rank | Gap | Notes |
|---|---|---|
| 8 | Droid's slash commands in the `/` popup [13] | Zeron has `AgentEvent::AvailableCommands`; feed it from `daemon.list_commands`. **Done** (`93b20b20`). |
| 9 | The daemon version check, then restart a stale daemon [15] | Compare the daemon's reported version or protocol with the installed exe. **Done** (`93b20b20`). |
| 10 | Factory's three "can't start" reasons [16] | Port-to-pid lookup on Windows, plus Factory's wording. **Done** (`93b20b20`). |
| 11 | Renaming or archiving a Droid chat goes to the daemon [20] | Hooks in the engine's rename and archive paths for harness chats. **Done** (`93b20b20`). |
| 12 | Readiness through `inspect_mission_readiness` / `acknowledge_…` [19] | Replace the file reads in `readiness.rs`. **Done** (`93b20b20`). |
| 13 | Reload a session the daemon unloaded [18] | Handle the four lifecycle notifications and reload on the next message. S on today's driver, XS inside seam 1. **Done** (`93b20b20`). |
| 14 | Permission prompts with Droid's full option list [1] | Zeron's question card takes `options`; map Droid's labels to them. "Edit the command first" is rank 27. **Done** (`93b20b20`). |
| 15 | Archive an agent [audit §2] | `daemon.archive_session`, plus a roster action. **Done** (`93b20b20`). |
| 16 | Roster attention line, unread dot, optimistic "New agent" rows [audit §2] | Logic copied from Factory's `gYd` / `aLo`; rows already render. **Done** (`93b20b20`). |
| 17 | Fork a Droid chat via `daemon.fork_session` | Zeron's session card already has "Fork chat"; point it at the daemon for harness chats. **Done** (`93b20b20`). |
| 18 | The model Droid is actually running, shown on the chat [audit §3] | The driver already passes it; it needs a badge. **Done** (`93b20b20`). |

## Tier M: one new event, part or card

| Rank | Gap | Notes |
|---|---|---|
| 19 | Retry status instead of an error line [7] | A passing status, cleared by the next event. **Done** (the session store; `harness/status_line.rs`). |
| 20 | Early tool cards while the call streams [5] | **Done**: drawn from the session store over the doc (`harness/live.rs`), so a retraction or the saved message takes them away cleanly. |
| 21 | Spec-mode model, per session and as a default [12] | **Done**: Settings → Droid ("Session defaults", through `daemon.get_default_settings` / `update_session_defaults`) has the default spec mode model and reasoning; a chat's own rides `droidSpecModel` / `droidSpecReasoning` to `specModeModelId`. |
| 22 | All four Autonomy levels, and Spec as its own toggle [11] | **Done**: a Droid chat's access chip is Factory's autonomy control ("Medium Autonomy", the "Autonomy level" menu, Ctrl+L), Spec Mode a toggle under it (`pickers/autonomy.rs`). Deviation 32 (Shift+Tab). |
| 23 | Compaction: render cutoff plus a manual compact [8] | **Done**: cutoff and the "Compressing session history…" line (`harness/cutoff.rs`), the manual compact as `/compress` (rank 51). |
| 24 | Live tool output: Execute output and subagent steps [6] | **Done**: the store keeps each running tool's output (`fullOutput`) and steps, and Zeron's tool card shows them as its detail while it runs (`harness/live.rs`). |
| 25 | Hook entries in the transcript [9] | **Done**: the TUI's "Hooks" rows (the desktop app draws none) after the call they ran around, from the store (`harness/live.rs`). Deviation 31. |
| 26 | Background processes list with Kill | **Done**: the TUI's panel (the desktop app keeps the list but draws none): "(N) processes running" at the status strip's right, a list with PID, age, latest output and Kill (`harness/background_tasks.rs`). |
| 27 | ~~"Edit the command first" (`proceed_edit`)~~ | **Re-scoped**: `proceed_edit` edits the *spec* before approving it (`editedSpecContent`, which Factory requires with it; renderer :80255-80266); Droid has no command edit. Sending it without the spec was an answer Droid can't take, so it is no longer offered; editing the spec is part of rank 40 (the spec review screen). |
| 28 | Lead-chat cards: "N waiting · View Agent", "N agents working", folded agent lines | **Done**: Factory's attention card and agents-working line above the lead's composer (`harness/lead_cards.rs`, `shell/workstream_banners.rs`); the lead's agent tool calls fold as Factory's groups (`harness/agent_group.rs`). Deviations 35, 36. |
| 29 | Workstream Defaults in settings | **Done where local**: the mission orchestrator model and reasoning are on Settings → Droid. Factory's Workstream Defaults page itself is stored on Factory's backend. Its remote delegation, environments and machines went with rank 47 (dropped); the orchestrator compaction budget is still open (`workstream-parity.md` item 17). |
| 30 | A queued-message list you can edit or cancel | **Done**: Zeron's queue carries Droid's two placements; a Droid chat sends as Factory does, Enter steering into the turn and Ctrl/Cmd+Enter waiting for its end (`harness/queue.rs`). Deviation 30. |
| 31 | Session crons | **Done** as Factory has it: the "Scheduled loops" pill and list above the composer, with Pause, Resume and Stop (`harness/loops.rs`, `shell/droid_loops.rs`); loops are read from `list_crons` and follow `daemon.cron.state_changed`. Factory has no form: loops come from `/loop` and Droid's cron tool. Deviation 37. |
| 32 | Workstream rename and archive | **Done**: Factory's "Workstream settings" dialog from the Workstream tab, Name and Models (`harness/workstream_settings.rs`, `shell/workstream_settings.rs`); archive is the lead's archive, as in Factory. Deviations 38, 39. |
| 33 | Workstream PRs panel | **Done**: the Workstream tab's PRs tab, every pull request in the lead's and agents' session artifacts, in Factory's groups; a row opens in Zeron's PR view (`harness/workstream_prs.rs`, `shell/workstream_prs.rs`). Deviation 40. |
| 34 | Folder trust prompt | **Done**: Daemon didn't ask, and the daemon doesn't enforce it; a new Droid chat on this computer now asks Factory's "Trust this folder?" before its first send (`harness/folder_trust.rs`). |
| 35 | Droid session search | **Done**: "Droid sessions" in the command palette, from `daemon.search_sessions` (`shell/droid_search.rs`). Deviation 41. |

## Tier L: a new screen, or a change to the architecture

| Rank | Gap | Notes |
|---|---|---|
| 36 | **Seam 1: the daemon-native session driver** [21] | **Done (2026-11-04).** Every run and the model list are on the daemon, and the driver calls `daemon.*` itself (`droid exec` is gone; the replay tests host their recordings on a fake daemon, `tests/droid_fake_daemon`). A Droid chat's transcript is its session (`droid/thread.rs`, `engine/droid_transcript.rs`), and Droid holds its queue (`harness/droid_queue.rs`). Rest: deviations 30, 45-49. |
| 37 | Agents as their own sessions and views; their questions answered there [3, row 6] | **Done (2026-11-04)**: an agent's view reads its own session from the daemon (`droid-session:{id}`), and its questions are answered there. |
| 38 | Sidebar: a Workstreams section with agents folded under each, badges, auto-open | **Done (2026-11-05, brief phase 2)**: the Workstreams section above Sessions, one row per lead with its corner (question, approval, spinner, age); agents stay in the lead's Agents tab, not folded under it (deviation 53). |
| 39 | A "New" entry and the New Workstream form | **Done (2026-11-05, brief phase 2)**: the section's + opens it; name, folder, "Run in a worktree" (`droid/<slug>`), the launch steps (deviation 54). No Machine choice (rank 47). Branch choice still open (deviation 76). |
| 40 | The spec review screen [2] | Markdown spec, line comments, Approve Spec or Keep iterating, editing the spec first (`proceed_edit` + `editedSpecContent`, from rank 27), the autonomy choice, build in a new session (`spec_handoff_session_created`). |
| 41 | Automations: detail page, create and edit form, run list opening runs as sessions, live running state | **Done (2026-11-05, brief phase 5)**; the inline visual's Fullscreen is still open (deviation 68). |
| 42 | Rewind (`get_rewind_info` / `execute_rewind`) | **Done** as Factory's desktop app does it: `/rewind-conversation`, pick a message, confirm, a new chat on the fork with the message in the composer, the old chat archived; files are not reverted (`shell/droid_rewind.rs`). Deviation 42. |
| 43 | MCP on Droid's side: list, status, toggles, sign-in (`mcp_auth_required`, …) | A settings screen plus a sign-in flow. |
| 44 | Per-workstream Automations panel | **Done (2026-11-05)**: `automations/pane.rs`. Delivery into a session is rank 58. |
| 45 | Skills, plugins and marketplaces screens | List, install, toggle. |
| 46 | Custom models and providers screens | Low value while you run only proxy models. |

## Tier XL: blocked on a back end we don't have

| Rank | Gap | Blocker |
|---|---|---|
| 47 | ~~Computers and multi-machine workstreams~~ | **Dropped** (user, 2026-11-05): Daemon runs on this machine only. |
| 48 | Listeners and their screens | Need the shared folder (rank 56) and delivery into a session (rank 58). They replace Software Factory's entry points while on, so they aren't part of rank 50. |
| 56 | Shared folder and the Files tab | Need a local Context API (deviation 10). Ranks 48 and 57 depend on it. |
| 57 | Ledger, `/migrate` and the Progress ("Migration") tab | Need the shared folder (rank 56) and the `mission_ledger` flag. |
| 58 | Automations delivered into a session | Not blocked: airgap can confirm the target locally. In progress, uncommitted; needs a live run. |
| 49 | Connectors | Factory's gateway. |
| 50 | Software Factory | Needs a local version of Factory's backend first. See `workstreams-listeners-software-factory.md` for how it relates to rank 48. |

---

## Easy isn't the same as first

Pure ease order would do ranks 1–18 first. Time isn't the constraint, since I'm the one building all of it. The constraints are building things in the right order and not doing work twice. So I'd still put **seam 2's design (two options for you) and seam 1 (rank 36)** right after the XS tier. Ranks 19–25 all depend on them, and building those on today's exec-shaped driver means building them twice. The Factory inventory (step 0) can run alongside, since it's reading only.
