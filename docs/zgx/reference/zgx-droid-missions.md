---
title: zgx Droid missions (Droid 1.0) reference
kind: builder's notes (not a finding)
checked: 26417de422a29327ac1dbbf74a03570244b921cf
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
  - apps/zgx/ui/chat_fixture.luau
  - crates/engine/src/sessions.rs
  - crates/engine/src/rpc.rs
  - crates/proto/src/mission.rs
---

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Written by the B24 builder for the planning session to merge into `reference/` (probably beside `zgx-droid-roster.md`). R41 part B's keep-file merged in session 43 ("R41" below).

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
- `mission_tab.luau`: the Mission tab (`droid-mission`). `M.opener()` places at `hook:chat.composer.head` and opens the tab once per composer build when the mission is ready, marked opened inside its timer (`2e454282`, "R41" below). `M.open_worker(chat, worker)` opens in place, or beside with ⌘/Ctrl, read from `ui.modifiers`.
- `mission_sessions.luau`: the Sessions tab (`droid-mission-sessions`).
- `mission_handoff.luau`: the handoff card at `hook:chat.transcript.head`.
- Panel-home rows in `init.luau` (`hook:panel.empty`): Mission (M) and Sessions (W), shown when `mission_of(session.id)`.

## Zeron's files touched

- One word each, beside "agent": `ui/screens/panel/state.luau` `lead_of`, `ui/screens/shell/route.luau` `chat_of`, `ui/screens/shell/agent_split.luau` `agent_of`, `ui/screens/shell/split.luau` `known`.
- B24e: `ui/ds/composer.luau` (the access Dropdown's `extra` holds `plan_row` and the `chat.composer.modes` hook; the chip's accent and detail also follow `missionMode`), `ui/screens/chat/composer.luau` (`ChatModes.follow`, and `ChatModes.with` on `#chat-composer`'s `provide`), the new `ui/screens/chat/chat_modes.luau` (`mode_options`, `mode_new_chat`, `mode_model`, `mode_harness`, `mode_folder`; Mission and Plan kept apart; later `recalled`, R41, and `defaults`, B26h in `zgx-droid-models-and-defaults.md`; `follow` also takes `effort`, `access` and several `options`), `ui/ds/transcript.luau` (`chat.prompt_lines`: a person's message shown in the words a plugin gives it), `src/plugins/grants.rs` (SHARED_WRITE `chat.mode_asked` "zeron.compose", `chat.prompt_lines` "ui.add").

## Calling Zeron's pieces

- `ui/ds/model_picker.luau`: takes `model`/`effort` as State objects. A table with `get`/`peek`/`set` works. Know that the picker writes into `effort` by itself, lines ~300-314: an unset level becomes the model's own, and a model without the current level gets its own. Don't send those writes as picks; see `mission_tab.luau` `ModelRow`. When open, it is folded on the chosen model. In a test, click `role:option "<chosen>"` to open the list, then the other option.
- `zeron.models("acp.daemon-droid")` gives `{ id, label, efforts = {"low",…}, options }` (engine `plugins/agents.rs` `model_row`). `zeron.chat_model(chat)` gives `{ model, effort, options }`.
- `ui/ds/status.luau`: `status.ago(status.since(unix_seconds))` is Zeron's ticking short age ("now", "5m").
- The composer's hold (`ui/ds/composer.luau` ~1528): Send shows as `disabled` in the tree only when text is typed. The hold's words are a tooltip and don't appear in the tree.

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

## R41 (session 43): the watch, the header's state, Mission on a new chat

