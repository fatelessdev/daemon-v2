---
title: zgx pieces a spec review build calls (5.23)
kind: builder's notes (not a finding)
checked: bc6cc5be18a368f404d235126b6a80ff7a59b969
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
  - crates/harness/src/droid/permission.rs
  - apps/zgx/src/droid_spec.rs
  - apps/zgx/src/plugins/droid.rs
  - apps/zgx/src/plugins/droid/spec.rs
  - apps/zgx/src/plugins/droid/spec_bridge.rs
  - apps/zgx/plugins-builtin/droid/droid.luau
  - apps/zgx/ui/ds/review_card.luau
  - apps/zgx/ui/screens/chat/review_open.luau
  - apps/zgx/ui/screens/chat/session.luau
  - apps/zgx/ui/screens/chat/lane_tab.luau
  - apps/zgx/plugins-builtin/droid/plan_pane.luau
  - apps/zgx/plugins-builtin/droid/plan_bar.luau
  - apps/zgx/plugins-builtin/droid/locales/en.json
  - apps/zgx/plugins-sdk/zeron.luau
  - apps/zgx/src/plugins/mod.rs
  - apps/zgx/src/plugins/surfaces.rs
  - apps/zgx/src/plugins/grants.rs
  - apps/zgx/ui/screens/plugins/init.luau
  - apps/zgx/ui/screens/panel/plugin_tab_close.luau
  - apps/zgx/src/plugins/droid/page_tests.rs
  - apps/zgx/ui/droid_plan_fixture.luau
  - crates/engine/src/droid_review.rs
  - crates/engine/src/rpc.rs
  - crates/engine/src/sessions.rs
  - crates/rpc/src/lib.rs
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


# What B14a built (for B14b and B14c)

## The question (driver)

- `crates/harness/src/droid/permission.rs`: a single-tool `exit_spec_mode` or `propose_mission` request is a question whose `prefill` is JSON with `kind`:
  - spec: header `"Approve spec"`, prefill `{ kind: "spec", plan, title?, contextSavingsPercent?, options: [[label, outcome], …] }` (`SpecRequest` plus `kind`).
  - mission: header `"Mission proposal"`, prefill `{ kind: "mission", proposal, title?, options: [[label, outcome], …] }` (`mission_prefill`). The options are Droid's own (`proceed_once` "Yes, allow", maybe `proceed_always`, `cancel` "No, cancel").
- Answer: `respondInput` with `[{ questionId, labels: [<label of outcome>] }]`, plus `{ questionId: "<qid>:comment", labels: [feedback] }` for comments (`Choices::answer`). No labels at all reads as a cancel.
- A refused permission's result is the bare `"Tool execution cancelled by user"` (`droid/src/core/ToolExecutor.ts` 1586-1596), which is also what several interrupt paths write.

## The rules and the waiting review (Rust)

- `apps/zgx/src/droid_spec.rs`: `approval_outcome`, `levels`, `handoff_offered`, `effective`, `next_level`, `is_new_session`, `line_number`, `feedback`, `card`, `row`, `Review`.
- `waiting(chat, part, entry, config)` is called by `chat.rs` `session_value` (H1). It returns the composer's ask for a review, `{ request, kind = "review", of = "spec"|"mission", tool?, title? }`, keeps the `Review` per chat in a thread-local, and calls the `on_moved` listener when that changes. `reviews()` and `review(chat)` read it back. Only chats that some view builds are kept: a chat no longer shown keeps its last review.
- `row(part)` is called by `chat.rs` `tool_row` (H2) and gives the row's `review = { kind, state, title?, plan?, saved_file?, output_ref?, waiting_state?, running_state? }`. Tool rows are cached, so the chat page picks the state itself (see `review_card.luau` `stands`).
- zgx's doc keeps no tool input (`crates/engine/src/sessions.rs` `render_parts`, `crates/doc/src/parts.rs` `sanitize_tool_call`). A row therefore has no plan or title; only the waiting review carries them. Deviation 140 records this (open).
- Tool output in the doc is a summary of at most 160 characters with "…" (`crates/doc/src/parts.rs` `summarize_tool_output`). The approved/accepted flag is read from its head (`flag`). The saved file is read from the whole output: `FetchToolBlob { blobRef }` gives `{ text }`.

## The proxy (plugin side)

- `apps/zgx/src/plugins/droid/spec.rs` (pure, tested) and `spec_bridge.rs` (engine calls). It publishes `reviews` under `plugin.droid.droid` for a plugin that calls `droid_watch_reviews` (it is in `grants.rs` OWN_ACTIONS). The ops (`droid_call`) and their answers are listed in `spec.rs`'s module doc.
- Engine calls:
  - `QueueCommand { chatId, command: { kind: "respondInput", … } }`.
  - `DroidSessionAction { sessionId, action: { kind: "queueMessage", text, waitForTurnEnd: false } | { kind: "takeSpecHandoff" }, targetDeviceId? }`, targeted with `session_watch::target_of`.
  - Handoff: `Mutate createChat` (source config, `plan = false`, `droid_autonomy::merge` at the approved level), then `BindDroidSession`, then `QueueCommand run`.
