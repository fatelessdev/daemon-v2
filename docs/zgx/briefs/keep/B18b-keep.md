---
checked: 2026-11-17 (claude/zgx-upstream-merge-349f10, on d8b975d4 plus B18b's working-tree change)
sources:
  - apps/zgx/plugins-builtin/droid/plan_bar.luau
  - apps/zgx/plugins-builtin/droid/plan_comments.luau
  - apps/zgx/src/selection_ends.rs
  - apps/zgx/src/droid_spec.rs
  - apps/zgx/ui/demos/menu.luau
  - apps/zgx/ui/ds/file_viewer.luau
---
# B18b keep: the Plan tab's approve button and the comment's quote

## A menu draws its anchor
- `ui.menu(Menu.panel { anchor = node, … })` and `ui.popover(…)` draw `node` in place (ui/demos/menu.luau:77, ui/ds/file_viewer.luau:1472). Never put the anchor in the tree as well, or it draws twice.
- plan_bar.luau's approve with a new-chat offer (`review.handoff`) had that bug (R26 item 4, two stacked "Approve Spec"). Fixed 2026-11-17. A test counts `#droid-plan-approve ` in the tree (page_tests.rs, `the_plan_tab_shows_a_review_and_answers_it_as_factorys_panel_does`).
- Factory: one split button, `zJl` R:539898; the handoff branch's `lY` (testid `spec-review-approve`) inside `lh`, R:540048-540063.

## Where a comment's quote comes from
- The quote is `trim(s.text)`, the host's selected text (plan_comments.luau:303, kept as `anchor` at :317). The marked words come from the same selection's `anchor`/`focus` offsets (:301-302, src/selection_ends.rs:28-57). The two always agree, so the washed words are the quote.
- Droid is told `> {anchor, whitespace collapsed} (@line:N)\n{body}` (droid_spec.rs `feedback`, :121-130; `line_number` :112). Nothing is cut.
- R26's `> un the unit and integr`: the checker's drag began 10 points inside the paragraph, past the middle of "R", so the selection started after it. Screenshot 13 shows the same words washed. Nothing lost.
