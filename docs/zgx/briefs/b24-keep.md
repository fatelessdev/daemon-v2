---
title: zgx Droid missions (Droid 1.0) reference
kind: builder's notes (not a finding)
checked: 2819923543b55f7968d0977ec9b2e7f3052155eb
sources:
  - apps/zgx/src/plugins/droid/mission.rs
  - apps/zgx/src/plugins/droid/mission_watch.rs
  - apps/zgx/src/plugins/droid/mission_bridge.rs
  - apps/zgx/src/plugins/droid/missions_page.rs
  - apps/zgx/src/plugins/droid/missions_page_bridge.rs
  - apps/zgx/src/plugins/droid/page_tests_b24.rs
  - apps/zgx/src/plugins/droid.rs
  - apps/zgx/src/agent_split_tests.rs
  - apps/zgx/plugins-builtin/droid/droid.luau
  - apps/zgx/plugins-builtin/droid/init.luau
  - apps/zgx/plugins-builtin/droid/missions_page.luau
  - apps/zgx/plugins-builtin/droid/mission_tab.luau
  - apps/zgx/plugins-builtin/droid/mission_sessions.luau
  - apps/zgx/plugins-builtin/droid/mission_handoff.luau
  - apps/zgx/ui/droid_missions_fixture.luau
  - apps/zgx/ui/droid_mission_fixture.luau
  - apps/zgx/ui/shell_fixture.luau
  - apps/zgx/ui/ds/model_picker.luau
  - apps/zgx/ui/ds/status.luau
---

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Written by the B24 builder for the planning session to merge into `reference/` (probably beside `zgx-droid-roster.md`).

# Droid missions on zgx: where things are

## Rust (apps/zgx/src/plugins/droid/)

- `mission.rs`: the pure rules. `milestones` (`eLo`), `feature_order` (`bKd`), `sessions`/`groups` (`Edt`, `FZu`), `lock` (`dYd`), `log_row` (`L5u` words), `handoff_card`, `run_time`, `chat_title` ("Worker #3: Retry backoff"). `published(snapshot, &Seen)` builds what a plugin draws at `mission[orchestratorChat]`: `header`, `models`, `features`, `feature`, `log`, `sessions`, `lock`, `workers`. Its property test is in the same file.
- `mission_watch.rs`: `Missions<W>`. It holds one `WatchMission` per orchestrator chat while any plugin shows it, with tickets and `AGAIN` as roster.rs does. It also keeps `resume`/`resume_failed` (`_Vd`), the unread marks (`read`), `published` and `locks`.
- `mission_bridge.rs`: the action `droid_watch_mission { chat, on }`, and the ops `mission_settings`, `mission_pause`, `mission_resume`, `mission_worker_open` (through `ask`). It sets the window's `chat.droid_locks`. `Proxy::mission_worker_opening` builds the `OpenDroidChild` params.
- `missions_page.rs` and `_bridge.rs`: the Missions page (`ListMissions`, `mission_open`, `Bound::Mission` in automations.rs). The bridge also follows the window's chats while the page or a mission shows (`droid_missions_follow`).
- `droid.rs`: `Chat.mission` (top-level chat, `missionMode` "on") and `Chat.worker`. Published keys: `mission`, `missions`, `mission_chats` (`{ [chat] = orchestrator chat }`), `mission_workers` (`{ [worker chat] = session }`). The shape test in `tests` lists every published key: add a new key there.

## Plugin (apps/zgx/plugins-builtin/droid/)

- `droid.luau`: `droid.missions()`, `droid.mission.open/settings/pause/resume/worker`, `droid.mission_of(chat)`, `droid.mission_worker(chat)`, `droid.mission_watch(chat or fn)`. `per_team(action, field?)` is the per-key watch counter; `field` "chat" gives `{ chat, on }`.
- `missions_page.luau`: the page. `init.luau` registers it as `zeron.page { id = "missions" }`, and `mission_mode.new_mission` there is a placeholder for B24e.
- `mission_tab.luau`: the Mission tab (`droid-mission`). `M.opener()` places at `hook:chat.composer.head` and opens the tab once per composer build when the mission is ready. `M.open_worker(chat, worker)` opens in place, or beside with ⌘/Ctrl, read from `ui.modifiers`.
- `mission_sessions.luau`: the Sessions tab (`droid-mission-sessions`).
- `mission_handoff.luau`: the handoff card at `hook:chat.transcript.head`.
- Panel-home rows in `init.luau` (`hook:panel.empty`): Mission (M) and Sessions (W), shown when `mission_of(session.id)`.

## Zeron's files touched (one word each, beside "agent")

`ui/screens/panel/state.luau` `lead_of`, `ui/screens/shell/route.luau` `chat_of`, `ui/screens/shell/agent_split.luau` `agent_of`, `ui/screens/shell/split.luau` `known`.

## Calling Zeron's pieces

- `ui/ds/model_picker.luau`: takes `model`/`effort` as State objects. A table with `get`/`peek`/`set` works. Know that the picker writes into `effort` by itself, lines ~296-310: an unset level becomes the model's own, and a model without the current level gets its own. Don't send those writes as picks; see `mission_tab.luau` `ModelRow`. When open, it is folded on the chosen model. In a test, click `role:option "<chosen>"` to open the list, then the other option.
- `zeron.models("acp.daemon-droid")` gives `{ id, label, efforts = {"low",…}, options }` (engine `plugins/agents.rs` `model_row`). `zeron.chat_model(chat)` gives `{ model, effort, options }`.
- `ui/ds/status.luau`: `status.ago(status.since(unix_seconds))` is Zeron's ticking short age ("now", "5m").
- The composer's hold (`ui/ds/composer.luau` ~1501): Send shows as `disabled` in the tree only when text is typed. The hold's words are a tooltip and don't appear in the tree.

## Tests

- `page_tests_b24.rs`: `page_in(fixture, told, answer, agents)` mounts the plugin in a fixture. It answers `droid_call` and `plugin.droid.agents`, and records the watch actions, `open_tab` and `zeron.open`. Drive the real `Missions`/`MissionsPage` models and publish what they return.
- `agent_split_tests.rs`: the shell fixture's `mission_worker`, `open_worker_w1` and `beside_worker_w1` commands.
- `split_tests` (7 tests) fail on HEAD before B24: they look up `screens/shell/split.luau::inset_split_trees`, which `ui.persist` doesn't name that way.