- `droid.luau`: `droid.reviews()` and `droid.review.answer / retry / save / file`.
- `init.luau`: a placeholder `droid-plan` tab (title and plan, read-only) for B14b to replace. Plugin word: `plan.untitled` = "Specification".

## The card (Zeron side)

- `ui/ds/review_card.luau` `Card { tool, on }`: the spec card (title, type line, "Awaiting review", and Download / Default App / File Explorer for a saved file) and the mission row. It opens only while its review waits, because that is the only time a plan exists in zgx.
- Threading: activity `Props.review` → `row(..., review)`; transcript `Props.on_review` → `view.review` → the Activity `review`; `screens/chat/session.luau` fills `on_review` with `review_open.on(which, session)`. Main chat page only (lanes pass none).
- `screens/chat/review_open.luau`: `M.opener` is set by `screens/panel/init.luau` (one line beside `lanes_card.opener`). It opens `{ plugin = "droid", kind = "droid-plan", title = "Plan", icon = "document", data = { chat, key = "plan:<chat>", tool, kind, title?, pending } }`. Note that `open_plugin_tab` finds an existing tab by `data.key` and does not update its `data`. The card's file actions go through `plugin.droid.droid_call` `review_file`.
- Words: `ds.review_card.*` in `ui/locales` (merged with `tools/i18n.py`; on Windows run it with an `fcntl` stub, because the tool imports it). Watch out: `merge` with `--locales <plugin>` still rewrites `ui/ds/locale_en.luau` from the plugin's catalog, which empties it. Run `tools/i18n.py fallback` afterwards.
- Luau trap: a statement that starts with `(` (for example `(require :: any)(…)`) straight after another line is "Ambiguous syntax", and it stops the whole panel from loading. Assign to a local first.
- H5: `store.luau` `escape_chat(id, running, ask?)` and `escape()` do nothing for an ask of kind `"review"`. `lane_tab.luau` passes `session.ask`.

Proposed to merge into `docs/zgx/reference/zgx-droid-spec-review.md`, which covers the same topic. All paths are relative to the worktree root.

## The Plan tab (plugin side)

- `apps/zgx/plugins-builtin/droid/plan_pane.luau`: `require("./plan_pane")(zeron, droid)` returns:
  - `KIND` ("droid-plan");
  - `data(chat, tool, kind, title, pending)`: the tab's data, key `plan:<chat>`;
  - `Tab(tab)`: the body that `zeron.tab` registers;
  - `opener()`: a node of nothing at `hook:chat.transcript` that calls `panel.open_tab{…, replace = true}` once for each request.
  - Wired in `init.luau` (look for `plan_pane`).
