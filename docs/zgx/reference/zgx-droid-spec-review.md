---
title: zgx pieces a spec review build calls (5.23)
kind: builder's notes (not a finding)
checked: 6c7da645e02dcb71f1acecef843ab150de1ee89c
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
  - apps/zgx/src/selection_ends.rs
  - apps/zgx/src/main.rs
  - apps/zgx/ui/ds/markdown_marks.luau
  - apps/zgx/plugins-builtin/droid/plan_comments.luau
  - apps/zgx/plugins-builtin/droid/plan_pictures.luau
  - apps/zgx/plugins-builtin/droid/zeron-plugin.json
  - crates/proto/src/droid_session.rs
  - crates/engine/src/droid_session.rs
  - crates/harness/src/droid/mod.rs
  - apps/zgx/ui/review_fold_fixture.luau
  - apps/zgx/src/plugins/droid/page_tests_b19d.rs
  - crates/engine/src/droid_sync.rs
  - crates/proto/src/mission.rs
  - crates/harness/src/droid/thread.rs
  - crates/harness/src/droid/store.rs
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

Proposed to merge into `docs/zgx/reference/zgx-droid-spec-review.md` (with B14b's notes). All paths are relative to the worktree root.

## H3: the selection with its ends

- `apps/zgx/src/selection_ends.rs`: `install(host, ui, handle)` registers the host function `daemon.selection`. From Luau: `ui.call_sync("daemon.selection", nil)`.
  - Answers nil with nothing selected.
  - Otherwise `crate::selected(ui)`'s `{text, top, bottom}` plus `anchor` and `focus`, each `{offset, id?}`. `offset` is a UTF-8 byte offset into the node's text; `id` is the script id of the text node (via `ViewHandle::ids()`), missing when it has none.
  - Installed in `main.rs` `serve_with` after `cx.render` (one line, plus `mod selection_ends;`). A page test must install it itself (`crate::selection_ends::install(&app.host, app.ui.downgrade(), app.handle.clone())`).
- Grant: capability `daemon.selection` (`grants::SELECTION`), covering `daemon.selection` and `clear_selection`; the "droid" permission grants it (`grants.rs` `capabilities()`).

## H4: standing marks on `@ds/markdown`

- `Markdown { marks = { name, list(), on_mark?(id), under?(block) } }`. Logic in `ui/ds/markdown_marks.luau`; `markdown.luau` only calls in (`MarkdownMarks.run`, `.put`, `.pin`, `.block`).
- Each text node a marked Markdown draws (paragraph, heading, list item words, table cell, code block) gets id `<name>:<block>.<run>` (top-level block from 1, run within it from 1). A selection end becomes `{block, run, at}` with `Marks.at(name, id, offset)`; `Marks.before(a, b)` orders ends.
- A mark `{id, from, to}` covers `[from, to)` across runs. Marked spans: bg `$zeron.diff.comment_wash`, underline in `$accent`; a click calls `on_mark(id)` unless the span already has `on_click` or `href`. A chip (icon span) is washed whole.
- Each top-level block is a presence keyed by `Marks.signature(list, n)`: only blocks whose marks changed are rebuilt. `under(n)` is drawn under block `n` and brings its own top padding.
- Without `marks`, `markdown.luau` behaves as before (the `put` fallback inserts the span directly).

## The Plan tab's comments

- `apps/zgx/plugins-builtin/droid/plan_comments.luau`: `require("./plan_comments")(zeron).new(r, allowed)` returns `c`:
  - `c.marks` for `Markdown`;
  - `c.Body(content, view)`: the plan in a selectable column, with the "Add comment" bar (Toolbar look "island") absolutely over it. `view` is the scroll's ref (the bar's least top).
- The selection is read on `on_release` / `on_key_up` with `ui.after(0, read)`; zgx has no selection-change event.
- States: `droid.plan.<n>.draft`, `.draft_text`, `.bar`, `.picked`, and per card `.body.<id>`, `.over.<id>`, `.keys.<id>`. Comment ids are `c<k>`, the counter kept on the review (`r.made`); the draft's mark id is `__draft__`.
- A comment kept in `r.comments`: `{id, anchor, body, from, to}`. `spec.rs` works out the line number Droid is told (`XJl`) from `anchor`.
- Ids for tests: `droid-plan-add-comment`, `droid-plan-draft-cancel`, `droid-plan-draft-save`, `droid-plan-comment-<id>`, `droid-plan-comment-delete-<id>`, runs `droid-plan-<n>:<block>.<run>`.
- Words: `plan.comment.*` in `plugins-builtin/droid/locales/en.json`.

## Focusing the composer (row 142)

