---
title: zgx Droid proxy reference
kind: builder's notes (not a finding)
checked: a393ad77c65c1d53269758614fddf174bca66236
sources:
  - apps/zgx/src/plugins/droid.rs
  - apps/zgx/src/plugins/droid/bridge.rs
  - apps/zgx/src/plugins/droid/automations.rs
  - apps/zgx/src/plugins/droid/automations_bridge.rs
  - apps/zgx/src/plugins/droid/page_tests.rs
  - apps/zgx/src/plugins/mod.rs
  - apps/zgx/src/engine/mod.rs
  - apps/zgx/src/engine/rpc.rs
  - apps/zgx/plugins-builtin/droid/droid.luau
  - apps/zgx/plugins-builtin/droid/init.luau
  - crates/harness/src/droid/automations.rs
  - crates/harness/src/droid/daemon_client.rs
  - crates/harness/src/droid/mission_v2.rs
  - crates/proto/src/entities.rs
  - crates/proto/src/mission.rs
  - crates/ui/src/shell.rs
  - crates/ui/src/shell/workstreams_section.rs
---

# zgx Droid proxy reference

Where a plugin's Droid data comes from on zgx and how it reaches a page. Line numbers as of B12's commit (`a393ad77`). The proxy's other readers have their own references: a chat's session watch `zgx-droid-session-watch.md`, a workstream's listeners and the shared-folder reader `zgx-droid-listeners.md`, the Ledger's Migration tab `zgx-droid-ledger.md`.

Merged by session 14 (2026-11-15) from B6 part a's keep-file and B6 part b's; session 16 added the automations' and workstreams' reads; session 19 moved the lines to `a393ad77` and named the readers B7, B11 and B12 added.

## How a plugin hears Droid (`plugin.<id>.droid`)

