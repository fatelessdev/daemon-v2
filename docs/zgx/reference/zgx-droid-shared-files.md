---
title: zgx Droid, the Shared files tab (B16a proxy, B16b plugin)
kind: builder's notes (not a finding)
checked: bfd881862e8ebe3d8a7dbae49eaadb29b17bc738
sources:
  - apps/zgx/src/plugins/droid/files.rs
  - apps/zgx/src/plugins/droid/files_bridge.rs
  - apps/zgx/src/plugins/droid/shared_files.rs
  - apps/zgx/src/plugins/droid/shared_folder.rs
  - apps/zgx/src/plugins/droid/shared_upload.rs
  - apps/zgx/src/plugins/droid/photo_metadata.rs
  - apps/zgx/src/plugins/droid/listeners_bridge.rs
  - apps/zgx/src/plugins/droid/bridge.rs
  - apps/zgx/src/plugins/droid/automations_bridge.rs
  - apps/zgx/src/plugins/droid.rs
  - apps/zgx/src/plugins/grants.rs
  - apps/zgx/plugins-builtin/droid/files_tab.luau
  - apps/zgx/plugins-builtin/droid/files_keys.luau
  - apps/zgx/plugins-builtin/droid/files_link.luau
  - apps/zgx/plugins-builtin/droid/droid.luau
  - apps/zgx/plugins-builtin/droid/init.luau
  - apps/zgx/ui/ds/data_table.luau
  - apps/zgx/ui/ds/syntax/init.luau
  - apps/zgx/ui/droid_files_fixture.luau
  - apps/zgx/src/plugins/droid/page_tests_b16b.rs
---

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. What B16a built in the Droid proxy for the Shared files tab, for B16b to B16e. The Factory lines behind each rule are in the code comments; 5.25 (`findings/5.25-shared-folder-on-zgx.md`) has the research. `checked` is the worktree's HEAD; B16a's files were uncommitted then.

## Map