- **The watch behind `mission_watch`** is `droid.luau` `per_team` (~428-490), shared with `listeners`, `progress`, `files` and `roster`. Given a function (the header's and the opener's `mission_of(chat)`), it follows it in a `ui.effect` that every publish of `plugin.droid.droid` runs again. Its tell to the host (`droid_watch_mission { chat, on }`) is a `ui.after(0)` timer, kept pending in `asking` until a timer sends it, and each run of the effect arms one again (`d498ed9f`). Before that, a relaunch's burst of publishes dropped the timer for good, so no mission was ever watched: no header, no Mission details (R41 bug C). The timer rule is in `zgx-plugin-ui.md`.
- **The header's state** is the snapshot's (`mission.rs` `state_word`/`tone` = Factory's `NKd`/`nLo`), default `AwaitingInput` (`crates/proto/src/mission.rs:25`) as Factory's store reads an empty state (`j0d` R:712990). Factory moves it only on `mission_state_changed` (R:101394-101407) and on a `load_session`'s mission (R:103381-103393). Droid sends no state change at acceptance (`droid/src/tools/executors/client/mission/propose-mission.ts:222-266`; `MissionFileService.ts` `createInitialState` writes `state.json` silently). So "AWAITING INPUT" right after Approve is Factory's live header too.
- **A mission chat shown is read again from Droid** (the user's decision, session 43: "match Factory on reopen"; `26417de4`). The engine's `WatchMission` (not the roster's) spawns `SessionManager::reload_droid_mission` (`crates/engine/src/sessions.rs`, beside `hydrate_droid_mission`). It calls the harness's `mission_snapshot` (`load_session` on this device's Droid daemon), then `fold_loaded_mission` applies it as `MissionUpdate::Snapshot`, which keeps Zeron's own maps, and writes only on a change. A reopened accepted mission then reads PLANNING (its `state.json`). It runs only for a Droid chat on this device with a session.
- **Mission is never what a new chat starts with** (`04f8cd8a`). Zeron's new-chat page keeps its picks in `ui.persist("chat_new_defaults")` (`ui/screens/chat/composer.luau` ~58-71; restored ~220-240, saved ~350-375). `chat_modes.recalled(field, value)` drops `missionMode` from the kept `options` on the way back, one line in the composer's restore loop. That mirrors Factory's `czd` (`recalledInteraction`, R:846018-846021). What's saved is unchanged. The v2 template's composer has its own `chat_new_defaults` but no `ChatModes`. New chat (or ⌘N) on a new-chat page already shown doesn't move the route, so `route.new_chat` bumps `route.new_again` (`ui/screens/shell/route.luau`, hook) and `chat_modes.follow` turns Mission off as it moves (`e95ffc0e`). New chat asked over a plugin's page (the new chat's composer stays mounted under it) bumps `route.new_over_page` instead; `chat_modes.follow` turns Mission off on it unless Mission was asked while that page showed, which is New Mission's order (its ask over the Missions page, then `zeron.open("home")`; an ask that lands after the move, from `mission.entry`'s answer, turns it on there anyway). `chat_modes` reads both counts and `route.current` from `route.luau` itself (session 45).
- **Tests:**
  - `page_tests_b24` `the_mission_header_pauses_…`: two publishes before the first frame, then asserts `droid_watch_mission` is sent.
  - `page_tests_b24` `a_new_chat_never_starts_in_mission_mode_after_one_did`: Zeron's `chat_fixture.luau` on a storage dir (`ScriptHost::new(..).storage(dir)`, `app.host.save()`, drop, mount again for a relaunch). It reads `chat_options` through `app.host.states()`.
  - `zeron-engine` `sessions::tests::a_reopened_mission_chat_reads_droids_mission`.
  - Test the mission watch on the header fixture: `droid_mission_fixture.luau` gives the tab its chat as a string, which tells the host outside any effect and hides an effect-only bug.

## Reading the test zgx's data without launching it (R41)

- A chat's record (config, title, `harnessSessionId`) lives in the `registry1` doc. A chat's mission and messages live in the doc named by its id. Both are in `%USERPROFILE%\.daemon-zgx-test\orgs\*\*\docs.sqlite3`, tables `snapshots`, `snapshot_deltas`, `row_deltas`. Per-chat transcripts are also in `journals/<chat>.jsonl`.
- Each blob is a Loro snapshot whose payload is LZ4 frames (magic `04 22 4D 18`). Decompressed, the rows read as plain JSON. Copy the db first; a ~60-line Python LZ4-frame reader is enough (R41 used one, not kept).
