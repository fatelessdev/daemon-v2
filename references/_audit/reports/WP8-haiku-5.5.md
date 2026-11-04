## WP8 settings, usage, notifications, updater, browser, MCP, voice and notes — Claude Haiku 5.5

### Findings

#### F1. Windows updater verifies a signature; zeron verifies only a checksum from the same host
- **Donor:** both (waku Ed25519, diri Authenticode) · **Kind:** architecture · **Verdict:** zeron-weaker
- **Donor does:** waku picks a per-architecture appcast, checks that the installer length matches the feed, and verifies an Ed25519 signature with a key compiled in from `Info.plist` before running `/SILENT /DIR=` (`waku/src/updater.rs:996-1003`, `1251-1282`, `1175`). Diri parses the feed, checks the installer version against the feed, and before running the installer re-checks its Authenticode signer against the running binary's signer, using a 30 s PowerShell verify (`diri/diri/crates/diri-updater/src/windows.rs:57-70`, `102-113`, `160-176`). Diri's feed also pins the download host and checks size and sha256 (`diri/.../diri-updater/src/lib.rs:12-14`). Both trust the update because of a key or certificate the attacker cannot easily replace, not because of where it is hosted.
- **Zeron does:** downloads stream through SHA-256 and compare against `manifest.json` from the same release host (`zeron/crates/update/src/lib.rs:85-92`, `594-639`). The Windows stage requires a checksum (`zeron/crates/update/src/windows.rs:52-75`, test `:457-466`). No signature or Authenticode check exists in the update path; the only Authenticode code, `zeron/crates/harness/src/code_signature.rs:1-6`, checks agent CLIs. On the non-Windows path a missing checksum only logs a warning and skips verification (`zeron/crates/update/src/lib.rs:602-607`). If the release bucket is compromised, binary and checksum can be swapped together.
- **Value for an agent desktop app:** high — a self-updating binary is a supply-chain target.
- **Windows:** waku yes (`waku/src/updater.rs:1008` curl from System32, test vector `:1395-1420`); the signing script named at `:1392-1393` was not opened (unverified). Diri yes (PowerShell `Get-AuthenticodeSignature` at `windows.rs:30`; unsigned local builds only with `DIRI_UPDATER_ALLOW_UNSIGNED`, `lib.rs:72-75`).
- **New since the old audit:** yes — the old map called waku's non-macOS updater a stub (`_audit/context/waku-audit.md:99`), and diri's updater was described as macOS-only (`diri-audit.md:241`).

#### F2. Native Windows toasts with inline reply and activation
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** `NativeNotifier` posts WinRT `ToastNotification`s through an AUMID (`com.dirijor.diri`) that the installer's Start-menu shortcut registers (`diri/diri/crates/diri-app/src/windows_notifications.rs:20`, `40`; `diri/diri/assets/windows/installer.iss:40`). Toast XML carries an inline reply box; activation sends `Reply` or `Open` events to the app thread, and user dismissal sends `Read` (`windows_notifications.rs:88-149`). Failed toasts report an HRESULT to the in-app health line (`:83`, `:151-154`). At most 200 toasts stay live (`:156-160`). It is wired on Windows (`diri-app/src/application_notifications.rs:114-117`). Windows gets reply and open only; approve and deny exist only on macOS (`diri-app/src/notifications.rs:19-21`, `:316-352`).
- **Zeron does:** banners on macOS (`zeron/crates/ui/src/notify.rs:56-100`) and Linux (`notify-send`, `:319-336`). Windows is a no-op: the file says so at `:18-21` and the fallback at `:338-339` does nothing.
- **Value for an agent desktop app:** high — "needs input" and "done" banners are what a Windows user would notice.
- **Windows:** yes, but only for a per-user install that has the Start-menu shortcut; unverified on a live machine.
- **New since the old audit:** yes.

