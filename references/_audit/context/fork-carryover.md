# What Daemon has that zeron doesn't

Inventory of `workspace-harness` (229 commits since `comet-base-3518cc4`) for
the move to a thin fork of zeron. Checked against zeron `c526d6f7`
(2026-10-18). "Verified" means grepped in that tree; "check" means look before
acting.

Mark each row **keep**, **upstream** (offer zeron a PR), or **drop**.

## 1. Our behavior that zeron lacks

| What | Daemon | Zeron c526d6f7 | Status | Your call |
| --- | --- | --- | --- | --- |
| Terminal shell choice | PowerShell 7, Windows PowerShell, Command Prompt, Git Bash; Store pwsh detected (`9e42c478`, `aeba4ae1`) | No `pwsh` or Git Bash anywhere | verified | |
| Completion chime | In-process `PlaySoundW`, no process or console (`eef55891`, D6) | Starts PowerShell `Media.SoundPlayer` per chime (`ui/src/sound.rs`) | verified | |
| Home directory | `USERPROFILE`, never `HOME` (an MSYS `HOME` is not the profile) (D2) | `harness/src/acp/antigravity_paths.rs` reads `HOME` | verified | |
| Clone/create location | Asks for the parent folder every time (`4c828579`, D4) | Always `{data dir}\repos` (`engine/src/repos.rs:641`) | verified | |
| Drives and typed paths | `GetLogicalDrives`; accepts `D:`, `d:/x`, UNC, `~\x` (`704617a8`, `d8d7c889`) | At Sep 24: `A:..Z:` existence probe (stats dead network letters), `/` and `~` only | check | |
| Folder listing timeout | 6 s on a disposable thread, so a dead share cannot hang the palette (`704617a8`) | | check | |
| Menu trigger keys | Enter/Space on the trigger also closes an open menu (D8) | Mouse only at Sep 24 | check | |
| Multi-click | Double = word, triple = line (Windows convention) (D14) | | check | |
| Queued-row edit | Editing a queued row keeps the draft it displaces (`4ed255dc`) | | check | |
| About and Exit | Workspace menu entries; Ctrl+J; live keyboard home (`2d435953`) | Has About/Exit strings | check | |

## 2. Donor features nobody has built yet (wishlist)

Accepted from waku/diri (`docs/research/base-comparison.md`) but never ported:
Phase 2 tickets 07–22 stayed open.

| Feature | Donor | Zeron c526d6f7 | Your call |
| --- | --- | --- | --- |
| Per-turn Git checkpoints, rewind/fork a conversation with its code | waku `src/checkpoint.rs` | None (its "checkpoints" are sync snapshots) | |
| Review cockpit: stage/unstage/hunk/discard/commit | diri `git_review.rs` | Restore-to-HEAD only (`engine/src/diff_sync.rs`); check | |
| Ctrl/command-click source references in terminal and tool output | diri `diri-term/src/element.rs` | check | |
| Clipboard image as a path into the terminal | diri `clipboard_transfer.rs` | check | |
| Deferred terminal launch at measured geometry | diri `engine/src/session.rs` | check | |
| Conversation navigation rail, streaming frame budgets | waku | Has a message rail; check | |
| Ctrl-Tab board/list switcher | diri `switcher.rs` | Has a NextSession shortcut only | |
| Usage history and plan gauges | waku `usage_history.rs` | Has `account_usage.rs`, `context_usage.rs`; compare | |

## 3. Already in zeron now: drop

- Donor features zeron has since built: embedded browser (incl. Windows
  WebView2), file editor and previews, command palette, skills, usage display,
  instance lock, run journal, Windows updater, notification settings, fuzzy
  file search, Windows Job objects.
- Commits 119–229: ports of zeron behavior into our rewrite (the parity pass).
  Forking zeron's HEAD brings all of them as zeron wrote them.

## 4. Our infrastructure: drop

Zeron has its own engine; carrying these means re-forking its core.

- Workspace kernel seam, Mock Harness, Scaffolding store (`0caa7ad1` onward).
- SQLite durable commits, content-addressed blobs, lazy hydration
  (`10ce3840`, `7c1592f0`, `c5fd8256`).
- Data-driven Harness manifests (`03cfbbae`), bounded steer/queue journals.
- `Space` → `Project` rename (`7aae3be6`).

The kernel existed so a personal Harness could be swapped in. On the fork, a
personal Harness is a new adapter beside zeron's in `crates/harness`.

## 5. Removals: drop

Cloud landing/edge, iOS, macOS packaging, devices, CRDT sync, accounts,
remote engine (`cac82918`–`31696e4b`). On the fork these stay in place.

## 6. Keep as knowledge

- Audits: `docs/research/{zeron,waku,diri}-audit.md`, `acp.md`, `harness.md`,
  `windows-job-object-process-ownership.md`, `windows-build-packaging-baseline.md`.
- Decisions D1–D26: `.scratch/phase-1-zeron-parity/decisions.md`.
- Defect still open in zeron's design: a steer held past the turn end is lost
  without a warm Harness (D24); check whether zeron's warm Harness covers it.
