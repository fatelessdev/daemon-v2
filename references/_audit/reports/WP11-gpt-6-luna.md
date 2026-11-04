## WP11 zeron on Windows — GPT-6

### Features not at parity on Windows

| Feature | Status | Zeron evidence (`path:line`) | What the user loses on Windows | Donor Windows implementation (`path:line`) or none |
| --- | --- | --- | --- | --- |
| Appshots | missing | `zeron/crates/ui/src/appshots.rs:18-28,214-245`; `zeron/crates/ui/src/settings.rs:1091-1096,1376-1378`; `zeron/crates/ui/src/lib.rs:481-507` | Can’t capture the frontmost app into a prompt or set up the capture shortcut. | none |
| Desktop notifications | stubbed | `zeron/crates/ui/src/notify.rs:34-52,319-339` | No OS banner when an agent needs input or finishes; clicking a banner can’t open its session. | `diri/diri/crates/diri-app/src/windows_notifications.rs:20-24,37-43,72-86,88-132`; `waku/src/platform.rs:193-200` |
| Background daemon commands | stubbed | `zeron/apps/zeron/src/daemon.rs:38-70,116-145,151-169` | `zeron daemon install`, `start`, `stop`, `restart` and `status` don’t manage a Windows background service. | none |
| Rubber-band overscroll | degraded | `zeron/crates/ui/src/overscroll.rs:25-28,51-55` | Scrollable areas don’t stretch and bounce at their ends. | `diri/diri/crates/diri-ui/src/scroller.rs:227-240,1183-1215` |
| Trackpad haptic feedback | stubbed | `zeron/crates/ui/src/haptics.rs:1-20` | Picker selection steps have no tactile feedback. | none |

### Details

Appshots are hidden on Windows: their settings are skipped, the shortcut is unavailable, and the compiled backend reports capture unavailable. macOS uses ScreenCaptureKit with a CoreGraphics fallback and can add accessibility context; Linux uses desktop portals or X11 capture, with AT-SPI enrichment on X11 (`zeron/crates/ui/src/appshots/macos.rs:402-445`; `zeron/crates/ui/src/appshots/linux/mod.rs:1-2,88-103`). A Windows implementation would need a window capture backend such as Windows Graphics Capture, a global shortcut mechanism, and an accessibility path such as UI Automation.

Windows gets no desktop banners: the notification function is a no-op outside macOS and Linux, and click routing is macOS-only. macOS posts through UserNotifications and Linux invokes `notify-send` (`zeron/crates/ui/src/notify.rs:45-52,55-56,319-339`). Diri’s Windows notifier uses a registered AppUserModelID and Windows toast APIs, with activation and reply handling (`diri/diri/crates/diri-app/src/windows_notifications.rs:20-24,88-132`); Waku also routes task alerts through GPUI system notifications (`waku/src/platform.rs:193-200`).

The daemon CLI is present, but its operations only implement launchd and systemd; Windows takes the error path. macOS installs a launch agent and Linux installs a systemd user unit (`zeron/apps/zeron/src/daemon.rs:38-70,116-169`). Windows would need an OS startup and lifecycle integration, for example Task Scheduler or a Windows service API. Waku’s Windows child-process supervisor does not provide this install-at-login service lifecycle.

Zeron’s rubber-band scroll wrapper is enabled only for macOS (apart from tests); its own comment says other platforms do not deliver reliable touch phases (`zeron/crates/ui/src/overscroll.rs:25-28,51-55`). Diri’s shared scroller consumes precise pixel deltas and touch phases in its wheel handler (`diri/diri/crates/diri-ui/src/scroller.rs:227-240,1183-1215`). A Windows implementation would need usable gesture phase and precise-delta input from GPUI, or a Windows-specific adaptation for trackpad scrolling.

Zeron calls native haptic feedback only on macOS; its Windows path does nothing (`zeron/crates/ui/src/haptics.rs:3-20`). Diri likewise leaves haptic playback empty on non-macOS platforms (`diri/diri/crates/diri-app/src/haptics.rs:151-161`). Windows support would require a haptic API and hardware capability detection for devices that expose an actuator.

### Checked and ok on Windows

| Feature | Zeron Windows evidence (`path:line`) |
| --- | --- |
| Interactive terminal sessions | `zeron/crates/engine/src/terminals.rs:23-26,137-151` |
| Dictation microphone capture | `zeron/crates/voice/src/lib.rs:170-180,214-229` |
| Agent account credential paths | `zeron/crates/engine/src/agent_accounts/stores.rs:93-104,115-125` |
| Workspace name search path normalization | `zeron/crates/engine/src/workspace_search.rs:56-64` |
| Windows update flow | `zeron/crates/update/src/lib.rs:343-356`; `zeron/crates/update/src/windows.rs:33-49,52-75` |