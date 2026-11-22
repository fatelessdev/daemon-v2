# Custom Models "crash" and the reload time budget: handoff (2026-11-22)

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. The user's report: opening Settings › Daemon › Custom Models always crashes the installed Daemon. Then, from the same window: Settings › Daemon › Missions says "Failed to load or save mission defaults."

| Item | State | Where |
|---|---|---|
| A. Custom Models breaks the window | **Fixed, installed, user-confirmed** ("works") | `c9c2f20a` on `daemon/droid` |
| B. Missions "Failed to load or save mission defaults." | **Not a bug of its own**: a symptom of A | none |
| C. The window's reload exceeds its script time budget | **Open**, cause unknown | below |
| D. `gentle-summit` worktree still has the old page | **Done**: its Claude plan work brought into `daemon/droid` with A applied | below |

## How to see what the window does

The installed Daemon (`%LOCALAPPDATA%\Programs\Daemon\Daemon.exe`) is a GUI-subsystem build (`apps/zgx/src/main.rs:28`, `windows_subsystem = "windows"`). Luau errors, plugin withdrawals and panics go to stderr and nowhere else: `zeron-headed.log` stays empty and Windows records no crash. To see them, start it like this and reproduce:

```powershell
$p = Start-Process "$env:LOCALAPPDATA\Programs\Daemon\Daemon.exe" -PassThru -RedirectStandardError <file> -RedirectStandardOutput <file2>
```

The engine's own log (`%LOCALAPPDATA%\Daemon\logs\zeron-engine.log`) shows only `rpc: lost a viewport connection` when the window goes. MEMORY `zgx-window-errors` holds the same recipe.

## A. Custom Models: FIXED (uncommitted)

- **Cause.** The user's OpenCode Go models keep their key as an environment reference, and Droid's `daemon.list_custom_models` passes the mask through as the literal `${OPENCODE_API_KEY}`. `custom_models.rs` `page` builds each row's second line as `model · baseUrl · apiKeyMask`, and `custom_models.luau` handed it to `SettingsUI.Row` as a plain string. zgx reads `{name}` in any string shown as text as a state binding (zgx-script `node.rs` `template`, pinned rev `e3f35a5`; `{{`/`}}` are literal braces). There is no state `OPENCODE_API_KEY`, so each such row threw `text ... names unknown state OPENCODE_API_KEY` (29 times with the user's 28 models). The first throw withdrew the whole Droid plugin (`apps/zgx/src/plugins/mod.rs` `plugin_failed`). The window then tried to reload without it and hit C, which left it broken.
- **Why the test missed it.** The fixture's key mask was `••••abcd`, with no braces.
- **Fix.** `apps/zgx/plugins-builtin/droid/custom_models.luau`: an `as_is(text)` helper returns `function() return text or "" end`. zgx never reads a function's text as a template (zgx-script `lower.rs` `Computed::Script` → `into_string`). It wraps the row's name, provider badge and `model · baseUrl · key` line, the load-failure title, the Go section's notes and the meter labels. Zeron's files are untouched. The other way zgx offers, `literal = true` on `ui.text`, isn't reachable through `SettingsUI.Row`, which builds its own text.
- **Test.** `page_tests_b22.rs` `custom_models_lists_droids_and_removes_one_after_asking`: the glm-5 row now has `"apiKeyMask": "${OPENCODE_API_KEY}"`, and the test asserts `"glm-5 · ${OPENCODE_API_KEY}"`. On the old page it was red with the exact production error. With the fix it is green.
- **Real data.** Droid's real list of 28 models was saved from `daemon.list_custom_models` (masks only, no raw keys) and drawn through the same harness with a temporary hook, since removed. All 28 rows rendered, with no error. Not checked: the Go section with reset times, which sat below the harness's visible area.
- **Installed.** Built from main (`scripts/package-daemon-windows.ps1`, 0 failed; upstream had no new commits), set up silently, and `scripts/check-daemon-install.ps1` all PASS. The window's stderr showed no Droid error. The user opened Custom Models and Missions and said "works".
- **To do.** Commit the three changed files: `custom_models.luau`, `page_tests_b22.rs` and `MEMORY.md` (entry `zgx-window-errors`). Verified by the page test, red then green, plus the user's in-app check.
- **The same trap elsewhere (not swept).** Any Daemon plugin page that hands Droid's or a user's strings to `ui.text` or a ds component as a plain string can throw the same way: session titles, workstream names, error messages, model names in other pickers. A sweep for this hasn't been done.

