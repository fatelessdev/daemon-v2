# Round check (session 34): R33's fixes and the Agents tab's auto-open

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R26-in-app-check.md` whole first, then `R28-in-app-check.md`, then `R33-in-app-check.md`:** R26's Rules, Paths, Start and End stand word for word unless this file says otherwise; R28's paths, helpers and popup-capture rule stand (a hover card is a popup window of its own); R33's notes on the sidebar's `role:button "Workstreams"` and showing the lead's panel before looking for `#droid-open-*` stand.

The round's in-app check (memory `in-app-check-by-haiku`): a Haiku 5.5 subagent at high effort drives the app; the planning session checks every claim against the evidence. Check with a process list that nothing runs from `C:\Users\dashi\AppData\Local\Programs\Daemon\zeron.exe`; if something does, stop and report. Never stop the user's own `droid.exe` processes (from `C:\Users\dashi\bin\droid.EXE`), and never touch port 37643.

## Differences from R33

- **The build:** the zgx worktree at `b118d0ed`, its zgx binary rebuilt for it (14:29 on 2026-11-18); the engine unchanged since R33. If `zgx-test.ps1` refuses (a binary older than its sources), stop and report; build nothing.
- **Do item 1 first, before anything opens the Automations page** in this launch: it checks that the roster loads automations by itself.
- **The test zgx's own error output** is `%USERPROFILE%\.daemon-zgx-test\zgx-stderr.log`. Item 2 asks for its new lines: note its line count before the step (`(Get-Content <file>).Count`) and copy every line after it into `checks.md`, under the item.
- Not checked again (no way to do it in this test data): R33's 5a/5b (the launch finishes in seconds) and 7b (the test Droid lists no models to pick).

## Items, in this order

- **Start:** R26's Start 0, 1, 2, 3 and 5 (skip 4). Record every id, above all `space`, `lead` and `listener`.
- **1 (the roster's automation mark, before Automations is ever opened).** Open "Release train"'s lead chat, show the panel, press `#droid-open-agents`. On "Sentry triage"'s row, rest the pointer on the glyph after its name.
  - **1a:** its label is **"Open automation Sentry triage"** (not "Automation Sentry triage"). Quote it from the tree.
  - **1b:** the card shows at once: the name, "Active", its description, a line with the schedule and "Next run …", "Open automation" and "Show only this automation's agents". Quote every line; capture the popup.
  - **1c:** press the glyph itself: the Automations page opens on "Sentry sweep"'s detail. Quote its header; screenshot; go back to the lead's chat.
- **2 (the Agents tab opens by itself: R33's 3a FAIL).** In "Release train"'s lead chat.
  - **2a (panel hidden):** with the Agents tab in the panel's strip, hide the panel (Ctrl+R, or the title bar's Panel button). Note the stderr line count. Focus the message box, type `WS_SPAWN_ASKER`, Enter. Expected: within 30 s the panel shows by itself on the Agents tab, "Asker" under "Waiting on you". Screenshot at 10 s and at 30 s; quote what the panel shows (or that it stays hidden). Copy the new stderr lines.
  - **2b (tab closed):** show the panel, close the Agents tab with its × (the panel stays open on its home, or on another tab: say which). Note the stderr line count. Send `WS_SPAWN_ASKER` again. Expected: within 30 s the Agents tab is back in the strip and shown, with a second "Asker" waiting. Screenshots at 10 s and 30 s; quote; copy the new stderr lines.
  - Answer each Asker ("Red") after its item, through the roster, so the next item starts clean.
- **3 (Discard after a failed launch: R33's 6 FAIL).** As R33's item 6: make `C:\Users\dashi\AppData\Local\Temp\r34-gone`, open New Workstream (`#droid-new-workstream-open` on the Workstreams page), "Add new project", pick that folder, name it `R34 fail`, delete the folder in a shell, press Start. Expected: the red "This workstream could not start." callout with the error and **Discard** at the top of the chat, the welcome block under it; the box reads "The workstream could not start.". Press **Discard** (a plain click on its button): the chat goes, the Workstreams page opens with the dialog filled in as typed ("R34 fail" and that folder). Quote the dialog's fields; screenshots before and after. Cancel the dialog.
- **4 (Workstream settings name the lead's model: R33's "Choose…").** Open Settings, "Workstream settings" under "Daemon", open "Release train" (or any workstream). Expected: Orchestrator model reads the lead's model (`custom:scripted-0`, or its name), not "Choose…"; Orchestrator reasoning reads the lead's effort, or "Choose…" when the lead has none set (say which); Agent model "Inherit (…)". Quote all four; screenshot. Open the Orchestrator model picker: it lists that model. Quote; Escape.
- **5 (the handoff's "continues" link; a check for a suspected bug, nothing fixed).** In any ordinary Droid chat with messages (not a workstream lead), type `/handoff`, Enter. When the new chat opens, at the top it reads "This session is a continuation from a compressed session: <title>" with the title underlined. Click the title: the old chat opens. Quote; screenshots. If the click does nothing, say so, and give the link's bounds and the `#transcript` scroll's bounds from the tree.

## Report

As R26's End: the table (item, PASS / FAIL / BLOCKED, one line of proof, screenshot names), each bug with how to reproduce it, the stderr lines for item 2, what you were unsure of, the processes you started and stopped (by pid, only yours), and the pid on 37643 before and after. Evidence goes in the zgx worktree's `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r34-in-app/` (`NN-<item>.png`, `checks.md`).

## Result (checked by session 34)

Run 2 (run 1 stopped on the script's false 37643 FAIL). PASS 1a, 1b, 1c, 4. FAIL 2a, 2b, 5. BLOCKED 3 (the folder picker). Screenshots checked: 01-1b-card (the card with schedule and both actions), 04-workstream-settings (`custom:scripted-0`), 02a-30s (no panel and no attention card while Asker waits). HANDOFF "Do next" 0 has what follows.
