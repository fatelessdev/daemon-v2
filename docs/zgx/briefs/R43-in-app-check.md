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

2026-11-19, Haiku 5.5 at high. Evidence `.claude/skills/verify-droid-harness/evidence/20261119T174137Z-r43-in-app/` (`checks.md`, shots 00-13, `zgx-stderr.log`, `launch.txt`, `check-after-launch.txt`, `check-final.txt`). 37643 kept by 26896 (`-Check` PASS after the launch and at the end). Teardown: zgx 20636, its engine 17932, serve.ts 23216 with its Droid daemon 15680 and the daemon's children; nothing of mine left. Nothing fixed (no code edited). The test data gained a branch `feature/kestrel` in W (it was missing) and project W.

| Item | Result | Proof |
|---|---|---|
| Start: compact mode off | PASS | Settings › General, "Compact mode" unchecked (01); loops proof `loops 20da2de1… 2`, find "Loops proof mwnu7zux" (loops-proof.txt); `front.ps1`: "cursor parked 960,26" (front-1.txt) |
| Start: project W | PASS | Settings › Projects › Add project, FATELESS, `C:/Users/dashi/AppData/Local/Temp/verify-droid-acSvJ6/work` (02); New Workstream's working-directory list has "work C:\…\verify-droid-acSvJ6\work" (03) |
| 1 lead's row in Workstreams | PASS | "Bench lead" in the Workstreams section, made through New Workstream (folder `work`, title `Bench lead`); opened from that row (05) |
| 1 attention card | PASS, name differs | over the composer: "Agent 7a506129 · Has 1 question for you · View Agent" (06). The brief expected "Asker". The Agents tab opened by itself, "Waiting on you" (06) |
| 1 A, waiting words | PASS | Asker's turn foot "Waiting for your input..." when View Agent was pressed and again 30 s later (07, and the tree); not "Interrupted" |
| 1 answer "Red" | PASS | "DONE 1. [question] Which colour? [answer] Red"; Asker Idle; the lead's question mark gone (08) |
| 2 New Mission, then New chat | PASS | New Mission reads "Low Autonomy Mission" (09); sidebar New chat reads "Low Autonomy" (10) |
| 2 New Mission, then Ctrl+N | PASS | New Mission reads "Low Autonomy Mission" (12); Ctrl+N reads "Low Autonomy" (13) |
| 3 stderr (design lint) | PASS | `zgx-stderr.log`: design lint only at `screens\shell\updates.luau:861`, `ds\command_palette.luau:1940` and `:1956`; none from the droid plugin, no `loops.luau` line |

**For the next session (not fixed):**
- **The card names the agent by its id.** The card and the Agents list say "Agent 7a506129"; the fold says "Starting up Asker" and "New agent Asker". Check Factory's card title (where the desktop app takes the name from) before changing it. Shots 06, 07.
- **The brief's item 1 has no "first message" field.** New Workstream has one name field (placeholder "What should this workstream accomplish?", 0/120). I set the title `Bench lead` there and sent `WS_SPAWN_ASKER` from the lead's composer after Start. Say which the brief means.
- **"No worktree" was not a choice I could make.** New Workstream shows only Working directory and Branch (the branch defaulted to `main`); the Branch picker's options were not opened. R39's worktree item (base, Persistent) can't be run from this dialog as written. Check where the worktree choice lives.
- **Stderr:** R41's four `loops.luau` design lint lines are gone. The shell's remain (`updates.luau:861`, `command_palette.luau:1940`, `:1956`), plus `ds\sidebar.luau:2333` (a duration) and `screens\shell\droid_archive.luau:54` (`lint[update-copy]`, not design lint, not the droid plugin).
- **R42's Mission-chip FAIL is fixed for New chat** (item 2 above). Not checked: after a relaunch (this check did not relaunch).
- **Rig:** a `&` after a `;` in bash put the 2-minute `-Check` in the foreground and the tool moved it to the background; run `-Check` as its own command, output to a file. Git Bash's `taskkill /PID` fails (path conversion): use `//PID … //T //F`. Inspector targets need the role: `role:button "Name"`, since `button "Name"` matches nothing. `shot-screen.ps1` warns "covered at (0,1078)-(1920,1138) by explorer" on every capture though no chip was covered (the window ends at 1080): check whether that warning is a false positive.

**Planning session (session 43), shots 06 and 13 checked:** the card, the Agents tab by itself, the Workstreams row and the plain chip after Ctrl+N are as reported. "Agent 7a506129" is the roster's fallback name for a spawned session with no title yet, which session 33 traced to Factory's own fallback (`Tcu`, `missionV2Agents.fallbackAgentName`; `droid.rs` `agent_name`); whether Factory's card later takes the spawn's "Asker" is unchecked: read Factory's card name source before changing anything. The brief's "first message" was wrong (New Workstream has one field); later briefs send the spawn from the lead's composer.
