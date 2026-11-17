---
title: zgx plugin drafts and compose after Zeron 0.3.7
kind: builder's notes (not a finding)
checked: b5f41110
sources:
  - apps/zgx/plugins-sdk/zeron.luau
  - apps/zgx/src/plugins/mod.rs
  - apps/zgx/src/plugins/grants.rs
  - apps/zgx/ui/screens/plugins/init.luau
  - apps/zgx/ui/screens/chat/shared.luau
  - apps/zgx/ui/screens/chat/composer.luau
  - apps/zgx/ui/ds/transcript.luau
  - apps/zgx/plugins-builtin/droid/session_commands.luau
  - apps/zgx/plugins-builtin/droid/auto_dialogs.luau
---

Part of the zgx move's notes; merge into `zgx-plugin-ui.md` (its SDK section) when kept.

# Composer drafts from a plugin (Zeron 0.3.5-0.3.7)

## The calls

- `zeron.compose(text, { replace?, session? })` (`plugins-sdk/zeron.luau`, `M.compose`): the plain string form appends on a line of its own to the shown chat's draft and gives the composer the keys. This behaves the same as the old `chat.store.insert` (row 137 holds). With options it goes as `{ text, replace, session }`.
  - Host: `apps/zgx/src/plugins/mod.rs` `compose()` (about line 486). **It drops `session = ""`** (line 498, `.filter(|s| !s.is_empty())`, and its test `compose_takes_words_alone_or_with_replace_and_a_chat`: "a blank chat is the one shown"). Upstream's SDK and init.luau comments say `""` means a new chat's draft. Until upstream settles which is right, no plugin can name a new chat's draft, so the Droid plugin's Continue in chat keeps its 0.15 s timer (`auto_dialogs.luau` `continue_in_chat`).
  - Window: `ui/screens/plugins/init.luau` `run`, `r.kind == "compose"`. It writes through `ChatShared.peek_text_of` and `set_draft_of`. A chat that isn't shown gets the words in `kept`, and `ChatShared.show(key)` puts them back when the chat opens. The composer takes the keys only if the chat is shown at that moment.
- `zeron.focus_composer()` (Daemon, row 142): its own request, `compose_focus`, which runs `ChatShared.focus:add(1)`. Keep it: `compose("")` would add a newline, not just focus.
- Reading the draft (needs the "draft" permission): `zeron.draft()`, `zeron.draft_of(session)`, `zeron.drafts()`. `take_draft`, `put_draft`, `swap_draft` and `drop_draft` set a draft aside and bring it back. Host side: `mod.rs` `draft_of` (about line 527) and the "draft" request (about line 2509). Window side: `shared.luau` `lift` and `lay`. The grants are `draft`, `draft_of` and `drafts` in `grants.rs` OWN_ACTIONS and OWN_SHARED. The Droid plugin doesn't ask for "draft" and has no use for it.

## Focus on arrival

`ui/screens/chat/composer.luau` (about lines 851-875, the `chat_composer_arrived` effect): whenever the route moves to a session or home, the composer takes the keys on the next tick. So a plugin that writes a chat's draft and then opens that chat needs no focus step of its own.

## Droid plugin uses

- Rewind (`session_commands.luau` `rewound`): `zeron.compose(words, { session = chat })`, then `zeron.open({ session = chat })`. The page test is `page_tests.rs`, the rewind test: one compose with `{ text, replace = false, session = "c-fork" }`.
- Continue in chat: `zeron.open("home")`, then `ui.after(0.15, zeron.compose(draft))`. The reason it stays is the `""` problem above.

## Transcript hover strip

`ui/ds/transcript.luau` `strip`: it shows when `at or copy` (d77f671b). Plugins' message actions go in the `chat.message.actions` hook beside Copy. That is where Rewind's button sits (`rewind.luau` `M.AT`).

## Preview's blocked actions

`src/plugins/preview.rs` `BLOCKED` must name every action the code refuses to a preview (`refuse("…")`), or the refusal never fires; the test `every_action_the_code_refuses_is_blocked` scans for it. Upstream's 739ab418 left out `agents.cloud_key`; the merge added it beside `agents.add_key`. A Droid action refused to a preview needs its row there too.
