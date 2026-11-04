## Review of WP11 — Opus 5.5

Explorer: GPT-6 Luna (WP11 + FU-WP11). The first pass covered 10 features; a
gate count showed it had skipped the most-gated files, so FU-WP11 covered
them. Spot-checked in zeron 911ec56e: notifications (`ui/src/notify.rs:20-21`,
`:338-339`), appshots (`ui/src/appshots.rs:23-25`), browser profile
(`ui/src/browser/mod.rs:83-95` discards the profile off macOS/Linux;
`browser/windows_webview.rs:64-90` InPrivate pages): CONFIRMED.

### Zeron on Windows: not at parity, by user impact

| Feature | Status | What the Windows user loses | Starting point | Size |
| --- | --- | --- | --- | --- |
| Desktop notifications | stubbed | No banner when an agent needs input or finishes | Our archived toast code; diri `windows_notifications.rs` (reply/open) | S–M |
| Browser profile storage | degraded | In-app browser is InPrivate: no persistent logins or site data | WebView2 user-data folder per profile | S–M |
| Appshots (capture front window into the prompt, global shortcut) | missing | The whole feature | `Windows.Graphics.Capture` + `RegisterHotKey`; no donor | M |
| Local preview server discovery | missing | Previews of local dev servers not found | Windows port/process enumeration (`GetExtendedTcpTable`) | S–M |
| Standalone Codex auto-update | missing | Manual Codex updates | — | S |
| About panel | missing | Disabled menu item | Our archived About dialog | S |
| Background daemon commands | stubbed | `zeron daemon install/start/stop` | Windows service or scheduled task | M |
| Completion chime | degraded | Spawns PowerShell per chime (latency, process churn) | Our archived in-process `PlaySoundW` (decision D6) | S |
| Rubber-band overscroll, haptics | degraded/stubbed | Cosmetic | — | skip |

Most of these are upstream PR candidates: they are Windows parity in zeron's
own features, and zeron's author would likely take them.
