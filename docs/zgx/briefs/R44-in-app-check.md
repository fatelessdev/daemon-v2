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

(Not run yet.)
