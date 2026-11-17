# B18a handoff (stopped at the planning session's progress check, 2026-11-17)

About **35% done**. Both causes are found and confirmed from R26's evidence. A headless engine check for both bugs is written, but it hasn't compiled or run yet. **No source file is changed:** the worktree's ` M` files (`ledger_pane.luau`, `page_tests.rs`) belong to B18c. Nothing is committed. My serve.ts, its Droid and my test build are stopped. The copy of the test I put in `crates/engine/tests/` is removed.

Brief: `docs/zgx/briefs/B18-r26-fixes.md`, part a. Worktree: `.claude\worktrees\zgx-upstream-merge-349f10`. All paths below are relative to it unless they start with `~` or `C:`.

## Item 7 (and 10): the revised review is cancelled at once

**Cause (confirmed).** The Droid driver never tells the engine that a turn it didn't send has started, so the engine treats the revised review as leftover noise and declines it.

1. Keep iterating answers the first review with "cancel" (`QueueCommand` respondInput). The turn ends, and the engine **parks** the run (persistent session).
2. The comments go as `review_retry`: `apps/zgx/src/plugins/droid/spec_bridge.rs` `send_feedback` → `DroidSessionAction` `queueMessage` → `crates/harness/src/droid/store.rs:1195` `queue_message` → `daemon.add_user_message` on the shared connection. The run didn't send that message.
3. Droid starts a turn. The Runner sees `droid_working_state_changed` while not active, in its wake branch at `crates/harness/src/droid/session.rs:1450-1458`. That branch calls `begin()` and `started()` (which emits `SessionStarted`), but **never `self.turn.note_wake()`**.
4. In the engine's parked gate, `crates/engine/src/sessions.rs:5603-5636`:
   - The `SessionStarted` is dropped (`_ => continue`).
   - The ExitSpecMode `InputRequested` is auto-declined: "parked session: post-turn input request auto-declined", `resolver.send(Vec::new())`.
   - The driver's `choices.answer(question, [])` then sends Droid a cancel.
   - Droid emits the tool call (`create_message`, assistant) only after the permission. So no `ToolCall` self-continues the run before the question arrives.
5. Evidence, R26's run journal `~/.daemon-zgx-test/orgs/*/user_*/journals/a878c863-8bc7-4d47-b9f3-2eb2214fbf15.jsonl`:
   - seq 5: the first `inputRequested`; seq 6: resolved with "No, keep iterating on spec"; seq 7: `toolResult` with isError and Droid's refusal; seq 9: `done`.
   - seq 10: a second `done completed`, with **no** `sessionStarted`, `toolCall` or `inputRequested` before it. That is the revised (wake) turn, its events dropped while parked.
   - seq 11: `done interrupted` with session null. That is the restart at "SPEC_REVIEW again" (engine log 04:05:10Z, "restarting live harness to apply changed run configuration").
   - The wire log (`evidence/2026-11-17T03-50-26-635Z-serve/wire.jsonl`, lines 74-86) shows `waiting_for_tool_confirmation` at …647, then streaming and idle.

**Planned fix (not made yet).** In the wake branch at `session.rs:1452-1457`, call `self.turn.note_wake();` before `self.begin()` / `self.started()`.
- This is upstream's own mechanism. `TurnControl::note_wake` (`crates/harness/src/lib.rs:203-207`) is documented as "Driver: the runtime started a turn nobody sent". Claude's driver uses it (`crates/harness/src/claude/mod.rs:1541`), and so does muse (`muse/session.rs:578`).
- The engine's `turn.woke()` arm (`sessions.rs:4966-4980`) un-parks the run. It sits in a `biased` select ahead of `engine_rx` and `stream` (4904, about 5063-5067), so the wake wins over the `InputRequested` that follows.
- No engine change is needed, and no other harness is affected.
- Add a driver unit test in `session.rs`'s test module, which already has fake-daemon helpers such as `compacting_daemon`. A `droid_working_state_changed` (non-idle) while not active must make `turn.woke()` resolve. It fails before the fix.
- Source to cite: Factory's panel shows a request whenever Droid asks. The driver's own TURNS doc (`session.rs:6-8`) says Droid's own wake turns are authoritative.

**Item 10 is a carry-over of item 7.** serve.ts's brain, `wider/serve.ts:55`: `last.includes('SPEC_REVIEW') && !r.results.length`. The cancelled revised call's tool result trails the new user message (`lib.ts` `results` = tool results since the last assistant message), so the brain answers `DONE Error…`. Once item 7 is fixed and the revision is approved (item 8), a model reply follows the tool result, and "SPEC_REVIEW again" gets a new card. No brain change is needed. Optionally, make the brain ignore stale results when the latest user text holds SPEC_REVIEW; that is a seed change and git-ignored.

