# Brief: Factory's features, at home in Daemon

Agreed with the user in the grilling of 2026-11-04 / 05. Supersedes the proposals in `direction.md` where they differ. Every row below is either Factory's code (cited) or the user's decision.

## Who decides what

| Question | Decided by |
|---|---|
| Behaviour, states, guards, confirmations, wording | Factory (`AGENTS.md`) |
| Look: colour, glass, type, radius, motion | Zeron. Zeron's tokens and components by default; a surface departs from them only where Zeron's look would hurt its usability, and the departure is noted here. |
| Shape of each surface | Zeron's own pattern where Zeron has one that fits (the chat page, the titlebar, lanes, split chats). Where Zeron has none, or the user chose Factory's (Mission Control, Automations, Customize), Factory's structure, one to one. |

The user's guard rail: don't copy Factory by reflex, and don't reinvent what Factory got right either. Mission Control "should 1:1 mirror Factory but with Zeron's design language; molding it into something else will be a disaster" (user). Before asking or proposing, read the current code: much already works.

## 1. One session view for every Droid session

**Decision (user):** every Droid session (plain chat, workstream lead, mission orchestrator, workstream agent, subagent, mission worker) opens on **Zeron's own chat page**, routed in the center like any Zeron session. The fault was never the chat page. The fault was making children a *mode* inside the lead's chat (the agent banner, the worker column override, `MessageWorker` through the lead's run).

- **Identity in Zeron's titlebar:** a breadcrumb to the parent ("Lead title › Question Asker"), a status chip (Idle / Working / Waiting on you, by `rLo`), and a `···` menu. The menu items are Factory's session header menu (shot `30`) minus account items: Pin, Rename, Archive, Open Machine Terminal | Copy Working Directory, Copy Session ID, Copy as Markdown. An agent adds Stop ("Stop agent?" confirm, I:2957/3082).
- **Its own connection:** opening a child attaches to its session on Droid's daemon. The composer calls `daemon.add_user_message` with *its* id, and its question and permission requests (tagged with its session id) render in *its* composer. `MissionCommand::MessageWorker` and the column overrides are retired. The composer placeholder follows Factory: "Message this agent…" / "Message the orchestrator…" (I:3461-3462).
- **Ask-you cards stay where they are:** Zeron's question panel already replaces the composer (`composer.rs` `render_wizard`), with numbered options, free text and Submit, and Droid's permission requests already come through it as questions (`harness/src/droid/permission.rs`). Each session now gets its own.
- **Its prompt is its first message**, as Factory shows it (shots `09`, `27`).
- A mission worker's composer locks with Factory's words: "Mission is running. Pause to send messages." / "Worker has completed. Return to the orchestrator to continue." (I:1836-1925).
- Recorded as an ADR (`docs/adr/0004-…`).

## 2. Moving between sessions: focus, breadcrumb, split

**Decision (user):** Zeron v3's way, not Factory's center tabs.
- A click on a child (a roster row, a subagent row, a worker row, an "Agent ↗" chip) **focuses** it in the center. The breadcrumb goes back.
- **Split (parent + one child):** "Open beside" (Ctrl-click, or the row's menu) shows the child next to the session you're on, both live with their own composers, the unfocused one dimmed. Behaviour follows zgx's `ui/screens/shell/split.luau`: a click focuses, × closes, the split is kept across launches. A new GPUI primitive, built after the session view. Free-form any-two-chats splits come later.
- Factory opens workstream agents as center tabs (`U5`) instead: deviation row, user's decision.

## 3. Workstreams

- **Sidebar section** (rank 38, user): a collapsible "Workstreams" section with a **+** (New Workstream). It holds **lead rows only, never agents**, so it can't flood: about 5, then "Show N more". A row's corner shows its most pressing agent state with Zeron's state glyph (question, approval, working ring). Zeron's session hover card on the row adds the roster summary. Lead chats leave the plain Sessions list.
- **The Workstreams page is retired** (user). Factory has none either: `uf.AllWorkstreams` renders nothing (R:639234).
- **New Workstream** (rank 39): Factory's form (shot `13`, I:1740-1790): name (120 counter), working directory, worktree or branch, with Factory's live note ("The orchestrator starts in …"). No machine choice (rank 47). Setup steps take the composer's place ("Setting up your workstream…"). Reached from the section's +.
- **Agents roster** (user): the right pane's own **Agents** tab, beside **PRs** and **Automations** (rank 44) tabs; the "Workstream" tab and its sub-tabs go. Groups Waiting on you / Working / Idle / Archived (`hYd`, `rLo`, `yYd`). A row shows its live activity or attention line (`gYd`), unread dot and age. "Search agents…" shows once the list is long. The Lead row goes (the breadcrumb leads back). **Workstream settings** move to the lead's `···` menu.
- **The lead's chat:** an agent's report to the lead is **Factory's folded row** (user, 2026-11-04, switched from the attributed block after comparing them): "Received message from" with the agent's mark and name, closed until you click it open, then the message (`nHa`, R:390320). The orchestrator's word in an agent's or worker's chat stays an open block, "From workstream orchestrator" / "From orchestrator", whose label opens the sender (`iHa`). Neither reads as a user bubble.
- The **attention card** above the composer stays as it is (user).

## 4. Missions: Mission Control, Factory one to one

**Decision (user):** mirror Factory's structure exactly, in Zeron's look.
- **The mission sidebar** swap stays (it exists: `shell/mission_view.rs`): "‹ Back to App", Orchestrator, workers under milestone headings, unread dots.
- **The mission header moves out of the Mission tab** to span the content above the center, as Factory's does (shot `07`): "MISSION <path>", the title, TIME · PROGRESS · USAGE, the state bar with play/pause.
- The right pane's **Mission** tab keeps Model / Features by milestone / Progress Log.
- A worker opens as a full session (§1) with its locked composer, not as today's column override with a footer card. The feature detail page ("‹ Back to chat") stays.
- The **Mission Control page** (`mission_control/page.rs`) is checked against shot `06` and restyled where it differs (segmented progress ticks, filters, New Mission).

## 5. Right pane: per-kind tool tabs

**Decision (user):** the overloaded "Mission" slot is retired. Each kind adds its own tabs through Zeron's + picker: a workstream gets Agents, PRs, Automations; a mission gets Mission; a spec session gets Plan; a Droid chat with subagents gets Subagents (as today: groups, kind · state, time). A subagent row now opens the subagent as a session (§1) instead of a read-only tab.

## 6. Specs: the Plan tab (rank 40)

A spec card in the transcript (title, status "Not reviewed" / "Changes requested", "Open in"), and a right-pane Plan tab (shot `22`): the rendered spec, line comments, editing the spec first (`proceed_edit` + `editedSpecContent`), Autonomy, **Keep iterating**, **Approve Spec** split button, building in a new session (`spec_handoff_session_created`). Behaviour from Factory's code at build time.

## 7. Automations (rank 41, 44)

**Decision (user):** all of Factory's area minus account pieces, structure one to one, Zeron's look.
- **List:** heading, + New automation, search; table Title · Trigger type · Runs on; status dot; `···`. Schedules in plain words. Dropped: Private/Shared tabs, the GitHub banner.
- **Detail:** breadcrumb, Edit, `···`; state chip; **Overview** (Triggers: Schedule, Runs on; Configuration: Model, Last run, Success rate (7d), Prompt; the **Events** table with paging, each run opening as a session) and **Dashboard** (the generated view, recent runs). Live running state (row 25).
- **New / Edit:** Factory's 5-step wizard (shots `15`-`19`), ending in "Create with session". Dropped: service account, session privacy, Share.
- **Create with Droid** (`oMu`): name plus "What should it do?" → "Continue in chat"; Droid sets it up in a session.
- **Templates** (user): only the ones that work as they are, meaning scheduled and needing no connector. The rest go to `references/backlog.md`.
- **Decisions (user, 2026-11-05, on the mockup "Daemon Automations"):**
  - The list's **trigger-type filter** stays. Factory's (`Fec`, R:547240) is a fixed list of the trigger types the app supports (All, Scheduled, GitHub, Slack; Webhook and Automation behind flags), not built from the automations present. Daemon offers the ones it supports: today All and Scheduled; more as connectors and local triggers arrive.
  - **Templates:** the one connector-free scheduled use case, **Code Health**, plus "Start from scratch". The other use cases wait for connectors (backlog).
  - **Wizard step 3, "Where it runs"**, stays as a read-only step ("This machine"), keeping Factory's five steps.
  - **The run's visual** (`VISUAL.html`) draws inline, Factory's way: a small web view primitive in the Dashboard tab, not Zeron's browser pane. Windows only (user, 2026-11-05).
  - **Setup instructions**: Factory's text, minus its two Factory-web links (the session link for PR bodies, the automation's web link); the brand guide every visual follows is Zeron's look instead of Factory's.
  - **Create with Droid**: Factory's words verbatim, the webhook sentence and the three examples included.
  - **Welcome dialog**: built as Factory's, its trigger card listing what Daemon supports (Scheduled); updated when connectors land (backlog).
- **Per-workstream Automations** tab (rank 44) after these.

## 8. Customize and MCP (ranks 43, 45)

**Decision (user):** as Factory.
- A **Customize** nav entry and page with **Skills** and **Plugins** (marketplaces inside Plugins). Connectors is left out (rank 49).
- **MCP servers**: Factory's modal ("MCP Servers", add or manage; `chat.mcpSettingsModal`) from the composer's + menu and the context popover. A sign-in prompt shows in the session when a server needs auth (`mcp_auth_required`). List, status and toggles.
- Rank 46 (custom models): **not now** (user).

## 9. Inbox

**Decision (user): build it.** Factory's Inbox (`/inbox`): a queue and a reader. Items: asked you, needs permission, wants a spec approved, finished, hit an error; filters Needs your action / Unread / All; answer in place. Built locally from every session's pending requests. PR items wait until PR watching exists. All Sessions and PR auto-fix: **no** (user).

## 10. Not in this brief yet

Listeners, the shared folder (with the Files tab) and Ledger (with `/migrate` and the Progress tab) are Factory workstream features this brief never covered, so no phase below builds them. Ranks 48, 56 and 57; the full list is `references/workstream-parity.md`.

## Navigation, after all of this

Harness nav rows: All projects, Mission Control, Automations, Customize, Inbox. Then the Workstreams section, then Sessions. The titlebar names the open session or page; it stops showing the last chat's title on pages.

## Order (user)

1. Session view (ADR, driver per session, titlebar identity, the old modes retired)
2. Workstreams (Agents tab, sidebar section, New Workstream, the lead's chat)
3. Split
4. Mission Control
5. Automations
6. Plan tab
7. Customize and MCP
8. Inbox

## Progress (updated 2026-11-04)

The order changed twice (user): Mission Control before Split, by ease; then (2026-11-05) Automations before Split, which waits on its scope decision.

| Phase | State | Where |
|---|---|---|
| 1 Session view | **Done**: children as their own chats (ADR 0004), titlebar breadcrumb and state, old child paths retired; swept against Factory's code. | deviations 50, 51, 56; checklist §1 |
| 2 Workstreams | **Done**: Agents and PRs tabs, roster rules (step line, search, folding, keys, PR badge), sidebar Workstreams section, New Workstream form; swept. | deviations 52-55; checklist §2 |
| 4 Mission Control | **Done**: the list page, the mission header across chat and right pane, the sidebar (rows, phases, unread, filter, subagents, keys), the pinned message, the Mission tab; swept against the desktop app. | deviations 57-60; checklist §4 |
| 3 Split | **Mockup done, waiting on your decision**: Factory's Tile Session (up to four tiles of any sessions) or the brief's parent + one child, or defer. Not built. | mockup "Daemon Split View" |
| 5 Automations | **Built** (the inline visual on Windows; its Fullscreen still to come): list (filter, dots, menu, empty state), detail (Overview, Events, Dashboard, Edit), templates (Code Health, custom), the five-step wizard and its setup session, Create with Droid, Review & Improve, welcome cards, the workstream Automations tab. Behaviour in `references/ui-map/automations-factory.md`. | deviations 25 (closed), 61-68 |
| 6 Plan tab | Not started. | |
| 7 Customize and MCP | Not started. | |
| 8 Inbox | Not started. | |

Every phase still needs your live run of its checklist section (`checklist.md`); nothing has been clicked through on Windows yet.

## How we work

- Before each surface: a clickable **HTML mockup** in Zeron Dark's real tokens, published privately; agree it, then build in GPUI.
- Every behaviour traces to Factory code or to a decision here. Each difference from Factory gets its row in `references/factory-deviations.md` in the same change. Known so far: split instead of center tabs (and Factory's Tile Session, which reading its code showed is wider than "parent + one child"; decision pending); no Lead row in the roster; templates limited to the scheduled, connector-free ones; no machine choice.
- **Commits (user):** commit after every milestone, phase or major change, and push the branch so it can be tried on the laptop. Don't block on in-app testing for now. Unit tests for the deciding logic as we go.
- `GLOSSARY.md` stays exact; each structural decision gets an ADR.

## Done

Every surface above matches this brief and its agreed mockup; each behaviour traces to Factory or to a decision here; the old code paths are gone; the user has tried it in the app.
