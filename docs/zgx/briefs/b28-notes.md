# B28 notes (worktree .claude/worktrees/b28, branch b28-loops-and-section)

## A. Loops pill
- Rules: crates/ui/src/harness/loops.rs (GPUI, frozen; copy). Factory: Pyl/Wdo English hardcoded (R:451499-451540);
  i18n Y9u (I:12439-12456): resumeLoop, pauseLoop, stopLoop, scheduledLoops, status.{runningNow,paused,error,errorWithMessage,nextRun},
  descriptionWithFireCount, loopsRunning_one/_other, scheduledLoopsLabel, couldNotRefresh.
- Plan: copy to apps/zgx/src/plugins/droid/loops.rs (no tests copied: brief says one test). Proxy publishes
  loops = { pill = { summary?, running?, tone, pulsing }, rows = [{ id, title, prompt, cadence, kind, next?, error?, fires, tone, text_tone, paused, busy }], stale }
- GPUI shell: crates/ui/src/shell/droid_loops.rs (busy ids pending_loops; toast "Droid: {error}").
- session_watch.rs entry() :373; Watched struct :112; heard() frames DroidSessionState.
- droid_answer automations_bridge.rs:22 dispatch; automations `pausing` pattern for busy. Op::Act -> session_actions_bridge.rs:45.
- Hook: chat.composer.head (composer.luau:1746). lead_cards.luau reads chat from zeron.context("session") (string/table/record).
- Test: page_tests.rs:738 the_status_line_stands... fixture ui/droid_status_line_fixture.luau (no composer.head; add one). Session cmds test 1429 shows async droid_call stub.

## B. Workstreams section
(todo)
