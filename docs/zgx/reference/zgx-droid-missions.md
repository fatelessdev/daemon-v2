---
title: zgx Droid missions (Droid 1.0) reference
kind: builder's notes (not a finding)
checked: dddde3bba16734b385701b3c3ab64785df7bff1f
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
  - apps/zgx/plugins-builtin/droid/mission_mode.luau
  - apps/zgx/plugins-builtin/droid/mission_header.luau
  - apps/zgx/ui/screens/chat/chat_modes.luau
  - apps/zgx/ui/screens/chat/composer.luau
  - apps/zgx/ui/ds/composer.luau
  - apps/zgx/ui/ds/transcript.luau
  - apps/zgx/src/plugins/grants.rs
  - apps/zgx/ui/droid_missions_fixture.luau
  - apps/zgx/ui/droid_mission_fixture.luau
  - apps/zgx/ui/droid_mission_mode_fixture.luau
  - apps/zgx/ui/droid_mission_header_fixture.luau
  - apps/zgx/ui/shell_fixture.luau
  - apps/zgx/ui/ds/model_picker.luau
  - apps/zgx/ui/ds/status.luau
---

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Written by the B24 builder for the planning session to merge into `reference/` (probably beside `zgx-droid-roster.md`).

# Droid missions on zgx: where things are

## Rust (apps/zgx/src/plugins/droid/)

