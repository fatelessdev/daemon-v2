# Try it: the redesign, phase by phase

What to run and click on your laptop after each phase (brief `references/ui-map/brief.md`). The cloud session builds and runs the unit and replay tests on Linux; the live Droid tests and the clicks are yours.

## Live Droid tests

In PowerShell 7 with the MSVC environment loaded (as `references/unlazy/gate.mjs` does), from the repo:

```powershell
$env:DROID_EXECUTABLE = "$env:USERPROFILE\bin\droid.exe"; $env:DROID_LIVE_HOME = $env:USERPROFILE; $env:DROID_LIVE_MODEL = 'custom:Gemini-3.8-Flash-2'
cargo test -p zeron-harness --test droid -- --ignored --test-threads 1 workstream
```

They spend tokens. The ones these phases depend on:

| Test | Proves |
|---|---|
| `live_workstream_agents_run_as_their_own_chats` (new) | An agent's own chat resumes the agent's session, its question asks in that chat, and its report reaches the lead tagged with the agent as sender. |
| `live_workstream_agent_questions_reach_the_person` | An agent's question waits in its own session and is answered there. |
| `live_workstream_agents_stream_and_take_steering` | Agents stream and take a message mid-run. |
| `live_missions_v2_lead_relays_between_agents` | Agents and the lead message each other; the roster lists both. |
| `live_workstream_agent_actions` | Rename reaches the agent's session. |

## Phase 1: the session view

1. Open a workstream lead that has agents. The titlebar reads the lead's name with a state chip (Idle / Working / Waiting on you) and a `···`.
2. Click an agent in the right pane. It opens in the center; the titlebar reads `Lead › Agent` with its state. Click the lead's crumb: you're back on the lead.
3. Message the agent from its own composer ("Message this agent…"). It answers in its own transcript; the lead doesn't receive your message.
4. Have an agent ask you a question (the live test's prompt works). It shows in the agent's composer; answer it there. **Check it shows once, not twice.**
5. The agent's `···`: Pin, Rename, Archive, Copy are all there. Archive a working agent: "Session is still running" asks first.
6. A plain Droid chat that ran subagents: open one from the Subagents tab or its chip. It opens in the center with its prompt as the first message, the Subagents tab still showing the parent's list, and you can message it.
7. A mission: click a worker in the mission sidebar. It opens as its own chat; Mission Control stays in the right pane. While the mission runs, the **orchestrator's** composer reads "Mission is running. Pause to send messages."; a running worker can be messaged; a finished one reads "Worker has completed. Return to the orchestrator to continue."
8. Ctrl+T from an agent or a worker opens its workstream's or mission's tab.

## Phase 2: workstreams

1. Sidebar: a **Workstreams** section above Sessions with one row per lead, no agents. A lead no longer appears in Sessions. With more than five, "Show N more" / "Show less".
2. A row's corner: a question waiting on you, an approval, the working spinner, or the age. Clicking a row opens the lead; it stays highlighted while you're on one of its agents.
3. The header's **+** opens **New Workstream**: name (counter to 120; Start disabled until named), Working directory (your projects on this machine), "Run in a worktree" (only for git folders), Factory's note under it. ↵ starts. With a worktree, the branch is `droid/<title-slug>` (check `git branch`).
4. Start: the steps show, then the new lead opens, listed in the section, placeholder "Message the orchestrator…". Its Droid session starts with your first message.
5. The lead's right pane has **Agents** and **PRs** tabs. Agents: search (by name or id), groups Waiting on you / Working / Idle / Archived that fold (Archived folded at first), Idle's "Last activity" window, each row's line ("Has 1 question for you", "Starting", "Working"), unread dot, time since its state changed, and its PR badge (`#12 +1`) which opens the PR.
6. The lead's `···` holds **Workstream settings…** (name, models).
7. In the lead's chat, an agent's report is one folded line, "› Received message from <agent>"; clicking it opens the message under it, clicking again folds it. It never reads as your bubble. In the agent's chat, its assignment reads "From workstream orchestrator".
8. The old Workstreams page and its sidebar entry are gone.

## Phase 4: Mission Control

1. Sidebar's **Mission Control** opens Factory's list: "Mission Control", its description, **New Mission**; All / Running / Paused / Completed, each with its own empty line ("No paused missions"); columns Title · Repository · Computer ("Local" for this machine) · Progress (24 ticks, green when complete, `4/11` or `—`) · Created ("Nov 4, 2026 at 10:24 PM"). A row opens the mission.
2. In a mission, its header (title, state, progress, Pause/Resume) spans the chat and the right pane under the titlebar; the transcript, the right pane and the top fade all start below it.
3. The mission sidebar: Back to Missions, **Sessions** with a filter button beside it. All shows the Orchestrator and each worker under its milestone; **Workers** and **Validators** show only those, dropping empty milestones and the Orchestrator; "No sessions match this filter." when none are left. The filter's menu closes on a click outside.
4. Open a worker: its first message reads **From orchestrator** (not your bubble). Scroll it under the header: it stays pinned at the top as one line; the next prompt you send pushes it out as it reaches the top; clicking it scrolls back to it ("Scroll to pinned message" on hover). In the orchestrator's or any Droid chat, your own latest prompt pins the same way; a message from another agent never does.
5. Sidebar rows read "Worker #3: <feature>" (or "Validator #4: …"), with a spinner while the worker works and its phase at the end ("Starting", "Waiting · 12s", "Running tool", "Needs approval", "Compressing"), else how long ago it last changed ("now", "5m"). A worker that finishes while you're elsewhere gets an unread dot until you open it. The Orchestrator row says "Awaiting your input" (with the dot) when the mission waits on you after running. The orchestrator's subagents list under it ("Explorer #1: …"). Milestones run finished first, then under way, then not started. With the list focused, Up/Down move through the rows (wrapping) and Enter opens one.
6. The header reads "⛬ MISSION" and the folder, the title (or "Mission"), Time as `01:05:09` (hover: Active time, Avg per milestone, Avg per feature), Progress as completed/all features, Usage in tokens. The state word is the desktop app's (e.g. "ORCHESTRATOR TURN", "AWAITING INPUT" in the warning colour); Pause shows only while running or on the orchestrator's turn, Resume while paused, then a disabled "Resuming".
7. The Mission tab's Features: completed/all, a heading for every milestone (including "Unassigned"), features completed first, then in progress, not started, cancelled. A feature page reads "Not started" and "Unassigned milestone" where those apply.
8. A running worker can be messaged; a finished one shows Factory's lock line in place of the composer; the orchestrator is locked while the mission runs.
