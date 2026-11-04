## Review of WP8 — Opus 5.5

Explorer: Haiku 5.5. Spot-checked in zeron 911ec56e: F1 and F2 CONFIRMED.

- F1: `update/src/windows.rs:52-72` requires only a SHA-256 from the release
  manifest; no signature, Authenticode or `WinVerifyTrust` anywhere in
  `crates/update`.
- F2: `ui/src/notify.rs:20-21` "Windows: no-op for now — toasts require a
  registered AppUserModelID"; `:338-339` the non-macOS/Linux `post_impl` is
  empty. **Zeron shows no desktop notifications on Windows at all.** The
  archived Daemon branch has a working Windows toast path
  (`archive/workspace-harness:crates/ui/src/native_platform.rs`,
  `install_native_notifications`): carry-over candidate of our own.

| # | Title | Decision | Size | Note |
| --- | --- | --- | --- | --- |
| F2 | Windows toasts (inline reply, activation) | adopt; start from our archived toast code, add diri's reply/open activation | S–M | Highest Windows-user impact in this area; upstream PR candidate |
| F1 | Updater trusts only a same-host checksum | adapt: Authenticode check of the downloaded installer against the running binary's signer (diri), zeron already has Authenticode code for agent CLIs (`harness/src/code_signature.rs`) | S | Upstream PR candidate (security) |
| F3 | Token/cost usage history across sessions | adapt diri's incremental, bounded scanner (byte offset + tail hash, hour buckets) | M | waku's version is unbounded |
| F5 | Notification inbox with history and read state | adapt, after F2 | M | |
| F6 | Skills library (browse, enable/disable) | adapt | M | Zeron discovers skills for completion only |
| F7 | Scheduled agent runs | adapt, later | M | |
| F9 | Local flight recorder / stall watchdog | adapt, local-only (no upload) | M | Debugging aid |
| F8 | MCP spawn/release children with limits | later (supervision is the user's parked area) | M | |
| F4 | Notes with backlinks and agent to-dos | skip for now | L | |
| F10–F16 | Phone frontend, i18n, read-aloud, heatmaps, analytics, computer use, herdr import | skip | — | Low value for this user; computer use was parked by the user |
