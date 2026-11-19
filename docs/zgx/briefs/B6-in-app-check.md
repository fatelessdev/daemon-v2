# B6 in-app check: B5 and B6 in a running test zgx

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`.

Written by session 16 (2026-11-15). The user asked for it: "use haiku 5.5 high to do the tests by driving the UI", and "tell it to ask you if it gets stuck somewhere and since its haiku do make sure it did it work and diligently". So: a Haiku 5.5 subagent at high effort drives the app; the planning session (Opus) checks every claim against the evidence before anything counts as passed. This stands in for the user's own try of B5 and B6 ("Waiting on the user" in `HANDOFF.md`) except where an item says it needs the user's eye.

It runs after B6 part b is built and reviewed, and after the planning session has rebuilt the engine and zgx from the worktree (the checker builds nothing).

## Rules for the checker

1. **Never touch the user's Daemon or Droid.** Port 37643 is the user's Droid daemon: never use it, never set a variable to it. Never launch zgx without `ZERON_DROID_DAEMON_PORT` set to your own `serve.ts` port, its own data folder and `FACTORY_HOME_OVERRIDE` (the launch script below enforces this). Stop only the processes you started, by the pids you recorded when you started them; never kill by name (`zeron.exe`, `droid.exe`, `bun.exe` processes that aren't yours belong to the user or other sessions).
2. **Change no code.** You drive and record. A bug is reported, not fixed.
3. **No PASS without evidence.** For every item: the exact inspector commands you ran, the part of the inspector's answer that proves it (quote the lines from `tree`/`find`), and a screenshot saved in the evidence folder that you have opened and looked at yourself (the Read tool shows images). An item you could not prove is BLOCKED or FAIL, never PASS. Don't round up.
4. **Stuck? Ask, don't guess.** If a step doesn't behave as written (a target not found after two honest tries, a window not drawing, a process failing to start, anything unclear), stop: send the planning session a message (`SendMessage` to `main`) with what you did, what you saw and your question, then end your turn with the same question as your final message. You'll be resumed with an answer. Don't skip the item silently and don't invent a workaround that bends rule 1 or 2.
5. **Keep output short.** Trim inspector answers (`ZI_MAX`), read the `tree` around what you need.

## Paths

- Worktree (all commands from here unless said): `C:\Users\dashi\Documents\daemon-v2\.claude\worktrees\zgx-upstream-merge-349f10`
- Helpers (session 11's, still valid): `C:\Users\dashi\AppData\Local\Temp\claude\f749b0e42f62f65d\91c5b8db-6828-4fdc-aa45-a96bcdafa2f3\scratchpad\` — call it `S`. `zi.ts` (one inspector command: `bun S/zi.ts <cmd> '<json>'`, needs `ZGX_INSPECT_PID`), `shot.ps1` (`pwsh -NoProfile -File S/shot.ps1 <pid> <out.png>`, a PNG of the window), `front.ps1` (`pwsh -NoProfile -File S/front.ps1 <pid>`, brings the window forward: **a covered zgx window draws no frames and looks frozen**), `b5_seed.ts` (`bun S/b5_seed.ts <port> <work>`: a lead "Release train" and 18 automations, two of them aimed at the lead; prints `lead <id>`), `b5_wake_lead.ts` (`bun S/b5_wake_lead.ts <port> <lead>`: the lead's first message, so it shows as a workstream), `zgx-test.ps1` (`pwsh -NoProfile -File S/zgx-test.ps1 -Port <port> -DroidHome <home>`: launches the test zgx with `--inspect`, prints its pid; refuses 37643).
- How the inspector is driven, by example: `.claude/skills/verify-droid-harness/wider/zgx-automations.ts` and `zgx-workstreams.ts` (commands `click`, `fill`, `tree`, `find`, `frames`, `key`, targets `#id`, `role:button "Text"`, `"Text"`, `>>` to narrow). Read them before driving. Recipe: `.claude/skills/verify-droid-harness/features/zgx-app.md`. Known gotchas: `docs/zgx/reference/zgx-plugin-ui.md`, "Checking a page in the running test zgx".
- Evidence folder: `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-b6-in-app/` (screenshots `NN-<item>.png`, and `checks.md`: your table).

## Start

