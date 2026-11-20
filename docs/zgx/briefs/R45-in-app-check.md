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

(The checker writes it here.)
