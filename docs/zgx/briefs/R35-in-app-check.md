# Round check (session 35): B23's two rebuilt screens and its fixes

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R26-in-app-check.md` whole first, then `R28-in-app-check.md`, `R33-in-app-check.md` and `R34-in-app-check.md`:** R26's Rules, Paths, Start and End stand word for word unless this file says otherwise; R28's paths, helpers and popup-capture rule stand (a menu or hover card is a popup window of its own: capture it with `front.ps1 <pid>` then `shot-screen.ps1 <pid> out.png`, which must print `popups: ≥1` and no warning); R33's notes on the sidebar's `role:button "Workstreams"` and showing the lead's panel before looking for `#droid-open-*` stand; R34's stderr rule stands.

The round's in-app check (memory `in-app-check-by-haiku`): a Haiku 5.5 subagent at high effort drives the app; the planning session checks every claim against the evidence. Check with a process list that nothing runs from `C:\Users\dashi\AppData\Local\Programs\Daemon\zeron.exe`; if something does, stop and report. Never stop the user's own `droid.exe` processes (from `C:\Users\dashi\bin\droid.EXE`), and never touch port 37643.

## Differences from R34

- **The build:** the zgx worktree at `6d11809a` (B23), its zgx binary rebuilt for it (session 35); the engine unchanged since R33. If `zgx-test.ps1` refuses (a binary older than its sources), stop and report; build nothing.
- **What changed (B23):** New Workstream is laid out as Zeron's Edit project dialog (no "↵ to start" hint; the symbol is a 32×32 button beside the name that opens a menu; the working directory is a field). Workstream settings is a list, then a workstream's own page with a back link, centred like Zeron's Settings pages. The lead's attention card and activity line now sit inside the message box's column (they drew nothing in R34). The handoff's "continues" note now sits in the transcript's flow.
- **Stderr:** note `%USERPROFILE%\.daemon-zgx-test\zgx-stderr.log`'s line count at Start and at End; copy every new line into `checks.md`.

## Items, in this order

- **Start:** R26's Start 0, 1, 2, 3 and 5 (skip 4). Record every id, above all `space`, `lead` and `listener`.
- **1 (the lead's attention card and the Agents tab's auto-open: R33 c, R34 2a/2b).** In "Release train"'s lead chat.
  - **1a (panel hidden):** with the Agents tab in the panel's strip, hide the panel (Ctrl+R). Note the stderr count. Focus the message box, type `WS_SPAWN_ASKER`, Enter. Expected: within 30 s (i) an attention card over the message box naming "Asker" with **View Agent**, and (ii) the panel shows by itself on the Agents tab with "Asker" under "Waiting on you". Screenshots at 10 s and 30 s. Quote the card's words from the tree and its bounds, the message box's (`#chat-composer`) bounds, and the last transcript message's bounds: say whether the card covers any transcript text.
  - **1b (tab closed):** answer Asker ("Red") through the roster. Show the panel, close the Agents tab with its ×. Send `WS_SPAWN_ASKER` again. Expected: the card again, and within 30 s the Agents tab back in the strip and shown with the new Asker waiting. Screenshots at 10 s and 30 s.
  - **1c:** press the card's **View Agent**: Asker's chat opens beside the lead. Screenshot. Answer Asker ("Red").
