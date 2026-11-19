# B16: a workstream's shared folder on zgx (five parts: a to e)

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Follow `briefs/README.md`, "Every brief". Opus 5.5 at high effort, one part per builder. Code in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`, edited directly (no worktree of your own). **Do not commit**; the planning session reviews and commits. Never touch the Droid daemon on port 37643, the user's droid.exe or the installed Daemon. Launch no zgx window: unit tests, the headless page tests in `plugins::droid` and the headless Droid harness (`.claude/skills/verify-droid-harness/`) only.

Written by session 27 (2026-11-17) from `findings/5.25-shared-folder-on-zgx.md` and its section "The user's answers" (session 26; Q13 is deviation 161, already committed). The research row is ticked (HANDOFF: "B16a to B16e may be written and built").

## Sources, read first

- `findings/5.25-shared-folder-on-zgx.md` whole: what Factory does (with renderer lines), what GPUI does and where it departs, what zgx has, what the proxy must add (items 1 to 7), the hooks, the piece table, and **"The user's answers"**, which override the recommendations where they differ: **Q2** a separate "Shared files" row beside Zeron's Files row (no hook); **Q5 Zeron's words** (`ds.file_viewer.*`) wherever Zeron has a state, Factory's only where it has none (deleted, missing, the 500 cap, transfers); **Q14** downloads go straight to the Downloads folder, no save dialog (row 87 closed).
- The frozen GPUI reference: `crates/ui/src/harness/shared_files.rs`, `shared_upload.rs`, `photo_metadata.rs`, `files_panel.rs`, `shared_files_keys.rs` and their tests.
- References: `reference/zgx-droid-listeners.md` (the shared-folder reader B11 built: `shared_folder.rs`, `Folders`, `Pace`), `reference/zgx-droid-ledger.md` (the Ledger reader, `showing`/`wanted`), `reference/zgx-droid-proxy.md`, `reference/zgx-plugin-ui.md`. Run `bun docs/zgx/reference/fresh.ts --rev claude/zgx-upstream-merge-349f10` first and check what it lists as stale.
- Factory: `references/re/factory-map.md`, the unzipped `references/re/factory-re/` (`AGENTS.md`).

## Rules for every part

As B17's "Rules for every part" (`briefs/B17-roster.md`): cite Factory's line or the user's answer; new files and small hooks; v2 re-bless only when a Zeron UI file with a v2 copy is touched; build env; scratch scripts `b16<x>-*`; tests red-then-green, `plugins::droid` and `i18n_tests` in one call, crate tests, GPUI compiles; don't hand back before tests ran. Deviation rows in the same change, for: Q2 (two file rows), Q5 (Zeron's words replace Factory's), Q8 (no 60 s background pace); narrow row 81 (Q3), close row 87 (Q14) and row 88's width and folders parts (Q11), rewrite row 88's search part as "same as Factory".

Another builder may hold the cargo lock: wait, don't kill anything. A `cargo mutants` run in `C:\Users\dashi\Documents\daemon-v2-test-cleanup` is not yours.

## B16a: the files rules and reader (Rust only)

5.25's "Proposed briefs" B16a and "What the proxy and the driver must add" items 1 to 4 and 7: move `shared_files.rs`, `shared_upload.rs`, `photo_metadata.rs` and their tests into `apps/zgx/src/plugins/droid/`; a files reader on `Folders` (whole listing per shown space, cap 500; a document read on demand, retried every 15 s on error); the explorer and file-view state and ready rows per workstream (Q9 Factory's way: adds while searching go to the root, "N results", folder path on search rows, tile details; Q10 Factory's Deleted rule; Q11 the per-workstream explorer state kept in the proxy); Q7 the Code kind from the extension list the plugin sends once (`ds/syntax` `M.languages()`); Q8 pace: 15 s while the tab is drawn, none otherwise, read at once when shown again; the actions (riding `droid_call` / `droid_rule` where they can; new ones in `grants.rs` `OWN_ACTIONS`). No Luau. Ends with the published data shape and the actions written into the keep-file for B16b to e.

Stay inside `apps/zgx/src/plugins/droid/` (and `grants.rs`). The Droid driver needs nothing (5.25: the four engine calls exist). Don't edit `crates/`.

## B16b: the explorer (plugin)

The look (decided by session 27, `decisions.md`, no mockup): the list on Zeron's `ds/data_table` (Name, Modified, Kind; a header click sorts; folders open in place), grid tiles on Zeron's raised surface. After B16a. The work: 5.25's B16b: the "Shared files" panel tab and its own panel-home row (Q2), toolbar (search, Sort and Type popovers, List/Grid, the + menu), path row and crumbs, list with column headers and expanding folders, grid tiles, empty states, "Showing the first 500", the row menu, the keys in Luau (Q6, GPUI's key tests rewritten as plugin tests). Wires Migration's file chips (row 134) and Automations' "Open skills" (row 126) through `files_open_path`, closing those rows' held parts.

**Q7's extension list (session 27's call, from B16a's report):** `ui/ds/syntax/init.luau` exports no extension list (`ALIASES` is private; `M.languages()` gives ids and names only), so until one is sent nothing is Code. Add a small export there (a few lines, e.g. `M.extensions()` returning the known extensions), Zeron's own file, and have the plugin send it once with `files_languages`; re-bless the v2 guard only if the file has a v2 copy. A proxy-side copy of the list would drift from the viewer's highlighter, which Q7 rules out.

B16a's built pieces are mapped in `reference/zgx-droid-shared-files.md` (the published `droid.files[workstream]` shape, the asks, the reader).

## B16c: the open file

After B16a. 5.25's B16c: `FilesPane` with the read-only `FileTree` (`reveal` on the open file, Download in `more_menu`) beside `FileViewer`; the header (Back, crumbs, source/preview, Reload, Download, Copy, tree toggle); states and banners in Zeron's words where `FileViewer` has them (Q5); images through temp files; PDF and HTML inline in the plugin's web view (Q3; row 81 narrowed to what still can't render, checked headless where possible); Escape and Alt+Left; the tree's visibility and width kept in `zeron.store` (Q11).

## B16d: adding and downloading

After B16a. 5.25's B16d and item 5: the bridge's transfers (Preparing, Confirming with paths, Running done/total, Finished with summary and details), the Add menu's pickers, drop and paste with `files.read` added to the Droid plugin's manifest (Q12), the Replace confirm, the adding and finished bars, cancel on leaving the tab. **Downloads go straight to the user's Downloads folder** (Q14: no save dialog; a folder as a zip; a name already taken gets Factory's or the OS's numbered suffix: find Factory's `Jru` R:897353 rule).

## B16e: file links

After B16b. Q4's yes: a hook before `FileLinks.resolve` (`ui/screens/chat/session.luau:104-118`, `ui/screens/chat/lane_tab.luau:1098`) so a plugin may claim a path; the Droid plugin claims `…/spaces/<space>/docs/<path>` and opens it in Shared files (Factory's `Vwn` R:200293, R:905905).

## Report (each part)

The files changed and why, each behaviour's Factory line or the user's answer, deviation rows added or changed, each test's result, what is left, and the keep-file (`briefs/keep/B16<x>-keep.md`).

## Status

- 2026-11-17, session 27: brief written. **B16a committed** `56356959` (170 passed in `plugins::droid` + `i18n_tests`; deviation 162 added, 130 extended). Its keep-file is `reference/zgx-droid-shared-files.md`. Left for later parts: Q7's extension export (B16b), images/PDF/HTML bytes (B16c), transfers, zip, Downloads and `can_add` while adding (B16d), links (B16e); deviation rows for Q2, Q5, 81, 87, 88.
- 2026-11-17, session 31: **B16b committed** `bfd88186` (session 30's builder stopped before its test; session 31 wrote `page_tests_b16b.rs`, fixed five Luau bugs it found, added rows 167 and 168, updated 126 and 134). Notes in `reference/zgx-droid-shared-files.md`. Next: B16c (the open file), B16d (additions, downloads, transfers), B16e (links).
- 2026-11-18, session 32: **B16c committed** `9805a8e8` (194 passed in `i18n plugins::droid`; new page test red on the stub). Rows 81 narrowed, 88 updated (width open: the user's word), 177 added. Notes in `reference/zgx-droid-shared-files.md`. Next: B16d, B16e.
- 2026-11-18, session 32: **B16d committed** `7b9b4383` (197 passed in `i18n plugins::droid sdk_copies`; new page test red on the old tab; proptest for Downloads' names). Rows 86 and 87 updated (87 closed on zgx). Q12 needed no new grant. Notes in `reference/zgx-droid-shared-files.md`. Next: B16e.
- 2026-11-18, session 32: **B16e committed** `7f12752e` (297 passed in `i18n plugins::droid plugins::grants sdk_copies zeron_v2_is_in_step chat:: chip_copy`; new page test red with the claim set aside). No deviation row (Factory's behaviour). **B16 is done**; none of B16b to B16e is seen in the app yet.
