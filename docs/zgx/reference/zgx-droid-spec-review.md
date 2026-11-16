---
title: zgx pieces a spec review build calls (5.23)
kind: builder's notes (not a finding)
checked: f9f694ef5ea537e5b04d2ef7d569bd8708de29d8
sources:
  - apps/zgx/src/chat.rs
  - apps/zgx/ui/ds/activity.luau
  - apps/zgx/ui/ds/transcript.luau
  - apps/zgx/ui/ds/markdown.luau
  - apps/zgx/ui/ds/selection_menu.luau
  - apps/zgx/ui/ds/comment.luau
  - apps/zgx/ui/ds/text_area.luau
  - apps/zgx/ui/screens/chat/asks.luau
  - apps/zgx/ui/screens/chat/store.luau
  - apps/zgx/ui/screens/panel/init.luau
  - apps/zgx/ui/screens/files/init.luau
  - apps/zgx/plugins-builtin/droid/zeron.luau
  - apps/zgx/plugins-builtin/droid/init.luau
  - apps/zgx/src/plugins/droid/automations_bridge.rs
  - apps/zgx/src/editor_menu.rs
  - apps/zgx/src/files.rs
---

Where things are, for the spec review build (design in `docs/zgx/findings/5.23-spec-review-on-zgx.md` §4).

## The chat host (`src/chat.rs`)

- The open chat's waiting question: `asked` 5631-5638 (last reply's unresolved `input` part); shaped for the composer by `ask_value` 5667-5715 (`{ request, kind = "approval" | "question", … }`); published in `session_value` 5767 (`ask`) and 5815 (`running`).
- `running` is true for status `working` or `awaitingInput` (`Chats::running` 1613-1618).
- The sidebar's per-chat waiting kind: the `asks` map, 1130-1150 (`ask_kind` 5642).
- Answering: `respond` 2786-2853 ends in `command(chat, { kind = "respondInput", requestId, answers })` = engine `QueueCommand { chatId, command }` (3142-3160).
- Tool rows: `tool_row` 5448-5548 (an `unknown` call is `exec` "Used <name>", 5495-5501; the `subagent` field, 5525-5538, is the model for an extra field; output via `tool_details::tool_fields`, 5540); `call_text` 5559.

## The transcript (`ui/ds`)

- `activity.luau`: `Tool` type 37-70; `row` 590-800 (28-point button; click toggles the call, or `open_subagent(sub)` for a `subagent` row, 630-632, 693-698).
- `transcript.luau`: `on_open_subagent` prop 194, threaded 636, 664, 827, 1907; hooks are nodes with `hook`, `class`, `provide` (807-809).
- `screens/chat/lane_tab.luau:1197-1211` fills `on_open_subagent`.

## Composer and Escape

- `screens/chat/asks.luau` `bind` 122-147: draws only `kind == "question"` / `"approval"`; the composer's other use of them, `composer.luau:1191`.
- `screens/chat/store.luau` `escape_chat`, `escape` 294-325 (needs Settings' "Escape stops the agent"; called from `session.luau:217`).
- `ds/composer_ask.luau` 45-46, 218-220: a shown question takes Escape.

## Panel tabs from a plugin

- SDK: `zeron.context("panel")` (`plugins-builtin/droid/zeron.luau:226-245`) gives `{ session }` even off the panel; `panel.open_tab { kind, title, icon, data }` 279-293. No `close_tab`.
- Host: `Panel.open_plugin_tab(session, { plugin, kind, title, icon, data })`, `screens/panel/init.luau:559-596` (reuses a tab by `data.key`, else by title).
- Example opener: `plugins-builtin/droid/init.luau:146-177` (`hook:panel.empty`).

## Markdown, selection, comments

- `ds/markdown.luau`: props 74-139 (`find`, `window` optional: leave it off to lay out every block); `runs_now` 641-689 cuts spans at find ranges and washes them (`$zeron.editor.match`); `span.underline` 786.
- `ds/selection_menu.luau`: `read()` 27-36 gives `{ text, top, bottom }`; a plugin's copy reads nothing (20-22). Host side: `main.rs` `read_selection` / `clear_selection` 775-790, `selected` 867-906.
- `ds/comment.luau` 1-70: `CommentCard { author, body, mine, compact, on_edit, on_delete, content, actions }`, `Thread`, `ReplyComposer`. The files pane's inline draft and card: `screens/files/init.luau:393-470` (`ds.InlineComposer`, `ds.CommentCard`).
- `ds/text_area.luau` 16-41: `on_submit` is ⌘Enter; `on_key` for Enter and Escape.

## Files and sessions

- Save dialog: `src/editor_menu.rs:306` (`save_file`).
- Open in its app / reveal: `files.open_external`, `files.reveal` (`src/files.rs:246-251`, `show` 1046-1056), inside the session's folder on this device only.
- A Droid session as a chat: `open_session` (`src/plugins/droid/automations_bridge.rs:286-310`, `Bound::Run`).
