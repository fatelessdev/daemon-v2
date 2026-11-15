# B4: automations in the Droid proxy

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`.

## The brief (session 11, 2026-11-15)

Phase 2 of `plan.md`: the app's Droid proxy lends a plugin Droid's automations, as it already lends the workstreams (B2). **Data, rules and actions only; no page is drawn** (the Automations page waits for its mockup and the user's pick, AGENTS.md). Research behind it: `findings/5.14-automations-and-software-factory.md` (Opus-written; trust the code over it where they differ, and say so in the report).

**Work in** the worktree `.claude\worktrees\zgx-upstream-merge-349f10`, **only** in `apps/zgx/src/plugins/droid.rs`, `apps/zgx/src/plugins/droid/` (new files go here), `apps/zgx/plugins-builtin/droid/droid.luau`, and the one-line registrations those need (`grants.rs` `OWN_ACTIONS` if a new action name is needed, `mod.rs` only where `droid_expose` is). Another subagent is editing `apps/zgx/src/chat.rs`, `apps/zgx/ui/ds/composer.luau` and locale files at the same time: don't touch them. Cargo's build lock may make you wait; that's fine. **Don't launch zgx or an engine** (the other subagent owns the test zgx). Don't commit.

### Read first

- B2's shape, which this copies: `apps/zgx/src/plugins/droid.rs` (`call`, `Proxy`, `workstreams`, the tests), `droid/bridge.rs` (one watch, the 30-second re-read, the read as the window comes to the front), `plugins-builtin/droid/droid.luau` (`droid.workstreams()`), and `briefs/B2-plugin-plumbing.md` ("Session 9" and "Session 10") for the reasons behind it.
- The behaviour reference, frozen GPUI code (don't edit it): `crates/ui/src/automations/{model,schedule,templates,welcome,store,page,pane}.rs` and `crates/ui/src/harness/automation_run.rs`. Factory's behaviour digest: `references/ui-map/automations-factory.md`.

### Build

1. **Rules, copied into zgx:** `model.rs`, `schedule.rs`, `templates.rs` and `welcome.rs` have no GPUI in them. Copy them (with their unit tests) into `apps/zgx/src/plugins/droid/automations/` (or similar), changing only imports, and keep each file's header naming its Factory source plus a line naming the GPUI file it came from (that copy goes in phase 5). This is B2's precedent (`workstreams` re-done in `droid.rs` after `harness/workstreams.rs`). If a rule depends on a `crates/ui` type, bring the smallest piece with it.
2. **The list, live:** `droid.automations()` in `droid.luau`, shaped like `droid.workstreams()`: while a node shows it, the window reads this device's automations (`LIST_AUTOMATIONS`, no `targetDeviceId`: this device only, as the proxy's workstreams are and as deviation 69 has it) every 30 seconds, as the window comes to the front, and right after any automation action; it publishes rows ready to draw: per automation the fields `model.rs`'s `Row` and its `Status`, `Tone`, `Chip`, `PaneStatus`, the trigger, the schedule's sentence (`schedule::label`), the last run's label, `run_now_unavailable`; plus the pending setups (`Pending`). Words exactly as GPUI shows them (they are Factory's). One read for every plugin and every node, as the workstreams share one watch.
3. **One automation, on ask:** its history (`AUTOMATION_HISTORY`, `{id, limit: 200, offset: 0}`) shaped into what the Overview and Dashboard show (`last_run`, `success_rate_7d` and their labels, the recent runs, the workstream tab's `RunStats`), and its run page (`AUTOMATION_VISUAL`: hand the HTML through as it comes; a plugin will show it in a web view).
4. **Actions, as `droid_call` ops** behind the same `droid` permission: pause, resume, delete (`AUTOMATION_ACTION`), edit (`UPDATE_AUTOMATION`, the fields GPUI's Edit form sends), run now (`automation_run.rs`'s path: `PREPARE_AUTOMATION_RUN` then what it does; answer with the chat to open), create with Droid / set up (`PREPARE_AUTOMATION_SETUP`), review & improve (`PREPARE_AUTOMATION_REVIEW`). Copy each call's params from the GPUI code that makes it (`grep -n "methods::" crates/ui/src/automations crates/ui/src/harness/automation_run.rs`). Each action refreshes the list for everyone, as Factory's `ZY` does (R:729815).
5. **Rules a form asks as it types, answered here with no engine call:** a schedule's normalized cron and its preview line (`schedule::to_cron`, `is_valid_input`, `preview`) and the templates and welcome cards (`templates`, `welcome::cards`). Find the cleanest way the bridge can answer a plugin without an engine round trip (B2's `call` returns an engine method; add a local branch rather than faking a method).
6. **The SDK doc:** document each new function in `droid.luau`'s header the way `droid.workstreams()` is documented, so a page can be built from it without reading Rust.

### Checks

- Unit tests: the copied rules' own tests pass unchanged; new tests for `call`'s new ops (allowed only with `droid`, the right method and params for each), the list's shaping (a paused row, a failed last run, a pending setup), the local answers, and the refresh after an action. Run only these: `cargo test --locked --bin zeron-zgx plugins::droid` (from PowerShell with vcvars64 loaded; `RUST_MIN_STACK=8388608` if a test overflows), then `cargo build --locked` in `apps/zgx`.
- If `page_tests.rs` can drive the Luau side without a window, add one test that `droid.automations()` reads rows.
- No in-app check here: the planning session runs one on a `serve.ts` Droid after B3's.

### Report

Files and lines; what each check showed; where the code differed from 5.14 or the brief; what an Automations page builder needs to know that the `droid.luau` header doesn't say; anything left.

## Result (session 11, the subagent's report, reviewed)

Built, uncommitted, in the worktree. `cargo test --locked --bin zeron-zgx plugins::droid` 30 of 30 (11 workstreams, 10 copied rule tests unchanged, 8 new in `automations.rs`, 1 new page test that runs `droid.luau` without a window); `plugins::grants` 8; `cargo build --locked` clean for these files.

- **New:** `src/plugins/droid/automations/{model,schedule,templates,welcome}.rs` (byte-for-byte copies of GPUI's, plus a header line naming the source); `automations.rs` (910: ops, the list state, shaping, guards, form rules, the run-now chat as `automation_run.rs` opens it, Create with Droid's draft); `automations_bridge.rs` (200: `droid_answer`, the sync `droid_rule`, `droid_watch_automations`, opening a prepared run).
- **Edited:** `droid.rs` (`call` returns `Asked`: `Engine`, `Open` or `Local`; `published()` is `{ workstreams, automations }`), `droid/bridge.rs`, `page_tests.rs`, `droid.luau` (`droid.automations()`, `droid.automation.*`, documented), `grants.rs:80` (two action names).
- **Outside the file list, needed by `schedule.rs`:** `apps/zgx/Cargo.toml` gains `regex = "1"` and `chrono-tz = "=0.10.4"` (GPUI's versions); `Cargo.lock` +9 packages, nothing upgraded (resolved online).
- **Choices, reviewed:** Create with Droid only fills a composer (GPUI's `create_with_droid_draft`), and `PREPARE_AUTOMATION_SETUP` is the wizard's Create with session; form rules answer synchronously through `plugin.<id>.droid_rule`; a failed read empties the list as GPUI's store does; this device only (row 69); guards also enforced in the proxy; one edit check for every form (safe: the workstream tab sends the listing's own prompt, `automations.rs:429`); a refresh after every action, Run now and Review included (GPUI's page skips those two: harmless).
- **For the page builder:** dialog, form, empty and loading wording stays in GPUI's `dialogs.rs`, `detail.rs`, `page.rs`, `list.rs`; open a returned `{ chat }` with `zeron.open`; Create with Droid needs a "new chat with this draft" path (unchecked); the run page's HTML goes in a `ui.web` view (`web` permission); model names from `zeron.models`.
- **Left:** search, the trigger filter and the edit form's "changed" check aren't exposed; the workstream tab's filter needs the agents' session ids, which `droid.workstreams()` doesn't publish; an in-app check on a `serve.ts` Droid (after B3's); the deviations rows owed when the page is built (Software Factory left out, row 66 to `zeron.store`, row 68 on every platform).
