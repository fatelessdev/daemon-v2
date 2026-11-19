---
title: Droid's model catalog and defaults on zgx (B26 builder's keep-file)
kind: builder's notes (not a finding)
checked: 0802055b
sources:
  - crates/harness/src/droid/catalog.rs
  - crates/harness/src/droid/mod.rs
  - crates/engine/src/rpc.rs
  - crates/engine/src/model_catalogs.rs
  - crates/harness/src/model_context.rs
  - apps/zgx/src/chat.rs
  - apps/zgx/ui/screens/chat/composer.luau
  - .claude/skills/verify-droid-harness/ (worktree copy, untracked)
  - apps/zgx/src/plugins/droid/session_defaults.rs
  - apps/zgx/src/plugins/droid/session_defaults_bridge.rs
  - apps/zgx/plugins-builtin/droid/session_defaults.luau
  - apps/zgx/src/plugins/droid/page_tests_b22.rs
---

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. For the planning session to merge into `reference/` (likely `zgx-droid-proxy.md`).

## The catalog path

- `DroidHarness::discover_models` (`crates/harness/src/droid/mod.rs`): `daemon.list_models`, then `daemon.get_default_settings` (its failure only drops the mark), then `catalog::models(result, default_id)` (`catalog.rs`), which marks `default` on `modelId`'s row, else the first `isCustom` row.
- Engine: `EngineRpc::list_models(harness, force)` (`crates/engine/src/rpc.rs`, top of `impl EngineRpc`) is the `ListModels` arm's body; `relist_droid()` forces Droid's after `UpdateDroidDefaults` with `modelId` and after `DroidDaemonCall` `daemon.upsert_custom_model` / `daemon.delete_custom_model`.
- Caching: `model_catalogs::list_with_lease` keys memory and disk by `ModelContext`, which for Droid hashes the **contents** of `.factory/settings.json`, `settings.local.json`, `auth-deployment.json` under `FACTORY_HOME_OVERRIDE` or home (`crates/harness/src/model_context.rs` `droid_files`, `hash_files`). So any settings save already makes the next unforced `ListModels` re-ask Droid.
- Droid's harness id on the wire is `acp.daemon-droid`; `"droid"` is refused (BadParams). Send `zeron_proto::HarnessId::Droid`, never a string; `every_harness_the_proxy_names_is_one_the_engine_knows` (`workstream_settings.rs`) scans the plugin's `.rs` files for a wrong one.

## zgx's side

- zgx keeps its own catalog copy (`apps/zgx/src/chat.rs` `load_catalog`, `models` map). It is re-read only by the `chat.catalog` action (all agents, forced) or `crate::chat::accounts_changed(device, harness)` (one agent, forced, `""` = this device). A proxy that saves a default model or a custom model calls `crate::chat::accounts_changed("", "acp.daemon-droid")` after.
- The composer picks a new chat's model with `default_of` (`apps/zgx/ui/screens/chat/composer.luau:90-103`): the agent's `default` row, else its first.

## The Session Defaults page (B26b, B26c)

