## Review of WP10 — Opus 5.5

Haiku's cluster map is sound as a coverage map. Its "absent" calls used narrow
searches; re-checked in zeron 911ec56e with broader ones:

| Cluster | Haiku | Re-check | Note |
| --- | --- | --- | --- |
| Global show/hide shortcut | absent (searched macOS APIs only) | CORRECTED: zeron has a global shortcut only for Appshots, and Appshots is macOS/Linux only (`ui/src/appshots.rs:23-25` `is_desktop()`; `appshots/macos.rs:116` `RegisterEventHotKey`). No app-summon hotkey on any OS | Spawned WP11 (zeron features gated off on Windows) |
| Tray / notification-area icon | absent | CONFIRMED: no `Shell_NotifyIcon`/tray code | Windows counterpart of diri's menu-bar item |
| Scheduled / recurring agent runs | absent | CONFIRMED: no `recurring`, `schedule_run`, `automation` hits | diri schedules page + wake/catch-up |
| App localization | absent | CONFIRMED: no `fluent`/`rust_i18n`/locale catalog; READMEs only | |
| Telemetry / crash reports | absent | CONFIRMED: no `sentry`/`minidump`/`telemetry` module | Absence may be a feature (privacy) |
| Read finished turns aloud | absent | CONFIRMED: no TTS/read-aloud; zeron has dictation and voice sessions | |
| Drag a session to delegate | unverified | CONFIRMED absent: no drag-delegate code | |
| Notes with backlinks / to-dos that start agents | absent | CONFIRMED: no backlink/wikilink code | |
| Terminal "Insert Path" picker | absent | CONFIRMED | WP3 area |
| OSC 133 command marks | absent | CONFIRMED (also in R-WP3 M2) | |
| Computer use | absent | consistent with `harness/src/codex/mod.rs:1103` | Previously parked by the user; waku has a Windows/Linux Cua host |
| Secure keyboard entry | absent | macOS-only concept | skip on Windows |