- **2 (New Workstream, laid out as Zeron's dialogs).** On the Workstreams page press `#droid-new-workstream-open`.
  - **2a:** screenshot the dialog. Then open a project's Edit dialog the way Zeron offers it (the sidebar project row's menu, "Edit project…" or as the menu words it) and screenshot it too, then cancel it. Say whether the two share width, title style, field labels and button row. Quote the New Workstream dialog's texts from the tree; there must be no "to start" hint anywhere in it.
  - **2b:** give the bounds of the symbol button (`role:button` named for the symbol, left of the name) and of `role:textbox "Workstream name"`: both 32 high and level. Press the symbol button: a menu of symbols opens. Capture the popup (`popups: ≥1`). Pick one; the button shows it.
  - **2c:** press the working-directory field: a menu of folders opens, each row with a folder icon. Capture the popup. Escape.
  - **2d:** type `R35 tab` in the name, then press Tab (focus leaves the field). Wait 5 s. Expected: nothing starts (no new chat in the sidebar, the dialog still open). Screenshot. Cancel the dialog.
  - **2e (no reopening):** go to another page (a chat), then back to the Workstreams page. Expected: the dialog does not open by itself. Screenshot. Do it twice.
  - **2f (Discard after a failed launch, R34's BLOCKED 3):** try once as R34's item 3 (`C:\Users\dashi\AppData\Local\Temp\r35-gone`, "Add new project", that folder, name `R35 fail`, delete the folder, Start, then **Discard**). If the Windows folder picker won't take the path again, mark it BLOCKED and say what you tried; don't spend more than a few attempts.
- **3 (Workstream settings in Zeron's form).** Open Settings, "Workstream settings" under "Daemon".
  - **3a:** screenshot the list. Give the bounds of the first row and of the Settings window's page area: the column is centred. Then open Settings › General and screenshot it for comparison: say whether the two pages share width, title and row style.
  - **3b:** open "Release train". Screenshot. Quote every text from the tree: a back link "Workstream settings", the title, General with Name (a full-width field under its label), Models with four pickers. Orchestrator model reads `custom:scripted-0` (or its name).
  - **3c:** in Name, add ` x` at the end and press Enter. The title and the sidebar row follow. Then click into Orchestrator reasoning's picker and Escape: the Name field still holds the new name (nothing rebuilt it). Put the old name back the same way.
  - **3d:** open Agent model's picker; capture the popup; pick another entry if there is one (else Escape). The field shows the pick; no error toast. Press the back link: the list again.
  - **3e (the menu before any chat):** quit the test zgx (R26's End, its own pid only) and launch it again as at Start, **without opening any chat**. Right-click "Release train"'s lead row in the sidebar: the menu has **Settings**. Capture the popup. Press it: Settings opens on that workstream's page. Screenshot.
- **4 (the handoff's "continues" link, R34's FAIL 5).** In any ordinary Droid chat with messages (not a workstream lead), type `/handoff`, Enter. When the new chat opens, at its top it reads "This session is a continuation from a compressed session: <title>" with the title underlined. Click the title: the old chat opens. Quote; screenshots before and after. If the click does nothing, give the link's bounds and `#transcript`'s bounds from the tree.

## Report

As R26's End: the table (item, PASS / FAIL / BLOCKED, one line of proof, screenshot names), each bug with how to reproduce it, the new stderr lines, what you were unsure of, the processes you started and stopped (by pid, only yours), and the pid on 37643 before and after. Evidence goes in the zgx worktree's `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r35-in-app/` (`NN-<item>.png`, `checks.md`).

## Result (checked by session 35)

Evidence `20261118T113707Z-r35-in-app`. **PASS 1a, 1b, 1c, 2a-2e, 3a-3e, 4; BLOCKED 2f** (the Windows folder picker again). Screenshots checked by session 35: 03-1a-30s (the attention card "Asker Has 1 question for you · View Agent" over the message box, the panel open on Agents by itself: R33 c fixed), 17-2b (New Workstream in Zeron's form, no hint), 33-3b (the workstream's page centred, `custom:scripted-0`), 48-4 (the handoff link opened the old chat). Seen in 17-2b: the location line read `C:\Users\dashi/Downloads` (a Luau `[/\]` is no backslash class): fixed `8997886e`, test red then green.

Bugs reported, not yet diagnosed:
- (b) the source chat keeps `/handoff` "Sending…" after the handoff (49-4).
- the stderr loop: "Droid session watch for chat d02a43d5-… ended (… Session not found: 1b3cf338-…); again in 2s", 31 times (`zgx-stderr-end.txt`).
- (a) a waiting Asker's chat is headed "Interrupted" while its question is open (11, 12).
- (c) the first Enter on a typed slash command picks the menu item, the second sends (likely Zeron's own composer; to check).
- The checker turned the sidebar's "Activity" view off in the test data and couldn't restore it.
- Card bounds against the transcript (1a) were not recorded.