**The first card reading "Failed" is not explained yet.** Next step: run the headless check below and read its printed `ExitSpecMode parts`.
- `apps/zgx/src/droid_spec.rs` `spec_state` (about line 285) reads "rejected" (worded "Changes requested", `review_card.luau:77,262`) only when `part.output` is Droid's refusal, `REFUSED`, line 207. With isError and **no matching output**, it reads Failed.
- Droid stores exactly `"Plan not approved - remaining in Spec Mode. Provide feedback to refine the spec."` with `is_error: true` (checked in a serve.ts session file).
- So in R26 the window's tool part either had no `output` or a different one. Droid chats' transcripts come from Droid's thread (`crates/engine/src/droid_transcript.rs`, `crates/harness/src/droid/thread.rs:419-420` → `normalize.rs:225` `result_event`). R26's doc snapshot also holds mirrored `droid-msg:` entries (`droid_mirror.rs`).
- Likely the wake turn's lost events made the mirror or join carry the parts without their output. Fixing item 7 may fix this too. Unverified.
- The revised card's "Untitled specification" fits the same story: the part had no `input`.
- If a Luau change is needed in `plan_*.luau`, it is B18b's. Report it; don't edit.

## Item 3: Droid's commands never reach the `/` menu

**Cause (confirmed).**
- zgx's `/` is `apps/zgx/src/completion.rs:73` `ListCommands` → `crates/engine/src/rpc.rs:3531-3558` → `registry.rs:261` `discover_commands` → `Harness::commands_for(cwd)` (`crates/harness/src/lib.rs:402-407`). The default is `commands()`, which is empty. The Droid harness (`crates/harness/src/droid/mod.rs:967` `impl Harness`) implements neither.
- The driver's list exists only as `AgentEvent::AvailableCommands` from a running Runner (`session.rs:745` `advertise_commands`; R26's journal has it at seq 2, 3, 13…).
- No engine code reads that event. The engine loop has no arm for it; `crates/doc/src/parts.rs:789-800` folds it to nothing. The proto comment at `crates/proto/src/agent.rs:1228` says the engine caches it per harness, but no code does.
- R26 item 3's child-chat half passed only because the menu never had Droid's rows at all.

**Facts for the choice.**
- Droid's `daemon.list_commands` needs a loaded session (`droid/packages/daemon-core/src/server/handlers/droid-request-handler.ts:10726`, "No active session found"). Factory's renderer fetches commands per session (`renderer-index.js:769417`).
- zgx keeps each list by `harness|device|chat` and reads it again each time `/` opens (`apps/zgx/ui/screens/chat/invocations.luau` `M.key`, `M.load`).
- The engine knows the chat's session (`workspace_host.rs:1063` `chat_harness_session`), whether it is a child (`chat.parent_chat_id`; `sessions.rs` `Inner::child_chat`) and its config `model_options` (`ChatConfig`, `crates/proto/src/entities.rs:228`).
- GPUI's frozen reference adds Factory's rows in the UI (`crates/ui/src/composer.rs:6121` `command_rows`).

**Proposed design (option b of the brief; not built).** It leaves ACP, pi and opencode unchanged, because their default stays `commands_for(cwd)`. Option (a), the engine answering from cached `AvailableCommands` for every harness, would change what their menus show. That is a choice to ask about, and it still can't give a child chat with no run the right list.
1. `crates/harness/src/lib.rs` (upstream, about 15 lines): `pub struct ChatCommands { pub session: Option<String>, pub model_options: Map }` and a trait method `async fn chat_commands(&self, cwd, chat: &ChatCommands) -> Result<Vec<SlashCommand>>`, defaulting to `self.commands_for(cwd)`.
2. `crates/engine/src/registry.rs` (upstream, about 15 lines): `discover_chat_commands`, a copy of `discover_commands` with a lease.
3. `crates/engine/src/rpc.rs` `LIST_COMMANDS` (upstream, about 15 lines): with a `chatId`, build `ChatCommands`:
   - `session`: the chat's harness session when its harness matches and it isn't empty;
   - `model_options`: the chat config's options, stamped with `zeron_proto::mission::stamp_child_chat(&mut opts, parent.is_some())`, the same stamp dispatch uses (f9533441).
   Then call `discover_chat_commands`. Clone `p.chat_id` before it moves into `FileSearchParams`.
