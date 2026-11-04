## WP11 zeron on Windows — GPT-6

### Features not at parity on Windows

| Feature | Status | Zeron evidence (`path:line`) | What the user loses on Windows | Donor Windows implementation (`path:line`) or none |
| --- | --- | --- | --- | --- |
| Browser profile storage | degraded | `zeron/crates/ui/src/browser/mod.rs:83-95`; `zeron/crates/ui/src/browser/windows_webview.rs:60-94` | Browser data is session-only: Windows creates an InPrivate WebView2 environment, and the profile passed to `for_profile` is ignored. | none |
| Local preview discovery | missing | `zeron/crates/preview/src/discovery.rs:448-454` | Zeron does not discover local preview servers or verify their process identity on Windows. | none |
| Automatic updates for standalone Codex installs | missing | `zeron/crates/engine/src/harness_updates.rs:1825-1861,1901-1935` | A standalone Codex installation is not recognized or automatically activated after update; the updater reports automatic updates as unsupported on this platform. | none |
| About panel | missing | `zeron/crates/ui/src/app_menus.rs:45-46,166-171,277` | The About menu item is disabled and there is no Windows About panel. | none |

### Details

Windows’ browser uses a real WebView2 composition host with navigation, history, keyboard shortcuts, pointer input, favicon events and visibility handling. But `BrowserContext::for_profile` only builds profile data on macOS and Linux; Windows discards the requested profile, and its WebView2 environment uses an InPrivate profile. The browser therefore has substantial platform parity, but not profile persistence. (`zeron/crates/ui/src/browser/mod.rs:83-95,365-393`; `zeron/crates/ui/src/browser/windows_webview.rs:1-6,60-94,324-355`)

The preview scanner has macOS and Linux implementations for finding listeners and checking that a process still matches. On other platforms, including Windows, `listeners()` returns an empty list and `same_process()` returns `false`. A Windows version would need to enumerate listening TCP sockets and verify process identity using Windows process and network APIs. (`zeron/crates/preview/src/discovery.rs:342-356,448-454`)

The Codex standalone updater recognizes the canonical install layout and atomically switches the active release only on Unix. Its non-Unix path does not recognize standalone installs, and its non-Unix activation function returns an unsupported error. Windows therefore loses automatic updates for this Codex install type. (`zeron/crates/engine/src/harness_updates.rs:1825-1861,1901-1935`)

The About action and native About panel are macOS-only; the menu test confirms the first item is disabled off macOS. Windows has a working menu and update action, but no About panel. (`zeron/crates/ui/src/app_menus.rs:42-50,163-171,277,386-424`)

### Checked and ok on Windows

| Feature | Zeron Windows evidence (`path:line`) |
| --- | --- |
| Browser rendering and interaction via WebView2 | `zeron/crates/ui/src/browser/mod.rs:10-13,365-393`; `zeron/crates/ui/src/browser/windows_webview.rs:324-423`; `zeron/crates/ui/src/browser/view.rs:410-540,757-766` |
| Windows titlebar caption controls and browser overlay occlusion | `zeron/crates/ui/src/shell.rs:7406-7453,13482-13500,14189-14219` |
| Harness update checks and supported update paths | `zeron/crates/engine/src/harness_updates.rs:147-167,1858-1861,1929-1935` |
| Interactive terminals | `zeron/crates/engine/src/terminals.rs:23-26,246-269,325-346` |
| Repository and worktree path handling | `zeron/crates/engine/src/repos.rs:134-136,1401-1448,1921-1949,2522-2536` |
| Workspace file access and mutations | `zeron/crates/engine/src/workspace_files.rs:2183-2215,2619-2627`; `zeron/crates/engine/src/workspace_files/mutations.rs:229-234,479-503` |
| Agent account storage and instance locking | `zeron/crates/engine/src/agent_accounts.rs:283-296,1752-1791`; `zeron/crates/engine/src/instance_lock.rs:93-118,156-202` |
| Upload path validation and generated-image access | `zeron/crates/engine/src/uploads.rs:444-448,738-751,846-860` |
| Source control and project actions | `zeron/crates/engine/src/source_control.rs:2050,2183-2187,3777-3797`; `zeron/crates/engine/src/project_actions.rs:562-588,890` |
| Engine Windows platform paths | `zeron/crates/engine/src/lib.rs:1192-1209,1422-1451` |
| Voice media and dictation capture paths | `zeron/crates/voice-media/src/lib.rs:72-76,285-289,381-385`; `zeron/crates/ui/src/dictation.rs:45-65,128-139` |
| App menus, motion settings, and theme fonts | `zeron/crates/ui/src/app_menus.rs:137-166`; `zeron/crates/ui/src/motion.rs:1316-1349`; `zeron/crates/ui/src/theme.rs:795-813,1128-1136,1654-1670` |
| Completion and request sounds | `zeron/crates/ui/src/sound.rs:241-264,267-277` |
| Inline code link platform gates are Unix-only tests; Windows uses shared implementation | `zeron/crates/ui/src/markdown/inline_code_links.rs:441-442,498-499,548-549,569-570,603-604` |
| Windows app startup and ACP platform selection | `zeron/apps/zeron/src/main.rs:26-27,151-154,309`; `zeron/crates/harness/src/acp/mod.rs:447-457,490-500,779-824` |
| Harness executable, installer, skills, process management, and code-signature paths | `zeron/crates/harness/src/executable.rs:241-252,552-563`; `zeron/crates/harness/src/install.rs:22-24,264-270`; `zeron/crates/harness/src/skills.rs:319-325`; `zeron/crates/harness/src/process.rs:7-25`; `zeron/crates/harness/src/code_signature.rs:13-21,86-133,313-329` |