- **Where the pane's state lives.** A tab's data is static while it is mounted, so the state sits in a plugin-level table, `reviews`, keyed `<chat>:<tool>`. Each entry's `ui.state`s are named `droid.plan.<n>.*` (snap, submitting, failed, level, choice, comments). `<n>` is a counter, so a cleared review never finds its old states again. `close()` drops the entry.
- **B14c hooks in here.** `r.comments` (a `ui.state` of `{ {anchor, body} }`) is what `submit` sends and what both bars read (reject is disabled for a mission with no comments; Retry is disabled with none). B14c fills it from the selection menu and the comment UI. Nothing else in the pane needs to change.
- `submit(choice)` is Plu's `m`:
  - Approve calls `droid.review.answer(chat, request, {level, new_chat}, comments)`.
  - Cancel with comments takes two steps: `answer(…, {outcome="cancel"}, {})`, then `failed=true`, then `droid.review.retry(chat, plan, comments)`, so the failure bar's "Sending feedback…" shows the way Factory's u/l flow does.
  - The combined `with_message` path in `spec.rs`'s `answer` is not used by the pane.
  - `HANDOFF_FAILED` (spec.rs's English constant) is matched to raise the toast.
- `apps/zgx/plugins-builtin/droid/plan_bar.luau`: `require("./plan_bar")(zeron)` returns:
  - `effective(chosen, offered)` and `next_level(now, offered)`;
  - `Approval{review, submit}` and `Failure{review, retry}`.
  - The `review` table they take: kind, levels, handoff, savings, default_level, plus the states level, choice, submitting, comments.
  - Ids: droid-plan-autonomy, -reject, -approve, -approval, -failure, -retry.
  - The New chat menu is `ui.menu(Menu.panel{…})` anchored on the approve button. A test reaches its row with the target `"\"New chat\""`.
- Words live under `plan.*` in `locales/en.json`. zh-Hans falls back to them.

## H6: closing and replacing a plugin's tab

- SDK (`apps/zgx/plugins-sdk/zeron.luau`, in the panel context):
  - `open_tab{…, replace?}`;
  - `close_tab{key}`, which invokes `plugin.<id>.close_tab {session|page, key}`.
- After editing the SDK, copy it byte-for-byte into every plugin under `plugins-builtin/*` and `plugins-dev/*`. A test in examples_tests checks the copies.
- Host side:
  - the `plugin.{id}.close_tab` action in `apps/zgx/src/plugins/mod.rs` (line ~2423);
  - `fn close_tab`, line ~2484: needs "panel.tabs" and refuses another plugin's page;
  - `surfaces::close_tab`, line ~69;
  - `"close_tab"` in `grants.rs` OWN_ACTIONS;
  - the request `panel_tab_close`, then `ui/screens/plugins/init.luau` (line ~221), then `Panel.close_plugin_tab`.
- Panel side, in `ui/screens/panel/init.luau`:
  - `open_plugin_tab` (line ~588): with `replace`, the found tab is closed and opened afresh when its data differs.
  - `close_plugin_tab` (line ~606).
  - The logic for both sits in the new `ui/screens/panel/plugin_tab_close.luau`: `differs`, and `close`, which uses the shown panel's closer when the tab is the one shown.
  - `init.luau` has a v2 copy, so re-bless with `ZERON_V2_BLESS=1 cargo test --bin zeron-zgx zeron_v2_is_in_step`.

## Row 140: an answered call's input, read from the run journal

- Engine:
  - `crates/engine/src/droid_review.rs`: `input_of(ToolCall)` maps ExitSpecMode and ProposeMission to `{kind, plan, title?}`; `read(journal, doc, tool)`; `serve` checks the host the way ReadToolOutput does.
  - Hooks: `mod droid_review;` in lib.rs; `SessionsEngine::run_journal()` in sessions.rs (line ~749).
  - `methods::READ_REVIEW_INPUT` = "ReadReviewInput", in `crates/rpc/src/lib.rs` (line ~302). It is on the forwardable list and dispatched in `crates/engine/src/rpc.rs` (lines ~2661 and ~6197). It is not on the agent allow-list.
- zgx proxy:
  - `spec.rs`: `Op::Input`, `input_params(chat, tool, host)`, `input_read(answer)`.
  - `spec_bridge.rs` (line ~99): calls the engine with `crate::chat::host_of(&chat)`.
- Plugin: `droid.review.input(chat, tool)`, which sends op `review_input`.
- Card (outside the plugin):
  - `ui/screens/chat/review_open.luau` caches the reads and serves them through the handler `input(tool, got)`.
  - `ui/ds/review_card.luau` asks once a card is answered (`On.input`, optional), then shows the title and opens the tab read-only.

## Tests

- `apps/zgx/src/plugins/droid/page_tests.rs`, test `the_plan_tab_shows_a_review_and_answers_it_as_factorys_panel_does`, uses the fixture `ui/droid_plan_fixture.luau`.
  - The fixture's modes: spec, mission, answered and transcript.
  - It plays `plugin.droid.droid_call` by op.
  - `page_in` also registers `droid_watch_reviews`, `droid_watch_session` (needed by the plugin's other nodes at `hook:chat.transcript`) and `close_tab`.
  - The fixture's host only hears `close_tab`; it doesn't carry it out. So after a close, the test publishes the next request and then moves `droid_plan_fixture.mount` on, which mounts the tab afresh the way the opener's `open_tab` would. Tabs still mounted after their close read their call's input once their review leaves; that's the designed read-only path.
- Pitfalls:
  - A `@ds/button` `tooltip` takes a string or a node, never a function. For live words, use `Tooltip { function() … end }` (`ui/ds/tooltip.luau`). For a tooltip shown only sometimes, swap the button in a `ui.presence`, as the mission's reject does.
  - A Python edit that writes `\0` puts a real NUL into a Luau file. Git then shows the file as binary, and `require` of the module returns a boolean.
- v2: `ui/screens/panel/init.luau`'s H6 hooks weren't brought over to `ui/templates/zeron-v2/` (a v3-only change, as B14a's card-opener hook). Under v2, `close_tab` does nothing and `replace` is ignored; `plugins/init.luau` checks for `Panel.close_plugin_tab` before calling it.
- `crates/engine/src/droid_review.rs` has 3 unit tests. `spec.rs` has `an_answered_calls_input_is_read_from_its_host`. `surfaces.rs` has `a_tab_is_closed_by_its_key`.
- The TestApp API source lives in the cargo git checkout: `~/.cargo/git/checkouts/zgx-*/d391ea7/crates/zgx-script/src/testing.rs`. It has `find`, `target`, `click`, `wait_until`, `tree`, and `host.set_state`. Target syntax is documented at line ~570.
