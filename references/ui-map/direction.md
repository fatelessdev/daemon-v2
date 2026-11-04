# Direction: Factory's features, at home in Daemon

**The goal (user, 2026-11-05).** Daemon is not meant to look like Factory. Zeron's own features already beat Factory's. The features Factory introduced look scuffed in Daemon: Workstreams, Mission Control, Automations, agents and subagents, specs. They were built by reusing Zeron's chat primitives wherever possible, and that was the mistake. The aim is to design those features freely, in Zeron's design language, so they feel like they belong there.

**What decides what:**

| Question | Decided by |
|---|---|
| Behaviour, states, guards, wording | Factory (`factory.md`, the bundle) |
| Colour, type, glass, radius, motion | Zeron (`daemon.md`) |
| The shape of each surface | The feature itself. Designed for it, not borrowed from the chat. Factory's layout is a reference, not a template. |

## Principles

1. **Any Droid session opens in the same session view.** That covers a lead, a workstream agent, a subagent and a mission worker. Each gets its own header (who it is, its status, a breadcrumb to its parent), its own composer that talks to *it*, and its own question and permission cards. This is Factory's structure, and it removes the class of bug where every child viewer is missing something.
2. **Status sits where you look.** A session's state goes in its header (Idle, Working, Waiting on you), not in a banner stacked on top of the composer.
3. **Pages use the room they have.** Overview pages are surfaces with hierarchy (heading, filters, rich rows, detail), not a narrow centred table in a wide window.
4. **Plain words over raw data.** Write "Every 2 minutes", not `*/2 * * * *`. Hide a column that has one value (one machine). Say what a row needs from you, not "Waiting on the lead" fourteen times.
5. **Every Factory feature gets a home of its own** (a page, a view, a tab), reached the way Factory reaches it. None is a mode bolted onto the lead's chat.

## What's scuffed now (`daemon-app/` screenshots)

| Shot | Problem |
|---|---|
| `01` agent view | The titlebar still names the lead ("Start new chat"); nothing says you're looking at Question Asker. The agent's assignment is dumped as a giant user bubble ("Workstream: … Your role: … Your task: …"). Status and actions sit in a banner stacked on the composer ("Question Asker is idle… Rename · Archive · Back to the lead"). Until yesterday it had no composer at all, and messages still go through the lead's run. |
| `02` lead chat | The agent's report to the lead shows as a user-style bubble ("I asked the user what their go-to beverage is…"), so it reads as if you wrote it. The "Agent · Generate a fun question ↗" chip and the compact "Question … → Coffee" row work well. |
| `01`, `02` right pane | The tab label is cut off ("Workstre…"). The roster is sparse: "1 agent", a "Lead" row, "Idle · 1", one row, then "Workstream settings" floating below. Most of the pane is empty, and nothing shows what the agents are doing. |
| `03` Workstreams page | A table of identical rows: all 14 read "Waiting on the lead", so the "Waiting 14" filter tells you nothing. An uppercase "FATELESS" device column repeats one machine. "not opened here" is noise. Nothing on it is actionable. |
| `04` Automations page | One cramped row: the title cut to "Upstream Co…" despite all the space, a raw cron string, device, "18 runs", Resume and a bin. No detail page, no runs, no way to create one. |
| `05` Missions page | Fine but bare: no progress or state shown, unlike Mission Control's table. |
| `06` Subagents panel | Good bones (groups, kind · state, time). It opens subagents read-only in the right pane instead of as sessions. |
| `07` attention card | It works. It's a separate glass card stacked above the composer, so it competes with it. |
| All pages | The titlebar keeps showing the last chat's title ("Start new chat") on the Workstreams, Automations and Missions pages. |

## Direction per feature (proposals, to agree before building)

**Session view (the base for everything below).**
- Header: the session's name and kind ("Question Asker · agent"), a breadcrumb to its parent ("Start new chat › Question Asker"), a status chip, and a `···` menu (Stop, Rename, Archive, Copy ID).
- The assignment or prompt is a collapsible "Assignment" card at the top, not a user bubble.
- The composer talks straight to the session ("Message Question Asker…").
- Ask-you cards take the composer's place, as in Factory: numbered options, "Or type your own answer…", Cancel / Submit.
- Used by workstream agents, subagents and mission workers alike.

**Workstreams.**
- A lead's chat attributes each agent's messages to that agent (name and status dot), not as user bubbles. The attention line folds into the composer area instead of floating above it.
- The right pane's **Agents** tab becomes a living roster:
  - groups Waiting on you / Working / Idle / Archived;
  - each row with the agent's current activity and an unread dot;
  - a click opens the agent's session in the center.
- Workstream settings move to the lead's header (gear or `···`), as in Factory.
- Sidebar: a **Workstreams** section, as in Factory, with **New Workstream** opening Factory's form (name, machine, folder).

**Mission Control and missions.**
- The list page shows each mission's state and a progress bar (`4/11`) as Factory does, with Running / Paused / Completed filters.
- A mission view built for missions:
  - a header with time, progress and usage, and a state bar with play / pause;
  - the sidebar grouping sessions by milestone;
  - a right panel with the models, the features by milestone, and the progress log.
- Factory's structure here is strong (`factory-app/07`-`11`). Restyle it in Zeron's language rather than reinvent it.

**Automations.**
- A list showing each automation's name in full, a plain-words schedule, its state, last and next run, and its success rate.
- A detail page with three parts:
  - Overview: triggers and configuration;
  - Runs: each opens as a session;
  - Dashboard: the generated view.
- Creation: Factory's guided steps (Name → Schedule → Where it runs → Instructions → Additional settings) or "Create with Droid".

**Subagents and specs.**
- A subagent opens as a session, per the session view above.
- A spec shows as a card in the transcript with its status, and opens in a Plan tab with Approve Spec, Keep iterating and the autonomy choice.

## Order (recommended)
1. **The session view.** Workstream agents, subagents and mission workers all hang on it, and it fixes a class of bugs.
2. **Automations.** The most visibly scuffed screen, and self-contained.
3. **Workstreams**: the roster, the sidebar section, New Workstream, the lead's chat.
4. **Missions**: the list and the mission view.
5. **Specs**: the Plan tab (rank 40).

Before building each one: a mockup to agree on, then GPUI.
