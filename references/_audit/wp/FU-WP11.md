You are extending your own work package WP11 (zeron features missing, stubbed or degraded on Windows). Read `_audit/wp/WP11.md` and your report `_audit/reports/WP11-gpt-6-luna.md` first; same rules and format.

Your report did not cover these files, which carry many platform gates (count of `cfg(...)`/`cfg!(...)` gates in brackets). For each, read every gate, decide which user-visible feature it belongs to and its Windows status (missing / stubbed / degraded / ok), and add rows:

- `zeron/crates/ui/src/browser/mod.rs` [41], `zeron/crates/ui/src/browser/view.rs` [15] (Windows uses `browser/windows_webview.rs`: is it full parity with macOS?)
- `zeron/crates/engine/src/harness_updates.rs` [33]
- `zeron/crates/ui/src/shell.rs` [23]
- `zeron/crates/engine/src/terminals.rs` [22], `zeron/crates/engine/src/repos.rs` [22], `zeron/crates/engine/src/workspace_files.rs` [19], `zeron/crates/engine/src/workspace_files/mutations.rs` [12]
- `zeron/crates/engine/src/agent_accounts.rs` [17], `zeron/crates/engine/src/instance_lock.rs` [14], `zeron/crates/engine/src/uploads.rs` [11], `zeron/crates/engine/src/source_control.rs` [12], `zeron/crates/engine/src/project_actions.rs` [8], `zeron/crates/engine/src/lib.rs` [12]
- `zeron/crates/preview/src/discovery.rs` [11], `zeron/crates/voice-media/src/lib.rs` [6], `zeron/crates/ui/src/dictation.rs` [6]
- `zeron/crates/ui/src/app_menus.rs` [7], `zeron/crates/ui/src/motion.rs` [7], `zeron/crates/ui/src/theme.rs` [6], `zeron/crates/ui/src/sound.rs` [5], `zeron/crates/ui/src/markdown/inline_code_links.rs` [6], `zeron/crates/ui/src/settings.rs` [9]
- `zeron/apps/zeron/src/main.rs` [10], `zeron/crates/harness/src/` (executable.rs, acp/mod.rs, process*, install.rs, skills.rs, code_signature.rs)

Report only the new rows and details, in the same format, on stdout.
