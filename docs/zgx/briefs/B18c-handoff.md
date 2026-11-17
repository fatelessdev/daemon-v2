# B18c handoff (stopped by the planning session, 2026-11-17)

**Done: about 85%.** All three items diagnosed; item 21's code fix and both seed fixes are in, with tests. Left: `i18n_tests` (its run was stopped before it finished), the keep-file, and the report. Nothing is committed. Worktree: `.claude/worktrees/zgx-upstream-merge-349f10`.

## Per item

### 19: the Migration view doesn't hold on the newest entry. Cause: the SEED. The code is right.
- Code: `apps/zgx/plugins-builtin/droid/ledger_pane.luau` (pin at ~440-480 after my edit; `settle` clamps the offset to `content - view`).
- Factory `qsc` R:558430-558458: `scrollTop += lastEntry.top - view.top`, which the browser clamps at the end. Nothing in `asc`/`lsc`/`psc`/`vsc` (R:557250-557400) gives a min-height, so Factory also stays at the top when the report fits the view.
- R26 screenshot 34: the whole report (h1..h8, Now, Up next) fits the panel, so the view can't scroll. That is why the scroll didn't move it.
- The page test `the_migration_tab_holds_the_newest_entry_and_draws_pull_requests_as_pills` (page_tests.rs ~945) already shows the pin holds when there is room under the newest entry. It passes.
- Seed bug: `r26_seed.ts` (old ~line 79) `remainingWork` was one line, and its header claimed "eight History entries so the Migration tab scrolls". The fix makes Up next 30 numbered steps.

### 21: "Agent unavailable" and no tooltip. Cause: BOTH the seed and the code.
- Seed: `r26_seed.ts:58` initialized Builder (`worker`) with no message. Droid's `list_available_sessions` lists only saved sessions. An unsaved session is only in `list_opened_sessions`, which has no title, and Droid can drop it. The proxy's roster join (`apps/zgx/src/plugins/droid/progress.rs:149-156`, `droid.rs:695` `agent_name`, `crates/harness/src/droid/mission_v2.rs:303` `listings_from_daemon`) then finds no member, so the name is nil and the row reads "Agent unavailable". I checked this on a headless Droid: before the fix Builder was "opened" only, with no title; after one turn it is listed as "Builder". The seed now gives Builder one turn before the renames.
- Code: `ledger_pane.luau` `agent_row` (was :220-251) put `tooltip` and `disabled` on the same node. zgx's hit test returns no node over a disabled one (`zgx` crate `input.rs` ~3000: `if options.disabled { return None }`; also `hover_event` ~1874). So an unavailable agent's assignment tooltip could never show. Factory's `Qsc` (R:557905) wraps the disabled button in `Gn` (R:123804), whose trigger is a full-width span `hor` (R:123800). That span shows the tooltip with `show = assignment !== ""`.
- Fix: a full-width wrapper `ui.row` carries the tooltip (compact Markdown, side left). The inner row keeps `disabled` and the button role. It sets `pointer_events = "none"` when unnamed, so the pointer reaches the wrapper.
- In R26 both rows were unavailable (the seed), so neither showed a tooltip.

### 23/24: Sentry sweep's Dashboard draws no flow. Cause: NEITHER. The check looked at the wrong screen.
- Screenshot 39 is the sidebar **Automations page** detail (`auto_visual`: "Automation Visual Output" / "No visual output available"). It is not the lead chat panel's Automations tab Dashboard (`auto_pane.luau` `dashboard` ~341-440, `with_listener(listener, F.View)`). Screenshot 47 is the listener chat's panel home, which has no Automations entry because it isn't a lead's chat.
- Factory uses `Occ` only once, at R:883707, in the pane. Its full-page dashboard is `automationVisualViewerV2` (R:747633), so zgx's page matches Factory.
- With the R26 seed, the pane's Overview showed the Listener card (screenshot 45). The flow comes from the same `listener()` badge, whose `flow` is always set (`droid.rs:575`).
- I added a guard test: hovering TRIAGE shows "Polls connected integrations and generates signals." beside the stage, not at the pane's corner. It passed on the current code, so it is a guard, not a red-to-green test.

## Changed files
- `apps/zgx/plugins-builtin/droid/ledger_pane.luau`: `agent_row` wrapper and pass-through (item 21).
- `apps/zgx/src/plugins/droid/page_tests.rs`:
  - The migration test: a9 gets the assignment "Check the totals". The test then hovers the unavailable row and Ada's row and waits for both tooltips.
  - The automations-tab test: the TRIAGE hover position check.
- Git-ignored: `.claude/skills/verify-droid-harness/wider/r26_seed.ts`: the header comment, Builder's turn, and the long `remainingWork`. The original is backed up in the scratchpad: `C:\Users\dashi\AppData\Local\Temp\claude\61c8c78e2ff97853\8c8ef107-800b-4f0c-9a18-90a94160acf5\scratchpad\s\r26_seed.orig.ts`.

## Tests and commands (last results)
Runner: `scratchpad\s\zt.ps1 -Filter <f>`. It loads vcvars64, sets `RUST_MIN_STACK=8388608` and `ZERON_DROID_DAEMON_PORT=9`, and runs `cargo test --locked --bin zeron-zgx <f>` in `apps/zgx`.
- `the_migration_tab_is_offered...` with HEAD's `ledger_pane.luau`: FAILED at "the unavailable agent's assignment" (red).
- The same test with a wrapper tooltip but no pass-through: still FAILED. This is how the hit-test cause was found.
- The same test with the fix: ok.
- `plugins::droid::page_tests::the_`: 10 passed and 1 failed (the migration test, before the pass-through). The automations Triage check passed.
- `plugins::droid` with the fix: **123 passed, 0 failed.**
- `i18n_tests`: stopped before it finished. Run it again.
- Headless Droid: serve.ts on port 39317, seed run twice. `scratchpad\s\list.ts` showed Builder listed with its title only after a turn. Stopped. Its temp home `C:\Users\dashi\AppData\Local\Temp\verify-droid-QpULt1` was left behind and can be deleted.
- GPUI: not built. Only a plugin Luau file and a zgx test changed.

## Left (steps)
1. Run `i18n_tests` (the same runner, `-Filter i18n_tests`).
2. Optionally, a page test that the pin holds with a seed-sized report (8 entries plus a long Up next) at R26's panel size.
3. Write the keep-file and the brief's report. Tell R26's rerun that items 23 and 24 are reached from the lead's chat panel → Automations tab → Sentry sweep → Dashboard, not from the sidebar's Automations page.
4. Optionally, add the listener a turn in the seed too. Today its badge shows only while Droid keeps it opened. Not needed for any R26 item.

## Dead ends
- A tooltip on a wrapper alone doesn't reach a disabled child: zgx's hit test stops at a disabled node and returns nothing.
- The R26 serve wire log has only model traffic, no listing.

## Questions
- None blocking. The pass-through is the zgx form of Factory's span-around-a-disabled-button, so no deviation row. Planning may want to confirm that.
