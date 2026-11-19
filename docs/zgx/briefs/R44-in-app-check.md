# Short check after the upstream merge (session 44): the main Droid paths

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R43-in-app-check.md` whole first (its Result and the planning session's note), and through it R42, R41, R40, R39 (with its "Rig changes for R40") and R26.** Their Rules, Paths, Start, rig steps and End stand. The build is `daemon/droid` at HEAD, the merge of upstream Zeron (169 commits, GPUI retired); both binaries were built after the merge. If `zgx-test.ps1` refuses them, stop and report.

What changed under Droid's features: upstream's transcript now builds a long reply's blocks in windowed runs; the dropdown builds only the rows in view; the composer has upstream's Auto access mode beside Droid's autonomy levels; a new chat may start its agent early (Droid's doesn't); plugins load with the window at a relaunch.

**Rig notes from R43 (use them):** launch output to a file (`> launch.txt 2>&1`) or in the background; after a relaunch the last chat comes back active, so switch away before opening one from the palette; Escape twice closes the palette; New Workstream has one name field, so the spawn is sent from the lead's composer; `-Check` as its own command, output to a file; Git Bash `taskkill //PID … //T //F`; inspector targets need the role (`role:button "Name"`).

## Items, in this order (write `checks.md` as you go)

- **Start:** as R43 (`front.ps1` after each launch, compact transcript off, project `W` added as R39's "Rig changes for R40" step 3 says). Run the loops proof and note its `find` title.
- **1 (a lead and its card):** New Workstream: folder `work` (W), name `Bench lead`; Start. Once the launch settles, send `WS_SPAWN_ASKER` from the lead's composer. Expected: a `Bench lead` row in the sidebar's Workstreams section; the attention card "… · Has 1 question for you · View Agent" over the message box; the Agents tab opening by itself. Press View Agent: the turn foot reads "Waiting for your input..."; answer "Red" and quote the reply.
- **2 (the autonomy chip):** in a new Droid chat, open the access chip. Expected: the heading "Autonomy level" and Droid's four levels (Off, Low, Medium, High); no "Auto" row. Quote the rows. Then pick another agent's model if the catalog has one and quote its rows (Zeron's modes).
- **3 (a mission after a relaunch):** New Mission, `PROPOSE_MISSION Lighthouse rollout`, Approve Mission. Wait 5 s: the header and Mission details tab. Close the test zgx, launch again, `front.ps1`, open the mission's chat (palette, search "PROPOSE_MISSION", the "Scripted title" row). Expected: the mission header and the Mission details tab, by itself; the header's state reads PLANNING. Also: the access chip on that relaunched page (quote it).
- **4 (the review card):** in the chat of item 3, scroll to the mission proposal. Expected: its card stands alone ("Mission proposal", its state), outside any "Ran …" fold. Turn compact transcript on in Settings, return, and check the same; turn it off again.
- **5 (loops pill):** open the loops proof session (palette, "In Sessions", its `find` title). Expected: the pill reads "1 loop …" or "2 loops …"; open its list.
- **6 (Mission Control):** open Mission Control from the sidebar. Expected: it opens and lists the item 3 mission; quote its row.
- **7 (stderr):** quote any `design lint` lines and any script errors from the test zgx's stderr. Expected: none from `plugins-builtin/droid/`.

## Report

As R26's End. Evidence goes in `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r44-in-app/`. Stop every process you started, and run `zgx-test.ps1 -Check` last.

## Result

2026-11-20, Haiku 5.5 at high. Evidence `.claude/skills/verify-droid-harness/evidence/20261119T191641Z-r44-in-app/` (`checks.md`, shots 00-17, `zgx-stderr.log`, `serve.txt`, `seed.txt`, `loops-proof.txt`, `dryrun.txt`, `dryrun-2.txt`, `launch.txt`, `launch-2.txt`, `check-after-launch.txt`, `check-after-relaunch.txt`, `check-final.txt`). 37643 kept by 26896 (`-Check` PASS after the launch, after the relaunch and at the end). Teardown: test zgx 19812 (+ engine 21120) and 16376 (+ engine 27500) stopped by pid; serve.ts bun 11520 and its Droid tree (Droid 13720, its exec children and two `mcp-proxy` engines) stopped with `taskkill /T /F`. Nothing fixed (no code edited).

| Item | Result | Proof |
|---|---|---|
| Start: compact mode off | PASS | Settings › General, `switch "Compact mode"` state unchecked (01); loops proof `loops 3be12a96… 2`, find "Loops proof mwnxmonr" (loops-proof.txt); `front.ps1`: "cursor parked 960,26" (front-1.txt) |
| Start: project W | PASS | Settings › Projects › Add project, FATELESS, `C:/Users/dashi/AppData/Local/Temp/verify-droid-YOWpXF/work` (02); New Workstream's list has `work` with `C:\\Users\\dashi\\AppData\\Local\\Temp\\verify-droid-YOWpXF\\work` (03); Cancel closed it |
| 1 lead's row in Workstreams | PASS | New Workstream (hover "Workstreams", its "New Workstream" button), folder W, name "Bench lead", Start: a row `button "Bench lead"` at the top of Workstreams, "now", flag icon (04). Opened by itself |
| 1 attention card | PASS, name as expected | `#droid-attention-card` `alert`: "Asker", "Has 1 question for you", `button "View Agent"`; over the composer (05). The Agents tab opened by itself: "Waiting on you", "Asker Has 1 question for you" (05) |
| 1 A, waiting words | PASS | after View Agent: `text "Waiting for your input..."` (06); again 30 s later, same node (tree). "Interrupted" not found |
| 1 answer "Red" | PASS | question card "Which colour?" (1 Red, 2 Blue), Red then Submit; reply `DONE 1. [question] Which colour? [answer] Red`; Asker "Idle" (07). The card is gone |
| 2 autonomy chip, Droid chat | PASS | New chat (sidebar); `listbox "Access"`: heading "Autonomy level"; "Autonomy off", "Low Autonomy", "Medium Autonomy", "High Autonomy"; no "Auto" row (08) |
| 2 other agent's model | PASS | Model picker: Droid tab lists only "Scripted"; Claude Code tab lists Fable 5.2 … Haiku 4.5 (09). Picked Opus 5.5 (nothing sent): chip "Auto-accept edits", rows "Supervised", "Auto-accept edits", "Auto", "Full access", "Plan mode" (10) |
| 3 mission before relaunch | PASS | New Mission (chip "Low Autonomy" + "Mission", 11); `PROPOSE_MISSION Lighthouse rollout`; Approve Mission; 5 s later header "MISSION / Lighthouse rollout / AWAITING INPUT" and `tab "Mission details"` open by itself; "Mission accepted" (12) |
| 3 after relaunch (header, tab) | PASS | relaunch `-Check` PASS. The restored page already showed the mission (13). After switching chats and opening "Scripted title" from the palette: header "PLANNING" (`#droid-mission-state`), tab "Mission details" open (14). R41's FAIL (no header) and the AWAITING state are not seen |
| 3 access chip on the relaunched page | PASS (read from the tree) | composer footer `text "Low Autonomy"` next to "Mission" (tree); the lint banner covers it in the screenshot (14) |
| 4 review card, outside any fold | PARTIAL | compact on (15) and off (tree): `button "Propose Mission"` (`#review-row-call_21_0`), "Lighthouse rollout", "Open", "accepted", standalone. No "Mission proposal" title (`find` none) and no "Ran …" fold in this chat, so the fold case was not reached |
| 5 loops pill and list | PASS | palette "Loops proof mwnxmonr" › In Sessions (opened its chat); pill `button "Scheduled loops: 2 loops active · next 1:07am"`; list "SCHEDULED LOOPS 2": "Check the build · every 5m · next 1:07am · ran 4×", "Summarise new issues · every 2h · next 1:17am · ran 1×" (16) |
| 6 Mission Control | PASS | sidebar › Mission Control: row `button "Lighthouse rollout"`, repo "C:\\Users\\dashi\\.daemon-zgx-…", progress "—", "Nov 20, 2026 at 12:58 AM" (17) |
| 7 stderr | PASS | `zgx-stderr.log`: no design lint and no error from `plugins-builtin/droid/`. Design lint only at `screens\shell\updates.luau:861`, `ds\command_palette.luau:1973` and `:1957`; `droid_archive.luau:54` is `lint[update-copy]` |

**For the next session (not fixed):**
- **Item 4's card is not there as briefed.** This build shows a row `Propose Mission` · "Lighthouse rollout" · "Open" · "accepted", not a card titled "Mission proposal" with a state. Check Factory's label for the review (where the desktop app takes it from) before the brief's wording is kept or changed. The fold case (a "Ran …" group around the proposal) still needs a chat that has one.
- **Item 2's first level reads "Autonomy off", not "Off".** The brief's expectation needs its wording corrected, or the label checked against Factory's.
- **Item 1 needs a way to tell two "Bench lead" rows apart.** The test data's older lead (R43, "1h") is still there. This check took the one marked "now" (the top row). The seeded folder list also has three other `work` rows, so pick W by its path.
- **Item 3's restore:** after a relaunch the mission chat is already the active page, so "open the mission's chat" passes without a palette step. The brief should say which one it expects.
- **Rig:** `zgx-test.ps1` (launch) holds the tool call for about 120 s even with its output redirected; run it in the background. Its `-Check` and the engine's `mcp-proxy` children: serve.ts's Droid started two `zeron-engine.exe mcp-proxy` processes (its exec sessions' MCP servers) that outlive the test zgx; they were stopped with the tree. Teardown should name them.
- **Stderr:** the shell's design lint is still there (`updates.luau:861`, `command_palette.luau:1973`, `:1957`); `ds\sidebar.luau:4304` overflow repeats; the github plugin logs "Git repository context is unavailable". No droid-plugin line.
- **Not checked:** the look of anything (the user judges); the Branch choice in New Workstream; a worktree lead (R39 item 5).

**Planning session (session 44), shots 05, 08 and 14 checked:** the card "Asker · Has 1 question for you · View Agent" with the Agents tab open by itself, the chip's "Autonomy level" with Droid's four levels and no Auto, and the relaunched mission's PLANNING header with Mission details are as reported. Item 4 is not a fault: a mission proposal is drawn as a row by design (`review-row-…`, B19d; a spec's is the card), so the brief's "Mission proposal" card was the brief's mistake; its place outside a fold is covered by `page_tests_b19d` (green, both layouts). "Autonomy off" is Droid's own label. The card named the agent "Asker" this time (R43 saw "Agent <id>"): the name follows the spawn's title once it lands.
