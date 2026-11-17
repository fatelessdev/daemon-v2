# Round check (session 30): B20's fixes in a running test zgx

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R26-in-app-check.md` whole first, then `R28-in-app-check.md`:** R26's Rules, Start, item texts and End stand word for word unless this file says otherwise; R28's paths, helpers and popup-capture rule stand. Their "Result" sections are earlier outcomes; don't repeat their PASSes.

The round's one in-app check (memory `in-app-check-by-haiku`): a Haiku 5.5 subagent at high effort drives the app; the planning session checks every claim against the evidence before anything counts. The user asked for this check (session 30). Check with a process list that nothing runs from `C:\Users\dashi\AppData\Local\Programs\Daemon\zeron.exe`; if something does, stop and ask. The user's own `droid.exe` processes (from `C:\Users\dashi\bin\droid.EXE`) are not yours: never stop them.

## What changed since R28 (the fixes this check tests)

- **B20b** (`06165ca2`): B3, the disabled "Request changes" in a Mission kind Plan tab has its tooltip again; B4, clicking Spec desk's row after "Start skill creation" no longer redraws an empty Create Skill dialog.
- **B20a** (`1544db79`): B1, an approved spec card has its saved-file buttons (Download, Default App, File Explorer); B2, a mission proposal answered after a reload reads "accepted"; B5, spec cards in a chat made by `/rewind-conversation` (or the create-skill chat) keep their title and answered state, read from the chat's Droid session.

## Two things differ from earlier rounds (read these twice)

1. **Builders are editing the worktree while you check.** The engine and zgx were built at `1544db79` by the planning session; build nothing. The Luau scripts zgx reads are a **frozen copy** at `1544db79`, not the worktree's `apps\zgx\ui`. Launch with the variable set in the same PowerShell call, every time (the `-DryRun`, the launch and each `-Check`):
   `$env:ZERON_ZGX_UI='C:\Users\dashi\AppData\Local\Temp\claude\243bd6fc32c2519a\a35e0863-25ec-4ea5-86c5-65a265f214ec\scratchpad\r29-frozen\apps\zgx\ui'; pwsh -NoProfile -File .claude\skills\verify-droid-harness\scripts\zgx-test.ps1 …`
   After the launch, confirm it took: `Get-CimInstance Win32_Process -Filter "Name='zeron-zgx.exe'"` shows the process; quote the zgx stderr log's first lines that name a ui path if there are any. If the window comes up without the Droid plugin (no Workstreams in the sidebar), stop and ask.
2. **A machine under load.** Two cargo builds may run beside you. Wait longer rather than declare a FAIL on timing: give each "within N s" twice its time, and say when you did.

## Items, in this order (texts are R26's; notes here change them)

- **Start:** R26's Start 0, 1, 2, 3 and 5 (skip 4, the trust probe). Record every id.
- **1** Only to open Spec desk: `ctrl+k`, `spec desk`, open the seeded Spec desk (quote the row you pressed).
- **4** As R26 (Plan mode on, `SPEC_REVIEW now`, the card and the Plan tab).
- **8 (B1)** Approve **the first card** (no comment, no Keep iterating this round): `#droid-plan-approve` → `"This chat"`. The card reads "Approved" and, **in the transcript outside any fold, three small buttons "Download", "Default App", "File Explorer"**. Quote their tree lines (role, name, box); **press none**. The `DONE {"approved":true` reply follows. Screenshot. FAIL if the buttons are missing; quote the card's whole subtree then.
- **9** As R26: press the "Approved" card; the Plan tab opens read-only (no `#droid-plan-approval`); screenshot; close it.
- **10** As R26 (turn Plan mode on again first; say whether you had to). The New chat must open with "Implement the following plan:". Go back to Spec desk.
- **11 (B2, B3)** As R26 up to the Plan tab. Then: (a) **B3** `hover` `#droid-plan-reject` ("Request changes", disabled), wait 1.5 s, popup capture (R28's rule): the tooltip reads "Add an inline comment to request changes". Quote `zi.ts windows` and the words. (b) Press "Approve Mission". **B2:** within 20 s the "Propose Mission" row reads **"accepted"** (not "awaiting approval"), and the `DONE {"accepted":true` reply appears. Quote the row's tree line; screenshot. (c) Press the row: the Plan tab opens read-only with "Lighthouse rollout" and "Features"; quote; close it.
- **15 (B4)** Back in Spec desk: `/create-skill`, Enter; press one example's "Use"; press "Start skill creation". The skill-creation chat opens with its first message ("Create a reusable skill:…") and Droid's reply. Quote; screenshot. (a) **B5's second case:** in this new chat, if any spec card shows (Spec desk's history comes with the fork), quote each card's title and state; expected "Release checklist" and its real state ("Approved"), never "Untitled specification" or "Failed / Not reviewed". If no card shows, say so. (b) **B4:** click Spec desk's row in the sidebar. Expected: Spec desk's transcript, and **no** Create Skill dialog (`find "Create Skill"` and `tree {target:"#droid-create-skill"}` both empty; quote them). Screenshot. FAIL if the dialog is drawn.
- **18 (B5)** As R26 (pin first, then `/rewind-conversation` → the row of `SPEC_REVIEW again` → Rewind). In the new chat: scroll to the top and quote **every spec card's tree line**: the first card must read "Release checklist" and "Approved" (its state from before the rewind), not "Untitled specification · Failed / Not reviewed". Screenshot (zoomed on the cards). Send nothing.