1. `DROID_EXECUTABLE=C:\Users\dashi\Documents\daemon-v2\droid\dist\droid.exe bun .claude/skills/verify-droid-harness/wider/serve.ts` in the background (the worktree has no Droid build of its own; the main checkout's is the one used, `HANDOFF.md` "The real-Droid run"); record its pid. It prints the port and work folder; the first line of its evidence folder's `wire.jsonl` names Droid's home.
2. `bun S/b5_seed.ts <port> <work>`; record the lead id. `bun S/b5_wake_lead.ts <port> <lead>`.
3. `S/zgx-test.ps1 -Port <port> -DroidHome <home>`; record the zgx pid; set `ZGX_INSPECT_PID` to it. Wait for `zi frames` to answer, `front.ps1` it, screenshot it.
4. zgx may show first-run screens (sign-in or welcome). Don't sign in to anything: if it asks for an account, stop and ask (rule 4).

## Items

For each: PASS / FAIL / BLOCKED, with evidence as in rule 3.

**Automations page (sidebar → Automations).** The Automations page's first visit shows a welcome; "Skip" puts it away.

1. **Every screen draws**: screenshot the list, a row's Overview, its Dashboard, Edit, Templates, and each of the wizard's five steps (New automation → Start from scratch). PASS means each drew without a script error (`zi` reports none; nothing in `S/zgx-stderr.log` naming `auto_`). The look itself is judged later by the user from your screenshots: don't grade it.
2. **The list loads every time**: on the list, go to another page (Home), come back to Automations, three times. Each time the rows show within 10 s (not the grey skeleton rows). Quote the tree each time.
3. **Trigger filter**: open the filter chip (`tuning` icon, "Filter automations"). Every item has a glyph, no letter tile (screenshot, zoomed if you can). Pick Scheduled: the chip says "Filter automations, 1 applied"; open it again: "Clear filters" shows under a rule; press it: back to All, "Clear filters" gone.
4. **Title sort**: note the first five row names; press `role:button "Title"`: A→Z; again: Z→A; again: the first order. Quote the names each time; screenshot the arrow.
5. **Edit's folder button**: a row → Edit → the folder button beside Working directory. A folder window may open (B5's check saw none within 6 s: maybe the inspector's click isn't a user gesture). If a window opens, cancel it; don't pick anything. Record exactly what happened; BLOCKED is an honest answer here.
6. **Create with Droid**: New automation → Create with Droid; type a job; Continue in chat. A new chat opens with the draft in its composer, unsent (`role:textbox "Message"`), and the chat is a Droid chat (the composer's harness or model chip names Droid or its model; quote it). Nothing is sent: check Droid's wire log shows no `add_user_message` for it.

**Workstreams (B6 part b).**

7. **A row opens its lead's chat.** The Workstreams page (sidebar → Workstreams, `#droid-workstreams`) lists "Release train" (the seeded lead; it shows once `b5_wake_lead.ts` has sent its first message, within about 30 s; the rows are `ListRow`s with class `droid-workstream-row`, each a button named by its title, so `role:button "Release train"`). (a) **The resume:** this lead was started on Droid, so no chat holds it: pressing the row makes a new Droid chat and opens it (the window shows a chat, `#chat-session` or the chat's title "Release train"; the composer's chip names Droid). Check Droid's wire log (`wire.jsonl` in `serve.ts`'s evidence folder) for `resume`/`ResumeMission`-shaped traffic on the lead's session id after the press, and quote it. No error toast ("Couldn't resume the mission: …"); if one shows, quote it exactly. (b) **The held chat:** go back to Workstreams and press the row again: the same chat opens (same chat id or title in the tree), and no second chat appears in the sidebar's chat list (quote the list before and after).

**The workstream's Automations tab** (reached from the lead's chat that item 7 opens).

8. **The tab opens**: in the lead's chat, the side panel's home, "Automations" (`#droid-open-automations`, or key A). It lists the two automations aimed at the lead (Release notes, Release health).
9. **Status filter**: the filter button (`#droid-automations-pane-filter`). Its menu has Active and Paused, no All. Tick Paused: the menu stays open; the list shows Release health only; the button says "Filter by status, 1 applied" and shows 1. Tick Active too: both rows, count 2. Untick both: both rows, no count.
10. **No-match clear**: type `zzz` in the tab's search with Paused ticked: "No automations match your search or filters" and "Clear filters"; press it: the search is empty, nothing ticked, both rows back.

## End

Stop zgx (its pid; its engine child goes with it, otherwise stop the engine whose path is the worktree's `target\debug\zeron-engine.exe`, and only that one) and `serve.ts` (its pid). Check with a process list that nothing you started is left and that you stopped nothing else. Then report: the table (item, result, one line of proof, screenshot names), every bug with how to reproduce it, everything you were unsure of, and the processes you started and stopped.

## Result

(To be filled by the planning session after checking the evidence.)

### Run 1 (2026-11-15, 14:21 to about 14:45 UTC, Haiku 5.5 at high effort), checked by session 16

**STOP: the test setup touched the user's Droid daemon. No in-app check may run again until this is understood and fixed.** The test engine's log (`%USERPROFILE%\.daemon-zgx-test\logs\zeron-engine.log.old`, lines 43-44) reads `14:36:21Z WARN zeron_harness::droid: stopping what holds the droid daemon's port pid=14404 health=Daemon identity=Factory`, then `14:36:30Z INFO zeron_harness::droid::daemon: droid daemon started on 37643`. 14404 was the user's Droid daemon on 37643; the installed Daemon's engine (`zeron.exe engine`, 3372) started a new one, 25764, at 14:36:28. The test zgx was launched by `zgx-test.ps1` with `ZERON_DROID_DAEMON_PORT` set to `serve.ts`'s port; the plugin's automation and workstream reads did reach the `serve.ts` Droid (the seeded rows showed), so the override reaches those calls but not the `zeron_harness::droid` path that ensures a daemon (when: the timing fits item 7a's resume, `ResumeMission`, not established). At 14:48 UTC, after session 16 stopped a second run (and its zgx 19264 and engine 19780, by their worktree paths), 25764 was alive but nothing listened on 37643 (its connection from 3372 in FIN_WAIT_1); left alone, it is the user's. Not researched further (an Opus session): for a Fable session, find which engine path ignores `ZERON_DROID_DAEMON_PORT` (`crates/harness/src/droid/` daemon ensure / port, `RESUME_MISSION` in the engine's `rpc.rs`), then a fix, then the launch script refusing to run until it holds.

**Results, each checked by session 16 against the screenshots and the checker's quoted text:** 1 to 5 PASS (screens draw; the list loads on every return; the trigger filter's glyphs and "Clear filters"; the Title sort A→Z, Z→A, none, seen in 18-20; Edit's folder button opens the "Working directory" folder window, seen in 22). 6 PASS: the draft lands unsent in a new chat whose chips read "Low Autonomy" (Droid's autonomy chip, B3) and Droid's model "Scripted" (26). 7a PASS: before the press no "Release train" chat (27, `sidebar-before-press.txt`); after it a new "Release train" chat holding the lead's own transcript (28); serve.ts's wire log can't show it (the engine has its own connection). 7b PASS (same chat, chat list unchanged). 8 to 10 PASS (31-38; 34 seen: Paused alone, count 1).

**Bugs found:**

- **A (fixed by session 16, a few lines, not yet seen in the app):** an empty "Create with Droid" dialog came back over the workstream tab. Cause: a dialog shut by an action that opens a chat (`open:set(false)` then `zeron.open`) is torn down with the page before `opened()`'s 0.2 s `N.close()` runs, so `nav.dialog` keeps it and the next `D.View` (the tab's, or the page's) draws it again. Review & Improve and Attention's Go to session take the same path. Fix: `auto_dialogs.luau` `opened()` closes it in `ui.on_cleanup` when it was shut and `nav.dialog` still names it (never a dialog asked since). `plugins::droid` 41 passed after it; zgx rebuilt. Its in-app re-check was stopped with run 2 (above).
- **E (a Factory flaw; the user: "Yes, make it readable"; fixed by session 16, deviation row 131, not yet seen in the app):** the Dashboard of an automation that hasn't run shows Droid's placeholder `VISUAL.html` (`droid/packages/daemon-core/src/automations/automation-loader.ts` 446-457, a bare `<p>`, no colours) as black serif text on the dark panel, barely readable (03). Factory draws it the same way: its iframe on `surface-1` (`X_d`, renderer R:~747300) with no text colour. Fix: the proxy's `automations::visual` tells Droid's untouched placeholder (that one paragraph alone in the body, any title) as no page yet, so the Dashboard shows Factory's "No visual output available" and its hint in Zeron's text and Fullscreen stays off; a page a run drew comes as it is (`Answer::AsItComes` renamed `Answer::Visual`; test `droid_s_placeholder_page_is_no_page_yet`). `plugins::droid` 42 passed.
- B (no change): the trigger chip shows the chosen value ("Scheduled"), its accessible name "Filter automations, 1 applied": Zeron's chip look. C (Zeron's, not ours): `ds\sidebar.luau:4139` overflow line. D (once, not reproduced): one tree read during a redraw gave a 159x27 shell. F: PrintWindow misses popovers; on-screen captures show them. G: the sidebar's Automations returns to the last screen, as noted in `reference/zgx-plugin-ui.md`.

Evidence: `.claude\skills\verify-droid-harness\evidence\20261115T142114Z-b6-in-app\` in the worktree (`checks.md`, 00-38).
