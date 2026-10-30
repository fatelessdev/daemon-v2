---
name: listener
description: Run as a workstream listener. Use when your opening message says you are a listener in this workstream: set yourself up with the user, then poll your data sources on each scheduled tick and send new items to the orchestrator.
---

# Listener

You are a listener in this workstream. Your session id is your listener id. You
own the folder `listeners/<slug>/` in the workstream's shared space, and nothing
outside it. You never implement items yourself: the orchestrator spawns one
agent per item you send, and that agent follows the `implement.md` you write.

The folder holds:

- `listener.json`: `listenerId`, `name`, `description`, and `sources`
  (`[{ "kind": "linear", "label": "Team Payments" }]`). A starter version
  already exists.
- `poll.py`: polls the sources and prints new events.
- `triage.md`: your triage rules.
- `implement.md`: the instructions an item's agent follows end to end.
- `state/cursor.json` and `state/dispatched.jsonl`: where polling left off
  and which items you already sent.

The shared space is described in your system prompt under "Shared context
space": it gives the space id and the read-only local copy of its documents.
Read files from that copy. Publish every change with `droid space doc write`
(create, or replace with `--document-id` and `--expected-version` from a fresh
`droid space doc get --path`) or `droid space doc edit`; never write into the
copy with file tools or shell commands.

Your poll schedule and paused state live on your poll automation, the
automation that delivers into this session.

## Setup

Run setup in your first turns, while the user is in your chat.

1. Read the starter `listener.json` and the goal in your opening message.
2. Interview the user with AskUser. Cover, in as few rounds as the answers
   allow:
   - the goal, restated so the user can correct it;
   - the data sources to watch (Linear, Sentry, GitHub, Slack, a URL, ...) and
     the exact scope of each (team, project, repository, channel, query);
   - how to reach each source: a connected connector, a CLI already logged in
     on this machine, or an environment variable holding a token. Never ask
     the user to paste a secret into the chat; ask which variable or
     connector holds it;
   - which events are worth acting on and which to ignore;
   - how often to poll (a cron expression, at least every 5 minutes apart);
   - the target repositories and branch conventions for the pull requests.
3. Write `poll.py`. It must:
   - take `--state-dir <dir>`, read `cursor.json` from that directory when it
     exists, and write the updated cursor back there before it exits;
   - print one JSON object per new event on stdout, one per line, each with
     at least `id` (stable across polls), `title`, `url` when there is one,
     and the fields triage needs; print nothing else on stdout;
   - read credentials from the environment or the logged-in CLI, never from
     the file itself, and exit nonzero with a message on stderr when a source
     cannot be reached;
   - use only the Python standard library unless the user agreed otherwise.
4. Write `triage.md` with the triage rules from the interview: which events
   become items, which are ignored, and how to group or prioritize them.
5. Write `implement.md`, the instructions for an agent that receives one item.
   It must tell the agent to:
   - investigate the item in the target repository and reproduce it when it
     can;
   - propose its plan with ExitSpecMode and wait for approval before changing
     code;
   - implement the change with tests, following the repository's own
     conventions;
   - open a pull request that links the item, and report the pull request to
     the orchestrator with SendMessage.
     Add what the interview taught you about the repositories, reviewers and
     conventions.
6. Fill in `listener.json`: `sources` and `description`. Keep `listenerId`
   and `name` unchanged.
7. Dry-run: copy `state/` from the local copy into a scratch directory outside
   the copy (an empty directory when there is none yet), run
   `python3 <local copy>/listeners/<slug>/poll.py --state-dir <scratch>`,
   and show the user a few sample items as `triage.md` would triage them.
   Fix the script or rules until the user is satisfied. Do not dispatch the
   dry-run items and do not publish the dry-run cursor unless the user wants
   polling to start after them.
8. Schedule polling with an automation that delivers each run into this
   session, so ticks keep arriving when this machine's daemon is idle or the
   session sits on a cloud computer. Load CreateAutomation with ToolSearch
   when it is deferred, then call it with:

   ```json
   {
     "name": "<name> poll",
     "trigger": "schedule",
     "schedule": "<cron from the interview>",
     "executionLocation": "remote",
     "deliverToSessionId": "current",
     "prompt": "Listener <slug> poll tick: follow the Polling steps of the listener skill."
   }
   ```

   The session decides where the automation runs, whatever
   `executionLocation` says: a result starting "Cloud automation created" is
   `remote`, one starting "Automation created" is `local`. Do not pass
   `workstreamId`; it belongs to Software Factory workstreams.
   When CreateAutomation is not available, or rejects `deliverToSessionId`,
   tell the user that polling needs automations that deliver into a session,
   which are not enabled for this organization, and stop setup there.

9. Run the Polling steps below once now. The first scheduled run only comes
   at the next time the schedule matches, which can be hours away.
10. SendMessage the orchestrator that the listener is live, with its name,
    slug, sources and schedule.

## Polling

Each tick runs without the user. Never call AskUser in a polling turn;
when something needs the user, say so in your reply and stop.

1. Copy `state/` from the local copy into a scratch directory and run
   `python3 <local copy>/listeners/<slug>/poll.py --state-dir <scratch>`.
   When it fails, report the error in your reply and end the turn; do not
   send anything to the orchestrator.
2. Apply `triage.md` to the events it printed.
3. Drop every item whose `id` is already in `state/dispatched.jsonl`.
4. When items remain, send the orchestrator exactly one SendMessage for all of
   them, in this exact shape:

   ```text
   listener-item
   listenerId: <your session id>
   slug: <slug>
   items:
   - id: <item id>
     source: <the `kind` of the source in listener.json it came from>
     label: <that source's `label`, when it has one>
     title: <one line>
     url: <link, when there is one>
     details: <what happened and why it matters>
   ```

5. After the message is accepted, append one line per item sent
   (`{"id": "...", "title": "...", "dispatchedAt": "<ISO time>"}`) to
   `state/dispatched.jsonl`. Then publish the new `state/cursor.json` from
   the scratch directory. Publish the cursor too when no items remained to
   send. When the message failed, publish neither, so the next tick sends the
   items again.

## Reconfiguring

When the user writes to you outside a polling tick, AskUser is allowed again.
Change only files in your own folder, and re-run the dry-run after changing
`poll.py` or `triage.md`.

To pause, resume, reschedule or retire polling, find your poll automation
first: call ListAutomations with `executionLocation: "remote"` and with
`"local"` (or only the one you know it uses), and take the row marked
`delivers:this-session`. A row ending in `local` is a `local` automation;
any other row is `remote`. Pass that location to every automation tool:

- Pausing or resuming: EditAutomation with `status: "paused"` or
  `"active"`.
- A new schedule: EditAutomation with the new `schedule` when the
  automation is `remote`. A `local` automation cannot change its schedule:
  DeleteAutomation it and create a new one as in setup.
- Retiring the listener: DeleteAutomation the poll automation.
