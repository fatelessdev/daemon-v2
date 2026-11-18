# Round check (session 32): B16, B17 and B21 in a running test zgx

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R26-in-app-check.md` whole first, then `R28-in-app-check.md`:** R26's Rules, Paths, Start, item texts and End stand word for word unless this file says otherwise. R28's paths, helpers (the worktree's `.claude/skills/verify-droid-harness/zgx/`: `zi.ts`, `shot-screen.ps1`, `front.ps1`) and its popup-capture rule also stand. Their "Result" sections are earlier outcomes.

This is the round's one in-app check (memory `in-app-check-by-haiku`): a Haiku 5.5 subagent at high effort drives the app, and the planning session checks every claim against the evidence before anything counts. The user asked for it on 2026-11-18. Check with a process list that nothing runs from `C:\Users\dashi\AppData\Local\Programs\Daemon\zeron.exe`; if something does, stop and ask. The user's own `droid.exe` processes (from `C:\Users\dashi\bin\droid.EXE`) are not yours: never stop them.

## Differences from R29

- **No frozen copy, no `ZERON_ZGX_UI`.** The engine and zgx were built from the worktree at `7f12752e` by the planning session; nobody edits the worktree during the check. Launch exactly as R26 says. Build nothing.
- **Files in the user's Downloads folder.** Item 4 makes real downloads. Record each file's full path. At the End, **move** (not delete) every file this check created there into the evidence folder, and list them.

## What this check tests (never seen in the app before)

- **B21:** a mission proposal answered after a reload reads "accepted" (R29's 11b FAIL).
- **B16b to B16e, the Shared files tab** (`reference/zgx-droid-shared-files.md`): the explorer, the open file, downloads, the add menu, and file links into the folder.
- **B17b and B17c, the Agents tab** (`reference/zgx-droid-roster.md`): the roster, an agent opened beside its lead, the message box's words.

## Items, in this order

- **Start:** R26's Start 0, 1, 2, 3 and 5 (skip 4, the trust probe). Record every id, above all `space` and `lead`.
- **1 (B21).** R26 item 11, but skip its tooltip part. What counts: after "Approve Mission", within 20 s the `role:button "Propose Mission"` row reads **"accepted"**, not "awaiting approval", and the `DONE {"accepted":true` reply appears. Quote the row's tree line at 5 s and at 20 s, and take a screenshot. Then press the row: the Plan tab opens read-only; close it.
- **2 (B16b, the explorer).**
  - Open "Release train" as in R26 item 19: Sidebar → `#droid-workstreams` → `role:button "Release train"` → the lead's chat.
  - On the side panel home, quote the Droid rows top to bottom with their key letters. Expected order: Agents (G), Migration (M), Shared files (D), Automations (A).
  - Press `#droid-open-files`. Within 20 s a tab "Shared files" shows `#droid-files-explorer` listing the folders `ledger` and `listeners`. Quote the rows' tree lines and take a screenshot.
  - Click the `ledger` row, then `key Enter` (a folder opens on Enter or a double click). Expected rows: `plan.md`, `progress.json`, `promise.md`, each with a Modified time and a Kind. Quote them.
  - Type `plan` into `role:textbox "Search files"`: a result count and `plan.md`. Quote, then clear the field.
- **3 (B16c, the open file).**
  - Click the `plan.md` row: the open file (`#droid-files-open`). Its header has a back button ("Back to files"), the name `plan.md`, "Reload file", a Download button (`#droid-files-download`), Copy, and a file-tree toggle. The body shows the plan's Markdown as formatted text. Quote the header's tree lines and take a screenshot.
  - Press the tree toggle (find it by `~"File Tree"` or `~"tree"`; quote what you pressed). A tree titled "Shared folder files" shows, with `plan.md` marked active. Press `promise.md` in the tree: it opens. Quote.
  - Right-click a tree row (popup: capture it with `shot-screen.ps1`). The menu must offer "Download" and "Download folder", and **no** "New", "Rename" or "Trash". Quote what it shows, then `key Escape`.
  - `key Escape` (twice if the tree is overlaid): back to the `ledger` folder's list. Quote.
- **4 (B16d, downloads).**
  - Before anything, run `Get-ChildItem $env:USERPROFILE\Downloads | Sort-Object LastWriteTime | Select-Object -Last 5 Name, Length, LastWriteTime` and quote it.
  - Open `plan.md` again and press `#droid-files-download`. Within 10 s a new `plan.md` appears in Downloads; if that name was taken, `plan (1).md`, never an overwrite. Quote the listing and the file's first line.
  - Press Download again: another new file with the next number, for example `plan (1).md` or `plan (2).md`. Quote.
  - In the tree's row menu (item 3), press "Download folder" on `plan.md`'s row. A bar reading "Preparing…" or "Downloading…" may show (capture it if you can). Within 20 s `ledger.zip` (or `ledger (1).zip`) appears. Quote `tar -tf <that zip>`; expected: the three ledger files.
  - If the menu can't be reached, record BLOCKED with what you tried, and go on.
- **5 (B16d, the add menu).** Back in the explorer, press `#droid-files-add` (+, "Add to shared folder"). A menu shows "Upload files…" and "Upload folder…". Capture it as a popup and quote it. `key Escape` and **pick neither** (they open the system's file picker, which you can't drive). Adding itself is not covered by this check.
- **6 (B16e, file links).**
  - In the lead's chat composer send exactly this (put the seed's `space` id in the first link): `links: [the plan](C:/t/.factory/spaces/<space>/docs/ledger/plan.md) and [elsewhere](C:/t/.factory/spaces/00000000-0000-4000-8000-000000000000/docs/ledger/plan.md)`.
  - Wait for the echo reply. Click `role:link "the plan"`, the reply's if it has one, else your message's; say which. Expected: the Shared files tab comes forward with `plan.md` open. Quote and take a screenshot.
  - Click `role:link "elsewhere"`: the Shared files tab does not change. Say whatever else happens.
