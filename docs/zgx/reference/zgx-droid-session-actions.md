---
title: zgx Droid session actions (B15, from B15a's and B15b's keep-files)
kind: builder's notes (not a finding)
checked: 8f4d7bf3
sources:
  - crates/harness/src/droid/app_commands.rs
  - crates/harness/src/droid/session.rs
  - crates/harness/src/droid/store.rs
  - crates/harness/src/droid/mission.rs
  - crates/harness/src/droid/mod.rs
  - crates/proto/src/droid_session.rs
  - crates/engine/src/droid_session.rs
  - apps/zgx/src/plugins/droid.rs
  - apps/zgx/src/plugins/droid/session_actions.rs
  - apps/zgx/src/plugins/droid/session_actions_bridge.rs
  - apps/zgx/src/plugins/droid/new_chat.rs
  - apps/zgx/src/plugins/droid/create_skill.rs
  - apps/zgx/src/plugins/droid/context_breakdown.rs
  - apps/zgx/src/plugins/droid/session_watch.rs
  - apps/zgx/src/plugins/plugin_menus.rs
  - apps/zgx/ui/screens/plugins/menus.luau
  - apps/zgx/ui/ds/composer.luau
  - apps/zgx/ui/screens/chat/composer.luau
  - apps/zgx/plugins-builtin/droid/
  - apps/zgx/src/plugins/droid/rewind.rs
  - apps/zgx/src/sessions.rs
  - apps/zgx/ui/droid_rewind_fixture.luau
  - apps/zgx/ui/ds/transcript.luau
---

# Droid session actions on zgx (B15)


## Typed commands: how `/compress`, `/handoff`, `/create-skill` flow