#### F3. Transcript usage history (tokens and cost) with incremental, bounded accounting
- **Donor:** both (diri stronger on mechanism; waku on scope) · **Kind:** feature + architecture · **Verdict:** zeron-lacks
- **Donor does:** diri reads Claude and Codex transcripts without a daemon. It parses each file from a stored byte offset and checks a tail hash, so appends cost little and rewrites are caught (`diri/diri/crates/diri-usage/src/transcripts/store.rs:554-600`, `585-589`). It keeps hour buckets, not records, with 181-day retention (`store.rs:19`, `:490-521`). The cache is versioned and streamed to disk at most every 60 s (`store.rs:246-248`; `transcripts/cache.rs:16`, `:106-130`). A native watcher invalidates changed paths (`diri/diri/crates/diri-app/src/usage/watcher.rs:1-30`; `store.rs:162-172`). Remote SSH scans have byte budgets (`store.rs:940`). Waku's `scan` memoises every parsed record of each file in an unbounded `HashMap` (`waku/crates/waku-core/src/usage_history.rs:552-559`, `875-911`). Any size or mtime change reparses the whole file (`:623-673`). The scan runs under one daemon mutex (`waku/crates/waku-core/src/daemon.rs:56`, `310-322`). Prices come from a LiteLLM table fetched over the network and cached for 24 h (`usage_history.rs:33-37`, `508-531`). The page rescans after 120 s on open (`waku/src/app/usage_page.rs:29-30`, `72-137`).
- **Zeron does:** absent — searched `LiteLLM|litellm|cost_usd|\.claude/projects|\.codex/sessions|model_prices` across `zeron/crates`; hits are fixtures only. Zeron shows live plan windows per account (`zeron/crates/ui/src/account_usage.rs:1-8`, `27-29`) and the context ring (`context_usage.rs:1-8`).
- **Value for an agent desktop app:** high — cost and token visibility across all sessions, including ones run outside the app.
- **Windows:** diri yes (Win32 local-midnight path at `store.rs:828`; `notify` watcher). The non-unix file-identity fallback at `store.rs:601-611` is weaker. Waku yes (`usage_history.rs:561-573`, std fs).
- **New since the old audit:** no — the old map listed it as P1 (`_audit/context/waku-audit.md:209`).

#### F4. Notes: block editor, backlinks, versioned history, to-dos and agent handoff
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** a note is a Session of kind `note` that sits in the sidebar and can parent agent sessions (`diri/diri/crates/diri-app/src/notes/mod.rs:1-8`). Saves are debounced at 350 ms and the file watcher reloads outside writes (`notes/mod.rs:42-43`). Version history is a Markdown file per version with time-bucketed retention and count and size caps (`diri/diri/crates/diri-notes/src/history.rs:1-20`). A wiki-link index tracks renames and deletes (`diri-notes/src/backlinks.rs:577`, test `:827`). Agents may only add to a note, such as ticking a to-do or appending an update (`diri-notes/src/handoff.rs:1-6`).
- **Zeron does:** absent — searched `NotePane|note_store|backlink|wikilink|SessionKind::Note` across `zeron/crates`; no matches.
- **Value for an agent desktop app:** medium — a working surface that agents and humans share.
- **Windows:** yes — pure Rust; `#[cfg(unix)]` only guards permissions (`diri-notes/src/store.rs:183`, `353`).
- **New since the old audit:** yes.

#### F5. Notification inbox with persisted history, receipts and read state
- **Donor:** diri · **Kind:** feature + architecture · **Verdict:** zeron-lacks
- **Donor does:** `NotificationFeed` keeps a SQLite history with receipts and interruption ids, so a notification is not re-delivered after a restart (`diri/diri/crates/diri-app/src/notification_feed.rs:1-2`, `49-55`, `71-80`). Entries are capped at 200 and 1 MiB, and an oversized or over-count history refuses to load (`:20-21`, `:85-100`). The file is created 0600 before SQLite writes sensitive text (`:120-128`). A panel renders the inbox (`notification_panel.rs`, not read).
- **Zeron does:** absent — searched `inbox|NotificationPanel|NotificationFeed|notification history` across `zeron/crates/ui/src`; no matches. Zeron's notifications are OS banners only, with a click callback (`zeron/crates/ui/src/notify.rs:38-48`).
- **Value for an agent desktop app:** medium — answers "what did my agents need from me while I was away?"
- **Windows:** yes — no platform code in the feed.
- **New since the old audit:** yes.

