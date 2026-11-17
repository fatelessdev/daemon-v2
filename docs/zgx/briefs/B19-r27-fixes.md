# B19: the fixes R27's in-app check asked for (parts a to e)

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Follow `briefs/README.md`, "Every brief". Opus 5.5 at high effort, one part per builder. Code in the worktree `C:\Users\dashi\Documents\daemon-v2\.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`, at `28a0aba9` (R27 ran on it). **Do not commit**; the planning session reviews and commits. Never touch the Droid daemon on port 37643, the user's droid.exe or the installed Daemon. Launch no zgx app: test with unit tests, the headless page tests (`plugins::droid`, `page_tests.rs`) and the headless Droid harness (`.claude/skills/verify-droid-harness/`, its `wider/serve.ts`, `wider/r26_triggers.ts`, `wider/r26_seed.ts`), never the window. (B19c is the exception: see its part.)

The user asked for R27's fixes the way Factory does them (session 27, after R27's result) and decided note (b) themself: "come out of the fold, as in Factory" (`decisions.md`, end). That covers fixing each failure Factory's way. It does **not** cover a new behaviour or a departure from Factory: if a fix needs either, stop and report the choice with Factory's code beside yours ([[check-before-building]] in `MEMORY.md`).

## Sources, read first

- `docs/zgx/briefs/R27-in-app-check.md` whole: the items, what each expected, and the "Result" table and notes (a) to (f). R27's Rules, Paths, Start and End come from `briefs/R26-in-app-check.md`.
- Evidence (git-ignored, in the worktree): `.claude/skills/verify-droid-harness/evidence/20261117T063530Z-r27-in-app/` (`checks.md`, shots `00` to `49`); the test zgx's data and logs `%USERPROFILE%\.daemon-zgx-test\` (read only: `logs\`, `zgx-stderr.log`).
- References (`docs/zgx/reference/`): `zgx-droid-session-actions.md` (B15: create-skill, `new_chat.rs`), `zgx-droid-spec-review.md` (B14: the review card), `zgx-droid-listeners.md` (B11: the flow), `zgx-plugin-ui.md` (ds components, B18c's tooltip wrapper, `ui.menu`/`ui.popover` draw their anchor), `zgx-droid-commands-and-wakes.md` (B18a: running the R26 checks headless). Run `bun docs/zgx/reference/fresh.ts --rev claude/zgx-upstream-merge-349f10` first (from the main checkout `C:\Users\dashi\Documents\daemon-v2`, where `docs/zgx` lives).
- Factory: `references/re/factory-map.md` and the unzipped `references/re/factory-re/` (see `AGENTS.md`; unzip in place if missing). The findings for each piece: `findings/5.23-spec-review-on-zgx.md`, `findings/5.24-session-actions-on-zgx.md`, `findings/5.17-listeners-on-zgx.md`.

## Rules for every part

As B14's "Rules for every part": cite Factory's line or the user's answer for each behaviour; prefer new files and small hooks over editing Zeron's files; re-bless the v2 guard after touching a Zeron UI file that has a v2 copy (row 139: default-only, `ZERON_V2_BLESS=1 cargo test --locked --bin zeron-zgx zeron_v2_is_in_step`); build env (vcvars64, `mbx`, `RUST_MIN_STACK=8388608`; `MEMORY.md` build-env-windows, the `rust-build-cache` skill). Tests: `plugins::droid`, `i18n_tests`, the crate tests you touch, a new test for each fix that fails before the fix; GPUI must still compile if you touch a shared crate. zgx tests run from `apps/zgx` in one call per run (`cargo test --locked --bin zeron-zgx -- <filters>`). Deviation rows go in the worktree's `references/factory-deviations.md` only for a decided difference.

**Several B19 builders run at once in the same worktree.** Keep to your part's files. `apps/zgx/src/plugins/droid/page_tests.rs` is shared: put your new page tests in a new file of your own (`page_tests_b19<x>.rs`, registered beside `page_tests` with one line) rather than in `page_tests.rs`. If you must edit a file another part names, re-read it right before each edit. Builds share one target and its cargo lock: wait for the lock, never kill another cargo. A long `cargo mutants` run may be going in `C:\Users\dashi\Documents\daemon-v2-test-cleanup`: leave it alone. Name scratch scripts after your part (`b19a-*.ps1`). Don't hand back before your tests have run.

Diagnose first (the `diagnosing-bugs` skill): write the cause with its file and line in your notes before changing code. Where the planning session's lead below is wrong, say so.

## B19a: "Start skill creation" opens an empty chat (R27 item 15, FAIL)

Seen (shot 27): after `/create-skill` and "Start skill creation", a new chat titled "[skill-creation] Skill Creation" opens, Plan chip on, transcript empty. Expected (R26/R27 item 15, Factory `HZd` R:867461-867505): the fork titled `[skill-creation] Skill Creation: <session title>` (`$Zd` R:867457), its first message (the task reference and the skills, `create_skill.rs` `first_message`) sent and drawn, Droid answering.

1. Find whether the first message is never sent, is sent to the wrong chat or session, or is sent and not drawn. Note the title lacks ": <title>": find who wrote that title (our `fork_title`, or Droid's own titling, or the engine) — it says which path ran.
2. Start points: `apps/zgx/plugins-builtin/droid/create_skill.luau`, `apps/zgx/src/plugins/droid/create_skill.rs`, `new_chat.rs`, `session_actions.rs`, `session_actions_bridge.rs`, the proxy op `create_skill`; the Droid driver `crates/harness/src/droid/session.rs`. Why the Plan chip is on: check what mode Factory's skill-creation fork starts in and mirror it.
3. **The empty-field guard.** Daemon disables Start on an empty field, so R26's "Describe the workflow…" line never shows. Read Factory's create-skill dialog (the factory-map 5.24 lines) and mirror its guard exactly: disabled button, or an error line on Start, whichever Factory does.
4. A test that fails today: a headless driver/engine test (the R26 triggers or a page test) that runs create-skill and sees the fork's first message reach Droid and the transcript.

## B19b: the Dashboard flow's Triage tooltip sits at the pane's top left (R27 item 24)

Seen (R27 shot 46, the inspector's tree): hovering Triage on Sentry sweep's Dashboard flow puts its tooltip at (761, 252), the pane's top left, not beside the stage. B18c's headless page test placed it beside the stage. Find why a real window differs from the test: the tooltip's anchor (the stage node inside the flow's canvas, which may be drawn at offsets the layout doesn't know), the popover's placement against a scrolled or transformed parent, or the test measuring something else. Start: `apps/zgx/plugins-builtin/droid/auto_flow.luau`, `auto_pane.luau`, B18c's tooltip wrapper (`reference/zgx-plugin-ui.md`), zgx's popover placement in `apps/zgx/ui/ds/`. Factory: the flow's Triage tooltip (`reference/zgx-droid-listeners.md` names its lines). Fix it, and make the page test fail on today's code (it must check the tooltip's rectangle against the stage's, in the same layout a real window gives: the pane at its real size and offset in a window, not alone).

## B19c: the capture tool misses popovers, menus and tooltips (R27 note a)

The in-app checks' screen capture `shot-screen.ps1` (today in an old session's scratchpad: `C:\Users\dashi\AppData\Local\Temp\claude\f749b0e42f62f65d\91c5b8db-6828-4fdc-aa45-a96bcdafa2f3\scratchpad\`, beside `shot.ps1`, `zi.ts`, `front.ps1`, `zgx-test.ps1`) is a `CopyFromScreen` of the main window's rectangle. In R26 and R27 no capture ever showed a popover, menu or tooltip, though the inspector's tree had them. Find why: zgx drawing popups as separate top-level windows (then the capture must composite them, or capture the screen region with them in front), the popup closing when the inspector's synthetic hover ends or focus moves to PowerShell, the window not in front, or DPI. Read zgx's popup/window code (`apps/zgx/src/`, its window and overlay handling) and how `zi.ts` hovers (needs `ZGX_INSPECT_PID`).

1. **Move the helpers to a durable home:** the skill's `.claude/skills/verify-droid-harness/zgx/` in the worktree (git-ignored, as the rest of the skill's scripts), with a short `README.md` saying what each does and how R28 calls it. Scratchpads are cleared; R28 must not depend on one.
2. Fix the capture so a hovered tooltip and an open menu show. You may launch a test zgx **only through `scripts/zgx-test.ps1`** (its own data folder `%USERPROFILE%\.daemon-zgx-test`, engine port 27871, a `serve.ts` Droid port; memory `test-zgx-apart-from-installed-daemon`), and only after checking the installed Daemon isn't running (`Get-Process` for the installed Daemon's exe and anything on 37643). If it is running, stop and report: closing it is the user's word. Stop every process you started when done.
3. Prove it: a capture with a hovered tooltip and one with an open menu, saved in your report's folder.

## B19d: review cards come out of Zeron's tool fold (R27 note b; the user's answer)

Seen (R27 shot 19, and items 7, 8, 11): after a turn, Droid's spec and mission review cards land inside Zeron's folded "Called 1 tool" group, so an approved card and a mission proposal stay hidden. The user: they come out of the fold, as in Factory. Draw a review card (spec or mission, any state: awaiting, approved, changes requested) as a card of its own in the transcript, never inside a tool group's fold.

1. Find Factory's line that keeps the review card apart from the tool group (the renderer's transcript grouping; factory-map 5.23 and `findings/5.23-spec-review-on-zgx.md` name the card `Wjn`/`Etl` R:408085-408570; find where the transcript groups tool calls and how `ExitSpecMode`/`ProposeMission` escape it) and name it in the code comment.
2. Where Zeron folds: `apps/zgx/ui/ds/transcript.luau` (a reply's work folded into one group, ~line 97, 146, 572; `on_review` ~195, `review` ~641-834). Prefer a small hook in Zeron's grouping filled from the Droid plugin (for example a per-tool "stands alone" predicate the plugin supplies) over a template (AGENTS.md "Native, not a wrapper"). Mind the order: the card sits where its call sat among the reply's blocks; tools before and after it still group.
3. No deviation row: this is Factory's way. Re-bless the v2 guard if you touch a file with a v2 copy.
4. A page test that fails today: a reply with a tool, a review call and a tool shows the review card outside the fold, in both compact and full layout.

## B19e: three small notes (R27 notes c, d, e; investigate, fix only what Factory decides)

Run after a to d (the planning session starts it), or by the planning session itself.

- **(c)** After approving a spec, the Plan mode switch stays on while the chip no longer says "Plan". Check Factory's mode after approval (`briefs/B14-spec-review.md`, findings 5.23: what autonomy/mode the session moves to on Approve, and how the desktop app's switch reads it) and make both agree with Factory.
- **(d)** Late in R27, Spec desk's composer stopped taking typed text (cause unknown). Try to reproduce headless (a page test driving the same sequence: a review answered, Plan tab closed, a compress); report the cause or that it doesn't reproduce.
- **(e)** ⌘K lists a stale zgx "Spec desk" row beside Droid's (as R26's "Kestrel notes" twice). B15c's Droid session search (`reference/zgx-droid-session-actions.md`, row 158): find whether it's a duplicate of the same chat (zgx's own chat row plus Droid's session row) and what Factory shows; fix to Factory's rule, or report the choice.

## Report (each part)

For each fix: the cause (file:line), the change, the Factory line or user decision behind it, the test that failed before and passes now, the commands run with their results, what you couldn't check, and your keep-file (`docs/zgx/briefs/keep/B19<x>-keep.md` in the main checkout, the shape `reference/README.md` gives). B19c: the helpers' new paths and the two proof captures.

## Status

- 2026-11-17, session 28: written from R27's result. a, b, c, d handed to Opus builders; e after them.
- **B19b done** (`9aa0d31a`, a test only): no bug. The tip sits centred above the Triage stage (zgx `compose_tooltip.rs:59-63`; Factory `zf` top/center R:72526-72552); R27 read the tip text's corner (761, 252) as its place. New window-layout test `page_tests_b19b.rs` (red-checked with side bottom). Two differences from Factory found, asked of the user: Daemon's TRIAGE label box has its own tooltip (Factory: hovering the label is hovering the node, R:564928-564929), and Factory hides the label while the tip shows (R:564991-565033). Keep-file `briefs/keep/B19b-keep.md`.
- **B19c done** (tooling only, git-ignored; nothing to commit): zgx draws popups as owned windows (zgx `popup_window/win32.rs`), and the old `front.ps1` left the main window topmost, so popups sat under it; a real cursor over the window also closed hover tooltips. Helpers moved to the worktree's `.claude/skills/verify-droid-harness/zgx/` (README, `zi.ts`, `front.ps1`, `shot-screen.ps1`, `shot.ps1`); `front.ps1` now drops topmost and parks the real cursor beside the window. Proof captures in `evidence/20261117T073219Z-b19c-capture/` (menu checked by the planning session). R28's Paths must point at the new folder. Keep-file `briefs/keep/B19c-keep.md`.
- **B19d done** (`b58e084e`): grouping is in `chat.rs` (`blocks_of`, `compact_blocks`, `plain_part`), not `transcript.luau`; hook H7 `droid_spec.rs` `stands_alone` puts a `card` block in place of a review call; compact work is split into a group before and after each card (the builder's reading; Factory has no compact mode: tell the user). Tests `page_tests_b19d.rs` (red-checked); 298 passed across chat::, plugins::droid, droid_spec, i18n, transcript, activity, zeron_v2. Lanes still fold a review row (no review handlers there). Keep-file `briefs/keep/B19d-keep.md`.
