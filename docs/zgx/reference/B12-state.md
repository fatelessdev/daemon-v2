---
title: B12 builder's handover (the Ledger's progress report as a workstream's Migration tab)
kind: builder's handover (not a finding)
checked: 920af4fe77f589cfba23940f808eb02efade2b9c (worktree `.claude/worktrees/zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`; B12's changes uncommitted on top)
sources:
  - docs/zgx/briefs/B12-ledger-migration-tab.md
  - docs/zgx/findings/5.20-ledger-progress-on-zgx.md
  - apps/zgx/src/plugins/droid/ledger.rs
  - apps/zgx/src/plugins/droid/progress.rs
  - apps/zgx/src/plugins/droid/progress_bridge.rs
  - apps/zgx/src/plugins/droid/shared_folder.rs
  - apps/zgx/src/plugins/droid.rs
  - apps/zgx/src/plugins/droid/bridge.rs
  - apps/zgx/src/plugins/droid/page_tests.rs
  - apps/zgx/src/plugins/grants.rs
  - apps/zgx/plugins-builtin/droid/droid.luau
  - apps/zgx/plugins-builtin/droid/ledger_pane.luau
  - apps/zgx/plugins-builtin/droid/init.luau
  - apps/zgx/plugins-builtin/droid/locales/en.json
  - apps/zgx/ui/droid_migration_fixture.luau
  - references/factory-deviations.md
---

# B12 state: done, uncommitted

Every brief item is built and tested. Nothing is committed or pushed. No zgx, engine or Droid daemon was launched; only `cargo test` ran.

## Status by brief item

1. **The rules in Rust: done.** `apps/zgx/src/plugins/droid/ledger.rs` (new) carries GPUI `crates/ui/src/harness/ledger.rs`'s rules and tests (parse, `bft` as `older`, last-readable `replaces`, `content()` in `Yau`'s order Ready > Unavailable > Loading > Unreadable > Missing, estimate, "Updated …" words, history times, links). `prose_tree` did not move: `prose()` rewrites each prose field to `K_e`'s allowed elements, line by line with `regex` (pulldown-cmark is no direct dependency of apps/zgx and adding it breaks `--locked`). It strips heading marks (ATX and setext) and quote `>`s (not inside a fence opened outside a quote), drops rules, makes each table row a line of its cells, leaves fences alone, drops images, unwraps strikethrough and task boxes, and rewrites links: a non-web link (a shared-folder file too) becomes its words, a PR link `[repo#N](url)`. Tests start from `prose_tree`'s inputs.
2. **The proxy: done.** `progress.rs` (new) + `progress_bridge.rs` (new), wired in `droid.rs`/`bridge.rs`:
   - It reads `ledger/progress.json`, `promise.md` and `plan.md` through B11's shared-folder reader (`READER = "ledger"`).
   - It polls at 15 s only while a plugin shows the tab (`droid_watch_progress`, counted per team in `droid.luau` `per_team`), and not otherwise.
   - It parses once per (document id, version) and keeps the last readable report per space, under the `bft` rule.
   - It publishes `progress[lead] = { state, key, working, documents, file?, report? }` with sections ready to draw.
   - It owns the 30 s clock (`droid_progress_clock`) and republishes while any tab shows.
   - Without a report, the state is unavailable, loading, unreadable or missing, in `Yau`'s order.
   - B11's `shared_folder.rs` gained `Document.updated_at`, `Listing` + `listing()`, and `settled()`; a failed listing now counts as moved (B11's two test expectations updated to match).