#### F6. Skills library: browse, preview, enable/disable without deleting, trash
- **Donor:** waku · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** `scan_skills` walks user and project roots, follows symlinks, and groups copies of one skill by name (`waku/crates/waku-core/src/skills.rs:158-236`, `238-299`). Caps are 500 skills and 256 KiB per `SKILL.md` (`:37-38`). Disabling renames `SKILL.md` to `SKILL.md.disabled`, which hides the skill from every tool that discovers by that filename (`:20-23`, `375-395`). `trash_skills` removes skills (`:396`). The settings split page is wired at `waku/src/app/settings.rs:52-53`, `300-303`. `skills_page.rs` itself was not read.
- **Zeron does:** absent from settings. `zeron/crates/harness/src/skills.rs:1-7` discovers skills for the slash/`$` completion menu only, capped at `MAX_DISCOVERY_ENTRIES` (`:10`). Settings controls are completion toggles (`zeron/crates/ui/src/settings.rs:957-1000`). Searching `skill` in `zeron/crates/ui/src` finds no library or management UI.
- **Value for an agent desktop app:** medium — instruction packages are the main customisation surface.
- **Windows:** yes — filesystem only.
- **New since the old audit:** no (`_audit/context/waku-audit.md:208`).

#### F7. Scheduled agent runs, from a Settings page and from MCP
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** the Engine owns schedules; the Settings > Schedules page creates once, daily, weekday and hourly schedules and toggles, runs or deletes them (`diri/diri/crates/diri-app/src/schedules_page.rs:1-5`). Agents create richer cron schedules through MCP (`dirijor-mcp/src/tools.rs:116` `schedule_agent`, `:146` cancel by `schedule_id`; `dirijor-mcp/src/bridge/schedules.rs`, not read).
- **Zeron does:** absent — searched `struct \w*Schedule|enum \w*Schedule|schedule_agent|ScheduleRecord|\bcron\b` across `zeron/crates`; the only match is the update-check `Schedule` at `zeron/crates/update/src/lib.rs:1315`.
- **Value for an agent desktop app:** medium — unattended runs are a natural extension.
- **Windows:** unknown — the engine-side scheduler was not read.
- **New since the old audit:** yes.

#### F8. MCP orchestration: spawn, release, message children, with depth and fan-out limits
- **Donor:** diri · **Kind:** architecture · **Verdict:** zeron-lacks
- **Donor does:** `dirijor-mcp` exposes `spawn_agent` and `spawn_agents` (`dirijor-mcp/src/tools.rs:93`, `149`) and `release_agent` (`:297`). Write scope is hierarchical: a root may message any child, a delegated agent only its parent or direct children. Every write re-reads the engine snapshot and fails closed if the process is unhosted (`bridge/policy.rs:1-7`). Spawn depth defaults to 3 and live children to 16, both overridable by env (`bridge/policy.rs:17-18`, `:310-331`).
- **Zeron does:** the MCP surface is chat-level: `whoami`, `list_*`, `create_chat` (with a parent filter), `send_message`, `wait_for_turn`, `read_chat`, `interrupt_chat`, `respond_to_input`, `archive_chat` (`zeron/crates/mcp/src/tools.rs:70-194`, parent filter `:110`). Searching `depth|authoriz|policy|max_live|live_children|spawn` in `zeron/crates/mcp/src` finds only comments (`lib.rs:34`).
- **Value for an agent desktop app:** medium — valuable only if the fork wants agents to delegate work.
- **Windows:** unknown — the stdio server is platform-neutral, but nothing was run.
- **New since the old audit:** no (`diri-audit.md:233` says "remove with orchestration").

#### F9. Flight recorder: local spool, health sampler, main-thread stall watchdog, batched upload
- **Donor:** diri · **Kind:** mechanism · **Verdict:** zeron-lacks
- **Donor does:** every process writes typed, privacy-bounded events to a local spool (`diri/diri/crates/diri-telemetry/src/lib.rs:1-6`). The app samples health every 60 s (`diri/diri/crates/diri-app/src/telemetry.rs:86`) and runs a stall watchdog (`:93-101`). When a ping goes unanswered the main thread's stack is sampled once (`:42` doc, `stall_stack.rs:1-12`). The Engine uploads spool batches to a telemetry Worker, which is a privacy trade-off.
- **Zeron does:** absent — searched `analytics|telemetry|flight.?recorder|stall watchdog|report a problem` in the UI crates. Zeron has `acp_stall` only as a test (`zeron/crates/harness/tests/acp_stall.rs`).
- **Value for an agent desktop app:** medium — makes "it froze" reports investigable; the upload needs a deliberate decision.
- **Windows:** partial — the stack sampler is macOS arm64 only (`stall_stack.rs:29-46`, `277`; Mach ports at `telemetry.rs:228-251`). The spool and gauges have no platform code in the paths read.
- **New since the old audit:** yes.

