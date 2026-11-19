# Short recheck (session 42): R40's fixes

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R40-in-app-check.md` whole first, and through it R39 (with its "Rig changes for R40") and R26.** Their Rules, Paths, Start, rig steps and End stand. The build is `daemon/droid` at HEAD (last code commit `6ee5988a`). Only Luau changed since R40's binaries, so `zgx-test.ps1` should accept them; if it refuses, stop and report.

## Items, in this order (stop early if told to; write `checks.md` as you go)

- **Start:** as R40: `front.ps1` after each launch, the loops proof (`r26_droid.ts <P> loops <W>` prints 2), compact transcript off. Skip adding `W` as a project; no item needs it.
- **1 (bug E, `bdae131a`):** open the palette (Ctrl+K), find a Droid session through its search, and open it, as R40 did before shot 10. Expected: no "Something went wrong: duplicate virtual list child key" banner, then or later. Screenshot.
- **2 (the attention card and bug A, `9a67d6ed`):** open the lead **from its row in the sidebar's Workstreams section** (not from the palette). Send `WS_SPAWN_ASKER`. Expected:
  - the card "Asker · Has 1 question for you · View Agent" over the message box (if it's missing, quote the lead's chat id from the tree and the row you clicked);
  - the Agents tab opening by itself (`d33cc56f`).
  
  Press View Agent. Expected: Asker's turn foot reads Droid's waiting words, not "Interrupted"; quote it again after 30 s. Answer "Red".
- **3 (Plan tab, `d33cc56f`):** in Spec desk with Plan mode on, send `SPEC_REVIEW`. Expected: the Plan tab opens by itself with the spec.
- **4 (bug 6's restore):** archive "Kestrel notes", restore it from the sidebar's view menu (Archived), and at once open the palette and type `Kestrel`. Expected: no banner, and "Kestrel notes" listed once.
- **5 (bug C, `2e454282`):** New Mission, `PROPOSE_MISSION Lighthouse rollout`, then Approve Mission. Then close the test zgx, launch it again, run `front.ps1`, and open the mission's chat. Expected: the Mission details tab is open in the panel by itself. Also check that Spec desk's loops pill reads "1 loop …" (or "2 loops"): open Spec desk from its Pinned row and quote the pill.

## Report

As R26's End. Evidence goes in `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r41-in-app/`. Stop every process you started, and run `zgx-test.ps1 -Check` last.

## Result

(Filled in by the planning session.)
