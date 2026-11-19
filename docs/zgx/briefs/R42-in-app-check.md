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

(not run yet)