| File | What's there |
|---|---|
| `src/plugins/droid/shared_files.rs` | The explorer's rules (GPUI's file, its tests carried): `FileKind::of(path, &Languages)` (`dRe`), `Sort` and its six `OPTIONS`, `toggled` (`Qic`), `FolderNode::tree`/`resolve`, `folder_rows`, `search_rows`, `kind_options`, `crumbs`, `parent`, `file_name`, `natural_cmp`; Factory's moves GPUI lacked: `Explorer` (`dic`) with `moved_to` (`OKe`), `entered` (`Me`), `shows` (`Yic`), `back_from` (`Jic`); `toward` (`WAo`, a crumb's active row), `is_folder` (`$Ao`). Kind, sort and direction keys: `key()` / `of_key()`. |
| `src/plugins/droid/shared_folder.rs` | The one reader of every folder (B11). Added for the tab: `Contents` (`Text` or `Bytes { content_type, bytes }`), `want(reader, space, &[(id, version)], retry)` (on-demand reads), `contents`, `failed`, `reading`, `last_read` (`spaceDocumentLastRead`), `has_listing`, `listings` (landed count, one on its way), `mismatched`/`unmark` and `MISMATCH` (bytes that fail their size and hash: not retried by listings, only by Reload, as `Lau`). Bytes are kept only while demanded; text as before. `Document::of` is public (a find's answer). |
| `src/plugins/droid/files.rs` | The tab's state and rules: `Files { showing, tabs, languages }`; `call(op, asked)` (the asks, `OPS`); `Act`, `Op`; `show`, `wanted` (Q8 pace), `demands`, `finds_due`, `found`, `act`, `reveal` (for B16d), `published`. `space_of(listing, workstream)`. Its tests: the module's `tests`. |
| `src/plugins/droid/files_bridge.rs` | `droid_watch_files`, `droid_files_op` (the `droid_call` asks), `droid_files_listed` (after the workstreams' listing), `droid_files_folder_listed` (after a folder's listing: retries and finds), finds through `FindSharedFile` bounded at `READ_BOUND`. Its module comment is the published shape (below). |
| `src/plugins/droid.rs` | `Proxy.files`; `read_files`, `files_read`, `files_due`, `files_act` (Reload unmarks mismatches); `published()["files"]`; `showing()` includes drawn tabs; `call` routes `files_*` to `Asked::Files`. |
| `src/plugins/droid/shared_upload.rs`, `photo_metadata.rs` | Carried whole from GPUI with their tests, `#![allow(dead_code)]` until B16d calls them: every limit, reason and word of an addition, `collect`/`prepare` over local paths, photo data removed. |
| `src/plugins/grants.rs` | `OWN_ACTIONS` has `droid_watch_files`. |

## Asks (all through `plugin.droid.droid_call`, answered with nil, then published)

Every ask but `files_languages` carries `workstream` (the lead's session, as the other Droid tabs key it). A Luau table can't hold nil, so "none" is a word: `kind = "all"`, `active = ""`.

| op | fields | does (Factory) |
|---|---|---|
| `files_set` | any of `query`, `kind` (`"markdown"`…`"other"`, `"all"`), `sort = { key, direction }` (one of `sorts`), `column` (`"name"`/`"modified"`/`"kind"`: a header click), `active` (row id), `scroll` (number) | `Ie({…})`; query and kind reset `scroll` to 0 |
| `files_toggle` | `folder` | expand/collapse, that row active (`De`) |
| `files_folder` | `folder` | a crumb or a grid tile (`Me`; active: the crumb's child toward where you were, `WAo`) |
| `files_parent` | | up (`qe`); nothing while searching or at the root |
| `files_open` | `id`, `from_tree?` | open a listed file by id (`u`) |
| `files_open_path` | `path` | `openPath`: a folder is shown (search cleared, file closed), else the file is opened by path (found with `FindSharedFile`); the folder is listed now. For Migration's chips (row 134), Open skills (row 126), B16e's links |
| `files_open_folder` | `folder` | a folder crumb in the open file's header (`g`) |
| `files_back` | `view` (`"grid"` or anything else) | back (`p`): `Jic` (the grid expands nothing), or after a reveal just close |
| `files_reload` | | Reload (`v`): lists again, retries failed reads (a mismatch too), looks for a path again |
| `files_languages` | `extensions` (list, a leading dot and case ignored) | Q7: what the highlighter knows; Code = extension in it. Nothing is Code until sent |

Watch: `plugin.droid.droid_watch_files({ workstream, on })`, on while the tab is drawn (Q8: 15 s listing while drawn, none otherwise, listed at once when drawn again; what was listed stays meanwhile).

## Published: `plugin.droid.droid.files[workstream]` (only drawn tabs)

The full field list is `files_bridge.rs`'s module comment. In short: `key` (redraw on change), `space?`, `state` (`loading`/`error`/`empty`/`ready`: the body with no document), `truncated` ("Showing the first {{count}} files", 500), `can_add`, `explorer = { folder, folder_name, query, searching, results?, kind?, kinds, clear_filters, sort, sorts, expanded, active?, scroll, crumbs, parent?, add_folder, empty? ("no_matching"/"no_kind"), rows }`, `open? = { by, id?, path, name, kind, crumbs, from_tree, file_state ("present"/"deleted"/"missing"), last_version, reloading, doc? }`.

- Rows: `{ id, type, name, path, depth, modified? (Unix ms; the plugin words it, Q5), expanded, items, kind, folder_path, document }`. Grid tiles = rows of depth 0; a folder tile shows `items`, a file tile its `modified`, or `folder_path` while searching (Q9).
- `add_folder` is where an addition or drop goes ("" while searching, Q9); the drop overlay names `folder_name` ("" → "Shared files").
- `open.doc` is for Zeron's `FileViewer` (Q5): `{ path, state = "loading" | "ready" | "binary" | "error", text?, content_type?, size? }`; nil while the banner alone shows (deleted or missing with nothing read). `ready` with `text = ""` is Zeron's empty state.
- Banners are Factory's (Q5): `file_state == "deleted"` → "This file was deleted" + `last_version` ? "You're viewing its last version." : "Its contents are no longer available."; `"missing"` → "Not in the shared folder".

## For the next parts

- **B16b**: built (below).
- **B16c**: built (below, "The open file").
- **B16d**: `shared_upload.rs` and `photo_metadata.rs` are here with their tests; `Files::reveal(workstream, folder, path)` is `m` (pendingReveal); `can_add` should also go false while an addition runs (`Ye`). Not built: transfers, `files_download`, `files_add`, `files_answer`, `files_cancel`, `files_dismiss`, zip, Downloads (Q14).
- **B16e**: call `files_open_path` with the `<rest>` of a `…/spaces/<space>/docs/<rest>` link and open the tab.
- Deviation rows: B16b added 167 (Q2, the separate row, letter D) and 168 (Q5, the time words; the sort chip, the prose link chip), and updated 126 (Open skills built) and 134 (chips and folder links open the tab). Still due: Q5 for the file viewer (B16c), row 81 narrowed (Q3, B16c), row 87 closed (Q14, B16d), row 88's width/folders closed and search rewritten (Q11, Q14, B16c). B16a added row 162 (Q8) and extended row 130 (the find and the tab are bounded too).

## The plugin's tab (B16b)

| File | What's there |
|---|---|
| `plugins-builtin/droid/files_tab.luau` | `View { chat }`: the whole explorer. Toolbar (`droid-files-sort` and `-filter` menu buttons, `droid-files-view-list` / `-view-grid`, `droid-files-add` while the folder has a `space`), the path row `droid-files-path` (crumbs, `droid-files-parent`, "{n} results"), the list `droid-files-list` on `ds/data_table`, the grid `droid-files-grid` of `Surface` tiles, the body states, the footer `droid-files-capped`, the open-file stub `droid-files-open` with `droid-files-back` (B16c replaces the stub). `kept()` syncs the search and the active row with the proxy, ignoring its own echoes. Sends `files_languages` once, the first time a tab draws. |
| `plugins-builtin/droid/files_keys.luau` | `Keys.list`, `Keys.grid`, `Keys.columns(width)`, `Keys.leaves_file` (for B16c): pure, 1-based, return `{move}`, `{toggle}`, `{open}`, `{parent}` or nil. |
| `plugins-builtin/droid/files_link.luau` | `Link.KIND` ("droid-files"), `Link.tab(panel)` (key `droid-files:<chat>`), `Link.opener(panel)` → `{ path(ws, p), folder(ws, f) }`: asks `files_open_path` / `files_open_folder`, then opens the tab. |
| `plugins-builtin/droid/droid.luau` | `droid.files(ws)` (watch while drawn, `droid_watch_files`), `droid.file(op, ws, fields)` (`files_<op>`), `droid.file_languages(exts)`. |
| `plugins-builtin/droid/init.luau` | The tab kind; the panel home's "Shared files" row (`droid-open-files`, letter D) between Migration and Automations on any lead's chat; the Migration and Automations tab builders pass `panel = zeron.context("panel")` to their views. |
| `ui/ds/data_table.luau` | Daemon props `row_props(r)` (fields merged into a row's box: `ref`, `bg`, `on_press`, `on_key`) and `wrap_row(r, node)`. |
| `ui/ds/syntax/init.luau` | `M.extensions()`: every extension, alias and dotless whole name the highlighter knows, lowercase, sorted (Q7). |
| `src/plugins/droid/page_tests_b16b.rs` | Headless page tests with the real `Proxy` behind the tab (`Play`, `pump`): the explorer end to end, and the home row plus Migration's chips. |

What tripped B16b, for the next builder:

- **A double click is `on_press`'s `e.clicks`** (2 on the second press), as `ds/org_list` reads it. `on_click`'s event carries no count.
- **`zeron.context("panel")` reads nil inside a `ui.component`'s own build**: it only answers while a place builds (`zeron.tab`'s callback). Read it there and pass it down as a prop (`Link.opener(props.panel)`).
- zgx has no `navigation` role (a script error names the allowed ones); the path row is a `group`.
- A context menu wrapped round a grid tile must not be `w_full`, or each tile takes a line.
- The tree hides a button's text when it equals its label: measure a row's indent by its icon (`page_tests_b16b.rs` `icon_x`).
- `files_set` fields: `kind = ""` clears the filter (nil can't travel), `active = ""` is no row, `column` toggles as `Qic`. Toggle makes the folder active; entering a child leaves none; Parent makes the folder you left active; a crumb makes the child on the way active.
- `files_add` and `files_download` are B16d's: until then "+" and the row menu's Download answer with the proxy's unknown-op error, shown as a toast.

## The open file (B16c, `9805a8e8`)

| File | What's there |
|---|---|
| `plugins-builtin/droid/files_open.luau` | `Open.View { open, ask, back }`: Zeron's `ds/files_pane` with the read-only tree (`FileTree.lines` of `open.tree`, rebuilt in place on a listing change and moved by `revision`; `active` = the open path; `on_open` asks `files_open {id, from_tree = true}`) and Zeron's viewer (`start` = Back, `actions` = View source/preview for HTML, Reload, Copy; `own` draws `none` (banner only), `html` (sandboxed iframe in `ui.webview`'s `html`) and `pdf` (`ui.webview`'s `src`, a `file://` URL)); the deleted/missing banners above; Escape / Alt+Left / Cmd+[ back. Tree shown kept as `zeron.store("files_tree_shown")`. |
| `ui/ds/file_viewer.luau` | Daemon props `start` (a node before the name), `actions` (nodes before the menu), `own = { when(doc), view(doc) }` (a body the caller draws; kind `"own"`). |
| `src/plugins/droid/files.rs` | `open.tree = [{ path, id }]` (the folder's files, progress file left out); `doc.file` for an image or PDF (`shown_file`: the bytes in `%TEMP%/zeron-droid-files/<hash>-<len>.<ext>`, written once). |
| `src/plugins/droid/bridge.rs` | `host_pictures`: an open picture's file decoded once (`zgx_gpu::assets::decode_image`) and lent as `host:droid-file-<stem>`, put in `doc.image` (zgx refuses a plugin's images from outside its folder: `zgx-script` `lower.rs` `resolve_path`). Uses `get_mut` (indexing a `Json` would make an `open` where none is). |
| `src/plugins/droid/page_tests_b16b.rs` | `an_open_file_shows_beside_its_folders_tree_with_factorys_header`; `pump` answers a `.png` read with a real 1×1 PNG. |

Left: Download (header and the tree's `more_menu`, B16d); the tree's width can't be dragged (row 88's open part, the user's word); zh-Hans has no `files` words at all (B16b's too). Plan pictures (row 143) may hit the same image rule in the real app: `plan_pictures.luau` hands `ui.image` a temp path; check it in the in-app pass.

## Adding and downloading (B16d, `7b9b4383`)

| File | What's there |
|---|---|
| `src/plugins/droid/files_transfers.rs` | The state: `Transfers` per workstream, `AddStatus` (Preparing, Confirming {paths}, Running {done, total}, Finished {added, skipped}, Failed) and `DownloadStatus` (Listing, Running, ReadFailed, TooLarge); `view(ws)` words them as Factory's `Doc` (R:555090-555290) and `evo` (R:555328) into the tab's `transfer = { adding, add = {state, text, title?, paths?, more?, details?}, download = {state, text, note?} }`. Ops `files_add {pick | paths, folder}`, `files_answer {answer = cancel/skip/replace}`, `files_cancel`, `files_dismiss {which}`, `files_download {id | folder}`. `saved_path` gives Chromium's `name (1).ext` (proptest `a_download_never_overwrites_and_keeps_its_extension`); `zip_files` (crate `zip` 7.2, deflate only). |
| `src/plugins/droid/files_transfers_bridge.rs` | The runs (`impl Bridge`): `droid_add` as Factory's `Sau` (collect, check, prepare, list what's there, ask Replace through a oneshot, send text 4 and binaries 2 at a time through `pooled`, honour Cancel, reveal the first file and list again); `droid_download_file`/`_folder` (list all, size limits, read, zip) and `droid_save` straight to Downloads. `off_thread` is `zgx::task::latest()` + a thread. |
| `plugins-builtin/droid/files_bars.luau` | `Bars.View { transfer, ask }`: the bars at the pane's foot (ids `droid-files-preparing`, `-replace` with `-replace-cancel/-skip/-replace`, `-adding` with `-add-cancel`, `-added` with `-add-details`/`-add-dismiss`, `-add-failed`, `-download` with `-download-cancel`/`-dismiss`). |
| `plugins-builtin/droid/files_tab.luau` | The + menu asks `add {pick, folder}`; the explorer takes `on_file_drop` and `on_paste` (`e.files`; the plugin's `files` and `clipboard` grants already cover it, so Q12's `files.read` wasn't needed) with the "Drop to add to {folder}" overlay; `can_add` is false while adding. |
| `plugins-builtin/droid/files_open.luau` | Download in the header (`droid-files-download`) and Download / Download folder in the tree's `more_menu`. |
| `ui/ds/file_tree.luau` | Daemon `readonly` prop: no rename, create, move or trash, and New, Rename and Trash left out of both menus. |
| `src/plugins/droid/files_bridge.rs` | A download is abandoned when its workstream's tab is no longer shown (Factory's "Switching tabs cancels the download."). |

Test: `additions_and_downloads_show_factorys_bars_and_ask_for_each_step` (page_tests_b16b; `Play.transfers` keeps the asks, `pump` applies answer/cancel/dismiss to the proxy). Not run against a real daemon: the async runs (`droid_add`, downloads) are untested end to end; check them in the in-app pass.

## File links (B16e, `7f12752e`)

| File | What's there |
|---|---|
| `ui/screens/chat/droid_links.luau` (Daemon) | `path_in(target, space)`: Factory's `Vwn` (R:200293): `file://` and a `#…` dropped, `%XX` decoded, backslashes as slashes, "" and "." segments out; the first `spaces/<uuid>/docs`, its uuid the workstream's space in any case; the rest joined unless a segment is "..". `claim(target, chat)`: the chat's lead (itself, or an `agent` child's parent, from `sessions.now.children`) looked up in `chat.droid_spaces`; on a match sets `chat.droid_link = { n, at, lead, workstream, path }` and returns true. |
| `ui/screens/chat/session.luau`, `lane_tab.luau`, v2's `lane_tab.luau` | The hook: `if DroidLinks.claim(target, chat) then return end` before `FileLinks.resolve` (v2 guard blessed). |
| `src/plugins/droid/roster_proxy.rs`, `bridge.rs` | `Proxy::lead_spaces()` → `{ chat: { workstream, space } }` for the listing's workstreams with a lead chat here, published as `chat.droid_spaces` beside `chat.droid_leads`. |
| `src/plugins/grants.rs` | `chat.droid_link` in `SHARED_READ`. |
| `plugins-builtin/droid/files_link.luau` | `Link.follow()` (called in init.luau): a `hook:chat.transcript` place per chat; when `chat.droid_link.at` is that chat, `opener(panel, lead).path(workstream, path)`: `files_open_path`, then the tab under the lead (`Link.tab(panel, lead)`; an agent's panel is its lead's, H1). |

Test: `page_tests_b17b.rs` `a_link_into_the_leads_shared_folder_opens_shared_files_at_it` (`ui/droid_agents_fixture.luau` gained a `chat.transcript` hook and commands `link_in` (a Windows path, the space upper case), `link_other`, `link_up`). Factory's "an auto-opened link into the folder does nothing" has no counterpart: zgx doesn't auto-open links. No deviation row: the behaviour is Factory's.
