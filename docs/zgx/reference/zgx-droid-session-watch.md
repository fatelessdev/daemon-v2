---
title: Droid session watch and status line on zgx (B7 keep-file)
kind: builder's notes (not a finding)
checked: a393ad77c65c1d53269758614fddf174bca66236
sources:
  - crates/proto/src/droid_status_line.rs
  - crates/ui/src/shell/droid_session.rs
  - apps/zgx/src/plugins/droid.rs
  - apps/zgx/src/plugins/droid/bridge.rs
  - apps/zgx/src/plugins/droid/session_watch.rs
  - apps/zgx/src/plugins/droid/session_watch_bridge.rs
  - apps/zgx/src/plugins/droid/page_tests.rs
  - apps/zgx/src/plugins/grants.rs
  - apps/zgx/plugins-builtin/droid/droid.luau
  - apps/zgx/plugins-builtin/droid/status_line.luau
  - apps/zgx/plugins-builtin/droid/init.luau
  - apps/zgx/plugins-builtin/droid/locales/en.json
  - apps/zgx/ui/screens/chat/turn_state.luau
  - apps/zgx/ui/screens/chat/turn_glue.luau
  - apps/zgx/ui/screens/chat/session.luau
  - apps/zgx/ui/ds/transcript.luau
  - apps/zgx/ui/droid_status_line_fixture.luau
  - apps/zgx/plugins-builtin/droid/loops.luau
  - apps/zgx/src/plugins/droid/automations_bridge.rs
  - apps/zgx/src/plugins/droid/loops.rs
---

Written by B7's builder (2026-11-15), committed in `70d36d8e`. Checked again at B12's commit (session 19): B11 and B12 added their own actions and per-workstream counters beside these (`droid.luau` `per_team`), and nothing in this chain moved; `droid.session(chat)` is `droid.luau` 262, `droid.turn_word` 348.

# A Droid chat's session state on zgx, and its status line

## The chain, end to end

