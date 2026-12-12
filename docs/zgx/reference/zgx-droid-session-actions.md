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
  - apps/zgx/plugins-builtin/droid/create_skill.luau
  - .claude/skills/verify-droid-harness/wider/r26_engine.rs
  - apps/zgx/src/plugins/droid/page_tests_b19g.rs
  - apps/zgx/ui/ds/command_palette.luau
  - apps/zgx/ui/screens/shell/palette_finds.luau
  - apps/zgx/src/plugins/droid/page_tests_b19e.rs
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
  - Ops: `session_act { chat, action }` (whitelist `ACTIONS`), `context_breakdown { chat }`, `create_skill { chat, description }`, `fork { chat, title }`.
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
  - The pick step (rows numbered newest-highest, `alt-arrow-right` chevrons, `ui.scroll` 360 tall) and the confirm step's Back are reached through `/rewind-conversation` (added in B15c, below).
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

## Copy, search, trust (B15c)

### Map

- **Rewind's second way in (session 24, the user's "add it").** `/rewind-conversation` is the Droid driver's app command (`app_commands.rs`, offered as `Offer { rewind }`: not in a mission or on its lead, Factory's `e2`). The window takes it as the event `rewind_conversation`; `session_commands.luau` opens `Rewind.open` at its pick step (idle guard and toast first). Listed in a child chat too, where it opens nothing (the driver can't tell a child chat: row 33).
- **Folder trust (row 156).** `crates/harness/src/droid/session.rs` `trust_folder`, run before `initialize_session` for a new session only: `daemon.check_folder_trust { path: cwd }`, then `daemon.trust_folder { path: trustRootPath }` when `promptRequired`. Both methods are on `daemon_client.rs`'s session-less list. Errors are Factory's words as `HarnessError::Protocol`.
- **Copy as Markdown (row 56).**
  - Format: `crates/harness/src/droid/session_markdown.rs` `markdown(messages, owner)` (`C0a`, `Y6e` rows, `b0a`/`y0a` tool calls, hooks and the compression notice left out). `droid::session_markdown(session)` pages `daemon.get_session_messages` (100 a page) and reverses to oldest first.
  - Engine: `DroidSessionAction::Markdown` answers `{ markdown }`; the proxy's `session_act` allows `"markdown"`.
  - Who gets it: `session_watch.rs` publishes `missionAgent = true` on a child chat of a mission (`copy_markdown.rs` `mission_agent`); `droid.copy_chats()` is the Droid chats without it.
  - Plugin: `session_commands.luau` `zeron.menu { kind = "session", id = "copy_markdown", only = copies }`, then `pcall(ui.clipboard.write, …)` and Factory's toasts. The manifest gains "clipboard".
- **Session search (rows 157, 158).**
  - Proto: `SessionSearchHit` gains `hit_count` and `snippets` (every hit's, flattened: `Che`). GPUI's two literals got the new fields (compile only).
  - Proxy: `apps/zgx/src/plugins/droid/session_search.rs`. Ops `search_sessions { query }` (engine `SearchDroidSessions`, answer `Answer::Search`: rows `{ session, title?, time?, count, snippets = [{ text, at }], chat? }`, two snippets, `kif`-cleaned, marks as byte indexes, `chat` the chat here holding the session) and `search_open { session, title? }` (`Asked::Session`, the GPUI `open_droid_search_hit` path in `automations_bridge.rs` `open_session`).
  - Host hook, general: `apps/zgx/src/plugins/palette_sources.rs`. A plugin allowed "ui.add" offers a search with `plugin.<id>.palette_source(true)` (an own action, in `grants::OWN_ACTIONS`). `plugins.palette_search(query)` pushes a `palette_search` call to each offering plugin that's on, waits for each answer (`result()`'s new branch), and returns the rows tagged with their plugin. `plugins.palette_open { plugin, row }` pushes a `palette_open` call. A plugin's reload lets its waiting searches go.
  - SDK: `zeron.palette_search(find)`; `find(query)` gives rows or a promise of them; the SDK keeps each row's `run` by id and answers plain rows. Copied to the four builtins.
  - Palette: `ui/screens/shell/palette_finds.luau` (Daemon's file) wraps `search_files`: Zeron's file rows first, then the plugins' rows as session rows (`scope = "sessions"`, the held chat's look from `session_items`). The hook in `palette.luau` is the root's `search` function (about ten lines). `ui/ds/command_palette.luau` gains `Item.snippets` (a 16 px line each, `marked`) and draws a session row's `hint`. Zeron v2 copies neither file.
  - Plugin: `plugins-builtin/droid/session_search.luau`; `droid.search`, `droid.search_open` in `droid.luau`; words `session_search.*`.

### Pitfalls met

- **A plugin's action must be in `grants::OWN_ACTIONS`**, or `ui.invoke` fails with "the app does not expose it to plugins" and the whole plugin stops loading (every Droid page test fails).
- **`ui.clipboard.write` raises with no window platform** (headless tests) or no grant: wrap it in `pcall`.
- **Never run `cargo fmt`**: the repo isn't rustfmt-formatted, and it rewrites dozens of files.
- **Shell heredocs with quotes break** in this Bash; write scripts with the file tool and run them with `python -I`.

### Tests

- Harness: `session_markdown::tests` (3), the folder-trust tests in `session.rs` (2), `app_commands` and `commands` updated for `Offer`.
- Proto: `search_tests` (1).
- zgx: `plugins::droid::session_search::tests` (3), `plugins::palette_sources::tests` (2), `palette_finds_tests` (1, on the shell's fixture), `page_tests::session_search_answers_the_palette_and_opens_a_hit`, the Copy section of `session_commands_act_once_and_open_their_dialogs`, the `/rewind-conversation` section of `rewind_offers_factorys_button_and_modal`, `copy_markdown::tests`.

## Create Skill: Factory's rules, and running it headless (B19a)

- **Start's guard** is Factory's: `Cdc` (R:568256-568321) enables Start (and ⌘/Ctrl+Enter) only when `description.trim()` is non-empty and not `starting`; `emptyError` is unreachable from the button. `create_skill.luau` does the same. An in-app step "press Start with the field empty" can't happen in Factory either.
- **The fork's mode:** `HZd` R:867477 `updateSessionSettings(f, { interactionMode: Spec })`, so the new chat's Plan chip is right (`session_actions.rs` `skill_config`, harness `prepare_skill_creation`). Title `$Zd` R:867455-867458: "[skill-creation] Skill Creation: <source title>".
- **Gaps found:** Factory disables the example "Use" buttons while starting (built by B19g, below); `HZd`'s `userMessageSource: d3()` is not sent (row 165, the user's decision).
- **The transcript** draws the person's line only ("Create a reusable skill: …"); the `<system-notification>`/`<system-reminder>` parts don't show.
- **Headless run:** `r26_engine.rs` `r27_item15_skill_creation_reaches_droid` (in `r26_engine.ps1`'s default list) makes `session_actions_bridge.rs` `create_skill_chat`'s calls in order: `DroidSessionAction fork {title}`, `Mutate createChat` (config `plan = true`), `BindDroidSession`, `Mutate renameChat`, `DroidSessionAction prepareSkillCreation`, `startSkillCreation {text}`; then `WatchDocMessages` until the user entry and serve.ts's `echo` answer show. Run serve.ts with `DROID_EXECUTABLE=<main checkout>\droid\dist\droid.exe`, then `r26_engine.ps1 -Port <p> -Work <w> [-Only r27_item15_skill_creation_reaches_droid]`.

- **While starting (Factory's `Cdc` R:568241-568405, B19g `67ad5147`):** Factory disables Cancel (Daemon keeps it live, row 152), Start (and shows it loading) and every example's Use; the text area stays enabled. Daemon's Use buttons are `disabled = busy`. Test `page_tests_b19g.rs` `the_examples_are_locked_while_skill_creation_starts` opens the dialog by publishing `sessions.chat-a.events` (`{ id, kind = "create_skill", text }`) on `droid_status_line_fixture.luau` and holds Start's call open.

## ⌘K: one row per session (B19e, `e3ec9bf9`)

- **Two sources of session rows.** `ui/screens/shell/palette.luau` `session_items()` lists every chat (`id = session:<chat>`); `palette_finds.luau` `rows_of` adds the plugins' finds (`find:<plugin>:<id>`), a Droid find held by a chat drawn as that chat. `ui/ds/command_palette.luau` `build` merges them: the page's pool loop, then the search's far rows (`found_far`, first `SEARCH_MOST`).
- **The hook (Zeron's file):** an item's `covers = <page row id>`. While a listed far row covers it, the page's row is left out of the list but stays `matched`, so a longer query narrows from it. `rows_of` sets `covers`, `pinned` and `alt` (Unarchive) from the held chat's own row.
- **Factory.** While typing, sessions come only from `$jo` R:922823-923135: title matches (`Fli`, `Vpu`) and index hits merged by `XUe` R:922642-922660 (one per `sessionId`, snippets unioned, `hitCount` the max). Recent sessions (`rof`) only with nothing typed (R:1065862-1065868). A real second chat with the same title is listed in both apps.
- **Test.** `page_tests_b19e.rs` `a_droid_find_and_its_own_chat_are_one_palette_row` (`shell_fixture.luau`, `plugins.palette_search` played, counts `option` lines). The Luau palette tests (`ui/tests/command_palette_order.test.luau`) need the `zgx test` CLI, not installed on this laptop.