- Proxy: `session_defaults.rs` holds the logic (`OPS` `sd_get`/`sd_set`/`sd_override`, `page(defaults)` builds every row keyed by Droid's request field, with `locked` naming the settings level that manages it, and `patch_for(key, value)` turns a pick into Droid's patch); `session_defaults_bridge.rs` does the I/O (`DroidDefaults`, then `save(patch)` through `UPDATE_DROID_DEFAULTS`). `sd_override` reads the overrides fresh and saves the whole `compactionTokenLimitPerModel` map, as Factory sends it.
- Wiring a new op: `droid.rs` (`mod` lines, the `call()` arm, an `Asked` variant), `automations_bridge.rs` (the `Asked` arm), `droid.luau` (`M.session_defaults.<fn>` calling `ask(op, args)`).
- Page: `plugins-builtin/droid/session_defaults.luau`, registered with `zeron.page { settings = "Daemon" }`; strings in `locales/en.json` under `sd`. `@ds/icon_button` exports a table: `require("@ds/icon_button").IconButton`.
- Page tests: `page_tests_b22.rs` `page_in` answers each proxy op with canned data (add an arm for a new page's op) and renders the page from a `ui/droid_*_fixture.luau`; assert on texts and on the ops the page sends.

## The defaults pages' frame (B26d)

- `plugins-builtin/droid/defaults_page.luau` is the frame of every page over Droid's defaults: `require("./defaults_page")(zeron, droid, parts) { id, title, failed, key?, build = function(kit) return function(state) return { sections } end end }`. `kit` has `row(key)`, `save(key, value, back, done?)`, `shown`, `empty`, `locked_words`, `SelectRow { key, label?, description? }`, `SwitchRow { key, label, description }`, `SELECT_W`. A row's label defaults to `sd.<key>`; dotted keys need an explicit label.
- All three pages read one `sd_get` answer: `session_defaults.rs` `page()` builds every row (Missions' by `missionOrchestratorModel` / `missionModelSettings.<field>`, the budget by `orchestratorCompactionTokenLimit`). A new saveable key goes into `ROWS`; a numeric one into `patch_for`'s number arm.
- Droid fills `missionSettings` with its own models (`resolveMissionModelSettings`, `droid/packages/daemon-core/src/utils/settings.ts:524`); whether one was saved is `management.mission.<field>.source` (null = nobody).
- The page fixture `ui/droid_session_defaults_fixture.luau` draws all three pages, one under the other; a test that opens a lower page's Select resizes the scene tall first, and picks an option inside the menu's visible part (a long menu scrolls).

## Custom Models (B26e)

- Proxy `apps/zgx/src/plugins/droid/custom_models.rs` (rules: `page(listing)` rows `{index, model, name, provider, meta, invalid, editable}` with `total` and `revision`; `delete_params`; `words(error, fallback)` as Factory's `Nxt`) and `custom_models_bridge.rs` (`DroidDaemonCall {method, params}`; after a removal `crate::chat::accounts_changed("", acp.daemon-droid)`). Droid's delete and upsert answer with `{models, revision}`.
- `custom_model_form.rs` is GPUI's, carried whole (presets, `FormState`, `fields`, `validate`, `Summary`, `picker_ids`), for B26f's editor.
- Page `plugins-builtin/droid/custom_models.luau`; its page test uses `ui/droid_custom_models_fixture.luau` and `page_in`'s `CustomModels` arm (a list of two, a removal answering with one).
- zgx's `Cargo.toml` names `url = "2"` (already in the lock through ureq); a dependency change needs one build without `--locked` (use `--offline`) to write the lock, then `--locked` again.

## The Custom Models editor (B26f)

- `custom_model_editor.rs` `Editor`: `open(row, revision)`, `edit(change)` (`{field, value}` with `apiKeyEnv` meaning `apiKey`, `{preset}`, `{confirm}`, `{auth}`, `{mode}`, `{json}`, `{format}`, `{headers}`, `{remove_secret}`, `{advanced}`, `{suggestion}`), `wants_suggestions`, `view()` (`items` in GPUI's order: `field` / `note` / `advanced` / `secret`), `save()` (params, or none with the problem shown), `failed(error)`; `go_key(params)`.
- The bridge keeps one `Editor` in a `static Mutex` (no lock held across an await). The page test's `page_in` keeps a real `Editor` in an `Rc<RefCell>` the same way and records each save as `("upsert", params)`.
- zgx has no `ui.dynamic`: a text that follows a value is `ui.text { function() … end }`, one that comes and goes `ui.show(fn, node)`. `TextField` and `Segmented` have no `on_change`: follow their state with `ui.effect`.

## The OpenCode Go allowance (B26g)

- `chat.model_accounts` is `{ [harness] = { [picker value] = { account } } }`. The picker value is `{harness}/{id}` (src/chat.rs `catalog_of`), so a Droid Go model is `acp.daemon-droid/custom:…`. Accounts are shaped like `agents.on_device`'s, with `windows = { {label, used} }` where `used` is a fraction.
- The Rust side writes it with `self.host.shared(...)`. A shared value written from Rust needs no grant; only plugin Luau writes go through `grants.rs` `SHARED_WRITE`.
- `@ds/progress` `ProgressBar` wants `value` as a state or a function, never a bare number (that is a runtime error at progress.luau:41).
- Zeron's chip ring ink (`context_usage.usage_ink`): warning from 0.8, danger from 0.95.

## Set defaults for {mode} Mode (B26h, WIP `e9a2a3fe`)

- **Hook M1:**
  - `ds/dropdown.luau` `search_trail = function(close) -> Node?` sits at the search field's end, and `close` shuts the panel.
  - `ds/model_picker.luau` `defaults = function(harness) -> (() -> ())?` draws the gear `#model-picker-defaults` for the tab shown (`viewed()`).
  - `ds/composer.luau` passes `defaults` through; `screens/chat/composer.luau` sets `defaults = ChatModes.defaults(session_id, plan, options)`.
- **The ask:** `chat.mode_defaults_asked = {seq, session, mode}`, written by `chat_modes.luau` `M.defaults` for `acp.daemon-droid` only. `mode` is "spec" while Plan is on, "mission" while `missionMode == "on"`, else "normal". Plugins may read it (grants.rs `SHARED_READ`).
- **The wider `chat.mode_asked`:** `chat_modes.follow(options, plan, model, new_chat, effort)` also applies `a.effort`, so a new chat takes Confirm's model and reasoning.
- **The proxy:**
  - `src/plugins/droid/mode_defaults.rs` has `Mode` (rows as GPUI's `harness/mode_defaults.rs`) and `Panel {open, pick, view, changes, applied}`, built on `session_defaults::page` with the draft written where Droid reports it (`missionModelSettings.*` goes to `missionSettings.*`; a drafted validator is marked `source: "user"`).
  - `mode_defaults_bridge.rs` keeps one `Panel` in a static `Mutex`.
  - Confirm sends one `UpdateDroidDefaults` per changed row, then an open Droid chat's model and reasoning through `Mutate setChatConfig`. It answers `{done, apply = {model, effort}}` for a new chat.
- **The plugin:** `plugins-builtin/droid/mode_defaults.luau` is placed at `hook:chat.composer.head`. It opens on an ask whose `session` matches its own, draws a `@ds/dialog` with a `@ds/select` per row (`#droid-md-<key>`), and writes `chat.mode_asked` for a new chat after Confirm. Words: `md.confirm` "Confirm", `md.cancel` "Back" (Factory's `HMu`).
- **zgx `TestApp::find`** returns an `Option`: use `is_some` / `is_none`.

## Testing on a real Droid

- Journey `default-model` (`journeys/default-model.ts`) starts a rig Droid, rewrites its settings (two custom models, `sessionDefaultSettings.model`), restarts it, then copies `wider/b26_engine.rs` into `crates/engine/tests/` and runs `cargo test -p zeron-engine --test b26_engine -- --ignored` with `VERIFY_DAEMON_PORT`, `FACTORY_HOME_OVERRIDE`, `DROID_EXECUTABLE`; removes the file after. Run from PowerShell with vcvars64 loaded. The engine test pattern (an `EngineCore::assemble` with a `DroidHarness`, `rpc_service().handle`) is `wider/r26_engine.rs`'s.
- The rig's Droid (`droid/dist/droid.exe` of the main checkout, 2026-11-11) refuses every `daemon.update_session_defaults` with "Session defaults could not be saved…" within 100 ms; no log line reaches the rig's `daemon.log` or `.factory`. Cause not found (`SettingsManager.updateLevelSettings`, `packages/runtime/settings/src/SettingsManager.ts:1110`, is where it would throw). Until found, a defaults save can't be checked E2E on a rig.
- Scratch `b26-run.ps1` (vcvars + `$env:B26_CMD`, no `param()`) and `b26_edit.py` (CRLF-safe exact replacements) lived in the builder's scratchpad; recreate if needed.
