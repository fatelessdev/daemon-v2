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
---

# zgx Droid proxy reference

Where a plugin's Droid data comes from on zgx and how it reaches a page. Line numbers as checked, on top of the worktree's uncommitted B4, B5 and B6 part a (so `droid.rs`, `bridge.rs` and `droid.luau` lines are the working tree's, not the commit's).

Merged by session 14 (2026-11-15) from B6 part a's keep-file and the one section B6 part b's first builder wrote before it died.

**Not in `sources` yet, because they are uncommitted in the worktree (add them when B4 and B5 are committed):** `apps/zgx/src/plugins/droid/automations.rs`, `automations_bridge.rs`, `page_tests.rs`.

## How a plugin hears Droid (`plugin.<id>.droid`)

- `droid.luau` `shown(action)` (~144-169): counts the nodes reading `droid.workstreams()` / `droid.automations()` and invokes `plugin.<id>.droid_watch` / `droid_watch_automations` true/false only as the count goes 0 <-> some (deferred with `ui.after(0)`). The reader is `(heard:get() or {}).automations`, `heard` = `ui.shared("plugin.<id>.droid")`, which outlives the page.
- `droid.automation.filter { query, trigger, statuses, sessions }` (`droid.luau` ~117): `statuses` is already a list (`"active"`, `"paused"`).
- `bridge.rs` `droid_expose` 22-56: makes the shared (get-or-create) and the actions; `droid_publish` 262-277 sets it **only for plugins in `showing()`** (`droid.rs` ~349: the workstreams' watchers and the automations' watchers). A plugin that isn't showing misses publishes; `droid_watch_automations` (automations_bridge.rs) publishes again (deferred through `self.tasks.spawn`) when a page shows.
- Who watches the workstreams in the Droid plugin: its "workstreams" page and the `hook:panel.empty` place (`init.luau` 52, 117). The host's sidebar Workstreams section is not the plugin's.

## The proxy's shape (`droid.rs`)

- `call` 45-58 (ops: `workstreams`, `folder`, anything else to `automations::call`); `Asked` 64-86 (`Session{session,title}`); `Reading` 188-213 (`Idle`/`Busy`/`Again`); the Proxy's fields 220-246; `read_wanted` 282, `read_answered` 289 (None keeps the listing; `answered = true`).
- The rows it publishes, `workstreams` 384-427: `{ id (the lead's session, or the chat's id), chat, title, agents, state, sessions }`. A listing entry has `sessionId`, `title`, `updatedAt`, `agents`, `archived`.
- `bridge.rs` `droid_list` 201-222: the workstreams' read, with no bound of its own (a call that never answers holds it Busy). `open_session` 278-303; `space_at` 307-318.

## The automations' read

- `automations_bridge.rs` `droid_automations_list` -> `droid_automations_try(ticket)` (a call task plus a `READ_BOUND` timer task, whichever lands first wins) -> `droid_automations_landed` (`Landed::Stale | Retry{ticket,after} | Done{again}`). `droid_answer` 23-86.
- State and rules are pure in `automations.rs` (`Automations`, `Read` 200-217, `Landed` 221-229, `read_wanted` 241, `read_answered` 254-275, `published`, `READ_BOUND` 162, `RETRIES` 167, `retry_delay` 171): unit-test there. `session_calls` 843-864 (`MUTATE createChat` with `spaceId` or `deviceId`, `BIND_DROID_SESSION`, rename).

## Under the proxy

- The engine call: `plugins/mod.rs` `call` 3358 -> `engine/mod.rs` `call` 263 (waits up to `CONNECT_WAIT` 20 s for a connection) -> `engine/rpc.rs` `call` 428. No timeout on the zgx side; pending calls end "closed" only when the engine connection ends.
- The engine's `ListAutomations` (`crates/engine/src/rpc.rs` ~4144) = `crates/harness/src/droid/automations.rs` `list` 31-47: `daemon.list_automations`, then one `daemon.get_automation_history` per automation, together (`try_join_all`). Each Droid call is bounded at 30 s (`daemon_client.rs` 59 `CALL_TIMEOUT`, `call_within` 249-272); a new connection adds connect 5 s + `daemon.authenticate` (`connect` 141-211, under the `SHARED` lock).

## Tests

- No headless test can hold a real `Bridge`: it needs a `WindowContext` (`plugins/mod.rs` `install` 463). Page tests (`page_tests.rs` `page_in`) play `plugin.droid.droid` themselves and stub the host's actions.
- Build commands: `zgx-plugin-ui.md`, "Build commands".
