---
title: Plugin snapshots (.loaded) and the engine's retention sweep
kind: builder's notes (not a finding)
checked: b67154b3
sources:
  - crates/engine/src/plugins/snapshot.rs
  - crates/engine/src/plugins/mod.rs
  - apps/zgx/src/plugins/mod.rs
---

# Plugin snapshots and the retention sweep

- Who writes and removes `<plugins>/.loaded/<id>/<hash16>/`: only the engine. `snapshot::ensure` makes one (`snapshot.rs` `ensure`), `Retention::sweep` deletes what isn't kept (`snapshot.rs` `Retention`), called at the end of every `scan_blocking` (`plugins/mod.rs` ~1228). zgx only reads them (an item's `snapshot` path); its `.loaded` removal at `apps/zgx/src/plugins/mod.rs` ~754 is the templates folder's, not plugins'.
- What the sweep keeps: each id's current hash; its previous hash for `KEEP_PREVIOUS` (60 s) after it was superseded; since B18d, everything on disk for 60 s after the engine's first sweep (`Retention.started`), so a window that was open across an engine restart finds its built-ins before its `SetBuiltinPlugins` lands. `.tmp-*` dirs keep their own 10-minute rule. While anything is kept, `rescan` schedules one more rescan at 61 s (`plugins/mod.rs` ~1274).
- Built-ins are current only once a window has sent `SetBuiltinPlugins` (`builtin_dir`, `plugins/mod.rs` ~535, ~1189). An engine with no window never has them current: a second, windowless engine on the same data folder still deletes the built-ins, now at its 61 s sweep instead of at start. The zgx bridge doesn't reload a plugin its last load left out when the same list comes again (`apps/zgx/src/plugins/mod.rs` ~1429, `loaded == want`); that is the other half of the upstream report and isn't patched.
- Test trap: `plugins::templates::tests::plugins_templates_bad_and_taken_ids_are_refused` asserts that `%TEMP%\x` doesn't exist (`templates.rs` ~832). On this laptop `%TEMP%\x\serve.js` (2026-11-16, a bundled serve.ts) makes it fail whatever the code does.