#### F10. Phone and tailnet browser frontend for a daemon
- **Donor:** diri · **Kind:** feature · **Verdict:** different
- **Donor does:** `diri-web` owns no state. It connects to a daemon and re-publishes its control surface over HTTP, bound to loopback or Tailscale only (`diri/diri/crates/diri-web/src/lib.rs:1-16`, `79-85`). Requests need a token file (`lib.rs:82`; `auth.rs`). Pages refuse framing (`http.rs:297`). Duplicate `Authorization` headers are rejected (`http.rs:491-495`).
- **Zeron does:** native iOS and Android apps over UniFFI (`zeron/crates/mobile/src/lib.rs:1-7`), plus a sync layer (not read). Zeron's remote path is a different design.
- **Value for an agent desktop app:** low to medium — depends on how often the user works away from the desk.
- **Windows:** unknown — `testing.rs:10` uses `diri_platform::ipc` `UnixStream`, and the Windows transport was not checked.
- **New since the old audit:** yes.

#### F11. Localisation: message catalogues with parity tests
- **Donor:** both · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** waku uses `rust_i18n` with English fallback and `zh-CN` and `ja` YAML catalogues (`waku/src/lib.rs:3`, `9-11`; `waku/locales/`). Diri uses per-area JSON for `en`, `es` and `zh-Hans`, compiled in at build time, with tests that enforce identical ids, unique and sorted keys, and matching placeholders (`diri/diri/crates/diri-i18n/README.md:15-20`; `diri-i18n/src/lib.rs:1-13`).
- **Zeron does:** absent — searched `zh-Hans|zh-CN|ja-JP|set_language` across `zeron/crates`; no UI catalogue.
- **Value for an agent desktop app:** low — only if the user needs a non-English UI.
- **Windows:** yes.
- **New since the old audit:** waku no (`waku-audit.md:91`); diri yes.

#### F12. Spoken replies: read the final answer aloud, with an on-device digest
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** when a turn finishes, the app reads the reply aloud through a queue that stops when the turn is no longer the latest (`diri/diri/crates/diri-app/src/voice.rs:1-13`). A bundled Swift helper digests the reply with Apple's on-device model and speaks it with `AVSpeechSynthesizer` (`diri/diri/native/diri-voice/main.swift:1-40`, `150-151`). The helper also has `listen` and `transcribe` subcommands.
- **Zeron does:** absent — no read-aloud was found. Zeron has realtime voice sessions (`zeron/crates/ui/src/voice.rs:1-4`) and local dictation (`zeron/crates/ui/src/dictation.rs:1-2`, `zeron/crates/voice/src/lib.rs:1`). The one `speakable` hit is in `zeron/crates/harness/src/cursor/mod.rs:9`, a comment.
- **Value for an agent desktop app:** low on Windows.
- **Windows:** no — the helper is macOS-only and the module says "stays on this Mac".
- **New since the old audit:** yes.

#### F13. Activity heatmaps and usage share card
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** Settings > Usage activity has a calendar heatmap and a weekday × hour heatmap, with bins cached per snapshot (`diri/diri/crates/diri-app/src/usage_activity.rs:1-8`). A share card produces a caption, a tweet intent and a PNG (`usage_share.rs:1`).
- **Zeron does:** absent — searched `heatmap|share.?card` across `zeron/crates`; no matches.
- **Value for an agent desktop app:** low — presentation over F3's data.
- **Windows:** unknown — the PNG path was not read.
- **New since the old audit:** yes.

#### F14. Opt-in product analytics (Umami) with a bounded queue
- **Donor:** waku · **Kind:** mechanism · **Verdict:** zeron-lacks
- **Donor does:** events go through a bounded `try_send` queue to one worker thread that owns the HTTP session, so the UI never waits on the network (`waku/src/analytics.rs:1-8`, `44-80`). The events carry no prompts, paths or account identity. Release builds only, with an opt-out (`:242-249`).
- **Zeron does:** absent — no product analytics found in `zeron/crates`.
- **Value for an agent desktop app:** low — a product decision with privacy cost.
- **Windows:** yes.
- **New since the old audit:** no (`waku-audit.md:36`).

