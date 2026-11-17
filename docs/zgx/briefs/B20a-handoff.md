# B20a handoff (stopped on the user's word, 2026-11-17)

This is the brief `B20-r28-fixes.md` part a: R28's B1, B2 and B5. The code is in the worktree `.claude/worktrees/zgx-upstream-merge-349f10` (base `c7c9de93`), **not committed**. The keep-file draft is at `docs/zgx/briefs/keep/B20a-keep.md` (main checkout). Leave it there for the planning session.

## Causes

- **B1** (an approved spec card has no file buttons).
  - The doc keeps no tool result except a command's tail (`crates/doc/src/parts.rs` ~629-653, the `ToolResult` fold).
  - So the row's `saved_file` / `output_ref` (`apps/zgx/src/droid_spec.rs` `row` ~405-413) never fill for a Droid chat.
  - The card's `saved()` (`apps/zgx/ui/ds/review_card.luau` ~167-173) read only those two.
  - The journal read (`apps/zgx/src/plugins/droid/spec.rs` `input_read` ~165-180) carried the state but not `filePath`.
  - R26 and R27 never saw the buttons either (R26 blocked, R27 unsure).
- **B2** (a proposal answered after a reload stays "awaiting approval").
  - The call was made before the run that answered it.
  - The driver's `tool_result` (`crates/harness/src/droid/normalize.rs` ~197-221) re-announces a call it never saw stream, without its name.
  - The test zgx's journal `%USERPROFILE%\.daemon-zgx-test\orgs\*\user_*\journals\c31b513d-….jsonl`, line 9, shows it: `toolCall call_8_0 {kind:unknown,name:""}`, then the result `{"accepted":true…}`.
  - `tool_exchange` (`crates/engine/src/run_journal.rs:260`, which reads backwards) returns that nameless call, so `droid_review::input_of` gives None and the read errors with "Not a spec or a mission proposal.".
  - The card then has no input: its state stays `mission_state("")` = AwaitingReview (`droid_spec.rs` ~336-352), there's no title, and it won't open.
- **B5** (forked chats' cards read "Untitled specification · Failed / Not reviewed").
  - A forked chat (`/rewind-conversation`, create-skill) has no journal, so `ReadReviewInput` answers "isn't kept".
  - The row's own state is then Failed (isError) or Unreviewed, and the card has no title.
  - The fork's Droid session does hold the `tool_use` input and the `tool_result`: the harness `Thread`'s `calls` and `results` (`crates/harness/src/droid/thread.rs`).

## Changes (uncommitted)

- `crates/harness/src/droid/thread.rs`: `pub struct Call { name, input, result: Option<(is_error, output)> }` and `Thread::call(id)`.
- `crates/harness/src/droid/store.rs`: `thread_call(port, session, tool)`, beside `thread_image`.
- `crates/harness/src/droid/mod.rs`: `thread_call(session, tool)`.
- `crates/engine/src/droid_review.rs`:
  - `read(journal, doc, tool, session: Option<Call>)` reads the session first, then the journal, through a shared `asked()`.
  - `serve` finds the session with `droid_transcript::session_of` and `zeron_harness::droid::thread_call`.
  - The module doc is updated, and there's a new test.
- `apps/zgx/src/plugins/droid/spec.rs`: `input_read` adds `saved_file` (`droid_spec::saved_file` of the result's output, for a spec only). The doc comments are updated.
- `apps/zgx/ui/ds/review_card.luau`: `saved()` takes the row's `saved_file`, else `input.saved_file`. The `On` type comment is updated.
- `apps/zgx/ui/screens/chat/review_open.luau`: comments only.
- `apps/zgx/src/plugins/droid/page_tests.rs`, test `a_sent_back_reviews_card_reads_changes_requested_from_its_journal`:
  - `show` now sets `isError` from the output (JSON output means not an error; the three earlier cases are unchanged).
  - New case 4: an approved spec whose result names its file must show "Approved", "Download", "Default App" and "File Explorer".
- `references/factory-deviations.md` (worktree), row 140:
  - An answered card now reads first from the chat's Droid session (where Factory's card reads it), else from the journal.
  - The "what stays" limitation is narrowed. Forks and calls answered after a reload now read theirs.
  - The saved file comes from the same result.
  - "Decided by" names session 29's "Yes, B20 now".
  - Factory's lines: `Wjn` R:408508 takes `{input, result, isError}` of the call from the session's messages; `ktl` R:408483 reads `filePath`; `Prt` R:395911 holds the file actions.

## Tests

- **Engine, `an_answered_call_is_read_from_its_session_whatever_the_journal_holds`** (B2 and B5): red-checked and green.
  - Red with the session read set aside: the fork case failed with `BadParams("This call isn't kept…")`.
  - Red with only the fork case allowed through: the reload case failed with `BadParams("Not a spec or a mission proposal.")`.
  - Green: `zeron-engine --lib droid_review`, 5 of 5 passed.
- **zgx page test case 4** (B1): **not run yet**. Both its red check and its green run are owed.
  - Red: set aside the `review_card.luau` change, by reverting `saved()` to read only `r.saved_file`. The Luau is read from disk at test time, so no rebuild is needed for it. Expect the buttons to be missing.
  - Green: with the change restored.
- Wider suites, still owed (PowerShell, vcvars64 loaded, `RUST_MIN_STACK=8388608`; the helper is `scratchpad\b20a-cargo.ps1`, or use plain cargo):
  - `cargo test --locked --bin zeron-zgx -- a_sent_back_reviews_card plugins::droid::spec droid_spec` (from `apps/zgx`), for B1 red and then green, plus the proxy and rules tests.
  - `cargo test --locked --bin zeron-zgx -- plugins::droid` (from `apps/zgx`): the page tests.
  - `cargo test --locked -p zeron-harness --lib droid::thread droid::store`.
  - `cargo test --locked -p zeron-engine --lib droid_review` (already green).
  - GPUI must still compile, because the harness crate is shared: `cargo check --locked -p zeron-ui`, or whatever the repo's GPUI check is.
- No zgx app launched, and no in-app check yet.

## Unsure, or for the planning session

- **Order:** I chose the session first and the journal second. The reasons: it is Factory's source, it is the source the row itself is drawn from, and it avoids a race between the journal append and the Thread. Row 140 originally chose the journal (the user, session 22) "rather than change Zeron's doc". The doc still isn't changed. Confirm that the user accepts the session-first order.
- **Dead code left in place:** the row's `saved_file` / `output_ref` and the proxy's `review_file` `ref` path (`spec_bridge.rs` `saved_file` via `FetchToolBlob`) never fill for a Droid chat now. I didn't remove them to keep the diff small. AGENTS.md's "replace old code paths" argues for removing them in a follow-up.
- **Still unfixed in the driver:** the nameless re-announcement (`normalize.rs` `tool_result`) still writes `name: ""` calls into the journal. It also shadows the real call for `ReadToolOutput`'s `tool_exchange`.
- **Where the session read reaches:** it works only while the host's store holds the session (watched, or among its 20 cached). A remote viewer whose host doesn't hold it falls back to the journal.
- **Scratch files** in the session scratchpad are not cleaned yet: `B20a-notes.md`, `b20a-row140.py`, `b20a-cargo.ps1` and `b20a-*.log`.
