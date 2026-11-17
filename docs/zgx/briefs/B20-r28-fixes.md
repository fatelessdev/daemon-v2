# B20: the fixes R28's in-app check asked for (parts a and b)

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Follow `briefs/README.md`, "Every brief", and the worktree's `AGENTS.md` "Testing rules" (new since `c7c9de93`: one good test per fix, red-checked; no mutation runs). Opus 5.5 at high effort, one part per builder. Code in the worktree `C:\Users\dashi\Documents\daemon-v2\.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`, at `c7c9de93`. **Do not commit**; the planning session reviews and commits. Never touch the Droid daemon on port 37643, the user's `droid.exe` processes or the installed Daemon. Launch no zgx app: unit tests, the headless page tests (`plugins::droid`) and the headless Droid harness (`.claude/skills/verify-droid-harness/wider/`) only.

The user asked for R28's bugs to be fixed (session 29, "Yes, B20 now"). That covers fixing each the way Factory does it. It does **not** cover a new behaviour or a departure from Factory: if a fix needs either, stop and report the choice with Factory's code beside yours ([[check-before-building]] in `MEMORY.md`).

## Sources, read first

- `docs/zgx/briefs/R28-in-app-check.md` whole, its "Result" above all (R28 builds on `R26-in-app-check.md`'s item texts).
- Evidence (git-ignored, in the worktree): `.claude/skills/verify-droid-harness/evidence/20261117T085639Z-r28-in-app/` (`checks.md` with each bug's repro; shots). The test zgx's data and logs: `%USERPROFILE%\.daemon-zgx-test\` (read only).
- References (`docs/zgx/reference/`, in the main checkout `C:\Users\dashi\Documents\daemon-v2`): `zgx-droid-spec-review.md` (the card, H7, "An answered card's state, read back (B18e)", "After an approval"), `zgx-droid-session-actions.md` (create-skill, rewind), `zgx-plugin-ui.md` ("A tooltip on a disabled node (from B18c)", hover and tooltips). Run `bun docs/zgx/reference/fresh.ts --rev claude/zgx-upstream-merge-349f10` from the main checkout first; most references are flagged stale, so check what you rely on against the source.
- Factory: `references/re/factory-map.md` and `references/re/factory-re/` in the main checkout (unzip `factory-re.zip` in place if missing); findings `findings/5.23-spec-review-on-zgx.md` and `5.24-session-actions-on-zgx.md`.

## Rules for every part

- Diagnose first (the `diagnosing-bugs` skill): write each cause with its file and line in your notes before changing code. Where the lead below is wrong, say so.
- Cite Factory's line for each behaviour. Prefer new files and small hooks over editing Zeron's files; after touching a Zeron UI file that has a v2 copy, re-bless the v2 guard (`ZERON_V2_BLESS=1 cargo test --locked --bin zeron-zgx zeron_v2_is_in_step`).
- Tests: for each bug, one test that fails on today's code and passes after the fix (extend an existing test where one covers that path). Put new page tests in your own file (`page_tests_b20<x>.rs`, registered beside `page_tests` in `apps/zgx/src/plugins/droid.rs` with one line). Run the suites you touch; zgx tests from `apps/zgx` in one call: `cargo test --locked --bin zeron-zgx -- <filters>`. GPUI must still compile if you touch a shared crate.
- Build env: PowerShell, vcvars64 loaded, `RUST_MIN_STACK=8388608` (`MEMORY.md` build-env-windows). The two parts share one target: wait for the cargo lock, never kill another cargo. Name scratch scripts `b20<x>-*`. If a check still fails after three attempts at a fix, stop and report. Don't hand back before your tests have run.
- At the end: a keep-file `docs/zgx/briefs/keep/B20<x>-keep.md` (main checkout), scratch deleted, and a report per bug: cause, change (files), test and its red/green, anything that departs from Factory.

## B20a: the review cards' state (B1, B2, B5)

Files likely: `apps/zgx/src/droid_spec.rs`, `apps/zgx/src/chat.rs` (`card_block`, `blocks_of`), `apps/zgx/ui/ds/review_card.luau`, `apps/zgx/ui/ds/transcript.luau`, the engine's journal read (`crates/engine/src/droid_review.rs`), the proxy `apps/zgx/src/plugins/droid/spec.rs`. B20b doesn't touch these.

1. **B1, an approved spec card has no Download / Default App / File Explorer buttons** (R28 item 8, shot 08b). The `DONE {"approved":true,…,"filePath":"C:\\Users\\…"}` reply shows the result carried a path, and the card reads "Approved", so the result was read; `review_card.luau` shows the buttons only when the row has `saved_file` or `output_ref` (`saved()`, ~167). Lead: the card block (`chat.rs` `card_block`, B19d) or the transcript's `"card"` branch passes a row without `saved_file`, or `droid_spec::row` doesn't fill it from the journal-read result (B18e). Find where it drops, and whether R26/R27 ever saw the buttons. Factory: the card's file actions (`ktl` R:408483 reads `filePath`; the card's buttons, 5.23).
2. **B2, a mission proposal answered after a reload keeps "awaiting approval"** (R28 item 11, shots 11d to 11f). The seed's `PROPOSE_MISSION` call came back when the chat was loaded ("show the proposal"); Approve Mission was answered (`DONE {"accepted":true…`) but the "Propose Mission" row still reads "awaiting approval" and pressing it opens nothing. Find whether the answer goes to a different call id than the row shows, or the row never reads the result for a re-asked permission. Factory: the mission row's states (5.23; `eke`, `ktl` R:408483).
3. **B5, spec cards in a chat made by `/rewind-conversation` (or the create-skill fork) read "Untitled specification · Failed / Not reviewed"** (shots 15a, 18b, nd2). The new chat's history comes from Droid's forked session, which has no run journal of its own, so B18e's journal read finds nothing. Find what Factory reads for a card in a forked session (the tool call's input and result as Droid's daemon gives them in the loaded messages) and read the card from that, so a rebuilt card keeps its title and its answered state.

## B20b: the plugin dialogs (B3, B4)

Files likely: `apps/zgx/plugins-builtin/droid/plan_bar.luau`, `apps/zgx/plugins-builtin/droid/create_skill.luau`, `apps/zgx/plugins-builtin/droid/session_commands.luau`. B20a doesn't touch these.

1. **B3, no tooltip on the disabled "Request changes"** in a Mission kind Plan tab (R28 item 11, shot 11c). Expected (R26 item 11, Factory): "Add an inline comment to request changes". B18c built a wrapper for a tooltip on a disabled node (`reference/zgx-plugin-ui.md`, "A tooltip on a disabled node"): find whether `plan_bar.luau` uses it, and why it doesn't show. Check Factory's exact words and when it shows (the Plan tab's footer in the renderer; factory-map's spec review rows).
2. **B4, an empty "Create Skill" dialog comes back** (shot 16a): Spec desk → `/create-skill` → Use an example → Start skill creation (opens the skill-creation chat) → click Spec desk's sidebar row: an empty "Create Skill" dialog (Start disabled) is drawn over Spec desk; Cancel closes it. Same family as R26's bug A (a dialog that reopened from a replayed event; fixed then in `auto_dialogs.luau` `opened()`, status-log 2026-11-15). Lead: the `create_skill` session event (`sessions.<chat>.events`, `{ kind = "create_skill" }`, see `page_tests_b19g.rs`) is replayed when the chat is shown again, and `create_skill.luau` opens a dialog for it each time. Factory opens the dialog once per command.

## Status

- **B20b done** (`06165ca2`, session 29): B3 the tooltip sat on the disabled button itself; now on a wrapper as Factory's `HJl`/`Gn`. B4 the session dialog's shared state was cleared only by a timer that died with its component when Start opened the new chat; `opened(n)` now clears it on cleanup (R26 bug A's fix; the brief's "replayed event" lead was wrong). Both tests red then green; `plugins::` 436 passed. Keep-file merged into `reference/zgx-plugin-ui.md`.