- `droid.luau` `shown(action)` 203: counts the nodes reading `droid.workstreams()` / `droid.automations()` (356) and invokes `plugin.<id>.droid_watch` / `droid_watch_automations` true/false only as the count goes 0 <-> some (deferred with `ui.after(0)`). `per_team(action)` 280 does the same per workstream for `droid_watch_listeners` (332) and `droid_watch_progress` (340). The reader is `(heard:get() or {}).<field>`, `heard` = `ui.shared("plugin.<id>.droid")`, which outlives the page.
- `droid.automation.filter { query, trigger, statuses, sessions }` (`droid.luau` 416, `rule("automation_filter", …)`): `statuses` is already a list (`"active"`, `"paused"`).
- `bridge.rs` `droid_expose` 28: makes the shared (get-or-create) and the actions; `droid_publish` 318 first parses the Ledger's reports read since (`sync_progress`), then sets the shared **only for plugins in `showing()`** (`droid.rs` 434: the workstreams' and automations' watchers, the chats watched, the listeners' and the Migration tabs' plugins). A plugin that isn't showing misses publishes; each `droid_watch_*` action publishes again (deferred through `self.tasks.spawn`) when a page shows.
- Who watches the workstreams in the Droid plugin: its "workstreams" page (`init.luau` 83) and the `hook:panel.empty` place (146, `droid.workstreams()` 154). The host's sidebar Workstreams section is not the plugin's.
- Every `droid_*` action a plugin calls must be in `grants.rs` `OWN_ACTIONS` (Zeron's file, one word per action).

## The proxy's shape (`droid.rs`)

- `call` 72 (ops: `workstreams`, `workstream_open` 79 -> `Asked::Workstream{id}`, `folder`, anything else to `automations::call`); `Asked` 96 (`Session{session,title}`, `Workstream{id}`); `Opening` 227; the Proxy's field `reading: automations::Read`; `read_wanted` 320, `read_answered` 331, `opening` 349.
- `published` 412: `{ workstreams, automations, sessions, listeners, progress }`.
- The rows, `workstreams` 597: `{ id (the lead's session, or the chat's id), chat, title, agents, state, sessions, ledger }`. A listing entry (`MissionV2Listing`) has `sessionId`, `title`, `cwd`, `updatedAt`, `agents`, `spaceId`, `ledger`, `archived`. Module-level `agent_status` and `agent_name` (the roster's name: title trimmed, else "Agent {first 8}") are shared with progress.rs.
- `show_progress` 446 and `listen` 468: a plugin showing a workstream's Migration tab or listeners; both return the shared folders to start reading (`shared_folder::Start`).
- `bridge.rs` `droid_list` 240 and `droid_listed` 260: the workstreams' read, bounded at `READ_BOUND` (below); after a listing it reads the chats, publishes, and lets the listeners' and the Ledger's folders follow the new listing. `automations_bridge.rs` `open_session` 287, `resume` 320, `space_at` 338.

## The automations' read

- `automations_bridge.rs` `droid_answer` 23 (the plugin's `droid_call`), `droid_automations_list` -> `droid_automations_try(ticket)` (a call task plus a `READ_BOUND` timer task, whichever lands first wins) -> `droid_automations_landed` (`Landed::Stale | Retry{ticket,after} | Done{again}`).
- State and rules are pure in `automations.rs` (`READ_BOUND` 167 = 60 s, `RETRIES` 172, `retry_delay` 176, `Landed` 248, `read_wanted` 268, `read_answered` 277, `published`): unit-test there. `session_calls(bound, ..)` 917 (`MUTATE createChat` with `spaceId` or `deviceId`, then `BIND_DROID_SESSION` for a run or `RESUME_MISSION` with `missionMode` "v2" for a lead, `Bound` 899, then the rename).

## The workstreams' read (bounded like the automations')

- `automations.rs` `Read` is shared: `want()` (ticket, or none with one on its way and `again` set), `on_way(ticket)`, `finish()` (-> again). The automations' `read_wanted`/`read_answered` use it; so does the Proxy.
- `droid.rs` `read_wanted` 320 -> `Option<u64>`; `read_answered(ticket, Option<Json>)` 331 -> `automations::Landed` (`Stale` | `Done{again}`; never `Retry`: no retries, the GPUI section's rule).
- Retries: none of the automations' kind. The next read is `REFRESH` 30 s, the window to the front, or an unlisted session heard (GPUI `workstreams_section.rs` 40-104, a failed device keeps its listing 95-98). Factory's sidebar rows are not a react-query list: `utf` R:1058036 over `jsf` R:1071364. Deviations 129 (automations bound) and 130 (workstreams bound).
- Engine side: `ListMissionsV2` = harness `mission_v2.rs` `list_live` (paged `daemon.list_available_sessions`, then `daemon.list_opened_sessions`, each 30 s bounded); `ledger` comes from the lead's mission tag (`ledger(session)`, `"true"` or `true`).

## A Workstreams row pressed (`workstream_open`)

- Plugin: `droid.luau` `M.workstream` 438, `droid.workstream.open(id)` -> `droid_call { op = "workstream_open", id }`; `init.luau` `open` 50 and the row's `on_click` 65; `auto_page.luau` returns `parts = P` (125) so init and ledger_pane share `P.open_chat` / `P.fail` / `P.reason`. Failure words: locale `workstreams.resume_failed` ("Couldn't resume the mission: {err}", the GPUI app's; Factory has none), the proxy answering the bare reason.
- Proxy: `call` -> `Asked::Workstream{id}`; `opening(id)` 349 -> `Opening::Held(chat)` (the published row's `chat`) or `Opening::Resume{session, cwd, title}` from the listing it holds (title trimmed, blank = none); an id with no row -> `Err("not listed")`.
- `automations_bridge.rs` `droid_answer`'s `Asked::Workstream` arm 53; `resume` 320: `session_calls(Bound::Lead, ..)`: createChat (`spaceId` from `space_at` 338, else `deviceId` here), `modelOptions.missionMode = "v2"`, model none, access default (full; omitted on the wire, `entities.rs` `ChatConfig.access` skips full), then `ResumeMission {chatId, sessionId, cwd}` (engine `rpc.rs`), then renameChat, whose failure is only logged (GPUI `let _`).
- GPUI rule carried: `workstreams_section.rs` `render_workstream_row`; `shell.rs` `resume_mission`. Not carried: its fallback to the selected project on that device and the composer's model/access: the proxy can't read zgx's composer defaults (`ui/screens/chat/composer.luau` `ui.persist("chat_new_defaults")`; zgx-script `Persist` is `pub(crate)`).

## Under the proxy

- The engine call: `plugins/mod.rs` `call` -> `engine/mod.rs` `call` (waits up to `CONNECT_WAIT` 20 s for a connection) -> `engine/rpc.rs` `call`. No timeout on the zgx side; pending calls end "closed" only when the engine connection ends, which is why every proxy read has its own `READ_BOUND` timer.
- The engine's `ListAutomations` = `crates/harness/src/droid/automations.rs` `list`: `daemon.list_automations`, then one `daemon.get_automation_history` per automation, together (`try_join_all`). Each Droid call is bounded at 30 s (`daemon_client.rs` `CALL_TIMEOUT`, `call_within`); a new connection adds connect 5 s + `daemon.authenticate` (under the `SHARED` lock).

## Tests

- No headless test can hold a real `Bridge`: it needs a `WindowContext` (`plugins/mod.rs` `install` 463). Page tests (`page_tests.rs` `page_in` 21) play `plugin.droid.droid` themselves and stub the host's actions; parse heard values as JSON before comparing.
- Build commands: `zgx-plugin-ui.md`, "Build commands". Run `cargo test --locked --bin zeron-zgx -- plugins::droid i18n_tests` in `apps/zgx` (87 + 4 at `a393ad77`).
- Proxy tests: `droid.rs` helper `list` 852; `a_read_on_its_way_never_holds_the_workstreams_back_for_good` 888; `a_pressed_row_opens_its_chat_else_resumes_its_lead_from_the_listing` 917. `automations.rs` `a_lead_with_no_chat_resumes_as_the_gpui_shell_resumes_it` 981. `page_tests.rs` `pressing_a_workstream_row_opens_the_chat_the_proxy_answers_with` 191 (stubs `plugin.droid.droid_call` and `zeron.open`), `the_migration_tab_is_offered_on_a_ledger_lead_and_draws_its_report` 785.
