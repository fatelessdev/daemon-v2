# Short recheck (session 43): R42's fixes and the attention card

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R42-in-app-check.md` whole first (its Result and the planning session's note), and through it R41, R40, R39 (with its "Rig changes for R40") and R26.** Their Rules, Paths, Start, rig steps and End stand. The build is `daemon/droid` at HEAD; only Luau and test files changed since R42's binaries. If `zgx-test.ps1` refuses them, stop and report.

What changed since R42: New chat (or Ctrl+N) on a new-chat page already shown turns Mission off (`e95ffc0e`); `loops.luau` keeps to the spacing tokens (`8aaad7a1`).

**Rig notes from R42 (use them):**
- Run `zgx-test.ps1`'s launch with its output to a file (`> launch.txt 2>&1`) or in the background: it holds the caller's stdout while zgx runs, and the tool call stalls for its whole timeout otherwise.
- After a relaunch the last chat comes back active; switch to another chat before "opening" one from the palette.
- Escape twice closes the palette (once leaves its overlay over the window).
- A session opened from the palette's "In Sessions" row becomes a **plain** chat, never a workstream lead. So item 1 makes its lead through New Workstream, the user's path.

## Items, in this order (write `checks.md` as you go)

- **Start:** as R42 (`front.ps1` after each launch, compact transcript off). Then add the seed's folder `W` as a project, exactly as R39's "Rig changes for R40" step 3 says (Settings › Projects › Add project, device `FATELESS`, `W`'s path with forward slashes, Add this folder).
- **1 (a lead made in the app, its attention card, and A):** sidebar's Workstreams "+" (hover the section title) or New Workstream: folder `work` (W), no worktree, title `Bench lead`, first message `WS_SPAWN_ASKER`; start it. Expected:
  - a `Bench lead` row in the sidebar's Workstreams section; open the lead from that row;
  - the card "Asker · Has 1 question for you · View Agent" over the message box, and the Agents tab opening by itself;
  - press View Agent: Asker's turn foot reads Droid's waiting words, not "Interrupted"; quote it, and again after 30 s. Answer "Red".

  If `WS_SPAWN_ASKER` as the first message doesn't spawn, send it again from the lead's composer once the launch has settled. If the card is missing, quote the lead's chat id from the tree and Droid's answer in the transcript.
- **2 (no Mission in New chat):** Mission Control › New Mission (don't send), then the sidebar's New chat. Expected: the access chip doesn't say Mission. Then New Mission again and Ctrl+N: same.
- **3 (stderr):** after the run, quote any `design lint` lines from the test zgx's stderr. Expected: none from `plugins-builtin/droid/`.

## Report

As R26's End. Evidence goes in `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r43-in-app/`. Stop every process you started, and run `zgx-test.ps1 -Check` last.

## Result

(not run yet)