## B. Missions: a symptom of A

- `mission_defaults.luau` → `defaults_page.luau` calls `droid.session_defaults.get()`, and any error shows `md.failed`; the real error is thrown away.
- Droid answers that call fine: a direct probe of `daemon.get_default_settings` on 37643, authenticated as Daemon does (airgap token, caller `web-desktop`), returned the full defaults.
- In the user's screenshot, the window had already lost the Droid plugin to A, and the failed reload (C) left the plugin's pages on screen with nothing behind them, so every Droid call failed. A withdrawn plugin is remembered only in memory (`failed_plugins`, `RefCell::default()`), so a restart clears it. After the fix the user confirmed Missions loads.
- Small follow-up worth having: `defaults_page.luau` could show Droid's error words instead of the fixed message. That would need a Factory check first (`zQo` R:1009447-1009920, `o8u`).

## C. The window's reload exceeds its script time budget: OPEN

- **Seen twice on 2026-11-22**, both times in the installed 0.3.15 build's stderr:

  ```
  app.luau: runtime error: script exceeded its time budget
  stack traceback:
  	screens\shell\boundary.luau:45: in function 'load'
  	screens\shell\init.luau:67: in function <screens\shell\init.luau:1>
  	app.luau:16: in function <app.luau:1>
  zeron-zgx: the window didn't reload with its plugins: app.luau: runtime error: script exceeded its time budget
  ```

  1. Right after the Droid plugin was withdrawn (A).
  2. In the fixed build, with **no plugin error at all**, early in the run. The user saw nothing wrong that time.
- **Effect.** The window keeps its old tree. Plugin pages stay on screen with nothing behind them, and every call from them fails ("Failed to load…").
- **Next steps.**
  1. Find what asks for the reload: `plugins/mod.rs` `apply()`; who calls it besides `plugin_failed` (a plugin loading late? the GitHub plugin's watch retries? a theme or template change?); and where "didn't reload with its plugins" is printed.
  2. Find the budget: where zgx sets the script time budget and how much it is (zgx-script, rev `e3f35a5`).
  3. Find why `screens/shell/boundary.luau:45`'s load is slow enough to cross it. Is it the number of plugins, the Droid plugin's size (`plugins-builtin/droid` is large), or the first load's cold cache?
  4. Check whether upstream Zeron's zgx shows the same (a stock zgx with no Daemon plugins). If it's Zeron's, it's an overlap or upstream question, so ask the user before editing Zeron's or zgx's code (AGENTS.md).
- **Don't** launch a test zgx or engine against the user's Droid on 37643 (MEMORY `test-zgx-apart-from-installed-daemon`). The stderr recipe above works on the installed app.
- Not started. This handoff replaces the session card the 2026-11-22 session first offered for it.

## D. `gentle-summit`'s Claude plan work: brought in

- On 2026-11-22 the user had its uncommitted work (deviations 220-223: the relay in droid-core, `claude_plan.rs`, the Claude row on Custom Models, `daemon.iss`) brought into `daemon/droid` as it stood, billing-code fallback included (the user: "dont change the fallback").
- A's `as_is` now also wraps the Claude row's description (`cm.claude_connected_plan` carries Claude Code's plan name). The two TEMP real-data repro hooks in `page_tests_b22.rs` were removed.
- Checked: `cargo test --bin zeron-zgx -- plugins::droid` 233 passed; `bun test src/utils/claudePlanRelay.test.ts` passed; `bun scripts/check-claude-plan.ts --offline` all passed. `tsc` is no check here: Droid's recovered source has ~9k lines of type errors of its own.
- Installed from main the same day (setup and `check-daemon-install.ps1` all PASS). The `gentle-summit` worktree and its branch `zeron/acp-vs-sdk-integration` were then removed (MEMORY `one-branch`).