Every other item (2, 3, 5, 6, 7, 12, 13, 14, 16, 17, 19 to 26, note d) is not re-checked.

## Report

As R26's End (the `-Check` at the end also with `ZERON_ZGX_UI` set): the table (item, PASS / FAIL / BLOCKED, one line of proof, screenshot names), each bug with how to reproduce it, what you were unsure of, processes started and stopped (stop only the zgx, engine and serve.ts you started, by pid; never an engine by path alone), and the pid on 37643 before and after. Evidence: `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r29-in-app/` (`NN-<item>.png`, `checks.md`). Stuck → `SendMessage` to `main` with the question and end your turn.

## Result

2026-11-17, session 30; checked by the planning session. Evidence: the zgx worktree's `.claude/skills/verify-droid-harness/evidence/20261117T102426Z-r29-in-app/` (`checks.md`, shots). `-Check` PASS at start and end; 37643 held by the user's droid 23592 before and after. The planning session looked at 08z, 11b, 15b and 18z itself; the rest are the checker's word plus its quoted tree lines.

| Item | Result | Proof / note |
|---|---|---|
| 1, 4, 9, 10 | PASS | as R26; 10: the Plan switch was off after "This chat" (note c holds) |
| 8 (B1) | PASS | Download, Default App, File Explorer on the "Approved" card, outside the fold (08z checked: the three icons are there, very faint on the wallpaper; a look note for the user) |
| 11a (B3) | PASS | the disabled Request changes' tooltip "Add an inline comment to request changes", popup captured (11a) |
| 11b (B2) | **FAIL** | after Approve Mission and `DONE {"accepted":true,…}`, `#review-row-call_8_0` "Propose Mission" still reads "awaiting approval" at 12 s and 52 s (11b checked) |
| 11c | PASS | the row reopens the Plan tab read-only |
| 15 (B4, B5's second case) | PASS | no Create Skill dialog on Spec desk's row click (15b checked); the skill-creation chat's two cards read "Release checklist · Approved" |
| 18 (B5) | PASS | the rewound chat's card reads "Release checklist · Approved" (18z checked) |

**B2 is not fixed** by `1544db79`: the route is the same as R28's (the proposal comes back when the chat is loaded by "show the proposal", then Approve Mission). B20a's `ReadReviewInput` reads the session first; the row's state still doesn't take the answer. Needs a diagnosis (a brief of its own), not built.

Observations, not graded: zgx's stderr repeats `Droid session watch for chat 4a0fcde0… ended (… Session not found: e5dd3453…)` every 2 s for a "Release train" chat from an earlier run whose Droid session is gone (a watch retrying forever; compare Factory's handling before calling it a bug); the lint banner reads 23 findings; the rewind pick list still shows raw `<system-reminder>` rows (R28's note). The checker's `taskkill /T` on serve.ts also ended a keep-awake PowerShell under the test Droid (its own child, not the user's).