#### F15. Computer use (desktop control)
- **Donor:** waku · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** a headless core with macOS-only helper plumbing (`waku/crates/waku-core/src/computer_use.rs:1-20`, `123-161`; the non-macOS permission probe is a stub at `:161`). The UI has a Computer Use settings page (`waku/src/app/settings.rs:60-64`).
- **Zeron does:** absent — `zeron/crates/harness/src/codex/mod.rs:1103` forces Codex's `computer_use` feature off.
- **Value for an agent desktop app:** low for this user.
- **Windows:** no.
- **New since the old audit:** no.

#### F16. Import a herdr workspace as Diri sessions
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** reads herdr's `session.json` (versions 3 and tabless) and turns each pane into a session in the same folder, resuming the agent conversation by its id (`diri/diri/crates/diri-app/src/herdr_import.rs:1-13`). Herdr's files are only read.
- **Zeron does:** absent — `herdr` finds no matches in `zeron/crates`. `zeron/crates/engine/src/local_import.rs:1-12` is a different import (local to synced profile).
- **Value for an agent desktop app:** low — only useful for herdr users.
- **Windows:** unknown — the herdr layout on Windows was not checked.
- **New since the old audit:** yes.

### Checked, zeron equal or better

| Donor behavior | Zeron counterpart (`path:line`) | Note |
| --- | --- | --- |
| waku Windows browser: navigation is only reported, never cancelled (`waku/src/browser.rs:961-973`); macOS allows all navigations (`:1356`) | `zeron/crates/ui/src/browser/windows_webview.rs:598-617` (fail-closed allowlist), `:621` (subframes too) | Zeron better: waku allows `file:` and other schemes |
| waku sets no `PermissionRequested` handler (none in `waku/src`), so WebView2 defaults apply | `windows_webview.rs:651-659` denies camera, mic, location and notifications | Zeron better |
| waku has no `ProcessFailed` handler (none in `waku/src`) | `windows_webview.rs:740-765` distinguishes browser, renderer and helper failures | Zeron better |
| waku download handling is macOS-only (`browser.rs:1373-1384` inside the macOS block at `:1310`) | `windows_webview.rs:768-790` cancels page downloads and explains | Zeron stricter; waku's Windows build has no policy |
| waku omnibox: Safari-style, no scheme allowlist or credential check (`browser.rs:59-116`) | `zeron/crates/ui/src/browser/model.rs:69-116` rejects embedded credentials and allows only http and https | Zeron safer; both resolve host-like text |
| Plan usage: waku shows one login for four providers (`waku/src/app/usage_meter.rs:16-31`) | `zeron/crates/engine/src/agent_accounts.rs:1-20`, `agent_accounts/usage.rs:1-22` (multiple accounts, switch, add, quota probes) | Zeron better |
| Updater schedule: waku checks once per launch (`waku/src/updater.rs:1063-1067`); diri downloads in background and installs on quit (`diri-app/src/updates.rs:8-10`) | `zeron/crates/update/src/lib.rs:53-79` (hourly, wall-clock deadlines, backoff), `:1192-1239` (auto-apply only when quiescent, re-checked before the swap) | Zeron better on lifecycle; authenticity is F1 |
| Apply and rollback: waku and diri hand off to an installer (`waku/src/updater.rs:1159-1195`; `diri-updater/src/windows.rs:170-195`) | `zeron/crates/update/src/windows.rs:138-150`, `188-210` (verified copy, backup restored on failure) | Equal, different mechanism |
| Plan refresh cadence: waku 5 min with stale and retry paths (`usage_meter.rs:28-31`, `50-65`) | `zeron/crates/ui/src/account_usage.rs:27-29` (5 min poll, 30 s forced floor) | Equal |
| Context ring | `zeron/crates/ui/src/context_usage.rs:1-8` (read from replicated snapshot) | Equal |
| Toasts: diri's `ToastSlot` is pure state with tests (`diri-app/src/toast.rs:1-6`) | `zeron/crates/ui/src/toast.rs:1-26` (sonner-style stack, 4 s, hover pause, swipe) | Equal; zeron richer visuals |

