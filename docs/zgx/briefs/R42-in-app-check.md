# Short recheck (session 43): R41's fixes

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R41-in-app-check.md` whole first, and through it R40, R39 (with its "Rig changes for R40") and R26.** Their Rules, Paths, Start, rig steps and End stand. The build is `daemon/droid` at HEAD; both binaries were rebuilt for it. If `zgx-test.ps1` refuses them, stop and report.

What changed since R41 (`briefs/R41-fixes.md`): the mission watch's ask survives a burst of publishes (`d498ed9f`), a new chat never starts in Mission mode (`04f8cd8a`), the mission header takes Droid's state when a mission chat is reopened (session 43, the user's "Match Factory on reopen"), the lead's cards use spacing tokens (`84336e84`). The rig: `r26_seed.ts` prints `find Runner<stamp>`; `wider/b5_wake_lead.ts` is fixed and prints `find <word>`; `r26_droid.ts <P> loops <W>` names its session `Loops proof <stamp>` and prints `find <title>`.

**How a session Droid made gets a chat (R41 A):** the Workstreams section lists only leads a chat in Daemon holds (deviation 218, the user's choice). A lead the seed made shows there only after you open it once: Ctrl+K, type the printed find word, pick its row under "In Sessions". The chat's id is never the session's id; compare by the title or the find word, not by ids.

## Items, in this order (write `checks.md` as you go)

- **Start:** as R41 (`front.ps1` after each launch, compact transcript off). Run the loops proof and note its `find` title.
- **1 (attention card and A):** seed the lead (`r26_seed.ts`, note `find Runner<stamp>`), launch, open the lead once from the palette's "In Sessions" row with that word. Expected: the lead now has a row in the sidebar's Workstreams section. Open it **from that row**, send `WS_SPAWN_ASKER`. Expected: the card "Asker · Has 1 question for you · View Agent" over the message box, and the Agents tab opening by itself. Press View Agent: Asker's turn foot reads Droid's waiting words, not "Interrupted"; quote it again after 30 s. Answer "Red". If the card is missing, quote the lead's chat id from the tree and the row you clicked.
- **2 (new chat, no Mission):** New Mission (don't send), then open a plain new chat. Expected: the Access chip doesn't say Mission. Again after a relaunch.
- **3 (mission after relaunch, C):** New Mission, `PROPOSE_MISSION Lighthouse rollout`, Approve Mission. Wait 5 s: header and Mission details tab (state may read AWAITING INPUT here; Droid sends no state on accept, as Factory). Close the test zgx, launch again, `front.ps1`, open the mission's chat (palette, search "PROPOSE_MISSION", the "Scripted title" row). Expected: the mission header **and** the Mission details tab, by itself; the header's state reads Droid's (PLANNING), not AWAITING INPUT.
- **4 (loops pill):** open the loops proof session from the palette's "In Sessions" row with its `find` title. Expected: the pill over the message box reads "1 loop …" or "2 loops …"; quote it. Open its list.
- **5 (stderr):** after the run, quote any `design lint` lines from the test zgx's stderr. Expected: none from `plugins-builtin/droid/`.

## Report

As R26's End. Evidence goes in `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r42-in-app/`. Stop every process you started, and run `zgx-test.ps1 -Check` last.

## Result

2026-11-19, Haiku 5.5 at high. Evidence `.claude/skills/verify-droid-harness/evidence/20261119T171853Z-r42-in-app/` (`checks.md`, shots 00-20, `zgx-stderr.log`). 37643 kept by 26896 (`-Check` PASS after each launch and at the end). Teardown: zgx and engine twice (mine), serve.ts's tree; nothing from the checkout left running. Nothing fixed in session 43.

| Item | Result | Proof |
|---|---|---|
| Start: compact mode off | PASS | Settings › General, "Compact mode" unchecked (02); loops proof `loops d258f2a8… 2`, find "Loops proof mwntf34f" (loops-proof.txt); `front.ps1`: "cursor parked 960,26" (front-1.txt) |
| 1 lead's row in Workstreams | **FAIL** | palette "Runnermwntewdf" row under In Sessions opened the chat (04). Its sidebar row is NOT in Workstreams: it sits under Projects › FATELESS › Chats (05, 06). Rechecked after 5 s |
| 1 attention card, View Agent, A | BLOCKED | no row to open it from. Variant from the open tab: `WS_SPAWN_ASKER` gave "Failed to start 1 agent" and Droid's "Tool SpawnAgent is registered but is not available for the active model or session" (07). No card |
| 2 new chat has no Mission (before relaunch) | **FAIL** | Mission Control › New Mission (not sent), then New chat: the access chip reads "Low Autonomy Mission" (09, 10) |
| 2 new chat after relaunch | **FAIL** | same steps after the relaunch: chip "Low Autonomy Mission" (17, 18) |
| 3 mission header and Mission details tab (`C`), before relaunch | PASS | Approve Mission (12); 5 s later header "Lighthouse rollout / AWAITING INPUT" and Mission details tab open by itself (13) |
| 3 after relaunch (`C`, `2e454282`) | PASS | the restored tab set showed the mission chat already active (14), so I switched chats first; then palette `PROPOSE_MISSION` › "Scripted title": header "Lighthouse rollout / PLANNING" (Droid's state) and the Mission details tab, opened by itself (16). R41's FAIL is fixed |
| 4 loops pill and list | PASS | palette "Loops proof mwntf34f" › In Sessions: pill "2 loops active · next 11:04pm" (19). List "SCHEDULED LOOPS 2": "Check the build · every 5m · next 11:04pm · ran 3×", "Summarise new issues · every 2h · next 11:19pm · ran 1×" (20) |
| 5 stderr: design lint | **FAIL** | `plugins-builtin/droid/loops.luau` lines 76, 78, 131, 138 (`rounded = 1`, `gap = 3`, `gap = 2` ×2). Not droid: `screens\shell\updates.luau:861`, `ds\command_palette.luau:1940` and `:1956` (zgx-stderr.log lines 70, 77-78, 88-91) |

**For the next session (not fixed, the user's word):**
- **The seeded lead is not a workstream lead to the app, and it can't spawn.** Opening it from its In Sessions row (as R41 A asked) doesn't list it in Workstreams: it is a plain chat under FATELESS, and `WS_SPAWN_ASKER` fails with "SpawnAgent is registered but is not available for the active model or session". So A's card and View Agent are still unchecked. Check how `r26_seed.ts` makes the lead (its session kind and the workstream bind) against deviation 218 and what the app lists as a workstream, before the next recheck. Shots 05, 06, 07.
- **A new chat starts with Mission on** (chip "Low Autonomy Mission"), after a New Mission press, before and after a relaunch. Check Factory's default for a new chat, and whether the New Mission press leaks its mode into the next New chat (the test doesn't separate the two). Shots 10, 18.
- **After a relaunch the app reopens the last chat active**, so item 3's "open the mission's chat" step needs another chat active first (the brief doesn't say so). The header's subtitle also changes after the relaunch: before, "MISSION"; after, "MISSION · C:\Users\dashi\.daemon-zgx-…" (the mission's folder). Check Factory's header line. Shots 13, 14, 16.
- **Stderr:** the droid plugin's own `loops.luau` has four design-lint hard-codes (lines 76, 78, 131, 138); fix them with theme tokens (`$radius.sm`, `$space.1`). `ds\sidebar.luau:4300` overflow (27.3 ×9) and the github plugin's "Git repository context is unavailable" also repeat.
- **Rig:** `zgx-test.ps1` (without `-Check`) keeps the caller's stdout open while zgx runs, so the tool call stalled for its whole timeout both times. Redirect its output to a file (`> file 2>&1`), or run it in the background. Escape closes the palette's text but leaves its overlay node in the tree; a `role:button` click then reports "covered by @35"; press Escape a second time. The palette keeps its query between opens ("Settings" was still there).
- **Not reached:** item 1's A (the waiting words after View Agent, 30 s later), the Pause/Resume/Stop of the loops list (not in the brief), and the look of any shot (the user judges).

**Planning session (session 43), shots 10 and 16 checked:** 16 confirms C fixed (header "Lighthouse rollout / PLANNING" and Mission details after a relaunch). 10 confirms the Mission chip after New Mission then New chat: the restore fix (`04f8cd8a`) doesn't cover New chat pressed while the Mission new-chat page is shown; sent back to the B builder with the `loops.luau` lint. Item 1: opening a Droid-made session from the palette binds it as a plain chat (`Bound::Run`, no `mission_v2`, R41 A's own note), so it is never a lead and can't spawn. R41 A's rig advice was wrong; the next recheck makes the lead through New Workstream in the app (the user's path, as R39 did with project W), then spawns Asker from it.
