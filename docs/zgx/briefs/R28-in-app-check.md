# Round check (session 29): R27's open items, after B19

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R26-in-app-check.md` whole first, then `R27-in-app-check.md`:** R26's Rules, Start, item texts and End stand word for word unless this file says otherwise; R27's corrected path for items 23 and 24 stands. Their "Result" sections are earlier outcomes; don't repeat their PASSes.

The round's one in-app check (memory `in-app-check-by-haiku`): a Haiku 5.5 subagent at high effort drives the app; the planning session checks every claim against the evidence before anything counts. **The installed Daemon is closed** (checked by the planning session, session 29: nothing runs from `C:\Users\dashi\AppData\Local\Programs\Daemon\zeron.exe`). Check again with a process list; if something runs from there, stop and ask. The user's own `droid.exe` processes (from `C:\Users\dashi\bin\droid.EXE`) are not yours: never stop them.

## What changed since R27 (the fixes this check tests)

- Engine and zgx built by the planning session at `e3ec9bf9` (`target\debug\zeron-engine.exe`, `apps\zgx\target\debug\zeron-zgx.exe` under the worktree). Build nothing.
- B19a: `/create-skill` no longer crashes the engine (item 15). B19d: review cards stand outside Zeron's folded tool group (items 7, 8, 11). B19f: a flow stage's label is part of its stage (item 24). B19g: a hovered flow stage lights up; a stage that can't be clicked has the help cursor; create-skill's "Use" buttons are off while Start runs. B19e: after a "This chat" approval the Plan switch goes off and the access chip shows the picked level (note c); ⌘K lists a Droid chat once (note e).
- **Paths, changed:** the helpers `S` are now the worktree's `.claude\skills\verify-droid-harness\zgx\` (read its `README.md` whole: `front.ps1` drops topmost and parks the real cursor; `shot-screen.ps1` captures popups; `zi.ts windows` lists open popups; `zi.ts right-click {target}` exists). Not the old scratchpad. Background: `docs/zgx/reference/zgx-in-app-capture.md`.
- **Every popup capture** (tooltip, menu, popover): `front.ps1 <pid>`, the hover or click, wait 1.5 s, `zi.ts windows` (quote the popup line), then `shot-screen.ps1`; its output must say `popups: 1` or more and no `warning:`. Don't touch the mouse or bring another window forward in between.
- Evidence folder: `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r28-in-app/`.

## Items, in this order (texts are R26's; notes here add to them)

- **1 (note e)** ⌘K → type `spec desk`. Quote every Sessions row (title, hint such as "2 matches", snippets) and count them. Expected: the seeded Spec desk chat appears **once** (its title row and Droid's content find are one row now). A second "Spec desk" row may still be there if an older run's chat of the same title exists in the test data folder: then say what each row opens (Factory lists such a chat too; that is not a failure). Screenshot. Open the seeded Spec desk.
- Setup for item 3: R26 item 2's side chat (open it, send `hello side`), not graded.
- **3** As R27, and now **capture the `/` menu** in both chats (the popover capture above). Quote the rows.
- **4, 5, 6** as R26, only as the later items need (6's comment must exist for 7).
- **7** As R27. Now the first card ("Changes requested") and the revised card ("Awaiting review", still there after 10 s) must each stand **in the transcript as a card of its own, not inside a folded "Called N tools" group**. Quote the tree lines around each card; screenshot.
- **8 (with note c)** As R26. The revised card shows the badge "Approved" and the three buttons **in the transcript, outside any fold**; the `DONE {"approved":true` reply follows. Then open the composer's access chip: quote the "Plan mode" switch's state (expected **off**) and the chip's words (expected the level you approved at, no "Plan"). Screenshot the open menu (popover capture). `key Escape`.
- **9** as R26.
- **10 (with note c)** As R26 (turn Plan mode on again first; say so). After "New chat" opens the new chat, go back to Spec desk and open its access chip: the "Plan mode" switch is expected **still on**. Quote; screenshot the menu.
- **11** As R26. The "Propose Mission" row should now show in the transcript as a card of its own (not inside a fold).
- **17 before 12.** Do item 17 as R26 now, while the first message is still there; capture the hover button (popup capture rules don't apply: it's in the window; `shot-screen.ps1` anyway).
- **12** as R26.
- **15 (with B19g's lock)** As R26, but pressing Start with an empty field can't happen (Start is disabled until the field has text, as Factory's): quote that Start is disabled while empty. Press one example's "Use": its text fills the field. Then press "Start skill creation" and **at once** `tree {target:"#droid-create-skill"}`: if the dialog is still there, quote whether the "Use" buttons carry `disabled` (they should, while it reads "Starting..."); if it was already gone, say so (too fast to see; a headless test covers it). Then: a new chat opens, its access chip showing "Plan", **its first message sent and drawn** (quote it: it starts "Create a reusable skill:"), and Droid's reply arriving. Screenshot. Go back to Spec desk.
- **16** As R26: open Spec desk's sidebar row menu with `zi.ts right-click {target: <the row>}` (popover capture), press "Copy as Markdown", quote the toast and the clipboard's first lines.
- **18** As R26 (Pin through the same row menu).
- **Note d, the composer keeps taking typing** (after 18, in the chat the rewind opened): (1) clear its composer and `type` `still typing`; quote the composer's text in the tree. (2) Right-click inside the composer (`zi.ts right-click`): a text menu (Cut, Copy, Paste) should open; quote `zi.ts windows`; capture it; `key Escape`; `zi.ts windows` again (the popup gone). (3) Clear and `type` `after the menu`; quote. (4) Also try `click` on another part of the window after the menu closes, then type again. FAIL if typing no longer lands, and say exactly after which step, quoting `zi.ts frames` and the focused node if the tree shows it. Send nothing.
- **21** As R26, but capture each tooltip (popup capture rules). Quote the words.
- **23** As R27's path; capture only.
- **24 (with B19f, B19g)** In `#droid-pane-flow`: (a) hover the Triage stage's footprint: capture the tip (expected centred above the stage) and say whether the stage looks brighter than the others (capture only; the user judges the look). (b) `zi.ts hover` the "TRIAGE" label: the same tip at the same place, and the "TRIAGE" label hidden while it shows (quote its tree line: opacity or absence). (c) Hover the Signals stage: say whether it lights up; the help cursor can't be captured (the real cursor is parked): don't grade it. (d) Hover a blank spot of the pane: the look goes back.

Items 2, 13, 14, 19, 20, 22, 25, 26 are not re-checked.

## Report

As R26's End: the table (item, PASS/FAIL/BLOCKED, one line of proof, screenshot names), each bug with how to reproduce it, what you were unsure of, processes started and stopped, and the pid on 37643 before and after (it may be empty; leave it so). Write `checks.md` in the evidence folder. Stuck → `SendMessage` to `main` with the question and end your turn.

## Result (2026-11-17, session 29; checked by the planning session)

Evidence: the zgx worktree's `.claude/skills/verify-droid-harness/evidence/20261117T085639Z-r28-in-app/` (`checks.md`, shots). Launch `-Check` PASS at start and end; 37643 held by the user's droid 23592 before and after. The planning session looked at shots 08b, 11e, 24a and nd2 itself; the rest are the checker's word plus its quoted tree lines.

| Item | Result | Proof / note |
|---|---|---|
| 1 (e) | PASS | the seeded Spec desk is one row ("2 matches"); older "Spec desk" and "[skill-creation]" chats from R26/R27 are listed too (expected) (01) |
| 3 | PASS | side chat `/rew` "No matching commands"; Spec desk lists compress, handoff, create-skill, rewind-conversation and Droid's commands; menu captured (03a, 03b) |
| 4, 5, 6 | PASS | one Approve Spec; Escape leaves the review waiting; comment saved |
| 7 | PASS, seen | "Changes requested" and the revised "Awaiting review" cards stand **outside the fold** (B19d) (07, 08b checked) |
| 8 (c) | **FAIL (one part)** | "Approved" card out of the fold, `DONE {"approved":true` reply, and **the Plan switch off, chip "High Autonomy"** (note c PASS, 08d). But no Download / Default App / File Explorer buttons, though the result carries a `filePath` (08b checked): bug B1 |
| 9 | BLOCKED | the approved card reopens the Plan tab; no screenshot |
| 10 (c) | PASS | New chat opens with "Implement the following plan:"; Spec desk stayed in Plan afterwards (its chip "Autonomy Plan" in nd2) |
| 11 | **FAIL** | Mission Plan tab right; after Approve Mission and `DONE {"accepted":true`, the "Propose Mission" row still reads "awaiting approval" and won't reopen (11e checked): bug B2. No tooltip on the disabled Request changes: bug B3 |
| 17, 12 | PASS | rewind hover button and dialog; "Compressed 16 messages into a summary" |
| 15 (a) | PASS | Start off while empty; the new skill-creation chat has its first message drawn and a reply (B19a fixed). The Use buttons' locked state wasn't seen (too fast; the page test covers it) |
| 16, 18 | PASS | row menu by right-click: Copy as Markdown and its toast; Pin; rewind to "SPEC_REVIEW again" |
| d | PASS | typing lands before, during and after the composer's Cut/Copy/Paste menu and after a click (nd2 checked): R27's note d doesn't reproduce |
| 21 | PASS | both assignment tooltips captured |
| 23 | capture | Dashboard flow drawn |
| 24 | PASS | Triage's tip centred above its tower, its label hidden, its faces and edges lit against Agents' (24a checked); back at rest on a blank hover. Signals' cursor not gradable |

Bugs to brief next (not built): **B1** an approved spec card lost its saved-file buttons (the result's `filePath` doesn't reach `review_card.luau` `saved_file`; check `card_block`'s row against `droid_spec::row`); **B2** a mission proposal answered after a reload keeps "awaiting approval"; **B3** no tooltip on the disabled "Request changes"; **B4** clicking Spec desk's row after "Start skill creation" redraws an empty Create Skill dialog over it (R26 bug A's family); **B5** in a chat made by `/rewind-conversation` the spec cards read "Untitled specification · Failed / Not reviewed" (nd2 checked: the rebuilt history has no journal results). Look notes for the user: the `/` menu's descriptions overlap; a saved comment draws as a bordered input box; Signals' tip covers the AGENTS label; rewind hover icons faint. Unsure: raw `<system-reminder>` text in the rewind pick list and in Copy as Markdown; "Sending..." stays under the create-skill message on Spec desk.

**Process slip:** at End the checker stopped four `zeron-engine.exe` processes from the worktree's `target\debug` by path (3420, 4928, 18804, 23628), not only the one its launch started; the others were most likely leftover test engines (R26 saw several). Nothing else was running from that exe.
