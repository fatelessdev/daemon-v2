# Round check (session 33): B17f's card, the round's leftovers, the workstream basics

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R26-in-app-check.md` whole first, then `R28-in-app-check.md`, then `R31-in-app-check.md` and `R32-in-app-check.md`:** R26's Rules, Paths, Start, item texts and End stand word for word unless this file says otherwise. R28's paths, helpers and popup-capture rule also stand (a hover card is a popup window of its own: capture it the way R28 says).

The round's in-app check (memory `in-app-check-by-haiku`): a Haiku 5.5 subagent at high effort drives the app, and the planning session checks every claim against the evidence. Check with a process list that nothing runs from `C:\Users\dashi\AppData\Local\Programs\Daemon\zeron.exe`; if something does, stop and report. Never stop the user's own `droid.exe` processes (from `C:\Users\dashi\bin\droid.EXE`), and never touch port 37643.

## Differences from R32

- **The build:** the worktree at the commit the planning session names when it starts you (items 5 to 7 need the zgx binary **and** the engine rebuilt: the engine now trusts the lead's folder). If `zgx-test.ps1` refuses (a binary older than its sources), stop and report; build nothing.
- **The seed** (`wider/r26_seed.ts`) now gives the listener "Sentry triage" a turn, so the roster names it "Sentry triage".
- The sidebar's entry to the workstreams is `role:button "Workstreams"`; show the lead's panel before looking for `#droid-open-*` buttons (R32's notes).

## Items, in this order

- **Start:** R26's Start 0, 1, 2, 3 and 5 (skip 4, the trust probe). Record every id, above all `space`, `lead` and `listener`.
- **1 (the roster names the listener).** Open "Release train"'s lead chat, show the panel, press `#droid-open-agents`. Within 20 s the Agents tab lists "Sentry triage" and "Builder" (not "Agent <id>"). Quote the rows; screenshot.
- **2 (B17f, the automation mark's card).** On "Sentry triage"'s row, rest the pointer on the small glyph after its name (`role:button "Open automation Sentry triage"`: the mark is named by the listener, its automation is "Sentry sweep"; or, if the label differs, the `.droid-agent-automation` node in that row: quote its label).
  - **2a:** a card shows at once beside it: the name, "Active" (or "Paused"), "Watches new errors and opens a fix for each.", a line with the schedule and "Next run …", then "Open automation" and "Show only this automation's agents". Quote every line; capture the popup.
  - **2b:** move the pointer into the card (it must stay) and press "Show only this automation's agents". Expected: the tab shows only that listener's agents and a chip with the automation's name and ×. Quote; press the chip's ×.
  - **2c:** rest on the glyph again, move into the card, press "Open automation". Expected: the Automations page opens on "Sentry sweep"'s detail. Quote its header; screenshot; go back to the lead's chat.
  - **2d:** press the glyph itself (no card action). Expected: the same as 2c.
- **3 (B17d's folds and the roster's auto-open).** In the lead's chat (its message box focused), type `WS_SPAWN_ASKER`, Enter.
  - **3a:** within 30 s the Agents tab opens by itself (if it was closed: close it before you send) and lists "Asker" under "Waiting on you" once it asks.
  - **3b:** the lead's transcript shows its SpawnAgent call folded as one line naming "Asker" (Factory's run line), not a raw tool row. Quote the tree lines; screenshot.
  - **3c:** click "Asker" in the roster: its chat opens beside the lead with its question. Answer it ("Red"). Quote.
- **4 (B21 after a reload).** Do R31's item 1 (B21) if no mission proposal in "Spec desk" reads "accepted" yet. Then quit the test zgx (its window's close; not the engine) and launch it again with `zgx-test.ps1` (same data folder). Open "Spec desk": the `role:button "Propose Mission"` row still reads **"accepted"**. Quote the tree line; screenshot.
- **5 (B22a, New Workstream).** Open the Workstreams page (`role:button "Workstreams"`). Press `#droid-new-workstream-open` ("New Workstream" in the page's head). The dialog shows: "Workstream name" with "0/120", the symbol button "Workstream symbol: Flag", "Working directory" on one of your projects, and under it "The orchestrator starts in <path>. Agents on this machine start there too." (or "Checking the folder…" first), then "to start" with the Enter key. No "Beta". Quote every line; capture the dialog. Type `R33 launch`, press Enter.
  - **5a:** the dialog closes at once and a chat titled "R33 launch" opens. Over its empty transcript: "Welcome to your workstream!", "Your environment is getting set up. Here's how this workstream works while you wait.", "How this workstream works" with "Agents work on their own" and "Shared notes and plans", and a step line "Connecting to this computer" then "Starting your workstream". Screenshot while a step shows.
  - **5b:** while it sets up, the message box reads "Setting up your workstream…"; type `hi` and press Enter: nothing is sent; rest on Send: "Available once your workstream is ready."; the model and autonomy chips don't open. Quote.
  - **5c:** once it has started (within 60 s), the welcome block is gone and the box reads "Message the orchestrator…". Send `WS_ECHO r33`; the lead answers. Quote. The sidebar lists "R33 launch".
- **6 (B22b, a failed launch).** Make the folder `C:\Users\dashi\AppData\Local\Temp\r33-gone`. Open New Workstream again, choose "Add new project" and pick that folder, name it `R33 fail`, then delete the folder in a shell and press Start. (If the folder check refuses it before Start, quote that error, pick the folder again and delete it right after pressing Start.) Expected: the chat shows a red "This workstream could not start." callout with the error and **Discard**; the box reads "The workstream could not start.". Press Discard: the Workstreams page opens with the dialog filled in as typed. Quote; screenshot. Cancel it.
- **7 (B22d, Workstream settings).** Open Settings: its list has a "Daemon" heading with "Workstream settings" under it; the sidebar has no "Workstream settings" row. Open it: one row per workstream ("Release train", "Spec desk", "R33 launch", …). Open "R33 launch": "General" with "Name" ("Shown in the sidebar and above the workstream.") and "Models" with Orchestrator model, Orchestrator reasoning, Agent model ("Inherit (…)"), Agent reasoning, each with Factory's description. Quote every line; screenshot.
  - **7a:** rename it to `R33 renamed` (Enter): the sidebar row's title follows within 5 s.
  - **7b:** set Agent model to another model: no error under Models; leave and reopen the page: it still shows that model.
  - **7c:** in the sidebar, open "R33 renamed"'s row menu: it has **Settings**; press it: Settings opens on that workstream's fields. Quote.

## Report

As R26's End: the table (item, PASS / FAIL / BLOCKED, one line of proof, screenshot names), each bug with how to reproduce it, what you were unsure of, the processes you started and stopped (by pid, only yours), and the pid on 37643 before and after. Evidence goes in the worktree's `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r33-in-app/` (`NN-<item>.png`, `checks.md`).