### Coverage

| Starting module | Read | Note |
| --- | --- | --- |
| waku/src/app/settings.rs | partial | Page list and dispatch (`:1-70`, `:300-371`); the rest not read |
| waku/src/app/usage_page.rs | partial | Scan orchestration (`:1-140`); renderers by grep only |
| waku/src/app/usage_meter.rs | partial | Plan refresh (`:1-110`); panel not read |
| waku/src/app/skills_page.rs | not | Behaviour taken from `waku-core/src/skills.rs` |
| waku/src/updater.rs | partial | Windows module `:981-1445` full; macOS and feed by grep |
| waku/src/updater/ (linux.rs) | not | Symbol grep only; not the user's platform |
| waku/src/browser.rs | partial | Omnibox, Windows host, navigation, download, occlusion sections |
| waku/src/computer_use.rs | list only | Shim over `waku-core/src/computer_use.rs` (symbol list, per brief) |
| waku/src/analytics.rs | partial | `:1-80`, `:242-249` |
| waku/locales | partial | Loader in `waku/src/lib.rs`; YAML files not read |
| diri usage/ (fleet, watcher, cursor, limits, mod, remote) | partial | Module headers and watcher; fleet.rs not read |
| diri-app usage_page.rs | not | — |
| diri-app usage_share.rs | partial | Header only |
| diri-app usage_activity.rs | partial | Header only |
| diri-app notifications.rs | partial | Header and symbol list; approve and deny read |
| diri-app notification_panel.rs | not | — |
| diri-app notification_feed.rs | partial | `:1-130` |
| diri-app toast.rs | partial | Header |
| diri-app updates.rs | partial | Header |
| diri-app schedules_page.rs | partial | Header |
| diri-app voice.rs | partial | Header and symbols |
| diri-app notes/ | partial | `mod.rs` header; symbol list |
| diri-app telemetry.rs | partial | Header, watchdog and cfg gates |
| diri-app herdr_import.rs | partial | Header |
| diri-usage | partial | `lib.rs`, `transcripts/mod.rs`, `store.rs`, `cache.rs` by grep and targeted reads |
| diri-updater | partial | `windows.rs` full; `lib.rs:1-150`; others by grep |
| diri-notes | partial | `history.rs`, `handoff.rs`, `backlinks.rs` headers and grep |
| dirijor-mcp | partial | `tools.rs` by grep; `bridge/policy.rs` header and constants |
| diri-web | partial | `lib.rs` header; `http.rs` and `auth.rs` by grep |
| diri-i18n | partial | README and `lib.rs` docs |
| zeron ui/src/settings/ | partial | File list; `shell.rs:541-558` section enum |
| zeron ui/src/settings.rs | partial | Skill-completion settings by grep (`:957-1000`) |
| zeron ui/src/account_usage.rs | partial | Header and cadence constants |
| zeron ui/src/context_usage.rs | partial | Header |
| zeron ui/src/notify.rs | partial | `:1-48`, `:318-339` |
| zeron ui/src/toast.rs | partial | Header and duration |
| zeron ui/src/app_update.rs | partial | `:1-120` |
| zeron ui/src/browser/ | partial | `windows_webview.rs` at `:1-6`, `:250-290`, `:598-815`; `mod.rs`, `model.rs`, `profile.rs` by grep and header |
| zeron ui/src/voice.rs | partial | Header |
| zeron ui/src/dictation.rs | partial | Header and symbols |
| zeron crates/update | partial | `lib.rs` `:1-110`, `:594-639`, `:1004-1343`; `windows.rs` `:52-210` by grep and targeted reads |
| zeron crates/mcp | partial | `lib.rs` header; `tools.rs` tool list |
| zeron engine agent_accounts.rs | partial | Support table (`:1-20`) |
| zeron engine agent_accounts/ | partial | `oauth.rs` and `usage.rs` headers |
| zeron harness/src/skills.rs | partial | Header and symbols |

**Unverified:** the GPUI fork used by waku, which would implement Windows `show_system_notification` (`waku/src/platform.rs:193-201`); the Windows transport behind diri-web's `diri_platform::ipc`; the Windows release-signing script for waku (named in `waku/src/updater.rs:1392-1393`); diri's limits reader on Windows, since `limits.rs:170` is macOS-only and the Windows path was not read.
