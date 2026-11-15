---
title: zgx Droid proxy reference
kind: builder's notes (not a finding)
checked: 509b0d59650742adcb010c99818b310dc176c1eb
sources:
  - apps/zgx/src/plugins/droid.rs
  - apps/zgx/src/plugins/droid/bridge.rs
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

Where a plugin's Droid data comes from on zgx and how it reaches a page. Line numbers as checked, on top of the worktree's uncommitted B4, B5 and B6 parts a to d (so `droid.rs`, `bridge.rs` and `droid.luau` lines are the working tree's, not the commit's).

Merged by session 14 (2026-11-15) from B6 part a's keep-file and the one section B6 part b's first builder wrote before it died; B6 part b's keep-file merged by session 16 (the two sections after "The automations' read", and the tests), the stale lines above corrected from it.

**Not in `sources` yet, because they are uncommitted in the worktree (add them when B4 and B5 are committed):** `apps/zgx/src/plugins/droid/automations.rs`, `automations_bridge.rs`, `page_tests.rs`.

## How a plugin hears Droid (`plugin.<id>.droid`)

- `droid.luau` `shown(action)` (~144-169): counts the nodes reading `droid.workstreams()` / `droid.automations()` and invokes `plugin.<id>.droid_watch` / `droid_watch_automations` true/false only as the count goes 0 <-> some (deferred with `ui.after(0)`). The reader is `(heard:get() or {}).automations`, `heard` = `ui.shared("plugin.<id>.droid")`, which outlives the page.
- `droid.automation.filter { query, trigger, statuses, sessions }` (`droid.luau` ~117): `statuses` is already a list (`"active"`, `"paused"`).
- `bridge.rs` `droid_expose` 22-56: makes the shared (get-or-create) and the actions; `droid_publish` 262-277 sets it **only for plugins in `showing()`** (`droid.rs` ~349: the workstreams' watchers and the automations' watchers). A plugin that isn't showing misses publishes; `droid_watch_automations` (automations_bridge.rs) publishes again (deferred through `self.tasks.spawn`) when a page shows.
- Who watches the workstreams in the Droid plugin: its "workstreams" page and the `hook:panel.empty` place (`init.luau` 52, 117). The host's sidebar Workstreams section is not the plugin's.

## The proxy's shape (`droid.rs`)

- `call` (ops: `workstreams`, `workstream_open` -> `Asked::Workstream{id}` 52/88, `folder`, anything else to `automations::call`); `Asked` (`Session{session,title}`, `Workstream{id}`); `Opening` 199; the Proxy's field `reading: automations::Read` (the old `Reading` enum is gone); `read_wanted` 278, `read_answered` 289, `opening` 307 (lines from B6 part b).
- The rows it publishes, `workstreams` 384-427: `{ id (the lead's session, or the chat's id), chat, title, agents, state, sessions }`. A listing entry has `sessionId`, `title`, `updatedAt`, `agents`, `archived`.
- `bridge.rs` `droid_list` 203 and `droid_listed` 223: the workstreams' read, bounded at `READ_BOUND` since B6 part b (below). `automations_bridge.rs` `open_session`, `resume` 320, `space_at` 338.

## The automations' read

- `automations_bridge.rs` `droid_automations_list` -> `droid_automations_try(ticket)` (a call task plus a `READ_BOUND` timer task, whichever lands first wins) -> `droid_automations_landed` (`Landed::Stale | Retry{ticket,after} | Done{again}`). `droid_answer` 23-86.
- State and rules are pure in `automations.rs` (`Automations`, `Read` 200-217, `Landed` 221-229, `read_wanted` 241, `read_answered` 254-275, `published`, `READ_BOUND` 162, `RETRIES` 167, `retry_delay` 171): unit-test there. `session_calls(bound, ..)` 884 (`MUTATE createChat` with `spaceId` or `deviceId`, then `BIND_DROID_SESSION` for a run or `RESUME_MISSION` with `missionMode` "v2" for a lead, `Bound` 866, then the rename).

## The workstreams' read (now bounded like the automations')