- `mission.rs`: the pure rules. `milestones` (`eLo`), `feature_order` (`bKd`), `sessions`/`groups` (`Edt`, `FZu`), `lock` (`dYd`), `log_row` (`L5u` words), `handoff_card`, `run_time`, `chat_title` ("Worker #3: Retry backoff"). `published(snapshot, &Seen)` builds what a plugin draws at `mission[orchestratorChat]`: `header`, `models`, `features`, `feature`, `log`, `sessions`, `lock`, `workers`. Its property test is in the same file.
- `mission_watch.rs`: `Missions<W>`. It holds one `WatchMission` per orchestrator chat while any plugin shows it, with tickets and `AGAIN` as roster.rs does. It also keeps `resume`/`resume_failed` (`_Vd`), the unread marks (`read`), `published` and `locks`.
- `mission_bridge.rs`: the action `droid_watch_mission { chat, on }`, and the ops `mission_settings`, `mission_pause` (a queued interrupt), `mission_resume` (sets Resuming, sends "[resume the mission]"), `mission_worker_open`, `mission_entry { cwd, acknowledge }` (the folder's readiness gate, `{ gate? }`; `crates/harness/src/droid/readiness.rs`) (through `ask`). It sets the window's `chat.droid_locks`. `Proxy::mission_worker_opening` builds the `OpenDroidChild` params.
- `missions_page.rs` and `_bridge.rs`: the Missions page (`ListMissions`, `mission_open`, `Bound::Mission` in automations.rs). The bridge also follows the window's chats while the page or a mission shows (`droid_missions_follow`).
- `droid.rs`: `Chat.mission` (top-level chat, `missionMode` "on") and `Chat.worker`. Published keys: `mission`, `missions`, `mission_chats` (`{ [chat] = orchestrator chat }`), `mission_workers` (`{ [worker chat] = session }`). The shape test in `tests` lists every published key: add a new key there.

## Plugin (apps/zgx/plugins-builtin/droid/)

- `droid.luau`: `droid.missions()`, `droid.mission.open/settings/pause/resume/worker/entry`, `droid.mission_of(chat)`, `droid.mission_worker(chat)`, `droid.mission_watch(chat or fn)`. `per_team(action, field?)` is the per-key watch counter; `field` "chat" gives `{ chat, on }`.
- `missions_page.luau`: the page. `init.luau` registers it as `zeron.page { id = "missions" }`; its New Mission calls `mission_mode.new_mission`.
- `mission_mode.luau` (B24e): the Mission row at `hook:chat.composer.modes` (a new chat whose model is Droid's), the onboarding `Dialog` and New Mission's watcher at `hook:chat.composer.head`, the report buttons (`zeron.new_chat` with `/readiness-report` or `/readiness-fix`, then `zeron.open`), and the transcript's words for those commands (`chat.prompt_lines`, written in `ui.after(0)`). Mission is asked of the composer through `chat.mode_asked`. New Mission needs the manifest's `messages.send` for `zeron.new_chat`.
- `mission_header.luau` (B24f): the header at `hook:chat.transcript.head` (required before `mission_handoff` in `init.luau`, so it comes first), Pause/Resume/Resuming, the worker's way back (its title a button opening the orchestrator's chat), and the sidebar mark at `.session-title`.
- `mission_tab.luau`: the Mission tab (`droid-mission`). `M.opener()` places at `hook:chat.composer.head` and opens the tab once per composer build when the mission is ready. `M.open_worker(chat, worker)` opens in place, or beside with ⌘/Ctrl, read from `ui.modifiers`.
- `mission_sessions.luau`: the Sessions tab (`droid-mission-sessions`).
- `mission_handoff.luau`: the handoff card at `hook:chat.transcript.head`.
- Panel-home rows in `init.luau` (`hook:panel.empty`): Mission (M) and Sessions (W), shown when `mission_of(session.id)`.

## Zeron's files touched

- One word each, beside "agent": `ui/screens/panel/state.luau` `lead_of`, `ui/screens/shell/route.luau` `chat_of`, `ui/screens/shell/agent_split.luau` `agent_of`, `ui/screens/shell/split.luau` `known`.
- B24e: `ui/ds/composer.luau` (the access Dropdown's `extra` holds `plan_row` and the `chat.composer.modes` hook; the chip's accent and detail also follow `missionMode`), `ui/screens/chat/composer.luau` (`ChatModes.follow`, and `ChatModes.with` on `#chat-composer`'s `provide`), the new `ui/screens/chat/chat_modes.luau` (`mode_options`, `mode_new_chat`, `mode_model`, `mode_harness`, `mode_folder`; Mission and Plan kept apart), `ui/ds/transcript.luau` (`chat.prompt_lines`: a person's message shown in the words a plugin gives it), `src/plugins/grants.rs` (SHARED_WRITE `chat.mode_asked` "zeron.compose", `chat.prompt_lines` "ui.add").

## Calling Zeron's pieces

- `ui/ds/model_picker.luau`: takes `model`/`effort` as State objects. A table with `get`/`peek`/`set` works. Know that the picker writes into `effort` by itself, lines ~296-310: an unset level becomes the model's own, and a model without the current level gets its own. Don't send those writes as picks; see `mission_tab.luau` `ModelRow`. When open, it is folded on the chosen model. In a test, click `role:option "<chosen>"` to open the list, then the other option.
- `zeron.models("acp.daemon-droid")` gives `{ id, label, efforts = {"low",…}, options }` (engine `plugins/agents.rs` `model_row`). `zeron.chat_model(chat)` gives `{ model, effort, options }`.
- `ui/ds/status.luau`: `status.ago(status.since(unix_seconds))` is Zeron's ticking short age ("now", "5m").
- The composer's hold (`ui/ds/composer.luau` ~1501): Send shows as `disabled` in the tree only when text is typed. The hold's words are a tooltip and don't appear in the tree.

## Lessons (B24e, B24f)

- A place `after` a hook is the hook's sibling: it reads what is provided *above* the hook, not on it.
- A table provided to a plugin arrives as a copy, a provided state read only, and a function not at all (nil). Provide each thing under its own name (`ui.computed` for a function) and let a plugin ask for a change through a window shared it may write (`grants.rs` SHARED_WRITE). The app must have loaded the module that declares the shared.
- A plugin's write to a window shared while it loads is lost: write it in `ui.after(0, …)`.
- `ds/switch` tweens its value: give it a real `ui.state`, kept in step by an effect.
- Text's `weight` takes a token (`"$font.weight.medium"`), not a word.
- The access Dropdown's popover stays mounted, hidden, after a modal: test with `app.shown(…)`, not `find`.
- `app.find("#id")` (with `#`) is None when two nodes match; `app.bounds`/`click` panic. Scope with `>>` (`"#chat-c-orch >> #droid-mission-pause"`). A plain id without `#` takes the first. In `app.tree()` a node id prints as `#id ` (no quotes).
- Compare `bounds()` with half a point to spare: layouts round.

## Tests

- `page_tests_b24.rs`: `page_in(fixture, told, answer, agents)` mounts the plugin in a fixture. It answers `droid_call` and `plugin.droid.agents`, and records the watch actions, `open_tab` and `zeron.open`. Drive the real `Missions`/`MissionsPage` models and publish what they return.
- `page_tests_b24.rs` B24e: `mission_mode_asks_a_folder_with_a_gate_once_…` and `a_folder_without_a_readiness_report_offers_one_…` on `droid_mission_mode_fixture.luau`, a copy of the real composer's nesting (`#chat-composer` providing the modes, the access Dropdown with its hook, `@ds/transcript` loaded). Read the chat's options with `host.shared("droid_mission_mode_fixture.options")`. `zeron.new_chat`'s arguments are under `["args"]`.
- `droid_mission_mode_fixture.luau` (since `bdcaf7ee`): shareds `droid_mission_mode_fixture.route` ("missions" draws the Missions page in the chat's place), `.model` (the chat's model, settable) and `.messages` (a transcript); its catalog has a second Droid model and a non-Droid agent. `page_in` runs on `TestApp::with_desktop`, so a test can read the clipboard. Tests there: New Mission (`new_mission_opens_a_new_chat_in_mission_mode_…`) and the readiness words drawn in `.message-user` with Copy still `/readiness-report`.
- `page_tests_b24.rs` B24f: `the_mission_header_pauses_a_running_mission_…` on `droid_mission_header_fixture.luau` (two chats laid out as `session.luau`, sidebar rows as `ds/sidebar.luau`). The test calls `missions.resume` itself, as the bridge would, since `droid_call` is answered by a stub.
- `agent_split_tests.rs`: the shell fixture's `mission_worker`, `open_worker_w1` and `beside_worker_w1` commands.
- `split_tests` (7 tests) fail on HEAD before B24: they look up `screens/shell/split.luau::inset_split_trees`, which `ui.persist` doesn't name that way.
