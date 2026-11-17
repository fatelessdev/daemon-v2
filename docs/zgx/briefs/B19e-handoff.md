# B19e handoff: R27 notes c, d, e (stopped at diagnosis, session 28)

Part of the zgx move's notes; the brief is `B19-r27-fixes.md`, part B19e. Follow `briefs/README.md`, "Every brief". The first builder stopped here on the planning session's word. **No code was changed** (`git status` in the worktree shows only the planning session's `apps/zeron/src/background.rs`, `apps/zeron/src/engine_commands.rs` and `references/factory-deviations.md`). No scratch files were left behind.

Worktree: `C:\Users\dashi\Documents\daemon-v2\.claude\worktrees\zgx-upstream-merge-349f10` (branch `claude/zgx-upstream-merge-349f10`, at `9a7e0ee8` when this was written). Paths below are relative to it unless they start with `references/re/` (main checkout) or `droid/` (the main checkout's `droid/`, the same in the worktree).

Evidence: `.claude/skills/verify-droid-harness/evidence/20261117T063530Z-r27-in-app/checks.md`, bugs 6, 8 and 9. In shots 09, 10, 17 and 20 the access chip is hidden under the "zgx lint: 23 findings" banner, so every claim the checker makes about the chip comes from the inspector tree alone.

## (c) After a spec is approved, the Plan switch stays on but the chip no longer says "Plan"

About 60% diagnosed. What remains is one check for a past decision, then the fix.

### What Factory does (read and confirmed)

- **Droid leaves Spec mode itself when an approval keeps the work in this chat.** In `droid/src/agent/tool-confirmation.ts`:
  - :661-685, `ProceedAutoRunLow|Medium|High`: `getSessionController().setAutonomyMode(AutoLow|AutoMedium|AutoHigh)` for the `ExitSpecMode` tool.
  - :686-697, `ProceedOnce`: `setAutonomyMode(AutonomyMode.Normal)`.
  - :640-648, `ProceedEdit`: also Normal.
- **A new-chat approval keeps the planning session in Spec** (:651-659). The comment there says leaving Spec would let a later turn of the planning session implement the handed-off plan.
- **The desktop app's mode follows the live session.** When the session's settings change, Droid sends a `settings_updated` notification. The renderer applies it:
  - `references/re/factory-re/extracted/pretty/renderer-index.js` R:100225-100253, `case lo.SETTINGS_UPDATED` → `applyInteractionSettings(a)`;
  - `applyInteractionSettings`, R:100820-100830 (`E9` R:99340 merges the new `interactionMode` and `autonomyLevel` over the store's), then `store.setInteractionMode` / `setAutonomyLevel`;
  - the same values arrive as `SessionSettingsUpdated` at R:101327-101345.
- **The composer's mode and level controls read that store.** R:449712-449740 builds `{ currentLevel: Hd, currentMode: E, onLevelChange → Rt({autonomyLevel}), onModeChange → Rt({interactionMode}) }`. So after a This-chat approval, Factory's composer shows Spec off and the approved autonomy level. After a New-chat approval, the planning session still shows Spec. (The definitions of `E` and `Hd` in that component weren't traced back to the store getter. A builder who wants the line should read upward from R:449700.)

### What Daemon does (cause)

- `crates/harness/src/droid/session.rs`:
  - :1549-1553: on `settings_updated` with `interactionMode != "spec"` while `request.plan` is set, the driver only sets `left_plan = true`.
  - :930-934: the next steer of a chat still in plan mode calls `update_settings()` again, so Droid goes back into Spec.
  - The chat's config `plan` is never cleared. The approved autonomy level never reaches the chat either: `report_model` (:728-743) reports only the model.
  - This came from Zeron's Claude model (`crates/harness/src/claude/mod.rs:19-23`: "the next turn returns to plan mode while the chat is still in it"). It has been in the driver since its first commit, `06621b74` "harness: native Droid driver over stream-jsonrpc" (2026-10-31).
- The composer reads the chat's config:
  - `apps/zgx/src/chat.rs:5905` publishes `plan` from `config["plan"]`;
  - `apps/zgx/ui/screens/chat/composer.luau` (`FIELDS`, ~80; the session → locals effect, ~215-265) copies it to the `plan` state.
- **The chip and the switch read the same state.** In `apps/zgx/ui/ds/composer.luau`, the access Dropdown (~1424-1470) takes `accent` and `detail` from `plan:get()`. The switch is `plan_row(plan)` (~394-428), the Dropdown's `extra`. The two can't disagree. The chip's "Plan" word is hidden by the footer's fold: fold level 2, "the access mode without 'Plan'" (~1270-1275, `left_fold`). Spec desk's column was narrow, with the side panel open. So the chip losing "Plan" is the fold, not the state. The real difference from Factory is that **the switch stays on, and the next turn plans again**.

### Open question: is there a user decision behind `left_plan`?

- Looked so far:
  - `references/factory-deviations.md` (worktree): only rows 32 and 120 mention Spec mode, both about Shift+Tab; nothing about persistence.
  - `docs/zgx/decisions.md` (main checkout): no match for "plan mode", "spec mode" or "left_plan".
  - `MEMORY.md`: no match.
  - `git log -S left_plan`: only `06621b74`.
- Still to check:
  - the GPUI harness, which is frozen and is the behaviour reference: how `crates/ui/src/harness/` handles plan after approval;
  - `docs/zgx/findings/5.23-spec-review-on-zgx.md`, which has no match for "plan mode" or "interactionMode" but may say it in other words;
  - the older references, `references/sweep/HANDOFF.md` and `references/droid-*` notes.
- If nothing turns up, the fix is Factory's way and needs no question. If a decision does turn up, stop and ask, setting Factory's lines above beside it ([[check-before-building]]).

### The fix (proposed, not started)

1. When Droid's `settings_updated` gives `interactionMode` and `autonomyLevel` for a chat's own session, the chat's config follows them:
   - `plan = (interactionMode == "spec")`;
   - the access level = `autonomyLevel`: `AUTONOMY_OPTION` in `model_options` plus `config.access = level.access()`, as `crates/engine/src/droid_child.rs::seed` (:35-50) already does for child chats.
   - A path to copy: `AgentEvent::Mission { MissionUpdate::SessionModel }` → `crate::droid_sync::session_model(&workspace, &chat_id, model)` in `crates/engine/src/sessions.rs:5510-5516`. Add a sibling update, for example a `SessionMode { plan, autonomy }` emitted from session.rs :1534 beside `report_model`, written by `droid_sync`. Only send it when it differs from what was last reported.
2. Replace `left_plan` (no fallbacks, AGENTS.md):
   - Once the config follows Droid, the next steer carries `plan = false` and the re-entry at :930 is moot. Delete `left_plan` and its two uses.
   - A New-chat approval keeps the source session in Spec (Droid sends no change), so the planning chat's switch stays on, as Factory's does.
   - Mind a race: the steer's `changed` check (:907-916) compares the incoming config with `request`. After the config write, `request.plan` must also be set to false, or the next steer looks like a change and resends settings. That's harmless, but avoidable.
3. Check the GPUI harness still compiles (it shares `crates/harness`), and that a Claude chat is untouched: only the Droid driver changes.
4. Tests, red before the fix:
   - a driver unit test in `session.rs`'s tests: `settings_updated {interactionMode:"auto", autonomyLevel:"high"}` on a plan chat emits the new event;
   - an engine test that the chat's config gets `plan = false` and the level;
   - optionally the headless `wider/r26_engine.rs` item 10 path.
   - The composer needs no page test: it already follows `config.plan`.
5. Estimate: 1-1.5 h, including the cargo lock wait. No deviation row (Factory's way).

## (d) Spec desk's composer stopped taking typed text late in R27

Not started.

- What R27 recorded (checks.md item 18 and bug 8): after `/compress` (item 12), `/create-skill` (item 15) and `/rewind-conversation`, the composer stopped taking typed text. The rewind dialog never opened (shots 31-33). Earlier, shift+F10 and the ContextMenu key had opened a stray text "Context menu" (Cut/Copy/Paste) in the composer, which "blocked clicks across the window until Escape" (bug 5). Typing into tree nodes @2286 and @3381 gave an empty composer.
- Leads:
  - the stray context menu, or a popover that kept focus or an input-blocking overlay (`apps/zgx/src/editor_menu.rs`, zgx's popup windows `popup_window/win32.rs` per B19c);
  - `/rewind-conversation` picked from the `/` menu with no dialog: `apps/zgx/plugins-builtin/droid/rewind.luau`, `apps/zgx/src/plugins/droid/rewind.rs` `offered`. A modal that mounted invisibly could take the keys.
  - The checker's typing goes through `zi.ts` (`.claude/skills/verify-droid-harness/zgx/`), so a tool-side cause is possible too.
- Next step: a page test in a new file `apps/zgx/src/plugins/droid/page_tests_b19e.rs`, registered beside `page_tests` with one line, that drives Spec desk's sequence: a review answered, the Plan tab closed, `/compress`, then the `/` menu picking `/rewind-conversation`, then typing. Check the draft fills, and find what holds focus if it doesn't. Report the cause, or that it doesn't reproduce.
- Estimate: 1-1.5 h.

## (e) A stale "Spec desk" row in ⌘K beside Droid's

Not started.

- What R27 recorded (bug 6): ⌘K lists two "Spec desk" rows:
  - one with no match count, from zgx's own store, which opened R26's old chat with old messages;
  - the Droid session row with "2 matches", the seeded session.
- Leads:
  - B15c's Droid session search: `apps/zgx/plugins-builtin/droid/session_search.luau`, `apps/zgx/ui/ds/command_palette.luau`, and `docs/zgx/reference/zgx-droid-session-actions.md` (row 158 of the deviations; that reference is stale against the branch, so check it against the source).
  - Factory's palette session rows: `nof`/`tof`, `Che` R:922707-922717, the hit row R:1065919-1065990 (factory-map row "Session actions (zgx 5.24)").
  - First find whether both rows are the same chat (zgx's chat row plus Droid's session row for the chat bound to that session). If so, Factory shows one row per session, and the fix merges by the chat's bound `harness_session_id`.
  - Or the old row may be a different chat that only shares the title (R26's earlier Spec desk). If so, it's a real second chat, and the question is whether Factory would list it at all, which is a choice to report.
- Next step: read the palette's row sources, then build a page test in `page_tests_b19e.rs` with a chat bound to a Droid session that matches the query, and count the rows.
- Estimate: 45 min to 1 h.

## Files

- A builder will touch:
  - (c) `crates/harness/src/droid/session.rs`, `crates/proto/src/mission.rs` (or wherever the new update goes), `crates/engine/src/sessions.rs` (~5510), `crates/engine/src/droid_sync.rs`;
  - (d, e) `apps/zgx/src/plugins/droid/page_tests_b19e.rs` (new) plus one line in `apps/zgx/src/plugins/droid.rs` (or wherever `page_tests` is registered), and whatever the cause turns out to be.
- Avoid:
  - B19g owns `apps/zgx/plugins-builtin/droid/auto_flow.luau`, `create_skill.luau` and `page_tests_b19b.rs`;
  - the planning session's uncommitted `apps/zeron/src/engine_commands.rs`, `apps/zeron/src/background.rs` and `references/factory-deviations.md`.
  - Don't commit. Launch no zgx app. Wait for the cargo lock.
- Build env: vcvars64, `mbx`, `RUST_MIN_STACK=8388608` (MEMORY build-env-windows). zgx tests run from `apps/zgx`: `cargo test --locked --bin zeron-zgx -- <filters>`.