- **The driver lists them.** `app_commands.rs` holds `ROWS` (Factory's descriptions) and `parse(prompt, skill_creation)`; `commands.rs` `slash_commands(commands, skills, app)` puts them first and drops Droid's rows with the same name (case-insensitive). `session.rs` `advertise_commands` calls `app_commands::rows(self.skill_creation())`, and the advertisement is sent again when the mission lock flips (`advertised_skill_creation`).
- **The mission lock**: `mission.rs` `Mission::holds_skill_creation()` (fields `state`, `begun`, set from `loaded()` and `notification()`).
- **The driver runs them.** In `session.rs`, `run()` (the first prompt) and `steer()` parse the prompt. A steered command emits `Steered`, because the engine retires a steer's ledger entry at `Steered`. Then `app_command()`:
  - compress and handoff send `daemon.compact_session` on the run's own client (`mod.rs` `compact_params`) as `Pending::AppCommand`;
  - create-skill only notes `{ running: false, text }`.
  - `app_command_done()` notes `removed`, `new_session` or `error`.
- **The store holds the outcome.** `store.rs` `note_app_command`, `take_app_command` (once, by `seq`, only when finished). `HELD_COMMANDS` covers the case where no registry entry exists yet. The outcome is published as `DroidSessionState.app_command` (proto `AppCommand`).
- **Engine actions.** In `crates/engine/src/droid_session.rs` `act()`:
  - `TakeAppCommand { seq }` takes the outcome, and nudges the doc mirror after a compress that succeeded.
  - `PrepareSkillCreation` loads the session, sets Spec mode and answers its skill files.
  - `StartSkillCreation { text }` sends `add_user_message`.
  - Prepare and Start are split because `daemon.list_skills` needs a loaded session.

## Window side (zgx proxy)

- **Ops.** `droid.rs` `call` dispatches `session_actions::call` to `Asked::SessionOp(Op)`. `automations_bridge.rs` answers it with `Bridge::droid_session_op` (in `session_actions_bridge.rs`).
  - Ops: `session_act { chat, action }` (whitelist `ACTIONS`), `context_breakdown { chat }`, `create_skill { chat, description }`.
- **Taking the outcome.** `session_watch_bridge.rs` `droid_session_heard` calls `droid_take_app_command(chat)` after each frame. `Sessions::to_take` gives the target and `seq`, and `session_actions::taken` maps the answer to:
  - `Taken::Event`, published as an event on the chat;
  - `Taken::Handoff`, which makes the chat (`handoff()`), records `continue_from`, and publishes the event `{ kind = "handoff", chat }`.
- **Publishing.** `session_watch.rs` `entry()` publishes:
  - `status { key = "compressing" }` while a compress or handoff runs;
  - `events` (the last 8; ids rise across chats);
  - `continues` (dropped once the chat's state is working).
- **Making chats.** `new_chat.rs` `NewChat { source, config, session, device, title, archive_source }.calls(chat)` makes a chat from another. It is shared with B15b (rewind sets `archive_source`; moving the pin is still to build).
- **`/create-skill`'s steps.** `session_actions_bridge.rs` `create_skill_chat`: Fork, make the chat (`skill_config`: `plan = true`, no mission mode), `PrepareSkillCreation` on the fork, `create_skill::first_message`, then `StartSkillCreation`.

## The context-ring hook (Zeron files, default only)

- **Menu kind.** `plugin_menus.rs` `valid_kind` accepts `"context"`.
- **First item.** `ui/screens/plugins/menus.luau` `M.first(kind, context)` returns what runs the first matching item, or nil.
- **Ring click.** `ui/ds/composer.luau` has a `context_click` prop, read at click time by `ring()`. `ui/screens/chat/composer.luau` passes `menus.first("context", { id = chat })`. This file has a v2 copy: re-bless after edits (deviation 139).

## Plugin (`plugins-builtin/droid/`)

- **`droid.luau`:**
  - `droid_chats()`: the keys of the published `sessions`; it drives the menu's `only`.
  - `session_act`, `context_breakdown`, `create_skill` (all through `ask`).
- **`session_commands.luau`:** placed `before` at `hook:chat.transcript`.
  - Acts on each event once: a plugin-level `seen`, plus a per-chat `floor` set at the first non-nil read, so a plugin reload doesn't replay events.
  - Draws the continuation note.
  - Registers `zeron.menu { kind = "context", id = "breakdown", only = droid_chats }`.
  - Shows one dialog at a time (`ui.state("droid.session.dialog")`), drawn by the node whose chat it is.
- **Dialogs:** `create_skill.luau` and `context_breakdown.luau` (breakdown colours in `INK`).
- **Tests:** `src/plugins/droid/page_tests.rs` `session_commands_act_once_and_open_their_dialogs`, on `ui/droid_status_line_fixture.luau`.
  - A test that publishes `status` must register the `plugin.droid.droid_turn_word` action.
  - A menu item is run by setting `plugin.droid.calls` to `[{ id, kind = "menu", item, args }]`.

## Pitfalls met

- **`ui.after` takes milliseconds.** `auto_dialogs.luau`'s `ui.after(0.2, …)` is effectively immediate.
- **i18n on Windows.** Run `tools/i18n.py --locales plugins-builtin/droid/locales merge <fragment>` with a stub `fcntl.py` on `PYTHONPATH`, then `tools/i18n.py fallback`. This time it left `ui/ds/locale_en.luau` unchanged.
- **Empty `only`.** A `zeron.menu` item with `only = {}` shows nowhere; `only = nil` shows everywhere.
- **Asked variant names.** `Asked` already had `Session { session, title }` (automations), so the new variant is `SessionOp`.


## Rewind (B15b)

### Map

- **The button** sits in Zeron's own hook `chat.message.actions` (`ui/ds/transcript.luau`, the hover strip beside Copy, upstream). It is placed at `.message-user >> hook:chat.message.actions`, so it only shows on the person's messages. No Zeron UI file was edited.
  - The place function reads `zeron.context("session")` and `zeron.context("message")` and passes them as props (session_commands.luau).
- **Offer and guard.** `session_watch.rs` `entry()` publishes `rewind = { idle }` for a chat that `rewind::offered` (Factory's `nb`) and whose session has sent a frame.
  - `Watched.rewind` is set in `show()` and recomputed in `chats_read()`.
  - Not offered: a chat with `parentChatId` (worker, child or called session) or with `modelOptions.missionMode` set ("on" or "v2").
  - `idle` = `working_state == "idle"`.
- **Pressing it** (rewind.luau `Button`):
  - not idle: Factory's toast;
  - idle: `droid.session_act(chat, { kind = "rewindPoints" })` (Droid's daemon), then the dialog state `{ kind = "rewind", points, message }`.
- **The modal** (rewind.luau `Dialog`):
  - The confirm step uses ds Dialog's own foot (Cancel, then Rewind / Rewinding…), with `hold` while it works.
  - The pick step (rows numbered newest-highest, `alt-arrow-right` chevrons, `ui.scroll` 360 tall) and the confirm step's Back are built but unreachable: only `/rewind-conversation` opens them, and deviation 33 leaves that command out.
- **The op.** `rewind { chat, message }` becomes `Op::Rewind`. `session_actions_bridge.rs` `rewind_chat` runs:
  1. the `Rewind` action, titled `rewind::fork_title`;
  2. `NewChat` with the source's config and `archive_source: true`;
  3. `sessions::move_pin(from, to)`, which goes through `Sessions::want`, so it becomes a `changeSidebarPin` unpin and pin in place.
  - It answers `{ chat }`.
- **Draft and opening.** `rewound(chat, words)` (session_commands.luau) stores `drafts[chat]` and calls `zeron.open`. The new chat's `hook:chat.transcript` node takes the draft in a `ui.after(0)` callback and calls `zeron.compose(words)`.
- **Ids.** A transcript user message's id is Droid's own id on the host. A synced copy shows `droid-msg:<id>`, which `Rewind.droid_id` strips.
- **`session_act` no longer whitelists `rewind`.** The `rewind` op is the one path.

### Pitfalls met

- **Read contexts in the place function, not in a `ui.component` it returns.** The component's body runs later and would read the window's context instead (nil session in tests).
- **Don't set a state inside an effect that reads it and also schedules a `ui.after`.** The re-run drops the callback. Take the value inside the callback instead.
- **Test tree text truncates long lines** ("Changed fil…"). Assert on a prefix.
- **`"text"` selectors match exact text; `~"text"` matches contained text.** `hook:` works as a part of a `>>` chain.

### Tests

- `plugins::droid::page_tests::rewind_offers_factorys_button_and_modal` (fixture `ui/droid_rewind_fixture.luau`).
- `rewind::tests` (2) and `session_watch::tests::rewind_is_offered_with_droids_working_state`.
- `sessions::tests::a_pin_moved_to_another_chat_keeps_its_place`.
- `session_actions` tests extended.
- Older session_watch tests now expect `rewind` in their entries.
