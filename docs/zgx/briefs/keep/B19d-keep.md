---
title: A Droid review's card out of the tool fold (B19d, H7)
kind: builder's notes (not a finding)
checked: 28a0aba9 (worktree claude/zgx-upstream-merge-349f10, uncommitted B19d changes on top)
sources:
  - apps/zgx/src/chat.rs
  - apps/zgx/src/droid_spec.rs
  - apps/zgx/ui/ds/transcript.luau
  - apps/zgx/ui/ds/activity.luau
  - apps/zgx/ui/ds/review_card.luau
  - apps/zgx/ui/review_fold_fixture.luau
  - apps/zgx/src/plugins/droid/page_tests_b19d.rs
---

Proposed to merge into `docs/zgx/reference/zgx-droid-spec-review.md` (a new section after "An answered card's state, read back (B18e)"). Paths are relative to the worktree root.

## Where a reply's tools are grouped

- Not in `ui/ds/transcript.luau`: the host lays a reply's blocks out, `apps/zgx/src/chat.rs`.
  - Full layout: `blocks_of` (~4823): each run of tools/thoughts is one `"tools"` block, id `g:<first part>`, `live` only while it is the streaming reply's tail.
  - Compact layout: `compact_blocks` (~4936): the work folds into `"work"` groups; `"Worked for Ns"` on the last.
  - While a reply streams, `live_row_patched` patches its last group in place from "plain" parts (`plain_part` ~3931); any part not plain makes the row build whole again.
- `ui/ds/transcript.luau` `blocks_of` (~667) draws `tools`/`work` as an `Activity` group. A settled group folds to its summary, and its rows are built only while it is open (`activity.luau` ~884), so anything drawn as a row in it is hidden.

## H7: the review's call stands alone

- `droid_spec::stands_alone(part)` (`apps/zgx/src/droid_spec.rs`, before `row`): a tool part whose call is `unknown` named `ExitSpecMode` or `ProposeMission`.
- `chat.rs` calls it in three places:
  - `blocks_of`: flushes the group and pushes `card_block(part)`;
  - `compact_blocks`: the call is no work; the work is cut into runs at each card, and each run with a tool or thought is a `"work"` group;
  - `plain_part`: such a part is never patched into a live group.
- `card_block` (chat.rs, after `compact_blocks`): `{ id = "c:<part id>", kind = "card", tools = { <its tool row> } }`. The row's `review` is `droid_spec::row`'s (H2).
- Compact runs:
  - ids: the first is `"work"` (the id it always had), later ones `work:<first part id>`;
  - lines: the last run says `"Worked for Ns"`, the others their own `group_summary`;
  - `live`: only while streaming, for the last run with no card after it;
  - a run of words alone (no tool or thought) isn't folded: its text shows.
- `ui/ds/transcript.luau` `blocks_of`: a `"card"` block with `view.review` (the main chat page) draws `ReviewCard.Card { tool = <its row>, on = view.review }`, full width, at its place. With no `review` (a lane) it falls through to an `Activity` group of its one row, as before.
- `activity.luau`'s own review branch (`row`, ~612) stays; it is now reached only where a lane's group holds a review row.

## Factory lines behind it

- `Cdo` R:441159: a call is exploration (read or search, Skill), connector, or other.
- `J1l` R:441255-441308: folds only exploration and connector runs, plus thinking. An other call ends the fold and is pushed on its own (R:441302).
- `m0l` R:441809-441899: lays a tool group's other calls out one `tool-call` each.
- `y1l` R:440190 = {ExitSpecMode, ProposeMission}; `I1l` R:440225. They are drawn as their card alone, full width (R:440759-440770); `E1l`'s CompactVariant is at R:440516-440521.

## Tests

- `apps/zgx/src/plugins/droid/page_tests_b19d.rs` (registered in `src/plugins/droid.rs` beside `page_tests`):
  - `a_review_card_stands_outside_the_tool_fold_in_both_layouts`: a reply of words, a command, the review call, a command and "DONE", built by `crate::chat::message`, drawn by `ui/review_fold_fixture.luau` (a `Transcript` with stub `on_review` handlers and `review_fold.compact`). It checks spec and mission, full and compact.
  - `a_waiting_reviews_call_is_the_replys_tail_not_its_groups`: block kinds and `live` straight from `message`.
- Fixture pattern: `crate::chat::message(entry, None)` gives the message Value the transcript takes. `crate::chat::built_whole` builds a streaming one without the live-row cache.
