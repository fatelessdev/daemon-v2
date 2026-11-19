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

2026-11-19, Haiku 5.5 at high. Evidence `.claude/skills/verify-droid-harness/evidence/20261119T153914Z-r41-in-app/`. 37643 kept by 26896 (`-Check` PASS after each launch and at the end). The planning session checked shots 10 and 23 itself. Per the user, nothing found here was fixed in session 42.

| Item | Result | Proof |
|---|---|---|
| Start: compact transcript off | PASS | 01 |
| 1 duplicate-key banner (E, `bdae131a`) | PASS | palette find "kestrel" opened "Kestrel notes", then all four "Spec desk" rows: no banner (03, 05) |
| 2 attention card, A | BLOCKED | the seeded lead `5554544d` never showed in the Workstreams section, after its wake (Droid accepted the message) and ~105 s more; the palette had no row for it either. 2's card, View Agent and A's waiting words not reached |
| 3 Plan tab opens by itself (`d33cc56f`) | PASS | on a new Droid chat (not Spec desk), Plan mode on, `SPEC_REVIEW now`: card "Release checklist · Awaiting review" and the Plan tab open by itself, Approve Spec (10, checked) |
| 4 palette after restore (bug 6) | PASS, caveat | archived and restored a "Kestrel notes" (the row's Unarchive), palette "Kestrel": no banner, that chat listed once (16). Three other "Kestrel notes" chats from earlier runs are in the test data |
| 5 New Mission, Approve, header 5 s later | PASS | Mission details tab open by itself, "Progress Log: Mission accepted" (19, 20). The header reads "Lighthouse rollout" but its state stays "AWAITING INPUT" |
| 5 Mission details after relaunch (C, `2e454282`) | **FAIL** | the accepted chat ("Scripted title", "Propose Mission Lighthouse rollout · Open accepted") shows **no mission header and no panel** (23, checked). R40 still had the header after a relaunch |
| 5b opener's log line | n/a | none found, as expected: `2e454282` removed `964d0bec`'s print |
| 5 loops pill | BLOCKED | no row opens the proof session `c5c4ed36`. The other MAKE_LOOPS chat (`ab4ae300`) reads "Scheduled loops: 2 loops active · next 9:49pm" (21), not counted |

**For the next session (not fixed, the user's word):**
- **C still fails, and worse than R40:** after a relaunch the accepted mission's chat has neither the Mission details tab nor the header. Repro: New Mission, `PROPOSE_MISSION Lighthouse rollout`, Approve Mission, close the test zgx, launch it again, open the chat from the palette (search "PROPOSE_MISSION", the "Scripted title" row). Check first whether the chat opened is the orchestrator's (the header's hook is `chat.transcript.head`, so a missing header means the plugin doesn't see a mission there at all), then the opener.
- **A seeded lead never reaches the Workstreams section:** `r26_seed.ts 7042 <W>`, launch, wake the lead (`b5_wake_lead.ts`, scripted `WS_SPAWN_RUNNER`): no row, no palette hit. Either the app doesn't pick up a workstream Droid creates after the engine starts, or the rig's seed isn't a workstream Daemon lists. R40's lead did show. Blocks the attention card and A's recheck, so do this first.
- **Mission header state:** after Approve, the title changes but the state stays "AWAITING INPUT". Check Factory's header states.
- **New chat starts with Mission on** (the Access menu, chip "Low Autonomy Mission"). Check against Factory's default.
- **The palette keeps its query between opens** (the second Ctrl+K showed "spec deskspec desk"). Check Factory's palette.
- **Stderr, new:** design lint at `screens/shell/updates.luau:861` (`color = "#000000"`) and `plugins-builtin/droid/lead_cards.luau:129` (`pb = 6`, `gap = 6`); github plugin "Git repository context is unavailable"; a dead chat's watch "Session not found" retried up to 64 s. Known: `ds/sidebar.luau:4300` overflow by 27.3.
- **Rig:** the wake script's import path pointed at a removed worktree (the checker used a copy in its scratchpad); fix `b5_wake_lead.ts`. The loops proof session has no row to open, so item 5's pill check needs a chat the app lists.
