- **User (2026-10-30)**: composite v2 is the design; plain Levels is
  retired (it lacks the state block and the extra entry kinds; the
  tradeoff is accepted). No more Levels runs. Confirmation is optional; if
  run, it is Sonnet medium on composite v2 only. Droid's plan carry-over
  stays in v2: `CompositeV2` now keeps the latest successful
  update_plan/TodoWrite call from the compacted part verbatim in a
  `<plan>` block (code, not the writer). Next: rewrite DESIGN.md around
  composite v2 at the ~250k in-conversation trigger.