4. Droid driver, a new file `crates/harness/src/droid/chat_commands.rs`:
   - a process-wide map from session to the last advertised list, written in `Runner::advertise_commands` (one line in `session.rs`);
   - `chat_commands` answers that map's list for the session if there is one;
   - else `commands::slash_commands(&Null, &Null, app_commands::rows(Offer { skill_creation: true, rewind: !(mission_mode || mission_v2 || child_chat) }))`, read from the stamped options;
   - `commands_for(cwd)` (a new chat's project, no chat yet) answers `rows(Offer::ALL)`.
   - Refactor `Runner::offer` (`session.rs:766`) to share the options part.
5. Unit tests:
   - `rpc` or registry: a chat-aware harness gets the child stamp.
   - Droid: no run and a child → no rewind; no run and a top chat → all four; with an advertised list → that list.
   - Each must fail on today's code.

**Open question for the user, if the planning session wants it.** Should a chat with a session whose run has ended (after an engine restart, before the first send) show only Factory's rows until the run starts? Its custom commands and skills need a loaded session (`list_commands`). The design above keeps the last advertised list while the process lives, else Factory's rows.

## Headless checks (written, not yet run)

- `.claude/skills/verify-droid-harness/wider/r26_engine.rs`: engine-on-real-Droid tests, modelled on `verify-droid-routing-formal/confirm/wider/engine_on_real_droid.rs`.
  - `r26_item3_the_slash_list_is_the_chats`: `ListCommands` by `chatId` for a top chat and a child chat, before and after a run.
  - `r26_item7_the_revised_review_waits_for_the_person`:
    1. `SPEC_REVIEW now` with plan on.
    2. Answer "cancel" through `QueueCommand` (the window's path), then `DroidSessionAction` `queueMessage` with the comments.
    3. Expect a second `InputRequested` titled "Release checklist (revised)", unresolved 3 s later, with status AwaitingInput.
    4. Print the ExitSpecMode parts of the first `WatchDocMessages` frame, and assert the first one's output is Droid's refusal.
    5. Approve with `proceed_once`.
- `wider/r26_engine.ps1 -Port <p> -Work <w> [-Only <test>]` loads vcvars and mbx, copies the `.rs` into `crates/engine/tests/r26_engine.rs` (refusing to overwrite), runs each test in its own process and removes the copy afterwards. **The copy breaks other builders' `cargo test -p zeron-engine` if it fails to compile.** Run `cargo test -p zeron-engine --test r26_engine --no-run` first, or keep the window short.
- Not compiled yet. Unchecked guesses:
  - `zeron_rpc::{RpcReply, RpcService}` are public;
  - `ListCommands` params serialise `HarnessId::Droid` correctly through `json!`;
  - the `WatchDocMessages` first frame has `entries` or `snapshot.entries` (the test prints the frame head when it finds no parts);
  - `QueueCommand` respondInput drains in a bare `EngineCore`. If not, use `core.sessions.respond_input`, which is where the drain ends (`doc_host.rs:6568`).
- Before item 7's fix it should fail with "the revised review never reached the person". Item 3's should fail at "a new top chat's / lacks compress".
- `wider/r26_triggers.ts` is unchanged. It passes on today's code (16 PASS, 0 failed, run against my serve.ts on port 59060), because it answers with `client.respond`, which hides both bugs.

## Commands and results

- `bun docs/zgx/reference/fresh.ts --rev claude/zgx-upstream-merge-349f10`: most references are STALE, including `zgx-droid-session-actions.md` (checked 8f4d7bf3).
- serve.ts (port 59060, daemon pid 18356): started, used, then stopped.
- `r26_triggers.ts 59060 <work>`: 0 failed (see above).
- `r26_engine.ps1` on today's code: stopped during compilation at the progress check (log `C:\Users\dashi\AppData\Local\Temp\claude\61c8c78e2ff97853\8c8ef107-800b-4f0c-9a18-90a94160acf5\scratchpad\before.log`). No result.
- No cargo unit tests run.

## What's left, in order

1. Start serve.ts. Compile and run `r26_engine.ps1` on today's code, and record that both tests fail and why. Read the printed ExitSpecMode parts: that settles the "Failed" card.
2. Item 7: add `note_wake` and its unit test; rerun the item 7 check.
3. If the first card still reads Failed, trace the part's `output` through `droid_transcript` and `thread.rs`. Hand any Luau card change to B18b.
4. Item 3: build the design above and its unit tests; rerun the item 3 check.
5. Tests:
   - `cargo test -p zeron-harness droid::`;
   - `-p zeron-engine` for the touched modules;
   - zgx `plugins::droid` and `i18n_tests`;
   - `cargo check` for the GPUI crate.
   Use vcvars64, `mbx` and `RUST_MIN_STACK=8388608`, and wait on the cargo lock. No v2 re-bless is needed unless a zgx UI file is touched.
6. Fix the proto comment at `crates/proto/src/agent.rs:1228` (no engine cache exists). No deviation row is expected: both fixes follow Factory or upstream's mechanism.
7. Keep-file `B18a-keep.md` and the report.

## Dead ends

- The engine logs at 04:02Z hold nothing about the auto-decline: it logs at debug.
- Droid's daemon log in the serve evidence folder is empty.
- The doc snapshots in `docs.sqlite3` are compressed binary, so they can't be read with grep.