- SDK `zeron.focus_composer()` invokes `zeron.compose.focus` (capability `zeron.compose`); the host (`src/plugins/mod.rs`) requests `compose_focus`, which `ui/screens/plugins/init.luau` turns into `ChatShared.focus:add(1)`.
- The Plan tab calls it after a sent-back (cancel) answer goes through (`plan_pane.luau` `settle`).
- As always after an SDK edit: copy `plugins-sdk/zeron.luau` byte-for-byte to every `plugins-builtin/*/zeron.luau` and `plugins-dev/*/zeron.luau`.

## Plan pictures (row 143)

- `apps/zgx/plugins-builtin/droid/plan_pictures.luau`: `require("./plan_pictures")(zeron, droid)(chat)` returns the `Pictures` object `@ds/markdown` takes (`resolve(src)`, `fetch(src)`; pass `group` too).
- Web sources (`pWd`'s prefixes) are drawn as they are; anything else is a path (`yWd`) read with `droid.review.picture(chat, path)` (proxy op `review_picture`).
- The proxy (`spec_bridge.rs`) sends `DroidSessionAction::WorkspaceFile { file_path }` (`crates/proto`), which the engine hands to `zeron_harness::droid::workspace_file`: `daemon.get_workspace_file_content {sessionId, filePath, encoding: "base64"}`. `spec::picture_kept` writes the bytes to `<temp>/zeron-zgx-plan-pictures/<hash>.<ext>` and answers `{src}`, or `{error}` when Droid answered with a failure.
- A transport error comes back as a failed call: the plugin keeps the picture loading and asks again after `min(1000 * 2^(tries-1), 15000)` ms. An `{error}` answer is final.
- ReplyPicture fetches on draw, so all of a plan's pictures are read at once (deviation 144).
- zgx draws a plugin's remote picture only with `Capability::Fetch` (`lower.rs` `remote_status_in`), so the Droid plugin's manifest asks `"network"`. A test drawing a web picture needs `host.fetcher(...)` (an offline 404 one, as `examples_tests::offline`), else it is a script error.

## Testing notes

- zgx draws a text given an `id` inside a box of that id: the selection's end is in the inner text node. `selection_ends.rs` climbs to the nearest id'd ancestor while each step is an only child.
- `app.hover` only settles; a tween (the card's Delete fading in) needs `app.frames(n)` before a click, since zgx doesn't hit a node at opacity 0.
- Selecting in a test: `zgx_script::driver::drag_between(&mut app.ui, from, to)` across the run's bounds, then frames.

## Gone

- `spec.rs`'s `with_message` path (`Answer.message`): a cancel never carries the comments; the pane sends them with `review_retry`.

## Where a comment's quote comes from (from B18b)

- The quote is `trim(s.text)`, the host's selected text (`plan_comments.luau:303`, kept as `anchor` at :317); the marked words come from the same selection's `anchor`/`focus` offsets (:301-302, `src/selection_ends.rs:28-57`), so the washed words are always the quote.
- Droid is told `> {anchor, whitespace collapsed} (@line:N)
{body}` (`droid_spec.rs` `feedback` :121-130, `line_number` :112). Nothing is cut. (R26's clipped-looking quote was the checker's drag starting mid-letter.)

## An answered card's state, read back (B18e)

- A Droid chat's tool part keeps no result (`crates/doc/src/parts.rs`, the `ToolResult` fold), so the row's state (`droid_spec.rs` `row`) for an errored review call is Failed, even for Droid's refusal.
- `ReadReviewInput` (`crates/engine/src/droid_review.rs` `read`) also answers `result: { output?, isError }` from `RunJournal::tool_exchange`, once the call has one.
- The proxy's `input_read` (`src/plugins/droid/spec.rs`) adds `state`, from `droid_spec::answered_state` (the same `spec_state` / `mission_state` rules).
- `row` marks an answered call whose part has no `output` with `no_result = true`. Only then does the card (`ui/ds/review_card.luau` `standing`) use `input.state` in place of the row's, once read.
- Refusals: a sent-back spec's result is `EXIT_SPEC_MODE_REJECTED` with isError (`droid/src/core/ToolExecutor.ts` ~1550; the journal holds it as `Error: Plan not approved…`, seen headless) → "Changes requested"; a sent-back proposal's is "Tool execution cancelled by user" → "changes requested" (deviation 138).
- Tests: `page_tests::a_sent_back_reviews_card_reads_changes_requested_from_its_journal` (fixture `ui/review_card_fixture.luau`: the card with stubbed handlers), `spec::tests::an_answered_calls_input_is_read_from_its_host`, `droid_spec::tests::a_review_row_carries_…`, engine `droid_review::tests::an_answered_call_gives_its_result_too`; headless `wider/r26_engine.rs` item 7 checks the first card's result.

## An answered card's input and result, read from its session first (B20a, `1544db79`)

- **Every review row is `no_result`:** no tool part keeps a result except a command's tail (`crates/doc/src/parts.rs`, the `ToolResult` fold ~629-653), so the row's own `saved_file` / `output_ref` (`droid_spec.rs` `row` ~405-413) never fill for a Droid chat. The card's state, title, plan and saved file all come from `ReadReviewInput`.
- **`ReadReviewInput`** (`crates/engine/src/droid_review.rs` `read(journal, doc, tool, session)`) reads the chat's Droid session first, the run journal (`tool_exchange`) second; the user chose that order in session 29 (row 140). `serve` finds the session with `droid_transcript::session_of(&chat)` and `zeron_harness::droid::thread_call(session, tool)`.
- **The session's call:** `Thread::call(id)` (`crates/harness/src/droid/thread.rs`) gives `Call { name, input, result: Option<(is_error, output)> }` from the Thread's `calls` (every `tool_use`, from `load_session` messages and `tool_call` notifications) and `results` (output capped at `normalize::OUTPUT_CAP`, 16 KiB). Reached by `store::thread_call(port, session, tool)` / `droid::thread_call(session, tool)`, beside `thread_image`, and only while the host's store holds the session (watched, or among its 20 cached); otherwise the journal.
- **Why the journal alone failed (R28 B2, B5):** a forked chat (`/rewind-conversation`, create-skill's chat) has no journal; and for a call made before the run that answers it (a proposal waiting across a reload, a seeded session) the driver re-announces the call without a name (`crates/harness/src/droid/normalize.rs` `tool_result` ~197-221), so the journal's latest `ToolCall` for the id is `{kind: unknown, name: ""}` and `tool_exchange` (reading backwards) returns it.
- **The saved file (R28 B1):** the proxy's `input_read` (`src/plugins/droid/spec.rs`) answers `{ kind, plan, title?, state?, saved_file? }`, `saved_file` being `droid_spec::saved_file` of a spec's result (`ktl`'s non-blank `filePath` with `approved: true`). `review_card.luau` `saved()` takes the row's `saved_file`, else `input.saved_file`; the buttons show only when the state is `accepted`.
- **Factory:** `Wjn` R:408508 takes `{input, result, isError}` of the call from the session's messages; `ktl` R:408483 reads `approved`, `filePath`; `Prt` R:395911 the file actions (Daemon's buttons: deviation 89).
- **Left open:** the row's `saved_file` / `output_ref` and the proxy's `review_file` `ref` path (`spec_bridge.rs`, `FetchToolBlob`) are now dead for Droid chats; the driver still journals nameless re-announced calls, which also shadow the real call for `ReadToolOutput`.
- **Tests:** engine `droid_review::tests::an_answered_call_is_read_from_its_session_whatever_the_journal_holds` (a `Thread` loaded from Droid's message JSON; a fork with no journal; a journal holding the real call then the nameless one); `page_tests::a_sent_back_reviews_card_reads_changes_requested_from_its_journal` case 4 (an approved spec whose result names its file shows Download / Default App / File Explorer; the fixture's platform isn't macOS).

## A call answered after the load: Droid's placeholder result (B21, `c192c060`)

- **The cause of R28/R29 B2.** Droid saves a call that waits on the person (a permission, a spec or mission review) with a placeholder result, `__TOOL_RESULT_PENDING__` (`TOOL_RESULT_PENDING_MARKER`, `droid/src/services/ConversationStateManager.ts` ~1200, ~1805). `Thread::result` (`crates/harness/src/droid/thread.rs`) took it for a real result. So a proposal loaded while waiting had a resolved part with no output (`no_result`), and `ReadReviewInput` answered `__TOOL_RESULT_PENDING__`, which has no `accepted`, so the card read AwaitingReview (`droid_spec::mission_state`). When the real result came, the part was already resolved and the frame didn't change (parts keep no output), so the card's `asked` (read once, when `waiting_state` clears) never read it again.
- **Why B20a didn't reach it.** B20a's session-first read was right, but the session held the placeholder. The nameless re-announced call in the journal (B20a section) was a real but separate problem.
- **The fix.** `Thread::result` passes a result whose content is the placeholder by, as Factory's rows do (`Y6e`'s `if (f.content === kqt) return;` R:344756; `kqt`/`V9s` R:134140, R:82612). The loaded call keeps waiting (`waiting_state`) until its own result comes, then the part turns resolved, `waiting_state` clears, and the card reads `{"accepted":true,…}` (`lQn`, `jpl`). This works for every waiting call, not only `ProposeMission`.
- **Seen live (headless):** in a seeded Mission 1.0 orchestrator (`wider/r26_droid.ts <port> propose`) loaded by a chat, the call is a stand-in reply `pending-assistant-call_N_0` (made from the `tool_call` notification), and Droid's saved tool message holds the placeholder.
- **Tests:** harness `droid::thread::tests::a_call_answered_after_the_load_waits_until_its_result_comes` (red with the fix set aside). Local only (`.claude` is git-ignored): the wider check `b21_a_proposal_answered_after_the_load_reads_its_result` in the worktree's `wider/r26_engine.rs`. It needs `VERIFY_PROPOSAL=<the seeded session>`, and `r26_engine.ps1 -Only` runs it. Before the answer the card waits; after it, it is resolved and `ReadReviewInput` reads `accepted: true`.

## H7: a review's card stands outside the tool fold (B19d, `b58e084e`)

- **Where a reply's tools are grouped:** the host, `src/chat.rs`. Full layout `blocks_of` (~4823): each run of tools/thoughts is one `"tools"` block, id `g:<first part>`, `live` only while it is the streaming reply's tail. Compact layout `compact_blocks` (~4936): `"work"` groups, "Worked for Ns" on the last. While a reply streams, `live_row_patched` patches its last group from "plain" parts (`plain_part` ~3931). `ui/ds/transcript.luau` `blocks_of` (~667) draws these as an `Activity` group whose rows are built only while open (`activity.luau` ~884), so a card drawn as a row is hidden.
- **The hook:** `droid_spec::stands_alone(part)` (an `unknown` tool call named `ExitSpecMode` or `ProposeMission`). `chat.rs` calls it in `blocks_of` (flush the group, push `card_block(part)`), `compact_blocks` (the call isn't work; the work is cut into runs at each card) and `plain_part` (never patched into a live group). `card_block` is `{ id = "c:<part id>", kind = "card", tools = { <its row> } }`.
- **Compact runs:** the first keeps id `"work"`, later ones `work:<first part id>`; the last says "Worked for Ns", the others their own `group_summary`; `live` only for the last run with no card after it; a run of words alone isn't folded.
- **Drawing:** `transcript.luau` draws a `"card"` block with `view.review` (the main chat) as `ReviewCard.Card` full width at its place; without `review` (a side-panel lane) it falls back to an `Activity` group of its one row, so lanes still show the call inside a fold. `activity.luau`'s review branch (`row`, ~612) is now reached only there.
- **Factory:** `Cdo` R:441159 classes calls; `J1l` R:441255-441308 folds only exploration, connector and thinking runs and pushes any other call on its own; `y1l` R:440190 = {ExitSpecMode, ProposeMission}, drawn as their card alone (R:440759-440770). Factory has no compact mode: splitting compact work before and after a card is Daemon's reading.
- **Tests:** `src/plugins/droid/page_tests_b19d.rs` (spec and mission, full and compact, through `ui/review_fold_fixture.luau`; and block kinds and `live` from `crate::chat::message`). `crate::chat::built_whole` builds a streaming message without the live-row cache.

## After an approval: the chat's Plan switch and level follow Droid (B19e, `e3ec9bf9`)

- **Path.** Droid's `settings_updated` for the run's own session → `Runner::follow_mode` (`crates/harness/src/droid/session.rs`, beside `report_model`) → `AgentEvent::Mission { MissionUpdate::SessionMode { plan, autonomy } }` (`crates/proto/src/mission.rs`; mission state ignores it) → `crates/engine/src/sessions.rs` `drive_run` (beside `SessionModel`) → `droid_sync::session_mode` writes the chat's config: `plan`, `AUTONOMY_OPTION`, `access = level.access()` (as `droid_child::seed`). The composer already follows `config.plan`.
- **Only what changed is sent.** `follow_mode` compares with `self.request` (`plan`, and `Runner::autonomy()`, High under `auto_approve`) and updates `self.request` too, so the next steer carrying the written config reads as no change and resends nothing. `left_plan` (Zeron's Claude model's "plan again") is gone from the Droid driver; the Claude driver keeps its own.
- **Factory.** `SETTINGS_UPDATED` R:100225-100253 → `applyInteractionSettings` R:100820-100830 → `E9` R:99335-99346 (each field present replaces the store's). Droid leaves Spec on a This-chat approval (`droid/src/agent/tool-confirmation.ts:640-697`) and stays in Spec on a New-chat one (:651-659), so the planning chat's switch stays on then.
- **Tests.** `droid::session::mode_tests` (a fake daemon recording methods; `runner.client.request("daemon.load_session", …)` opens the session) and `zeron-engine sessions::tests::a_droid_chat_follows_its_sessions_mode_and_level` (FeedHarness on a Droid chat).
