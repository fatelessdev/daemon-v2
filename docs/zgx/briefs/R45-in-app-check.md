# In-app check (session 45): what was never seen live, and session 45's Mission fix

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R44-in-app-check.md` whole first (its Result), and through it R43, R42, R41, R40, R39 (with its "Rig changes for R40") and R26.** Their Rules, Paths, Start, rig steps and End stand. Then read `.claude/skills/verify-droid-harness/features/zgx-app.md` whole: session 45 added three rules there (launch in the background; give what you create a name with the run's time and pick projects by path; the "Stop it" section). Follow `briefs/README.md`, "Every brief".

The build is `daemon/droid` at HEAD. Both binaries were built after the last Rust edit; session 45 changed only Luau (read at launch) and a test. If `zgx-test.ps1` refuses them, stop and report.

**Test data:** the test zgx's chat store was emptied in session 45 (old chats moved to `%USERPROFILE%\.daemon-zgx-test\old-chats-2026-11-20`; don't touch that folder). So there is no project `W` yet: add it as R39's "Rig changes for R40" step 3 says. Settings outside the chat store (compact mode, accounts) were kept.

Let `<t>` be the run's UTC time as `HHMM`.

## Items, in this order (write `checks.md` as you go)

- **Start:** as R44 (`front.ps1` after each launch, compact transcript off, project `W` added). Run the loops proof and note its `find` title.
- **1 (Mission over a plugin's page; `ce6d16f5`):** in a new Droid chat (the new-chat page), open the access chip and switch Mission on; quote the chip. Open a plugin's page (the sidebar's Automations, or Mission Control). Press the sidebar's New chat. Expected: the new chat's chip has no Mission (quote it). Then Mission Control's New Mission: expected, the new chat opens with Mission on (quote the chip). Then New chat again: Mission off.
- **2 (a lead, the sidebar section, the agent folds):** New Workstream: folder W (by its path), name `Fold lead <t>`; Start. Expected: a `Fold lead <t>` row under the sidebar's "Workstreams" and not under W's project. Send `WS_SPAWN_ASKER` from the lead's composer; answer "Red" from View Agent as R44 item 1. Then, in the lead's chat, find the turn that spawned the agent. With compact transcript **off**: quote the rows around it; Factory's fold ("Started 1 agent" or its count wording, then the agent's name) should show as its own row. Turn compact transcript **on** in Settings, come back: expected, the same fold is its own row and not hidden inside Zeron's folded "Ran …"/work group (quote the transcript's rows, `tree`). Screenshot both (`NN-folds-off.png`, `NN-folds-on.png`). Turn compact off again.
- **3 (the review row in a fold):** New Mission, send `RUN_COMMAND then PROPOSE_MISSION Fold mission <t>` (serve.ts answers the first tool it matches; if it only proposes, note it). Approve Mission. With compact on and off: expected, the "Propose Mission" row (with Open and its state) stands outside any "Ran …" fold. Quote both.
- **4 (Branch choice and a worktree lead):** New Workstream again: open the Branch field (B27, `plugins-builtin/droid/branch_field.luau`) and quote its choices. Start a lead named `Tree lead <t>` in a new worktree if the dialog offers it (else on a new branch). Expected: the lead's chat works in the worktree (quote the folder or branch the chat shows), and archiving it asks first (B27's archive guard; R38 FAILed this: quote what it asks, then Cancel).
- **5 (stderr):** quote any `design lint` lines and any script errors from the test zgx's stderr. Expected: none from `plugins-builtin/droid/`.

## Report

As R26's End. Evidence goes in `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r45-in-app/`. Stop every process you started as `zgx-app.md` "Stop it" says, list what's left, and run `zgx-test.ps1 -Check` last. Never touch the Droid on 37643 (pid 25012) or the Factory app's `droid`.

## Result

2026-11-20, Haiku 5.5 at high. Evidence `.claude/skills/verify-droid-harness/evidence/20261120T045307Z-r45-in-app/`: shots 00-28 (`NN-*.png`), the proofs as `.txt` and `tree-*.txt` files, `zgx-stderr.log` (169 lines), `serve.txt`, `launch.txt`, `check-after-launch.txt`, `loops-proof.txt`, `dryrun.txt`, `front-1..4.txt`. Stopped by pid with `taskkill /T /F`: the test zgx 18156 (and its engine 19196), and serve.ts's bun 9288 (and its Droid 21272 with its exec children and mcp-proxy engines). 37643 kept by 25012 (the user's Droid) before and after. Nothing edited, nothing committed. A Windows update dialog ("We've got an update for you", restart scheduled for 10:47 AM) sat over the window from about 10:33. I did not touch it; it covers the lower part of some shots.

| Item | Result | Proof |
|---|---|---|
| Start: compact mode off | PASS | Settings › General, `switch "Compact mode"` state unchecked (01) |
| Start: project W | PASS | Settings › Projects › Add project, FATELESS, `C:/Users/dashi/AppData/Local/Temp/verify-droid-W1VOWw/work`, Add this folder; the chat footer reads "FATELESS > work > main" (03). New Workstream lists `work C:\\Users\\dashi\\AppData\\Local\\Temp\\verify-droid-W1VOWw\\work` (@1712 in its tree) |
| Start: loops proof | PASS | `loops 82880d9e-50c3-4d78-a93d-fad76106eed9 2`, find "Loops proof mwoi7kbo" (loops-proof.txt); `front.ps1`: "cursor parked 960,26" (front-1.txt) |
| 1 Mission on, plugin page, New chat | PASS | Mission switched on in the new-chat page: chip `text "Low Autonomy"` + `text "Mission"` (04). After the Automations page (05), sidebar New chat: chip "Low Autonomy" only (06) |
| 1 New Mission from Mission Control | PASS | chip "Low Autonomy" + "Mission" (07) |
| 1 New chat again | PASS | chip "Low Autonomy", no Mission (08) |
| 2 lead's row in Workstreams | PASS | New Workstream, folder `work` (W, by its path), name "Fold lead 0453", Start: one `button "Fold lead 0453"` at the top of Workstreams, "now" (11). One match in the tree, so not also under W's project |
| 2 spawn and attention card | PASS | "Started 1 agent" then "Starting up Asker" (12). Card "Asker · Has 1 question for you · View Agent"; the Agents tab "Waiting on you" opened by itself |
| 2 View Agent: waiting words | PASS | Asker's turn: `text "Waiting for your input..."` (13, `find`). `find "Interrupted"`: nothing |
| 2 answer "Red" | PASS | `text "DONE 1. [question] Which colour? [answer] Red"`; Asker "Idle" (14) |
| 2 fold, compact off | PASS | "Started 1 agent" is its own row, a sibling of the reply text: `button "Started 1 agent"`, then `button "New agent Asker"` (15; tree-folds-off.txt) |
| 2 fold, compact on | **FAIL** | With compact on the reply holds `button "Worked for 1s"` and the DONE text only; "Started 1 agent" is not in the tree while the group is folded (16). Opened by its button, "Started 1 agent" shows beside it (17). The fold is hidden inside Zeron's folded work group, as in R39 3c |
| 2 compact off again | PASS | `button "Started 1 agent"` back as its own row (tree after the toggle) |
| 3 propose and approve | PASS, note | serve.ts's first turn only proposed: `button "Propose Mission"`, "Fold mission 0453", "awaiting approval" (18); no RUN_COMMAND row. Approve Mission: row "accepted" and `DONE {"accepted":true,...}` (19) |
| 3 review row outside a fold, compact on and off | PASS, the fold made by a second RUN_COMMAND | The first turn made no fold, so I sent `RUN_COMMAND` in the same chat after approval. Compact on: the row (`#review-row-call_11_0`) stands alone above `button "Worked for 21s"` (20, 21; tree-fold-mission-run-compact-on.txt). Compact off: the row stands alone above `button "Ran 1 command"` (tree-fold-mission-run-compact-off.txt) |
| 4 Branch choices | PASS | Branch list: `option "main current"`, `option "zeron/scripted-title"`, `button "Create branch"`, `switch "Run in a worktree"` unchecked (23). Switch on: "Worktree branch: Create a branch copy", "Lifecycle: Persistent", "Setup profile: No profiles yet", "Default: Off", "Worktree Setup Settings"; the button reads "Branch: main, in a new worktree" (24) |
| 4 worktree lead | PASS | `button "Tree lead 0453"` under Workstreams (25). The sidebar row reads "work · FATELESS · droid/tree-lead-0453"; the composer chip "Branch droid/tree-lead-0453"; the dialog said it starts "in a new worktree of ...verify-droid-W1VOWw\\work on droid/tree-lead-0453, cut from main" |
| 4 archive guard | PASS | Row menu › Archive: dialog "Delete worktree", text "Archiving this session will delete its worktree.", Path `C:\\Users\\dashi\\.zeron\\worktrees\\2df74b95\\work`, Branch `droid/tree-lead-0453`, "Delete local branch" unchecked, Cancel and "Delete worktree" (27). Cancel: the lead stays in Workstreams and its tab stays (28). R38's FAIL 4 not seen |
| 5 stderr | PASS | `zgx-stderr.log`: no line from `plugins-builtin/droid/`. Design lint only at `screens\shell\updates.luau:861`, `ds\command_palette.luau:1973` and `:1957`. Not droid: `screens\shell\droid_archive.luau:54` (`lint[update-copy]`), `ds\sidebar.luau:4304` overflow, `ds\activity.luau:1146` zero height |

**For the next session (not fixed):**
- **Item 2, compact on: the fold is hidden.** Zeron's work group ("Worked for 1s") folds "Started 1 agent" away until it is opened. Check Factory's fold rule (the desktop renderer: where a spawn fold sits relative to its group) before changing the hook. Shots 16, 17.
- **serve.ts and item 3:** `PROPOSE_MISSION` answers the first turn, so the brief's combined prompt makes no `RUN_COMMAND` row. Send `RUN_COMMAND` in its own message first, or have serve.ts run the command before proposing. Shot 18.
- **Spawn name:** the fold shows "Starting up Asker", then "New agent Asker"; the name follows the spawn.
- **Not checked:** the look of anything (the user judges); the 30 s recheck of the waiting words; the mission header after approval (it read PLANNING, shot 21, not checked against Factory).
- **Rig:** `front.ps1` reported "foreground: False" while the Windows dialog was up, and that dialog covers the lower part of shots 21 to 28. The restart is scheduled for 10:47 AM on this machine (not by me). A dead chat from older test data ("Workstreams check", 699f5a53) keeps retrying "Session not found" in stderr, up to 300 s.
- **Left running:** nothing from this run. The user's Droid on 37643 (pid 25012) and the Factory app's droid (19012) were not touched.