- `automations.rs` `Read` 205-243 is shared: `want()` (ticket, or none with one on its way and `again` set), `on_way(ticket)`, `finish()` (-> again). The automations' `read_wanted`/`read_answered` use it; so does the Proxy (`droid.rs` field `reading`).
- `droid.rs` `read_wanted` 278 -> `Option<u64>`; `read_answered(ticket, Option<Json>)` 289 -> `automations::Landed` (`Stale` | `Done{again}`; never `Retry`: no retries, the GPUI section's rule).
- `bridge.rs` `droid_list` 203 spawns the call and a `READ_BOUND` (60 s) timer; both land in `droid_listed` 223, which logs, reads the chats and publishes only for the try on its way.
- Retries: none of the automations' kind. The next read is `REFRESH` 30 s, the window to the front, or an unlisted session heard (GPUI `workstreams_section.rs` 40-104, failed device keeps its listing 95-98). Factory's sidebar rows are not a react-query list: `utf` R:1058036 over `jsf` R:1071364 (the session state manager's subscription). Deviations 129 (automations bound) and 130 (workstreams bound).
- Engine side: `ListMissionsV2` = harness `mission_v2.rs` `list_live` (paged `daemon.list_available_sessions`, then `daemon.list_opened_sessions`, each 30 s bounded).

## A Workstreams row pressed (`workstream_open`)

- Plugin: `droid.luau` `droid.workstream.open(id)` (269) -> `droid_call { op = "workstream_open", id }`; `init.luau` `open` 37 and the row's `on_click` 52; `auto_page.luau` returns `parts = P` (123) so init shares `P.open_chat` / `P.fail` / `P.reason`. Failure words: locale `workstreams.resume_failed` ("Couldn't resume the mission: {err}", the GPUI app's; Factory has none), the proxy answering the bare reason.
- Proxy: `droid.rs` `call` 52 -> `Asked::Workstream{id}` 88; `Proxy::opening(id)` 307 -> `Opening::Held(chat)` (the published row's `chat`) or `Opening::Resume{session, cwd, title}` from the listing it holds (`MissionV2Listing.cwd` on the wire; title trimmed, blank = none); an id with no row -> `Err("not listed")`.
- `automations_bridge.rs` `droid_answer` arm 53; `resume` 320: `session_calls(Bound::Lead, ..)` (`automations.rs` `Bound` 866, `session_calls` 884): createChat (`spaceId` from `space_at` 338, else `deviceId` here), `modelOptions.missionMode = "v2"`, model none, access default (full; omitted on the wire, `entities.rs` `ChatConfig.access` skips full), then `ResumeMission {chatId, sessionId, cwd}` (`RESUME_MISSION` 57; engine `rpc.rs` ~3907), then renameChat, whose failure is only logged (GPUI `let _`).
- GPUI rule carried: `workstreams_section.rs` `render_workstream_row` 219-283; `shell.rs` `resume_mission` 12780-12885. Not carried: its fallback to the selected project on that device (12808-12812) and the composer's model/access (12826-12836): the proxy can't read zgx's composer defaults (`ui/screens/chat/composer.luau` 59 `ui.persist("chat_new_defaults")`; zgx-script `Persist` is `pub(crate)`).

## Under the proxy

- The engine call: `plugins/mod.rs` `call` 3358 -> `engine/mod.rs` `call` 263 (waits up to `CONNECT_WAIT` 20 s for a connection) -> `engine/rpc.rs` `call` 428. No timeout on the zgx side; pending calls end "closed" only when the engine connection ends.
- The engine's `ListAutomations` (`crates/engine/src/rpc.rs` ~4144) = `crates/harness/src/droid/automations.rs` `list` 31-47: `daemon.list_automations`, then one `daemon.get_automation_history` per automation, together (`try_join_all`). Each Droid call is bounded at 30 s (`daemon_client.rs` 59 `CALL_TIMEOUT`, `call_within` 249-272); a new connection adds connect 5 s + `daemon.authenticate` (`connect` 141-211, under the `SHARED` lock).

## Tests

- No headless test can hold a real `Bridge`: it needs a `WindowContext` (`plugins/mod.rs` `install` 463). Page tests (`page_tests.rs` `page_in`) play `plugin.droid.droid` themselves and stub the host's actions.
- Build commands: `zgx-plugin-ui.md`, "Build commands".
- B6 part b's tests: `droid.rs` tests: helper `list` 647; `a_read_on_its_way_never_holds_the_workstreams_back_for_good` 683; `a_pressed_row_opens_its_chat_else_resumes_its_lead_from_the_listing` 712. `automations.rs` `a_lead_with_no_chat_resumes_as_the_gpui_shell_resumes_it` 936. `page_tests.rs` `pressing_a_workstream_row_opens_the_chat_the_proxy_answers_with` 191 (stubs `plugin.droid.droid_call` and `zeron.open`; parse heard values as JSON before comparing).