1. **Proto:** `crates/proto/src/droid_status_line.rs`, `StatusLine::of(&DroidSessionState)` (compacting first, then a retry while `working()`), `key()` ("compacting" | "retrying"), `attempt()`, `text()` (Factory's English), `spins()`. The one copy; the frozen GPUI strip imports it (`crates/ui/src/shell/droid_session.rs` imports, `droid_status_line()`).
2. **Proxy, pure:** `apps/zgx/src/plugins/droid/session_watch.rs`, `Sessions<W, E>` (field `sessions` of `Proxy`, droid.rs). `show(plugin, chat, on, here, chats) -> Moved`, `chats_read`, `started`, `heard`, `ended`, `again`, `published()`, `showing()`, `say()`/`words()` (the turn words). `target_of(chats, here, chat)` is the GPUI rule (Droid harness = `zeron_proto::DROID_SLUG` in `config.harness`, non-empty `harnessSessionId`, `targetDeviceId` when `deviceId` isn't this device). Tickets per try make late frames, watches and retries stale. `AGAIN` = 2 s. State is kept through an end (as GPUI). Unit tests at the bottom of the file.
3. **Proxy, bridge:** `session_watch_bridge.rs`. Actions `plugin.<id>.droid_watch_session { chat, on }` and `plugin.<id>.droid_turn_word { chat, text?, spinner }`, registered in `bridge.rs` `droid_expose`, listed in `grants.rs` `OWN_ACTIONS` (a new own action must be listed there or the plugin can't call it). Follows the window's `sessions` shared while any chat is shown; spawns `WatchDroidSession` with `engine::rpc::watch_ending`; publishes `plugin.<id>.droid.sessions` through the shared `droid_publish`; sets the window shared `chat.turn_word` (`TURN_WORD`).
4. **Published:** `plugin.<id>.droid.sessions = { [chat] = { status? } }`, `status = { key, attempt?, spins }`; an entry only for a shown Droid chat whose session has sent a frame. Room left for `loops` and `returned` in the same entry (`session_watch.rs` `entry`).
5. **Plugin SDK:** `droid.luau` `droid.session(chat)` (per-chat node count, told as 0 <-> some, as `shown()`), `droid.turn_word(chat, line?)`.
6. **Plugin piece:** `plugins-builtin/droid/status_line.luau`: `zeron.place { at = "hook:chat.transcript", after = ... }` draws `ui.div {}` (nothing), reads `zeron.context("session").id`, calls `droid.session(chat)`, words `status` with `zeron.s("status_line.compacting" | "status_line.retrying", { attempt })` and tells `droid.turn_word` (deferred with `ui.after(0)`) only when the words move. Loaded from `init.luau`.
7. **Zeron's hook (two Zeron files):** `ui/screens/chat/turn_glue.luau` reads `ui.shared("chat.turn_word")[s.id]` and passes it as `instead`; `ui/screens/chat/turn_state.luau` `M.of` returns `instead` only where it would return nil (the working word) while streaming, never over Interrupted or a Cloud machine's line. The transcript then draws it as `turn_line` (`ui/ds/transcript.luau` ~599: `StatusIcon working` 14 pt when `spinner`, `$font.size.sm`, `$text.tertiary`), in the reply foot (~860) or the waiting line (~477).

## Facts a later builder needs

- `hook:chat.transcript` is on `ui/screens/chat/session.luau` ~255, inside `#chat-session` which provides `session` (the chat id, ~202). Lane tabs (`lane_tab.luau`) don't have that hook, so the status line shows on the main chat page only (GPUI showed it for the selected chat only).
- A plugin can't conditionally replace an app node: `zeron.place` adds or replaces by selector. Plugin-to-app data goes through a host action that sets an app shared (plugins can only read shareds that are exposed to them).
- A chat's session id in zgx's UI (`store.session:get().id`) is the engine chat id, the same key the proxy uses.
- `zgx test ui` (the Luau `ui/tests/*.test.luau` runner) isn't installed on this laptop; the hook is covered by the headless page test `page_tests.rs` `the_status_line_stands_in_its_own_chats_working_word` with `ui/droid_status_line_fixture.luau` (two chats, real `TurnGlue`).
- Factory's strings were checked in `references/re/factory-re/extracted`: "Compressing session history. The session will continue automatically when done." and "Retrying the model request (attempt ${t.attempt})...".
- Deviation row 43 covers the placement (GPUI and zgx).

## The loops pill (B28a, `bc374114`; checked at `e2c791d9`)

- **Rules:** `src/plugins/droid/loops.rs`, the frozen GPUI `crates/ui/src/harness/loops.rs` carried over. `published(loops, stale, busy)` gives `{ pill = { summary, running?, tone, pulsing }, count, stale, rows }`. `busy_of(asked)` names the `(chat, cron)` that a `session_act` pauseLoop/resumeLoop/stopLoop holds busy.
- **Publishing:** `session_watch.rs` `entry()` adds `loops` to `sessions[chat]`. `Sessions::loop_busy(chat, cron, on)` holds a row busy (Factory's `pendingLoopIds`). `automations_bridge.rs` `droid_answer` sets it before the call and clears it after, beside the automations' `pausing`.
- **Drawing:** `plugins-builtin/droid/loops.luau`, placed `after` `hook:chat.composer.head`. It draws the pill (a secondary sm Button) and its popover list; the rows are redrawn on a string digest. A refused action shows the toast "Failed to update loop: {why}".
  - Lists use `role = "group"`: zgx has no `region` role.
- **Words:** the `loops.*` block in `plugins-builtin/droid/locales/en.json`.
- **Test:** `page_tests.rs` `the_status_line_stands_in_its_own_chats_working_word` checks B28a's pill, list, busy row and refused Stop. Fixture: `ui/droid_status_line_fixture.luau`, which has a `chat.composer.head` div.
- Not yet seen with a loops chat the app lists (R41 item 5 BLOCKED).
