Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`. Section numbers (4.4, 5.6, 6a, R8, Q11) are kept from when this was one file, and `HANDOFF.md` says which file holds each.

## 1. What changed upstream

Checked on `upstream/main` at v0.3.4, 881 commits and 779 files (+124,588 / −6,552) past our merge base `3a6c7aa3`.

- **v0.3.0 is "the zgx app's first stable release"** (`8f75cc28`). Stable releases now ship the zgx app (`6bf63430`); the beta channel carries every zgx release.
- **zgx has shipped for Windows.** 0.3.4: "Windows terminal tabs work" (`82502ace`), plus a Windows template watcher, Windows installer and updater fixes, `apps/zgx/src/windows_install.rs`, `plugins/file_events_windows.rs`. This lifts the `zgx-wait-for-windows` memory entry (2026-11-10), whose condition was "until Zeron officially ships it for Windows".
- **The GPUI app is frozen, not deleted.** `crates/ui` and `apps/zeron` still exist upstream. Of the files Daemon modified, upstream barely touched the GPUI ones since the merge base (`shell.rs`: 0 lines, `pickers.rs`: 41, `composer.rs`: 63, `transcript.rs`: 164, `state.rs`: 516). The churn is in the engine and docs crates (see 3.3).
- **The engine, harness, proto and doc crates are shared by both apps** and keep moving: `crates/engine` and `crates/harness` are 12% of upstream's changed files.

