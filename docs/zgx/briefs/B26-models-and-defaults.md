# B26: Models and defaults on zgx (session 35; building since session 37)

## Where it stands (the B26 builder; rewritten after each step)

- **B26a done**, `b40a6c85`: the engine marks Droid's default model and lists Droid's catalog again after a default-model or custom-model save. Rows 125 (reworded), 195. Test: journey `default-model` (worktree's untracked `.claude/skills/verify-droid-harness/journeys/default-model.ts` + `wider/b26_engine.rs`), red then green.
- **B22d bug fixed**, `46096c46`: Workstream settings asked `ListModels {harness: "droid"}`; now `HarnessId::Droid`. Test `every_harness_the_proxy_names_is_one_the_engine_knows`, red then green.
- **B26b done**, `73d70392`: Settings › Session Defaults (General, Spec Mode) under "Daemon" (`session_defaults.luau`, proxy `session_defaults.rs` + `_bridge.rs`, ops `sd_get`/`sd_set`). Rows 196, 197. Test: property `a_saved_key_reads_back_and_leaves_the_rest` (red with a shallow merge).
- **Lint fixes**, `fb0bec82`: the Droid plugin's own lint findings from B24 (`mission_tab.luau`, `new_workstream.luau`, `mission_header.luau`, `auto_flow.luau`). Left: the fixture `ui/droid_new_workstream_fixture.luau:62` (state in a builder), a test fixture, not the plugin.
- **B26c done**, `2b117f92`: the same page's Compaction (default limit, per-model overrides with Add/Remove via op `sd_override`, compaction model, threshold switch) and Subagent Task Models (autonomy, per tier model + reasoning, tiers on Zeron's segmented control). Row 198. Tests: property `an_override_changes_only_its_model` (red with a rule that took 0), and page test `session_defaults_shows_droids_defaults_and_saves_a_pick` (`page_tests_b22.rs`, fixture `ui/droid_session_defaults_fixture.luau`), which caught a wrong `@ds/icon_button` require.
- **B26d done**, `a5eca5c5`: Settings › Missions (Mission Defaults, `mission_defaults.luau`) and Workstream Defaults (the budget as a draft with Discard/Save, `workstream_defaults.luau`), both on a shared frame `defaults_page.luau` that Session Defaults now uses too; rows from the same proxy (`session_defaults.rs` `missions`, `budget`). Rows 199 (Q4 validator; lock words), 200. Tests: property `the_mission_rows_show_what_droid_runs` (red with Factory's `?? zTe`), and the page test extended to both pages (red without them).
- **B26e done**, `84250116`: Settings › Custom Models, list and Remove (`custom_models.luau`, proxy `custom_models.rs` + `_bridge.rs`, ops `cm_list`/`cm_remove`; `accounts_changed` after a removal). `custom_model_form.rs` carried whole from GPUI with its tests; zgx gains the `url` crate. Row 201. Test: page test `custom_models_lists_droids_and_removes_one_after_asking` (red with a Remove that doesn't ask). The picker's re-read after a removal is not checked (needs the app driven).
- **B26f done**, `a923a90d`: the Custom Models editor as a sub page (Add Model, Edit): proxy-kept state `custom_model_editor.rs` (ops `cm_open`/`cm_edit`/`cm_save`/`cm_close`), drawn by `custom_model_editor.luau`; provider confirm, Form/JSON, suggestions, stored secrets, stale revision, Go key kept. Row 202. Tests: property `a_saved_form_opens_again_as_it_was` (red with a broken reopen rule), and the Custom Models page test extended to an Add and Save.
- **B26g done**, `0802055b`: the OpenCode Go allowance.
  - Hook A1 in `ui/screens/chat/shared.luau` `model_accounts`: a model's accounts from `chat.model_accounts` when its agent reports none. There is no template copy of `shared.luau` to hook.
  - `go_usage.rs` publishes `{OpenCode Go, Go}` with the three windows for each Droid model on Go, keyed by its picker value. The page's section follows GPUI's `render_go_usage`.
  - `custom_models_bridge.rs` reads the allowance with every listing, save and removal, and polls every 5 minutes from the first `droid_expose`.
  - The meters are drawn under the Custom Models list.
  - Row 109 rewritten (the always-on poll is my choice).
  - Tests: property test `the_go_allowance_is_the_account_of_the_go_models_alone`, red with a looser endpoint rule. The Custom Models page test is extended to the meters after a Go save, red with the section undrawn.
- **Not checked E2E or in the app:**
  - Every save journey is skipped: the rig's Droid refuses every `daemon.update_session_defaults` (see the keep-file).
  - The pages have not been driven in the app.
  - The chip ring through hook A1 has no test of its own.
  - The brief's "85% in danger ink" draws in Zeron's warning ink: Zeron's ring turns danger from 95%.
- **B26h not started** (session 38, plan at 84% when asked). Nothing is uncommitted. It looked larger than the room left before 95%: B26g alone took about 11% of the plan. What was read toward it:
  - Placement. A plugin can't be called from the composer, so the gear (hook M1) asks through a window shared value the composer writes, as `chat.droid_link` / `chat.mode_asked` do. The plugin's dialog is placed where the Droid plugin already places nodes, as `files_link.luau` `M.follow` watches `chat.droid_link` from `hook:chat.transcript`.
  - Open question: `hook:chat.composer.modes` (screens/chat/chat_modes.luau, HM1) is described as a new chat's access panel. If it isn't drawn in an existing chat, the dialog needs `hook:chat.transcript` for an open chat and something else for a new one.
  - The mode. `chat_modes.provide` gives `mode_options` (Mission is `missionMode = "on"`), `mode_model`, `mode_harness` and `mode_new_chat`, but not the composer's `plan` (Spec). Hook M1 would add `mode_plan`, or pass the mode with the gear's ask.
  - Q6. For a new chat, `chat.mode_asked` carries only `{option, value, model?}`, not effort, autonomy or the spec model. For an open chat it's the proxy's `MUTATE setChatConfig`. Both need settling before building.
- **Next:** B26h as above, then B26i (cache-hit row on hook K1, its row per Q9). Rows still owed: row 75 rewritten (Q5/Q6), cache-hit row (Q9), Script mode (Q11).
- How to lint: zgx's `zgx_script::lint::lint_app` over `apps/zgx/ui` and `plugins-builtin` together (a scratch test; linting one folder alone gives false unknown-token findings).
- Keep-file: `briefs/b26-keep.md`.

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Follow `briefs/README.md`, "Every brief". The user's go-ahead: "Okay i like them build them all" (2026-11-18).

**Spec:** `findings/5.29-models-and-defaults-on-zgx.md` (its briefs B26a-i, in its order), with the user's answers in `decisions.md` (session 35, "first round"), which override it:

- Q1 the engine **marks** Droid's default model in its listing (nothing saved). Q2 Factory's Session Defaults page; mission defaults on their own "Missions" page. **Q3 the "Promote Anthropic conversation caches to 1hr" switch is shown** (a deviation row: Factory shows it only under its flag; note in the row that Droid honours it only with the `OneHourAnthropicCaching` flag and only for Anthropic models). Q4 the validator's unset model falls back to the orchestrator's. Q5 "Set defaults" is a dialog. Q6 Confirm also applies to the open chat. Q7 Custom Models editor as a Settings sub page. Q8 the OpenCode Go allowance on Zeron's chip account ring, plus meters on Custom Models. Q9 the cache-hit row in the context ring's hover card. Q10 the defaults pages read without `cwd`. Q11 Script mode stays a choice row; add its row.

**Where:** the zgx worktree `.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`, edited directly. Read HANDOFF's "How the user wants the work done" and "Know before building" first. B26a changes the engine (`crates/`), so the engine exe must be rebuilt (`cargo build --locked -p zeron --bin zeron-engine`).

**Each step:** its one test as 5.29 names it, red on the old code first; deviation rows in the same change; commit on the zgx branch once green and reviewed (nothing pushed), the message saying how it was verified.

**Report:** don't hand back before the tests have run; scratch scripts named `b26-*`; at the end the commits, tests, what's not done and one `b26-keep.md`. Near your context limit, write a "Where it stands" section at the top of this file and stop.
