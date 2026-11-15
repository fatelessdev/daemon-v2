---
title: A Ledger workstream's Migration tab on zgx (the report's rules, the proxy's published shape, the tab)
kind: builder's notes (not a finding)
checked: 920af4fe77f589cfba23940f808eb02efade2b9c (plus B12's uncommitted changes in the worktree)
sources:
  - apps/zgx/src/plugins/droid/ledger.rs
  - apps/zgx/src/plugins/droid/progress.rs
  - apps/zgx/src/plugins/droid/progress_bridge.rs
  - apps/zgx/src/plugins/droid/shared_folder.rs
  - apps/zgx/src/plugins/droid.rs
  - apps/zgx/src/plugins/droid/bridge.rs
  - apps/zgx/src/plugins/droid/page_tests.rs
  - apps/zgx/src/plugins/grants.rs
  - apps/zgx/src/plugins/mod.rs
  - apps/zgx/plugins-builtin/droid/droid.luau
  - apps/zgx/plugins-builtin/droid/ledger_pane.luau
  - apps/zgx/plugins-builtin/droid/init.luau
  - apps/zgx/plugins-builtin/droid/locales/en.json
  - apps/zgx/ui/droid_migration_fixture.luau
  - apps/zgx/ui/ds/markdown.luau
  - apps/zgx/ui/ds/progress.luau
---

# The Migration tab on zgx

Where the pieces of a Ledger workstream's Migration tab live, and how to call them. Factory's side (`Yau`, `Wau`, `Ksc`, `qsc`, `K_e`, the `missions.progress` strings) is mapped in `references/re/factory-map.md` and `findings/5.20-ledger-progress-on-zgx.md`.

## Rust (apps/zgx/src/plugins/droid/)

- `ledger.rs`: the report's rules, no I/O. Paths (`PROGRESS_PATH`, `PROMISE_PATH`, `PLAN_PATH`), `CLOCK` (30 s), `parse_progress` -> `Read`, `older` (Factory's `bft`), `replaces` (the last-readable rule), `Content` + `content()` (the five states in `Yau`'s order), the small words (`estimate_percent`, `updated`, `ago`, `history_time`, `history_full_time`, `stem_and_extension`), links (`file_target`, `pull_request`) and `prose()`: the line-based rewrite of a prose field down to what `K_e` draws (no pulldown-cmark: adding it breaks `--locked`). Its tests carry the GPUI file's and `prose_tree`'s inputs.
- `progress.rs`: `Reports` (held on the proxy as `reports`): `show(plugin, lead, on)`, `wanted(listing)` (the spaces to read at 15 s, only Ledger workstreams with a shown tab), `sync(folders, wanted)` (parses once per (document, version), keeps the last readable), `published(listing, folders, live, now)` (per lead). `report(d)` is the reader's filter (`READER = "ledger"`).
- `progress_bridge.rs`: `droid_watch_progress` (the plugin's action), `droid_progress_listed` (after each listing), `droid_progress_clock` (republishes every `CLOCK` while any tab shows).
- `shared_folder.rs` gained for this: `Document.updated_at`, `Listing { Waiting, Failed, Answered }` + `Folders::listing(space)`, `Folders::settled(space, d)`; a failed listing now counts as moved.
- `droid.rs`: `show_progress`, `read_progress`, `sync_progress`; rows carry `ledger`; `published()` carries `progress`; `agent_name`, `agent_status` are module-level (the roster name: title, else "Agent " + first 8).
- `bridge.rs`: registers `plugin.<id>.droid_watch_progress`; `droid_publish` syncs first. `grants.rs` `OWN_ACTIONS` lists it.

## The published shape (`plugin.<id>.droid`'s `progress`, by lead session)

`{ state, key, working, documents = { {kind, path, name, extension} }, file? (unreadable), report? (ready) }`; `report = { percent?, updated? ({just_now} | {ago}), status, summary, efforts = { {id, title, description, working, total, agents = { {session, name?, working, assignment} }} }, remaining, history = { {id, title, description, time?, full_time?} } }`. The doc comment at the top of `progress_bridge.rs` is the source of truth. `key` changes with everything but the clock's `updated`.

## The plugin (apps/zgx/plugins-builtin/droid/)

- `droid.luau`: `droid.progress(workstream | fn)` (via `per_team("droid_watch_progress")`, shared with `listeners`): tells the host while a node shows it; nil until listed.
- `ledger_pane.luau`: `require("./ledger_pane")(zeron, droid, parts)` -> `{ View { chat }, offered(rows, chat) }`. Ids for tests: `droid-migration-pane`, `droid-ledger-header`, `droid-ledger-documents`, `droid-ledger-estimate`, `droid-ledger-timeline`, `droid-ledger-history`, `droid-ledger-now`, `droid-ledger-active`, `droid-ledger-remaining`, `droid-ledger-empty`. An agent opens through `parts.go_to_session` (-> `Asked::Session`).
- `init.luau`: tab kind `droid-migration`; the empty page's `droid-open-migration` choice (icon `checklist`, letter **M**) before Automations, only when `ledger.offered`.
- Strings: `locales/en.json` `progress.*` (Factory's `missions.progress`, ICU form).

## zgx facts this leaned on

- A plugin can open only its own tab kinds: `open_tab` in `src/plugins/mod.rs` stamps the caller as the tab's plugin. So droid can't open the GitHub plugin's `github-pr` viewer (deviation 134).
- `ui/ds/markdown.luau`: web links open by themselves (`span.href`); the `open` prop is only for non-web links, and without it they are styled but inert.
- `ui/ds/progress.luau` `ProgressBar { value (0..1 or fn), tone ("success" | "neutral" | …), size = "thin", label }`; `@ds/status` `Spinner { size, ink }`.
- Panel letters in use: B F T S K (Zeron, `ui/screens/panel/home.luau`), C H (git), A (droid Automations), M (droid Migration).
- Icons that exist: `shield-check`, `map-arrow-right`, `checklist`, `info-circle`, `alt-arrow-down`/`-right`, `bot`, `document`, `file-code`; no `map`, no Markdown-file icon.

## Tests

`cargo test --locked --bin zeron-zgx plugins::droid` (PowerShell, vcvars64 loaded, `RUST_MIN_STACK=8388608`, `ZERON_DROID_DAEMON_PORT=9`). The page test is `the_migration_tab_is_offered_on_a_ledger_lead_and_draws_its_report` with `ui/droid_migration_fixture.luau` (state `droid_migration_fixture.mode` = "tab" | "empty", `.panel_key`).
