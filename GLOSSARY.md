# Daemon: harness mode (Droid)

Daemon is a fork of Zeron. Its harness mode is the home of Droid, Factory's
coding agent, and of the ways Droid works beyond a single chat. These terms
keep Droid's similar-sounding features apart.

## Language

### The app and Droid's service

**Daemon**:
This app: Zeron plus harness mode.
_Avoid_: the daemon (unqualified)

**Harness mode**:
Daemon's mode for Droid: the Factory desktop app's features, in Zeron's design language.
_Avoid_: Droid mode, wrapper

**Zeron mode**:
Daemon's mode for every other agent, as upstream Zeron ships it.

**Droid's daemon**:
Droid's own background service on a machine; the one that runs automations on schedule.
_Avoid_: daemon (unqualified), Daemon

### Sessions

**Session**:
One conversation with Droid on Droid's daemon, under its own id. Every Droid chat in Daemon is bound to one; a lead, an agent, a subagent, an orchestrator and a worker are all sessions, and all open on the same chat page.
_Avoid_: thread, run (a run is one turn of a session)

**Child**:
A session that another session started: a workstream's agent, a subagent, a mission's worker. In Daemon it is a child chat of its parent's chat (`parent_chat_id`, `child_kind`), made when first opened, and kept out of the main sidebar.
_Avoid_: sub-session, nested chat

**Subagent**:
A short-lived session a session starts with Droid's Task tool to do one job and report back (Explorer, Worker…). It belongs to that session, not to a workstream or a mission.
_Avoid_: agent (that is a workstream's), worker (that is a mission's)

### Missions

**Mission**:
One orchestrator session that plans a piece of work as features and milestones and runs workers (and validators) through the plan; it has a state and progress.
_Avoid_: Mission 1.0, classic mission, missions v1

**Orchestrator**:
The session that runs a mission.
_Avoid_: lead (that is a workstream's)

**Worker**:
A session a mission's orchestrator starts for one feature; a validator is a worker that checks finished features.
_Avoid_: agent (that is a workstream's)

### Workstreams

**Workstream**:
A lead and the agents it spawns, each a long-lived session owning one area of the work, with no plan, state or progress of its own. Factory's name for what Droid's code and flags call Missions 2.0.
_Avoid_: Mission 2.0, missions v2, mission (alone)

**Lead**:
The session that runs a workstream: it spawns the agents and is the only one they can message. Droid's own prompts call it the workstream's orchestrator; here that word is kept for missions.
_Avoid_: orchestrator (that is a mission's)

**Agent**:
A session a lead spawns to own one area of a workstream; it talks only to its lead.
_Avoid_: worker, droid, subagent, area agent

**Listener**:
A permanent agent of a workstream that watches an outside source (Sentry, GitHub, Linear, Slack…) and hands what it finds to the lead.
_Avoid_: watcher, workstream (an older name for these)

**Shared folder**:
A place for documents that all of a workstream's sessions read and write, such as plans and notes.
_Avoid_: shared context, context space, the workstream's files (those are its checkout)

**Ledger**:
A way of running a workstream in which the lead agrees an outcome with the user, then proves it with evidence.
_Avoid_: mission, migration

**Spec review**:
Reading a spec Droid wrote in the Plan tab, commenting on it, and then approving it or asking for more work.
_Avoid_: plan review, spec approval

### Software Factory

**Software Factory**:
Factory's server-side system that turns incoming signals into tracked work, which Droid's daemon then carries out.
_Avoid_: factory (unqualified), workstreams

**Software Factory workstream**:
Software Factory's unit of tracked work: a goal with its signals, changes, activities and owning team, kept in Factory's store. Always written in full.
_Avoid_: workstream (unqualified; that is the lead and its agents)

**Signal**:
Something from outside (an issue, a message, an alert) that Software Factory takes in and triages into work.

### Around them

**Automation**:
A prompt Droid's daemon runs on a cron schedule, each run in a session of its own.
_Avoid_: cron, scheduled task, heartbeat

**Connector**:
A sign-in to an outside service (GitHub, Slack, Linear…) that Factory's gateway holds for Droid's tools.
_Avoid_: integration, app

## Relationships

- A **mission** and a **workstream** are separate: neither contains the other.
- A **workstream** can create a **Software Factory workstream** for its goal, which then names that workstream's lead.
- **Listeners** and **Software Factory** are alternatives: while listeners are on, they replace Software Factory's entry points, and a workstream can't create a **Software Factory workstream**.
- A **listener** and **Ledger** each need the workstream's **shared folder**; **Software Factory** needs neither.
- **Software Factory** uses **automations** (scheduled triage) and takes its **signals** from outside services, the **connectors**' domain.
- A **workstream** needs neither **Software Factory** nor **connectors** to run; its **listeners** watch the same outside services the **connectors** sign in to.
