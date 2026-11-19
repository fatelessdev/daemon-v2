---
title: R41 part B, kept notes (mission watch after a relaunch, header state, Mission on new chats)
kind: builder's notes (not a finding)
checked: 04f8cd8a723b5abc7680c381c69cd91eafd91443
sources:
  - apps/zgx/plugins-builtin/droid/droid.luau
  - apps/zgx/plugins-builtin/droid/mission_header.luau
  - apps/zgx/src/plugins/droid/mission.rs
  - apps/zgx/src/plugins/droid/mission_watch.rs
  - apps/zgx/src/plugins/droid/page_tests_b24.rs
  - apps/zgx/ui/screens/chat/chat_modes.luau
  - apps/zgx/ui/screens/chat/composer.luau
---

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Written by R41's part B builder for the planning session to merge into `reference/zgx-droid-missions.md` (the plugin and the tests) and `reference/zgx-plugin-ui.md` (the timer rule).

# What a later builder needs

## The plugin's watch counter (`droid.luau` `per_team`, ~428-490)

- Backs `droid.listeners`, `.progress`, `.files`, `.roster` and `.mission_watch`: counts the nodes showing each workstream (or mission chat) and tells the host (`plugin.droid.<action>`, `{ [field], on }`) as the count crosses zero.
- Given a function, it follows it in a `ui.effect` that reads `plugin.droid.droid`, so **every publish runs that effect again**.
- zgx drops a timer made in a running effect before the effect's next run (zgx `crates/zgx/src/reactive.rs` `Runtime::own`). So `ui.after(0, …)` inside it can vanish in a burst of publishes. Since `d498ed9f` the ask stays in `asking` until a timer tells the host, and each run of the effect arms one again (telling is idempotent). The same rule fixed `mission_tab.luau` (`2e454282`) and `plan_pane`/`lead_cards`/`files_link` (`d33cc56f`): **mark a deferred action done inside its timer, never before.**
- `M.session(chat)`'s `soon_chat` (~401) has the same shape but is called from builders, not effects; left alone.

## Mission on a new chat (`chat_modes.recalled`)

- Zeron's new-chat page keeps its picks in `ui.persist("chat_new_defaults")` (`composer.luau` ~58-71). The arrival effect (~220-240) puts them back on each new chat and at launch, and the save effect (~350-375) writes them.
- `chat_modes.recalled(field, value)` drops `missionMode` from the kept `options` on the way back. The composer calls it in the arrival loop (one line, marked "Daemon"). What's saved is unchanged; Factory filters on recall too.
- The v2 template's composer (`ui/templates/zeron-v2/screens/chat/composer.luau`) has its own `chat_new_defaults` but no `ChatModes` (Daemon's hooks do nothing there, row 139).

## The header's state

- `mission.rs` `state_word`/`tone` = Factory's `NKd`/`nLo`. The state is the snapshot's, default `AwaitingInput` (`crates/proto/src/mission.rs:25`), which matches Factory's store (`j0d` R:712990: `state ?? Jc.AwaitingInput`).
- Factory moves it only on `mission_state_changed` (R:101394-101407) and a `load_session`'s mission (R:103381-103384); `mission_progress_entry` sets the log and the title only (R:101414-101420). Droid sends no state change at acceptance (`propose-mission.ts:222-266`; `MissionFileService.ts` `createInitialState` makes `state.json` silently, `updateState` notifies only with a `state` key). So "AWAITING INPUT" after Approve is Factory's live header too, until StartMissionRun.
- Not built, for the planning session: after a reopen, Factory would read `state.json` through `load_session` ("PLANNING" for an accepted, unstarted mission), while Daemon shows the chat doc's last state.

## Tests (`page_tests_b24.rs`)

- `the_mission_header_pauses_…`: now first sets `plugin.droid.droid` twice before any frame (the mission's chats, then a listing) and asserts `droid_watch_mission { chat = "c-orch", on = true }`. To test a burst, call `app.host.shared("plugin.droid.droid", Value::Nil).set(…)` twice without `frames` between; `publish()` runs frames after each set.
- `a_new_chat_never_starts_in_mission_mode_after_one_did`: Zeron's `chat_fixture.luau` on a storage dir (`ScriptHost::new(..).storage(dir)`, `app.host.save()`, drop, mount again for a relaunch). It reads `chat_options` through `app.host.states()` and asks Mission through the shared `chat.mode_asked`, as `mission_mode.luau` does.
- Use the header fixture (`droid_mission_header_fixture.luau`) to test the mission watch: in `droid_mission_fixture.luau` the tab is given its chat as a string, which tells the host outside any effect and hides an effect-only bug.

## Reading the test zgx's data without launching it

- A chat's record (config, title, `harnessSessionId`) lives in the `registry1` doc. A chat's mission and messages live in the doc named by its id. Both are in `%USERPROFILE%\.daemon-zgx-test\orgs\*\*\docs.sqlite3`: tables `snapshots`, `snapshot_deltas`, `row_deltas`.
- Each blob is a Loro snapshot whose payload is LZ4 frames (magic `04 22 4D 18`). Decompressed, the rows read as plain JSON.
- A 60-line Python LZ4-frame reader was used (`r41b-lz4.py <db copy> <doc id> <pattern> <before> <after>`, session scratchpad; copy the db first). Per-chat transcripts also sit in `journals/<chat>.jsonl`.
