---
title: Droid's model catalog and defaults on zgx (B26 builder's keep-file)
kind: builder's notes (not a finding)
checked: b40a6c85
sources:
  - crates/harness/src/droid/catalog.rs
  - crates/harness/src/droid/mod.rs
  - crates/engine/src/rpc.rs
  - crates/engine/src/model_catalogs.rs
  - crates/harness/src/model_context.rs
  - apps/zgx/src/chat.rs
  - apps/zgx/ui/screens/chat/composer.luau
  - .claude/skills/verify-droid-harness/ (worktree copy, untracked)
---

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. For the planning session to merge into `reference/` (likely `zgx-droid-proxy.md`).

## The catalog path

- `DroidHarness::discover_models` (`crates/harness/src/droid/mod.rs`): `daemon.list_models`, then `daemon.get_default_settings` (its failure only drops the mark), then `catalog::models(result, default_id)` (`catalog.rs`), which marks `default` on `modelId`'s row, else the first `isCustom` row.
- Engine: `EngineRpc::list_models(harness, force)` (`crates/engine/src/rpc.rs`, top of `impl EngineRpc`) is the `ListModels` arm's body; `relist_droid()` forces Droid's after `UpdateDroidDefaults` with `modelId` and after `DroidDaemonCall` `daemon.upsert_custom_model` / `daemon.delete_custom_model`.
- Caching: `model_catalogs::list_with_lease` keys memory and disk by `ModelContext`, which for Droid hashes the **contents** of `.factory/settings.json`, `settings.local.json`, `auth-deployment.json` under `FACTORY_HOME_OVERRIDE` or home (`crates/harness/src/model_context.rs` `droid_files`, `hash_files`). So any settings save already makes the next unforced `ListModels` re-ask Droid.
- Droid's harness id on the wire is `acp.daemon-droid`; `"droid"` is refused (BadParams). `apps/zgx/src/plugins/droid/workstream_settings_bridge.rs` asks `{harness: "droid"}`: suspect.

## zgx's side

- zgx keeps its own catalog copy (`apps/zgx/src/chat.rs` `load_catalog`, `models` map). It is re-read only by the `chat.catalog` action (all agents, forced) or `crate::chat::accounts_changed(device, harness)` (one agent, forced, `""` = this device). A proxy that saves a default model or a custom model calls `crate::chat::accounts_changed("", "acp.daemon-droid")` after.
- The composer picks a new chat's model with `default_of` (`apps/zgx/ui/screens/chat/composer.luau:90-103`): the agent's `default` row, else its first.

## Testing on a real Droid

- Journey `default-model` (`journeys/default-model.ts`) starts a rig Droid, rewrites its settings (two custom models, `sessionDefaultSettings.model`), restarts it, then copies `wider/b26_engine.rs` into `crates/engine/tests/` and runs `cargo test -p zeron-engine --test b26_engine -- --ignored` with `VERIFY_DAEMON_PORT`, `FACTORY_HOME_OVERRIDE`, `DROID_EXECUTABLE`; removes the file after. Run from PowerShell with vcvars64 loaded. The engine test pattern (an `EngineCore::assemble` with a `DroidHarness`, `rpc_service().handle`) is `wider/r26_engine.rs`'s.
- The rig's Droid (`droid/dist/droid.exe` of the main checkout, 2026-11-11) refuses every `daemon.update_session_defaults` with "Session defaults could not be saved…" within 100 ms; no log line reaches the rig's `daemon.log` or `.factory`. Cause not found (`SettingsManager.updateLevelSettings`, `packages/runtime/settings/src/SettingsManager.ts:1110`, is where it would throw). Until found, a defaults save can't be checked E2E on a rig.
- Scratch `b26-run.ps1` (vcvars + `$env:B26_CMD`, no `param()`) and `b26_edit.py` (CRLF-safe exact replacements) lived in the builder's scratchpad; recreate if needed.
