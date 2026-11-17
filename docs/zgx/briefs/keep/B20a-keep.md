---
title: A review card's answered state, read back (B20a)
kind: builder's notes (not a finding)
checked: c7c9de93
sources:
  - crates/engine/src/droid_review.rs
  - crates/harness/src/droid/thread.rs
  - crates/harness/src/droid/store.rs
  - crates/harness/src/droid/mod.rs
  - crates/harness/src/droid/normalize.rs
  - crates/engine/src/run_journal.rs
  - crates/doc/src/parts.rs
  - apps/zgx/src/droid_spec.rs
  - apps/zgx/src/plugins/droid/spec.rs
  - apps/zgx/ui/ds/review_card.luau
  - apps/zgx/ui/screens/chat/review_open.luau
  - apps/zgx/src/plugins/droid/page_tests.rs
  - apps/zgx/ui/review_card_fixture.luau
---

Proposed to merge into `docs/zgx/reference/zgx-droid-spec-review.md`, section "An answered card's state, read back (B18e)". `checked` is the base the edits sit on (uncommitted at writing); paths relative to the worktree root.

## Where an answered card's input and result come from

- **No tool part keeps a result** except a command's tail: `crates/doc/src/parts.rs`, the `ToolResult` fold (~629-653). So every review row is `no_result` (`droid_spec.rs` `row`), and the row's own `saved_file` / `output_ref` (`row`, ~405-413; read from `part.output` / `part.outputRef`) never fill for a Droid chat. The card's state, title, plan and saved file all come from the read below.
- **`ReadReviewInput`** (`crates/engine/src/droid_review.rs` `read(journal, doc, tool, session)`): first the chat's Droid session (`session`, a `zeron_harness::droid::thread::Call`), else the run journal (`tool_exchange`). `serve` finds the session with `droid_transcript::session_of(&chat)` and `zeron_harness::droid::thread_call(session, tool)`.
- **The session's call:** `Thread::call(id)` (`crates/harness/src/droid/thread.rs`) gives `Call { name, input, result: Option<(is_error, output)> }` from the Thread's `calls` (every `tool_use`, from `load_session` messages and `tool_call` notifications) and `results` (the `ToolResult` events, output capped at `normalize::OUTPUT_CAP` 16 KiB). Reached through `store::thread_call(port, session, tool)` / `droid::thread_call(session, tool)`, beside `thread_image`. Only while the host's store holds the session (watched, or among its 20 cached).
- **Why the journal alone wasn't enough:**
  - A forked chat (`/rewind-conversation`, create-skill's chat) has no journal of its own.
  - A call made before the run that answers it (a proposal or spec waiting across a reload, a seeded session): the answering run's driver announces the result's call without a name (`normalize.rs` `tool_result` ~197-221: `inputs` doesn't know the id), so the journal's latest `ToolCall` for that id is `{kind: unknown, name: ""}` and `tool_exchange` (which reads backwards) returns it.
- **The proxy** (`apps/zgx/src/plugins/droid/spec.rs` `input_read`): `{ kind, plan, title?, state?, saved_file? }`; `saved_file` is `droid_spec::saved_file` of the result's output for a spec (`ktl`'s non-blank `filePath` with `approved: true`).
- **The card** (`apps/zgx/ui/ds/review_card.luau` `spec_card` `saved()`): the row's `saved_file`, else `input.saved_file`; shown only when the state is `accepted`. `review_open.luau` caches each read per `<chat>:<tool>` for good once it succeeds with a plan.

## Factory

- `Wjn` R:408508 takes `{input, result, isError}` of the call from the session's messages; `ktl` R:408483 reads `approved`, `filePath`; `Prt` R:395911 the file actions (Daemon's buttons: deviation 89).
- Deviation 140 updated in `references/factory-deviations.md` (the session read, the saved file).

## Tests

- `crates/engine/src/droid_review.rs` `an_answered_call_is_read_from_its_session_whatever_the_journal_holds`: a `Thread` loaded from Droid's message JSON (`tool_use` / `tool_result` blocks), a fork with no journal, and a journal holding the real call then the nameless one.
- `apps/zgx/src/plugins/droid/page_tests.rs` `a_sent_back_reviews_card_reads_changes_requested_from_its_journal`, case 4: an approved spec whose result names its file shows Download / Default App / File Explorer (`ui/review_card_fixture.luau`; the fixture's platform is not macOS, so "File Explorer").
- The test zgx's journals (read only): `%USERPROFILE%\.daemon-zgx-test\orgs\<org>\<user>\journals\<chat>.jsonl`.