3. **The tab: done.** `ledger_pane.luau` (new) draws Factory's `Ksc` header (title, document chips, meter success at 100% or while working, else muted, info button with "Agent estimate of progress"), `qsc` (History, then Now with divider and "Updated …", status, summary, Active efforts opening to description and agents, Up next) and `Wsc` (loading words, or title + description, plus the report's chip when unreadable). Prose is drawn by `@ds/markdown` (small). An agent opens through `parts.go_to_session` -> `Asked::Session`; one not on the team is disabled and reads "Agent unavailable". `init.luau` registers tab kind `droid-migration` and offers **Migration** on the panel's empty page only on a Ledger lead's chat, before Automations (Factory's launcher order). Strings: `locales/en.json` `progress.*`, Factory's `missions.progress` (BFu, i18n-en.js:16368-16400).
4. **Links with nowhere to go yet: done.** Shared-folder links in prose read as plain words; the two document chips and the unreadable report's chip draw with their path on hover but can't be pressed; PR links stay ordinary web links. One row, 134. Deviation 82 carries over (chip glyphs `document` / `file-code`).

## Files changed (worktree)

- New: `apps/zgx/src/plugins/droid/ledger.rs`, `progress.rs`, `progress_bridge.rs`; `apps/zgx/plugins-builtin/droid/ledger_pane.luau`; `apps/zgx/ui/droid_migration_fixture.luau`.
- `apps/zgx/src/plugins/droid.rs`: modules; `reports` on the proxy; `published()` carries `progress`; `showing()` includes the tab's plugins; `show_progress`, `read_progress`, `sync_progress`; rows carry `ledger`; `agent_status` and new `agent_name` at module level; two row assertions and one `published()` assertion gain the new fields.
- `apps/zgx/src/plugins/droid/bridge.rs`: `droid_watch_progress` action; `droid_listed` reads the Ledger's folders; `droid_publish` syncs the reports first.
- `apps/zgx/src/plugins/droid/shared_folder.rs`: see item 2.
- `apps/zgx/src/plugins/grants.rs` (Zeron file, one word): `droid_watch_progress` in `OWN_ACTIONS`.
- `apps/zgx/src/plugins/droid/page_tests.rs`: `droid_watch_progress` and `open_tab` heard; the new page test.
- `apps/zgx/plugins-builtin/droid/droid.luau`: `per_team(action)` shared by `listeners` and the new `progress(workstream)`; header docs.
- `apps/zgx/plugins-builtin/droid/init.luau`: the tab, the Migration choice, letter M.
- `apps/zgx/plugins-builtin/droid/locales/en.json`: `progress.*`.
- `references/factory-deviations.md`: row 134 appended, nothing else touched.

## Tests

Run in PowerShell through the helper (vcvars64, `RUST_MIN_STACK=8388608`, `ZERON_DROID_DAEMON_PORT=9`):

```
pwsh -NoProfile -ExecutionPolicy Bypass -File <scratchpad>\cargo-at.ps1 <worktree>\apps\zgx test --locked --bin zeron-zgx -- plugins::droid i18n_tests
```

Result: `test result: ok. 91 passed; 0 failed` = `plugins::droid` **87 passed** (baseline 72; +15 new) and `i18n_tests` **4 passed** (baseline 4).

New tests: `ledger.rs` 10 (`the_report_parses_as_factorys_forgiving_schema`, `only_bad_json_or_a_non_object_is_unreadable`, `the_panels_states_follow_factorys_order`, `the_last_readable_report_gives_way_to_another_document_or_a_newer_version`, `a_reports_links_name_a_shared_file_or_a_web_page`, `a_reports_prose_keeps_factorys_allowed_elements`, `a_reports_prose_unwraps_what_k_e_leaves_out`, `a_reports_links_read_as_factorys`, `the_small_words_are_factorys`, `a_history_entrys_time_is_the_time_today_else_the_date_too`); `progress.rs` 4 (`the_report_is_read_only_while_a_ledger_workstreams_tab_shows`, `the_four_states_without_a_report_come_in_yaus_order`, `a_report_that_stops_parsing_keeps_the_last_readable_one`, `the_clock_moves_the_updated_label_alone`); page test `the_migration_tab_is_offered_on_a_ledger_lead_and_draws_its_report` (wanted while shown and let go after; loading, unavailable, unreadable + chip, missing in their words; ready: title, chips, estimate meter, info button, History before Now before Up next, "Updated 5 minutes ago" then "Updated just now" on the clock, Active with "1 working", an entry and an effort opening, an agent opening its session through `automation_open_session`; the empty page offering Migration before Automations, its tab `{kind droid-migration, title Migration, icon checklist, data.chat}` accepted by `surfaces::tab`, letter M; gone for a non-Ledger lead, M then inert).

## Letter

**M** for Migration. In use before: B F T S K (Zeron, `ui/screens/panel/home.luau:1220-1240`), C H (git), A (droid Automations).

## Deviation row 134 (full text)

| 134 | On zgx, a Ledger workstream's Migration tab can't open shared-folder files yet: a link in the report's prose to a file in the shared folder reads as its plain words, and the two document chips (`ledger/promise.md`, `ledger/plan.md`) and an unreadable report's own chip (`ledger/progress.json`) are drawn, with their path on hover, but can't be pressed. A GitHub pull request link stays an ordinary web link (labelled `repo#N` as Factory labels it), opened in the browser. | A file link in the prose is an inline chip and every chip opens the file in the workstream's Files tab (`onOpenFile`: `Mg.openPath` and the Files tab, R:906817; the chip `PKe`, R:557774-557780); a pull request link opens Daemon's own pull request view in the chat (`onOpenPullRequest`: `ua(url, rr.Message)`, R:906817). | zgx has no shared-folder Files tab yet, and a plugin can't open another plugin's tab: `open_tab` stamps the tab with the plugin that opens it (`apps/zgx/src/plugins/mod.rs` `open_tab`), so the droid plugin can't open the GitHub plugin's `github-pr` viewer. Closes when the Files tab lands and when a plugin can open another's viewer. | session 16 build, B12; from 5.20 (`docs/zgx/findings/5.20-ledger-progress-on-zgx.md` point 2) | in place (uncommitted) |

## The GitHub viewer

The GitHub plugin registers tab kind `github-pr` (`plugins-builtin/github/init.luau:94`) and opens it with its own `panel.open_tab` (:49, data `{url, number, session}`). The host's `open_tab` (`apps/zgx/src/plugins/mod.rs:2452`) stamps `tab.plugin = <caller>`, so a tab always belongs to the plugin that opens it, and the SDK has no way for droid to open GitHub's kind. PR links therefore stay web links: ds/markdown opens http(s) links itself (`ui/ds/markdown.luau:774-789`).

## Unverified

- Seen only headless: no zgx was launched, so the tab's look (spacing, the thin meter, chip borders, the spinner) has not been checked by eye or against Factory's screenshots in `references/ui-map/`.
- Raw HTML in a prose field is not stripped (Factory's `K_e` has `skipHtml`); ds/markdown's handling of it was not checked.
- The `prose()` rewrite is line-based, so nested structures beyond the tested cases (a table inside a list, a fence inside a nested quote) may differ from remark's tree.

## Open questions (differences from Factory with no row; not built around)

1. **No `words` field.** The brief's shape was `progress = { state, words?, report? }`; the proxy publishes the state key and the plugin words it from its locales (so the words follow the locale). Same words as Factory. OK to keep, or should Rust publish `words`?
2. **Scroll pinning not built.** Factory's `qsc` keeps the timeline pinned to the last history entry (or Now) until the person scrolls more than 2 px or clicks. zgx's `ui.scroll` has no stick-to-anchor prop that I found; building it needs measuring the entry. Build it (and how), or add a row?
3. **An agent's assignment tooltip is plain text.** Factory draws it as `K_e` compact Markdown; zgx's string tooltip can't hold Markdown (ds/tooltip frames text only). Row, or a HoverCard with Markdown?
4. **PR links have no glyph.** Factory draws a web link with an icon (the PR glyph) beside `owner/repo#N`; ds/markdown draws the link without one.
5. **Deviation 82 could narrow.** zgx has `shield-check` (Factory's promise chip icon) and `map-arrow-right` (close to Map). The chips use `document` (and `file-code` for the report) under row 82, which says Zeron has none. Use shield-check and map-arrow-right, or keep 82 as held?
6. **The type scale.** Factory's sizes (18 title, 14 status, 12 rows, 10-11 labels) are mapped to Zeron's Text styles (heading, body, caption, label). Fine as Zeron's design language, or wanted exact?
7. **A failed listing now moves what readers see** (B11's `shared_folder.rs`): needed for Unavailable (`Wau` isError). B11's tests were changed to match; the listeners' card reads the same folders. Confirm this is wanted for listeners too.

## Next steps

- Review, then commit the worktree changes (nothing is committed).
- Answer the questions above; each answer is a small change in `ledger_pane.luau` or `ledger.rs`, plus a row where it stays different.
- Check the tab by eye in a launched zgx against `references/ui-map/` once launching is allowed.
- Merge `B12-keep.md` into `reference/` (it maps the files above).
- Copy the Factory line map below into `references/re/factory-map.md` (not done here: the brief allowed edits to the deviations file only, beyond the code).

## Notes sorted

`B12-keep.md` maps the zgx code (Rust modules, published shape, plugin files, ds pieces, the tab-ownership fact, panel letters, icons, the test). `B12-notes.md` (scratch) is deleted: its zgx facts are in the keep-file, its Factory facts in the appendix below, its decisions in this file. Scratch test logs deleted.

## Appendix: Factory lines decoded for this build (R = renderer-index.js)

- `Wau` R:899302-899409: the report through `WXe({keepPolling, path})`; one parse per (space, document, version); the last readable per space, replaced unless the same document and an older version (`bft` R:897564: a shorter version string is older, equal lengths compare lexically). No document: `isPending`/`isError` are WXe's and there is no last-readable fallback. A document: read = parse ?? last readable (same id); otherwise pending, else unreadable.
- `Kau` R:899410: efforts' agents joined with the roster by session: `isWorking` = status Working; `name` undefined when not in the roster. Roster name R:902237-902243: rename, else title trimmed, else "Agent {first 8}".
- `Yau` R:899429-899531: `bgn` R:899153 (`canHostSpace` = Prem; Daemon's local folder counts as Prem, so no space id = Loading); unavailable = (no space && !canHostSpace) || isError; order Ready > Unavailable > Loading > Unreadable > Missing.
- `WXe` R:897720: a document by path; 404 = none; polls 15 s.
- Wiring R:906816-906829: `mi && activeTabId === "progress"`; `isWorking` = lead working || any working agent (R:906819); `onOpenAgent` `Uc(id,{pin})`, `onOpenFile` `Mg.openPath` + Files tab, `onOpenPullRequest` `ua(url, rr.Message)`.
- Drawing: `Ksc` R:558780 (header, clock `Joc`), `qsc` R:558409 (timeline, scroll pinning), `Gsc` R:558273 (history entry), `$sc` R:558067 (effort), `Qsc` R:557905 (agent), `Wsc` R:558689 (no report), `PKe` R:557774-557780 (chip), `K_e` R:557730 (allowed `p ul ol li a strong em code pre`, unwrapDisallowed, skipHtml; links: file -> chip, non-http -> words, PR -> `owner/repo#N`, `G0` R:310217).
- Strings: `missions.progress` = `BFu`, i18n-en.js:16368-16400. Launcher: `rightPaneV2Launcher.progress` ("Migration", "Where the migration stands", Ledger icon) listed before `.automations` (R:562799).