- **7 (B17b, B17c, the Agents tab).**
  - Back on the lead's panel home, press `#droid-open-agents`. Within 20 s the tab "Agents" (`#droid-agents`) lists "Builder" and "Sentry triage" under group headers. Quote the headers and rows, and take a screenshot.
  - Quote the lead's composer placeholder; expected "Message the orchestrator…".
  - Press "Builder": Builder's chat opens **beside** the lead's, in two panes. Quote the route or panes. Builder's composer placeholder should read "Message this agent…" (focus its pane if needed). Take a screenshot.
  - Go back to the lead alone through the sidebar's "Release train" row.

Every other R26 item is not re-checked.

## Report

As R26's End. Give the table (item, PASS / FAIL / BLOCKED, one line of proof, screenshot names). Then each bug with how to reproduce it, what you were unsure of, the processes you started and stopped (stop only the zgx, engine and serve.ts you started, by pid; never an engine by path alone), the pid on 37643 before and after, and the downloads you moved. Evidence goes in `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r30-in-app/` (`NN-<item>.png`, `checks.md`). If you get stuck, `SendMessage` to `main` with the question and end your turn.

## Result

2026-11-18, session 32; run by a Haiku 5.5 checker (the second run; the first stopped because the installed Daemon's engine, pid 9984, was running, and the user had it stopped). Evidence: the zgx worktree's `.claude/skills/verify-droid-harness/evidence/20261118T034111Z-r30-in-app/` (`checks.md`, shots, and the moved downloads `plan.md`, `plan_1.md` and `ledger.zip`). `-Check` passed at the start and the end. Port 37643 was held by the user's droid 25092 before and after. The planning session looked at 01f and 05 itself; the rest are the checker's word plus its quoted tree lines.

| Item | Result | Proof / note |
|---|---|---|
| 1 (B21) | **FAIL** | after Approve Mission and `DONE {"accepted":true,…}`, `#review-row-call_8_0` "Propose Mission" still reads "awaiting approval" at about 36, 44, 53 and 65 s (01f checked). B21 `c192c060` did not fix this route in the app. **Diagnosed:** the app's engine was stale, built before B21 (the build ran `-p zeron-engine`, which builds the library only; the binary is `-p zeron --bin zeron-engine`). Every engine loop and the headless card pass on current sources. The worktree's `scripts/zgx-test.ps1` now refuses an engine or zgx older than its sources. To see in the next in-app check. |
| 2 (B16b) | PASS | home rows G, M, D, A in that order; `ledger` and `listeners`; inside `ledger`, `plan.md` and `promise.md`; the search for "plan" finds 1 result. `progress.json` is hidden on purpose (Factory's `VNo`, files.rs), not a bug. |
| 2/5 look | **bug, fixed** `d3fff3dd` | "This folder is empty" drew under the rows (05 checked): the open-file pane built for the presence's "" key. |
| 3 (B16c) | PASS, with one bug | header, Markdown body, tree, opening `promise.md` from the tree, and the menus (no New, Rename or Trash). **Escape doesn't leave the open file in the app** ("Back to files" does). **Fixed** `6de8c7bc`: a click on the file's body (not focusable) took the focus out of `#droid-files-open`, so its `on_key` never saw Escape; the column now takes the focus. Headless test extended (red without the fix). Not yet seen in the app. A file row's menu has Download and a folder row's has Download folder: R30's text was wrong to expect both on a file. |
| 4 (B16d) | PASS | `plan.md`, then `plan (1).md` (no overwrite); "Download folder" on `ledger` gave `ledger.zip` holding `plan.md` and `promise.md`. The bar wasn't caught. |
| 5 (B16d) | PASS | + menu: "Upload files…", "Upload folder…" |
| 6 (B16e) | PASS | "the plan" opened Shared files at `plan.md`; "elsewhere" changed nothing |
| 7 (B17b, B17c) | PASS, one note | Agents: "Idle" with "Runnermwlkn09i", "Builder", "Agent 681df045". The seed's listener shows as "Agent 681df045", not "Sentry triage": a title Droid didn't keep, or the roster's name rule; not traced. Lead "Message the orchestrator…"; Builder opened beside the lead with "Message this agent…". |

Look note from the checker: the tree menu's "Copy Relative" label is cut by its shortcut (Zeron's menu).
