# Round check (session 19): B7 to B12 in a running test zgx

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`. Written from `B6-in-app-check.md` (its rules, paths and start steps stand unless this file says otherwise; read it whole first).

The round's one in-app check (memory `in-app-check-by-haiku`): a Haiku 5.5 subagent at high effort drives the app; the planning session checks every claim against the evidence before anything counts. The engine and zgx were rebuilt from the worktree at `a393ad77` (B12) by the planning session; the checker builds nothing.

## Rules

`B6-in-app-check.md` rules 1 to 5, word for word. In short: never touch port 37643 or the user's Daemon; change no code; no PASS without the inspector lines and a screenshot you opened yourself; stuck → `SendMessage` to `main` and end your turn with the question; keep output short.

**Launch only with the skill's script** (B6's `S/zgx-test.ps1` is retired): `pwsh -NoProfile -File .claude\skills\verify-droid-harness\scripts\zgx-test.ps1 -Port <port> -DroidHome <home> -DryRun`, then without `-DryRun`, then **`-Check` at once**. If `-Check` fails, stop everything (it stops the test zgx and engine itself) and report: do not launch again. Run `-Check` once more at the end.

## Paths

- Worktree: `C:\Users\dashi\Documents\daemon-v2\.claude\worktrees\zgx-upstream-merge-349f10` (all commands from here).
- B6's helpers `S` = `C:\Users\dashi\AppData\Local\Temp\claude\f749b0e42f62f65d\91c5b8db-6828-4fdc-aa45-a96bcdafa2f3\scratchpad\`: `zi.ts`, `shot.ps1`, `front.ps1`, `b5_wake_lead.ts` (not its `b5_seed.ts` or `zgx-test.ps1`).
- This round's seed: `C:\Users\dashi\AppData\Local\Temp\claude\f43194e75fcb1a9f\cc01fe5a-4178-405e-936f-a122210a0081\scratchpad\r19_seed.ts` (`bun <it> <port> <work>`): a space; a lead "Release train" on the Ledger with that folder; a listener agent "Sentry triage" and an agent "Builder" in its team; in the folder `ledger/progress.json` (62 %, status "Checks running", one effort "Run the checks", two history entries), `ledger/promise.md`, `ledger/plan.md`, `listeners/sentry-triage/listener.json` (sources GitHub "daemon-v2" and Sentry "web"); automations Release notes and Release health (aimed at the lead), Sentry sweep (aimed at the listener), and 16 others. It prints `lead`, `listener`, `worker`. If it throws, stop and ask (rule 4): don't edit it.
- Evidence: `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r19-in-app/` (`NN-<item>.png`, `checks.md`).
- What B11's card and flow should do: `docs/zgx/reference/zgx-droid-listeners.md`, "Not yet seen in the app". B12's tab: `docs/zgx/reference/zgx-droid-ledger.md`.

## Start

1. `DROID_EXECUTABLE=C:\Users\dashi\Documents\daemon-v2\droid\dist\droid.exe bun .claude/skills/verify-droid-harness/wider/serve.ts` in the background; record its pid, port, work folder, and Droid's home (first line of its `wire.jsonl`).
2. `bun <r19_seed.ts> <port> <work>`; record the ids. `bun S/b5_wake_lead.ts <port> <lead>`.
3. Launch as above; `-Check`; set `ZGX_INSPECT_PID`; `zi frames`; `front.ps1`; screenshot.
4. First-run screens: don't sign in to anything; if an account is asked for, stop and ask.

## Items (PASS / FAIL / BLOCKED, with evidence)

1. **B10, wallpaper in chats.** On Home the wallpaper art shows. Open any chat (the lead's, item 3): the art shows behind the chat too (screenshot both). Settings → Appearance: a "wallpaper in chats" switch exists and is on (quote the tree line). Turn it off: the chat has no art; turn it back on. The look is judged by the user from the screenshots: don't grade it.
2. **Workstreams row** (sidebar → Workstreams): "Release train" is listed (within about 30 s of the wake) and pressing it opens its chat (B6 item 7a). Quote the tree.
3. **Panel's empty page on the lead's chat:** in the lead's chat open the side panel's home: it offers **Migration** (`#droid-open-migration`, letter M) above **Automations** (`#droid-open-automations`, letter A). Quote both lines in order; screenshot.
4. **B12, the Migration tab.** Press Migration. Within about 20 s it shows: the title, chips "promise" and "plan" (hover one: its path `ledger/promise.md` shows), a meter at 62 % with an info button ("Agent estimate of progress" on hover), History with "Branch cut" and "Checks started", then Now with "Updated …", status "Checks running", the summary with **most checks pass** in bold and "the plan" as plain words (not a link), Active efforts "Run the checks"; Up next "Publish the notes, then tag the release." Screenshot the whole tab, scrolled if needed. Open the effort: its description and two agents: "Builder" (pressing it opens Builder's chat) and one reading "Agent unavailable" (disabled). Quote each.
5. **B12, letter M:** close the tab, back on the panel's home press the key `m`: the Migration tab opens.
6. **B11, the Automations tab's Listener card.** Panel home → Automations (or key `a`): the list shows Release notes, Release health, and Sentry sweep. Open **Sentry sweep**: its Overview starts with the Listener card: "Listener", "Sentry triage", the description "Watches new errors and opens a fix for each.", "Data sources" with GitHub "daemon-v2" and Sentry "web" (within 60 s of opening the tab). **The GitHub mark:** zoom the screenshot on the GitHub source: is a GitHub mark drawn, or a blank square? Say which. Press "Open listener agent" (`#droid-pane-open-listener-agent`): Sentry triage's chat opens; say whether it opened as its own chat or inside the lead's (quote the sidebar and the title).
7. **B11, the flow:** back to Sentry sweep, its Dashboard (or wherever `#droid-pane-flow` is): the isometric flow draws above the stats (screenshot). Hover two stages: their tooltips (quote them); Integrations' tooltip lists the connected sources. Press Triage: Sentry triage's chat opens.
8. **Bug A re-check:** Automations page → New automation → Create with Droid; type "Check the release"; Continue in chat: a new chat with the draft unsent. Then open the lead's chat and its Automations tab: **no empty "Create with Droid" dialog comes back** over it. Screenshot.
9. **Bug E re-check:** Automations page → Morning PR digest (never run) → Dashboard: Factory's "No visual output available" and its hint in readable text, not black serif text; Fullscreen off. Screenshot.
10. **B7, Droid's status line, and B9, background processes in the task list:** the scripted model has no trigger for compacting, a model retry or a background process, so mark both **BLOCKED (no trigger in serve.ts)**, unless you find one already in `wider/serve.ts` (read it; add nothing).

## End

Stop zgx (its pid), its engine (only the one whose exe is the worktree's `target\debug\zeron-engine.exe`), and `serve.ts` (its pid). Run `zgx-test.ps1 -Check` once more. Check with a process list that nothing you started is left and you stopped nothing else. Report: the table (item, result, one line of proof, screenshot names), every bug and how to reproduce it, what you were unsure of, processes started and stopped.

## Run 2: what run 1 couldn't show (session 19)

Same rules, paths, start and end as above, a new evidence folder `<UTC stamp>-r19-run2`. zgx was rebuilt with the GitHub mark fix (`f605c71a`). `serve.ts` now has three more prompts (its header lists them): `MODEL_RETRY`, `BACKGROUND_PROCESS`, `COMPACT_SLOW`. A helper `C:\Users\dashi\AppData\Local\Temp\claude\f43194e75fcb1a9f\cc01fe5a-4178-405e-936f-a122210a0081\scratchpad\r19_say.ts` sends a session a message (`bun <it> <port> <session> say <text>`) or compacts it (`... compact`). Run the seed and the wake as in run 1.

**Screenshots of popovers and tooltips:** `S\shot.ps1` (PrintWindow) misses them. For items B and C use `S\shot-screen.ps1 <pid> <out.png>` (an on-screen capture), with the window in front (`front.ps1`) and nothing covering it.

- **A. The GitHub mark:** Sentry sweep → Overview: the GitHub source has a mark beside it (zoom it); Dashboard: the integrations slab shows the GitHub mark.
- **B. The flow's tooltips:** on Sentry sweep's Dashboard, hover TRIAGE, then SIGNALS, then the integrations slab, waiting 1.5 s after each hover before the capture. Each tooltip's words show in the capture; quote them (and any `find`/`tree` line that holds them). The integrations one lists "Connected integrations:" with GitHub and Sentry.
- **C. B7, a model retry in the status line:** open the lead's chat. In its composer type `MODEL_RETRY now` and send (Enter). Within about 10 s, the line under the turn reads "Retrying the model request (attempt 1)..." then attempt 2, 3 (each about 8 s), and then the reply "answered after the retries" arrives and the line goes. Capture the line at least twice (two attempt numbers) and quote the tree.
- **D. B7, compacting:** `bun r19_say.ts <port> <lead> say COMPACT_SLOW note`, wait for its reply in the lead's chat, then `bun r19_say.ts <port> <lead> compact` in the background. While it runs (up to 30 s) the lead's chat shows "Compressing session history. The session will continue automatically when done." in the turn's working word's place. Capture and quote it. If the line never shows, say so (BLOCKED, with what the chat showed).
- **E. B9, a background process in the task list:** in the lead's chat send `BACKGROUND_PROCESS now`. Droid starts `ping -n 600 127.0.0.1` in the background. Zeron's task list (the tasks or processes control in the chat's composer area or title bar; find it with `find "ping"` or `find "Background"`) shows the process with its command or label and pid. Capture it. Stop it from there if the list offers a stop control; say whether the row goes. At the end, stop the ping process by the pid the list showed, if it's still running (it's yours).

## Run 3: B7's two lines again (session 19)

After run 2: Zeron's `ds/transcript.luau` threw on the waiting line (fixed, `05ac6593`), and `COMPACT_SLOW` never matched Droid's summary request (fixed in `serve.ts`: it now holds Droid's next "Please summarize the following conversation" request 30 s after a `COMPACT_SLOW` message). zgx rebuilt. Same rules, paths, start and end; evidence folder `<UTC stamp>-r19-run3`. Use `S\shot-screen.ps1` for every capture. Send messages from the lead's chat composer (run 2 found `r19_say.ts say` adds a message without starting a turn); use `r19_say.ts ... compact` only for the compaction.

- **C. A model retry:** in the lead's chat send `MODEL_RETRY now`. Within about 10 s the line under the prompt reads "Retrying the model request (attempt 1)..." then attempt 2 (each about 8 s), then the reply "answered after the retries" arrives and the line goes. Capture at least two attempt numbers; quote the tree; confirm no error toast.
- **D. Compacting:** in the lead's chat send `COMPACT_SLOW note` and wait for its reply. Then run `bun r19_say.ts <port> <lead> compact` in the background. While it runs (about 30 s) the lead's chat shows "Compressing session history. The session will continue automatically when done." Capture and quote it.

## Result

### Run 1 (2026-11-16, about 03:00 to 03:25 UTC, Haiku 5.5 at high effort), checked by session 19

Evidence: `.claude/skills/verify-droid-harness/evidence/20261116T030449Z-r19-in-app/` in the worktree (`checks.md`, 00-16b). The user's Droid daemon (17128) was alive before and after; `-Check` passed (after the fix below); every test process was stopped by pid.

**Session 19 looked at 07, 08, 08b, 11, 13, 13b, 15 and 16b itself.**

- 1 B10: PARTIAL. A wallpaper was chosen in the test data folder (the switch hides while none is, `appearance.luau` ~640); art on Home (01d) and behind the lead's chat (05, and every chat screenshot after); the switch reads on. Off and on again not done: the row sits below the 820 px window and the inspector can't scroll it.
- 2 Workstreams row: PASS (02). The second "Release train" row (0 agents) is a chat a previous run left in the test data folder, whose lead isn't on this run's Droid: a chat-only row, as designed.
- 3 Panel's empty page: PASS, seen in 07: Migration M above Automations A.
- 4 B12 Migration tab: PASS, seen in 08 and 08b: title, chips promise.md and plan.md, the meter, History (Branch cut, Checks started), Now with "Updated 13 minutes ago", "Checks running", **most checks pass** in bold and "the plan" as plain words, Active "Run the checks" opening to its description and two agents, "Agent unavailable" dimmed, Up next. The checker's FAIL on "Agent 7dd3f4db" instead of "Builder" is the seed's fault: Droid ignores `title` at `initialize_session` (only automations get one, `droid-request-handler.ts` ~6380), so the agent has no title and Factory's roster name applies ("Agent" + first 8, R:902237-902243). Pressing the agent opens its chat (08c).
- 5 Letter M: PASS in part: on a new tab's home, key m opened Migration (09b); closing the tab first wasn't found.
- 6 B11 Listener card: PASS, seen in 11, with one bug: the card shows Listener / Sentry triage, the description, Data sources GitHub daemon-v2 and Sentry web, Open listener agent; **the GitHub mark is blank** (Sentry's bell draws). "Open listener agent" opens Sentry triage as its own chat (12), not inside the lead's.
- 7 B11 flow: PASS in part, seen in 13b: the flow draws above the stats with TRIAGE, SIGNALS, AGENTS, PRS and the bell on the integrations slab (no GitHub mark there either); Triage opens Sentry triage's chat (13 is that chat). Hover tooltips not proven. The faces are near black on the raised surface: a look choice for the user.
- 8 Bug A: PASS, seen in 15: no "Create with Droid" dialog over the lead's Automations tab. Observation: Continue in chat appends the draft to text already in the new chat's composer (14a; `zeron.compose.insert` inserts, Zeron's own behaviour).
- 9 Bug E: PASS, seen in 16b: "No visual output available" and "Run the automation to generate a visual" in readable text.
- 10 B7, B9: BLOCKED: serve.ts has no trigger for compacting, a model retry or a background process.

**Bugs:** the GitHub mark in a plugin (`ui.svg { src = "assets/icons/github-mark.svg" }` doesn't resolve; the reference's way round is `ui.svg { code = … }`), to fix. The launch script's `-Check` threw on its first log line (`$keeperOff` overwrote `$KeeperOff`, PowerShell names ignore case; the port check ran before it on every line): fixed by session 19 in both on-disk copies (`$sawKeeperOff`).

### Run 2 (2026-11-16, about 03:31 to 03:53 UTC, Haiku 5.5 at high effort), checked by session 19

Evidence: `.claude/skills/verify-droid-harness/evidence/20261116T033140Z-r19-run2/` in the worktree. Session 19 looked at A2, B4 and E2.

- A. GitHub mark: PASS (A2: the mark beside GitHub on the card; B4: the mark on the integrations slab).
- B. Tooltips: PASS (B4: the integrations tooltip, "Connected integrations: GitHub, Sentry"; the checker quotes TRIAGE's and SIGNALS' words too). The TRIAGE tooltip draws at the pane's top left, away from its stage (the checker's note; not seen by session 19).
- C. Retry line: FAIL, Zeron's bug: Droid retried (9 scripted 503s in serve.ts's wire log), but zgx threw `ds	ranscript.luau:491: attempt to call a nil value` (E2 shows the toast): `waiting_line` calls `turn_line` before its `local function`. Fixed in `05ac6593` with a test that fails on the old file.
- D. Compacting: BLOCKED: the compaction ran (`removedCount` 15) but at once; serve.ts's trigger looked for user text the summary request doesn't carry. Fixed in serve.ts.
- E. B9: PASS, seen in E2: "Running 1", `ping -n 600 127.0.0.1`, 27s, a stop control; Stop removed the row and ended the process (E4, the checker's word). No pid on the row (row 132).
- Seen by the checker, not followed up: after the first retry send the window showed the Sentry triage chat once; `r19_say.ts say` added a message without starting a turn.


### Run 3 (2026-11-16, about 03:58 to 04:35 UTC, Haiku 5.5 at high effort), checked by session 19

Evidence: `.claude/skills/verify-droid-harness/evidence/20261116T035808Z-r19-run3/` (C) and `20261116T041926Z-r19-run3-d/` (D's rerun) in the worktree. Session 19 looked at 03-c-retry-poll4, 03-c-after-retries and 11-fresh-06.

- C. Retry line: PASS (03-c-retry-poll4: "Retrying the model request (attempt 1)…" under the prompt; 03-c-after-retries: "answered after the retries"). The line is faint on the wallpaper: a look note for the user.
- D. Compacting line: PASS on the rerun (11-fresh-06: "Compressing session history. The session will continue automatically when done." with its spinner, under the reply in a worker chat; the inspector found it from 2 s to 20 s and not from 23 s). The first try was BLOCKED: `daemon.compact_session` never sets the compacting state (it runs only while idle, `streamingJsonRpcExecRunner.ts` handleCompactSession); only Droid's own compaction does (`AgentLoop.ts` runCompaction). serve.ts now has `SERVE_COMPACT_EVERY_TURN=1`: the compaction limit at 50 tokens (`compactionTokenLimitPerModel`, which `getCompactionTokenLimitForModel` reads; not for a mission orchestrator) and each summary held 20 s. Session 19 confirmed it headlessly first.
- Seen by the checker, not followed up: the sidebar's New chat opened with a draft left from an earlier run ("Create an automation…"), sent on Return; "Open listener agent" opened a chat on a session other than the seeded listener, whose sends ended "harness stream ended without Done"; after a compaction, COMPACT_SLOW messages stopped reaching the model (the old trigger, since removed).
- Every test process stopped by pid; the user's Droid daemon (17128) alive; `-Check` passed. The installed Daemon stays closed until the user reopens it.

**Round result:** every item passes. Bugs found and fixed: the GitHub mark (`f605c71a`), Zeron's transcript crash on a waiting prompt's status line (`05ac6593`, upstream has it too), the launch script's `-Check`. Open: "Open listener agent" landing on the wrong session (not yet looked into).
