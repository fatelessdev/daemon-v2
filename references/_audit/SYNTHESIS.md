# What waku and diri have that zeron lacks, and what to do about it

Audit of zeron `911ec56e` (2026-10-19) against waku `10bcd72` and diri
`4b3584f`, for Daemon as a thin fork of zeron on Windows. Eleven work
packages: cheaper models explored, GPT-6.1 Sol and Sonnet 5.5 reviewed, Opus
5.5 reviewed four and wrote this, and Sol critiqued the draft
(`reports/CRITIQUE-gpt-6.1-sol.md`; every must-fix applied, its factual
corrections re-checked in the code). Evidence for each row is in `reports/`:
explorer `WPn-*.md`, review `R-WPn-*.md`, follow-ups `FU-WPn-*.md`. The
**Ref** column names the review finding.

**Fork cost:** *additive* = new files plus a few hooks; *mixed* = new modules
plus edits across engine/RPC/UI; *invasive* = edits inside large zeron files
(`shell.rs`, `transcript.rs`), so upstream merges may conflict. **Route:**
*upstream* = likely acceptable as a zeron PR, which removes it from our patch
set; *proposal* = discuss the design with zeron's author before building;
*fork* = ours to carry.

## Status after upstream sync to `ab189159` (v0.2.128, 2026-10-28)

87 upstream commits since the audit. Line numbers below are from `911ec56e`
and may have moved.

**Covered upstream** (struck through in the tables):
- Message rail cache (§2): `rail.rs` now caches ticks by
  `(transcript_revision, rows hash)` (#958, #1034, #1049).
- Terminal mouse/focus reporting (§3 medium): landed in #975, with IME/dead
  keys, alternate-screen wheel scroll and DECSCUSR cursors. File drop onto a
  terminal is not confirmed.
- Windows home is `USERPROFILE` for harness children (#977), which retires
  that row of the archived `fork-carryover.md`.

**Re-checked, still open:**
- No desktop notifications. The code moved to `crates/notify/src/lib.rs`,
  and its non-macOS/Linux `post_impl` is still empty.
- Windows file paths aren't links: the "POSIX-only" comment is still at
  `workspace_links.rs:193`.
- The in-app browser is still InPrivate, with user data under `%TEMP%`
  (`windows_webview.rs:163`, `:606`).
- The updater still runs the binary before checking its signer.
  `update/src/windows.rs` only gained a version file.
- The composer still binds only `cmd-up`/`cmd-down` (`composer.rs:1747`).
- Appshots (`appshots.rs:27`) and preview discovery are still macOS/Linux
  only.
- Terminal subscribers are still unbounded (`terminals.rs`).
- Discard has no recovery: `diff_sync.rs` only changed for Cloud.
- The run journal (#977 added revival ledgers, no compaction) and uploads
  (#1036, no sweep) are still unbounded.

## 1. Zeron's own gaps on Windows

| Gap | Evidence | Fix | Size | Ref | Route |
| --- | --- | --- | --- | --- | --- |
| No desktop notifications at all | `ui/src/notify.rs:20-21`, `:338-339` (empty `post_impl`); now `crates/notify/src/lib.rs:459-460` | WinRT toasts with an AUMID and open activation; start from Daemon's archived toast code | S–M | R-WP8 F2, R-WP11 | upstream |
| Windows file paths never become links (inline code, and so tool output) | `ui/src/workspace_links.rs:192-199` "File links are POSIX-only"; `:374-388`, `:585-586` reject drive paths and backslashes | link grammar for drive, UNC and space-containing paths with `:line:col`; prerequisite for terminal links (§3) | S–M | CRITIQUE #4 | upstream |
| In-app browser keeps no logins or site data | `ui/src/browser/windows_webview.rs:80-84` mints a per-process profile name; `:158-161` user data under `%TEMP%`; `browser/mod.rs:83-95` drops the requested profile | stable profile identity, persistent (non-InPrivate) controller options, a durable user-data folder | S–M | R-WP11, CRITIQUE #6 | upstream |
| Updater runs the downloaded binary before any publisher check | `update/src/windows.rs:80-91`: checksum from the same host, then executes `--version` | verify the Authenticode signer against the running binary **before first execution**; extract a reusable verifier from `harness/src/code_signature.rs:86-123` (private, Google-specific today); define unsigned-build and signer-change policy | S–M | R-WP8 F1, CRITIQUE #6 | upstream |
| Composer has no Ctrl+Home/End, Ctrl+Shift+Home/End, Ctrl+Y | `ui/src/composer.rs:1623-1624` binds only `cmd-up/down` (the Win key) | bindings under `cfg!(not(macos))`; actions already exist | S | R-WP7 F10 | upstream |
| No PowerShell 7 / Git Bash shell choice; each chime spawns PowerShell | no `pwsh`, Git Bash or `PlaySound` in `crates` | Daemon's archived shell picker and in-process `PlaySoundW` | S each | archive | upstream |
| Appshots (capture front window into the prompt, global hotkey) missing | `ui/src/appshots.rs:23-25` `is_desktop()` excludes Windows | `Windows.Graphics.Capture` + `RegisterHotKey` | M | R-WP11 | upstream |
| Local preview servers not discovered | `preview/src/discovery.rs:448-454` | `GetExtendedTcpTable` + process identity | S–M | FU-WP11 | upstream |
| `zeron daemon` lifecycle commands stubbed (no Windows service/task) | `apps/zeron/src/daemon.rs:38-70` | Windows service or scheduled task; prerequisite for scheduled runs | M | R-WP11, R-WP5 F2 | upstream |
| About panel disabled; standalone Codex not auto-updated | `ui/src/app_menus.rs:45-46`; `engine/src/harness_updates.rs:1825-1861` | small Windows implementations | S | FU-WP11 | upstream |

## 2. Zeron defects found in passing

| Defect | Evidence | Fix | Size | Ref |
| --- | --- | --- | --- | --- |
| A confirmed discard is irreversible: no recovery snapshot | `engine/src/diff_sync.rs:1848-1877` | durable recovery coverage for **every** discarded path (incl. index vs worktree), or refuse when coverage is incomplete; the existing turn snapshot skips oversized untracked files (`turn_snapshot.rs:45-55`) and is temporary, so it is not enough as is | M (after the storage contract) | R-WP4 M1, CRITIQUE #2 |
| Terminal reattach after the 1 MiB replay window can render a corrupt screen; subscribers are unbounded | `engine/src/terminals.rs:36`, `:52`, `:72`, `:388-410`; `ui/src/terminal/panel.rs:771-824` reconnects by `afterSeq` with no gap detection | one coordinated fix: bounded delivery + gap signal + engine-side emulator snapshot on attach + reconnect handling. A bounded queue alone (S) is safe only with disconnect, not correctness | M | R-WP3 F2/M5, FU-WP2 Q2–Q3, CRITIQUE #3 |
| "Latest turn" diff attributes a mid-turn branch switch and post-turn edits to the agent | records no branch/HEAD; diffs turn-start tree against the live tree (FU-WP4 Q1) | record ref state at turn start; diff base via `merge-tree` as waku does | S–M | R-WP4 M3, FU-WP4 Q1 |
| Shells start at 80×24, then resize; resizes debounce 80 ms trailing | `ui/src/terminal/panel.rs:494`, `:696-698`, `:1017` | hold `OpenTerminal` until the first measured geometry (timeout fallback); leading-edge resize with a cadence | S | R-WP3 F6 |
| ~~Message rail clones the transcript and rescans rows on every render, including animation frames~~ **covered upstream (v0.2.128)** | `ui/src/rail.rs:40`, `:56`, `:411`; from `transcript.rs:10316` | cache per transcript revision; index entries to rows during sync | M | R-WP1 M1 |
| Save failures at eviction and shutdown are logged but not propagated | `engine/src/doc_host.rs:3029-3042`, `:5917-5963`; `chat_persistence.rs:173-180` | structured flush results; keep failed dirty docs until saved | M | R-WP2 M4 |
| Run journal grows forever; replay reads the whole file | `engine/src/run_journal.rs:100-161` | paged replay, then recovery-aware compaction | M | R-WP2 M1 |
| Committed uploads never reclaimed | `engine/src/uploads.rs:163-320` | reference-aware sweep with a grace period | M | R-WP2 M3 |

All are upstream candidates.

## 2a. Accessibility and reduced-motion gaps in zeron

Found by Sol's full re-review of WP9 (`R2-WP9-gpt-6.1-sol.md`), which the
first explorer missed. All work on Windows; all upstream candidates.

| Gap | Evidence | Fix | Size | Ref |
| --- | --- | --- | --- | --- |
| Sidebar context menus are pointer-only: no focus, keyboard cursor or Shift+F10, and Escape does not close them | `ui/src/shell.rs:8503`, `:10791`, `:10860`, `:10593`; `popover.rs:819` | one menu keyboard/focus contract shared by all menu owners | M | R2-WP9 M1, F5 |
| Confirmation dialogs (e.g. delete session) have no focus lifecycle: click-only buttons, no tab stops, no contained traversal or return focus | `ui/src/shell.rs:10930`; `popover.rs:875`, `:1327`, `:1363` | initial safe focus, keyboard buttons, contained Tab, Escape, return focus; reuse the palette's focus helpers | M | R2-WP9 M2 |
| Tabs and menu rows announce as plain buttons | `ui/src/surface_chrome.rs:63`, `:142`; `shell.rs:10791` (zeron already uses TabList/Menu roles elsewhere) | roles by widget behavior, with selection and names | S–M | R2-WP9 M3 |
| Compact session rows show Input, Failed, Queued and Idle as the same dot in different colors | `ui/src/shell.rs:8159`, `:8181` | distinct glyphs plus a named status node | S | R2-WP9 M4 |
| Animated visuals ignore reduce-motion | `ui/src/visuals.rs:1238`, `:1298`, `:1308`, `:1843-1873` (the shader path already gates it, `:1584`) | gate canvas/scene animation like the shader path | S–M | R2-WP9 M5 |
| With system reduce-motion on, activity indicators still pulse | `ui/src/motion.rs:145-172`; `loaders.rs:126`, `:251` | make "System" behave like "On", or a separate opt-in | S | R2-WP9 M6 |
| Held-modifier hints appear instantly (no delay, no cancel on chord) | `ui/src/shell.rs:6297` | 700 ms delay and chord cancel (diri) | S | R2-WP9 F7, R-WP6 F11 |

Open question before shipping these: whether the pinned GPUI revision
actually delivers these roles through Windows UI Automation (R2-WP9
follow-up 1).

## 3. Donor features and mechanisms zeron lacks

### High value

| Feature | Donor | Decision | Size | Ref | Fork cost / route |
| --- | --- | --- | --- | --- | --- |
| Composer drafts survive restart (text, attachments) | waku | adapt engine-side (zeron chats are multi-device); waku's debounce, generation guard, atomic write | M | R-WP7 F1 | mixed / upstream |
| Search inside past conversations | waku | background read-only full-text index as a palette source | M | R-WP6 F2 | additive / upstream |
| Find in the open transcript | waku | adapt to zeron's block-row ids and offset maps; off-screen mounting | M | R-WP1 F4 | invasive / upstream |
| Clickable `path:line:col` and URLs (incl. wrapped) in terminals | diri | pure `reference_at(grid, col, row)`; needs the §1 Windows link grammar first | M | R-WP3 F5, R-WP7 F2 | additive / upstream |
| Actionable attention: dedupe, history, acknowledgement, resolution for blocked agents | diri | three steps: banners + open (§1) → inbox with history → durable admission and acknowledgement validated against live requests | L total | R-WP5 F3, R-WP8 F5 | mixed / proposal |
| Review cockpit: Ask about hunk/lines/check → context expansion + word emphasis → file staging, commit, push → safe hunk mutations | diri `git_review.rs`, Daemon ticket 08 | diri's API shape + ticket 08's lock/token/bounds rules and test list; run hooks non-interactively with a timeout (`core.hooksPath=/dev/null` does not stop `hook.*.command`) | S → S → M → L | R-WP4 F1/F3/F6/F7/F8/M4, FU-WP4 Q2/Q4 | mixed / proposal |
| Per-turn checkpoints; rewind code with the conversation; fork | waku (mechanism), Daemon ticket 07 (safer spec) | design durable, bounded checkpoint ownership that keeps zeron's object isolation where possible (zeron deliberately keeps snapshot objects out of the checkout, `turn_snapshot.rs:99-168`); cover retention, reachability, staged/unstaged fidelity, omitted paths, branch switches; lift ticket 07's kernel-independent Git layer and tests | L | R-WP4 F2/M2/M3, CRITIQUE #1 | mixed / proposal first |
| Token and cost history across all sessions, incl. ones run outside the app, shown as a Settings → Usage page | diri (bounded incremental scanner), waku (pricing; the page: `waku/src/app/usage_page.rs`, windowed headline, per-provider share bars, daily chart, metric strip, model/day tables, monthly and per-project views, cost-quality panel) | diri's scanner (byte offset + tail hash, hour buckets); waku's page as the UI reference; label reported vs estimated vs unpriced. Zeron has only the composer's plan-usage ring and Accounts meters (`ui/src/account_usage.rs`), no history page. The page UI itself was only skimmed in the audit (WP8 coverage) | M | R-WP8 F3, R-WP5 F10 | additive |
| Background-work ledger: detached processes with output and Stop | waku | beside zeron's subagent lanes | M | R-WP5 F1 | mixed |
| Adopt conversations started in the CLI outside the app | diri, waku | provider APIs first, bounded identity-checked readers elsewhere | L | R-WP5 F5, R-WP1 M4 | mixed |
| Worktree land-back (merge/squash/cherry-pick) | diri | conflict check with `merge-tree --write-tree` first, abort on conflict; High if parallel worktrees are routine | M | R-WP4 F4 | mixed / upstream |
| Fuzzy ranking in palette and pickers (substring today) | both (`nucleo`) | adopt | S | R-WP6 F3 | upstream |
| Sidebar virtualization (every row rebuilt per frame) | waku (fingerprint + splice) | adapt | M | R-WP6 F8 | invasive / upstream |

### Medium value

| Feature | Donor | Decision | Size | Ref | Fork cost / route |
| --- | --- | --- | --- | --- | --- |
| Command registry behind the palette (enabling infrastructure) | diri | registry our features append to; the enum/dispatch change is itself a maintained patch | M | R-WP6 F4 | invasive / upstream |
| Hold-to-preview MRU Ctrl+Tab switcher | both | opt-in; zeron's "one press, one session" stays default | S–M | R-WP6 F1 | invasive / fork |
| Keyboard-navigable session list; 700 ms hold before jump hints | diri | adopt | S each | R-WP6 F9/F11 | upstream |
| Date grouping; overview board with attention lanes; Quick Open for folders | waku, diri | adapt | S / M / M | R-WP6 F13/F7/F10 | mixed |
| Terminal find | diri | over the local Alacritty grid | M | R-WP3 F3 | additive / upstream |
| Terminal damage tracking and prepared-row cache | diri | per-row dirty marker + shaped-row cache; not diri's protocol | M | R-WP3 F1 | invasive / upstream |
| Hidden-terminal residency budget | diri | budget emulators and subscriptions; depends on the §2 reattach fix | M | R-WP2 F6 | mixed / upstream |
| Box-drawing and block characters (U+2500–U+259F) as pixel-aligned quads | diri | adopt | S–M | R-WP3 M3 | upstream |
| ~~Terminal mouse/focus reporting~~ **covered upstream (#975)**; file drop onto a terminal still unconfirmed | diri | if users run interactive TUIs | S–M | R-WP3 M1, R-WP7 F6 | upstream |
| Persistent goals with provider continuation (Codex) | waku | behind a capability | M | R-WP5 F7 | mixed |
| Durable delegated tasks with acknowledgement and evidence | diri | over zeron's MCP delegation | M–L | R-WP5 M1 | mixed |
| Caller-stable delivery identities with uncertain outcomes | diri | MCP delivery mints fresh ids today (`mcp/src/tools.rs:1382-1393`) | M | R-WP5 F9 | mixed / upstream |
| Native conversation forks at a provider turn (Codex `thread/fork`) | waku | optional capability; transcript reinjection stays the fallback | M–L | R-WP5 M3 | mixed |
| Explicit provider capabilities; configurable executable/discovery metadata | diri | keep typed adapters | M | R-WP5 F6 | mixed / upstream |
| Scheduled agent runs with catch-up | diri | needs Windows lifecycle ownership (§1) and reconciliation of claimed-but-unconfirmed runs | L | R-WP5 F2 | mixed |
| Resource visibility, then conservative port-aware retirement | diri | accounting first; no automatic freeze until benefit is measured | M | R-WP5 F8, R-WP2 F1 | mixed |
| Derived-transcript memory accounting; conditional cached transcript boundary | waku | account rows/trees/formulas; `.cached()` only with explicit invalidation | M each | R-WP1 M3/F7 | invasive |
| Passive whole-frame performance overlay | diri | display-aware budgets, labelled scope | M | R-WP1 F16, R-WP2 F4 | additive |
| Local-only diagnostics: flight recorder and stall watchdog | diri | Windows-specific sampler; no upload | M | R-WP8 F9 | additive |
| Reasoning: window the live source before parsing | waku | adapt | M | R-WP1 F6 | invasive |
| Cold math formulas prepared off the frame path | waku | bounded background preparation, remeasure on completion | M | R-WP1 F10 | invasive |
| Stable response-copy actions; searchable session destination index (PRs, ports, artifacts) | waku, diri | adapt | M each | R-WP1 F12/M5 | mixed |
| Go-to-declaration and enclosing-block breadcrumb (+ back/forward once it exists) | diri | engine-side ranked declaration search | M–L | R-WP7 F3/M1 | mixed |
| Editor find/replace with regex; workspace search globs/regex/word; folding | waku, diri | diri's `find.rs`; additive protocol fields | S–M each | R-WP7 F4/F5/F8 | upstream |
| Create branch in place; commit subject via zeron's title pipeline | waku | adapt | S each | R-WP4 F9/F5, FU-WP4 Q3 | upstream |
| Notification inbox, skills library | diri, waku | adapt | M each | R-WP8 F5/F6 | additive |
| Transcript scrollbar: connect the transcript to zeron's existing reusable scrollbar host (`popover.rs:1900`, `:1952`) | waku | adapt; keep the message rail | S–M | R-WP1 F14, R2-WP9 F3 | upstream |
| Toasts: optional action, explicit lifetime policy, Warning/Progress tones, bounded display copy | diri | adapt | S–M | R2-WP9 F10 | upstream |
| Per-session tab-strip scroll and restart persistence of panel state | waku | only the verified remainder: zeron already keeps per-chat file browsers and editors (`shell.rs:2039-2049`, `:4035-4045`) | S–M | R-WP6 F14, CRITIQUE | invasive |

### Deferred, with a condition

| Item | Condition | Ref |
| --- | --- | --- |
| Agents survive engine restarts (diri's per-session holder) | user decision 1 | R-WP3 F2, R-WP5 F4, R-WP2 M2 |
| OpenCode service adoption or pooling | if OpenCode is a main harness | R-WP5 M2 |
| More native adapters (Amp, DeepSeek Harness, Kimi, …) | per user request, Windows CLI available | R-WP5 M4 |
| Formula copy action | after math background preparation | R-WP1 M2 |
| OSC 8/52, light-theme contrast correction | with terminal links / light terminal themes | R-WP3 M6/M4 |
| Splice-based composer undo | if memory pressure is measured | R-WP7 F9 |

### Skipped, with reason

Split panes (L, conflicts with zeron's column model); notes with backlinks;
i18n; computer use (parked by the user); phone/web frontends (zeron has its
own); product analytics; multi-cursor editing (needs another editor core);
diri's Markdown parser (weaker); a terminal grid for agent output (zeron's
structured transcript is better); replacing zeron's storage model; Cursor's
ACP transport (zeron's SDK path keeps subagent traffic, R-WP5 M5).

## 4. Where zeron is already better: keep

- **Streaming pipeline.** Waku's 120 ms is a commit-coalescing interval, not a
  frame budget; neither app has a CPU ceiling. Zeron batches in the engine,
  prepares off-thread and sends narrow notifications (R-WP1 F1).
- **Tail-follow and prompt anchoring**, **block-level virtualization**,
  **selection** across virtualized rows, **tree-sitter highlighting**
  off-thread with bounded caches, **native math layout**, **Markdown parser**
  (R-WP1).
- **File tree, route history, custom sidebar sections and pins, column-fit
  policy, shortcut recorder** (WP6); **diff virtualization, PR freshness**
  (WP4); **durable replay, CRDT persistence, generation-safe PR queries**
  (R-WP2); **Windows 11 snap layouts** (R-WP9).

## 5. Daemon's own archived work worth carrying over

| Item | Where | Use |
| --- | --- | --- |
| Windows toast notifications | `archive/workspace-harness:crates/ui/src/native_platform.rs` | §1 notifications |
| Shell picker (PowerShell 7, Windows PowerShell, Command Prompt, Git Bash); in-process chime; About dialog | `archive/workspace-harness` (`9e42c478`, `aeba4ae1`, `eef55891`, `2d435953`) | §1 |
| Checkpoint design + kernel-independent Git layer + tests | `archive/ticket-08-review-cockpit:crates/workspace/src/local/checkpoints.rs`, `tests/review.rs`; design docs in `archive/ticket-07-*` | §3 checkpoints, §2 discard |
| Review-cockpit safety rules (index lock, HEAD/index-bound tokens) + test list | `archive/ticket-08-review-cockpit` | §3 cockpit |
| Clone/create asks for the parent folder | decision D4 | small fork patch |

## 6. Decisions for the user

1. **Agent survival across engine restarts.** diri keeps each agent in a
   separate holder process, so an engine crash or upgrade does not kill it;
   zeron kills every shell and agent with the engine. Worth an L-sized change?
2. **Interactive TUIs in terminals.** Will agents or other TUIs run in
   terminal tabs? That decides mouse/focus reporting, inline images, OSC 133
   marks and file drop.
3. **Upstream PRs.** Sections 1 and 2 are mostly zeron PRs, and the
   checkpoint and cockpit designs should be proposed upstream before building.
   Both need a GitHub fork of zeron under the user's account.
4. **Defaults that change zeron's behavior** (e.g. the Ctrl+Tab preview): keep
   zeron's default and put ours behind a setting?
5. **Order of work.** Proposed (Sol's order, adopted):
   1. Windows fixes: toasts with open activation, Windows file links,
      composer chords, publisher check before first run, browser persistence,
      shell choice, chime.
   2. Recovery correctness: save-failure propagation, a scoped discard
      recovery design, the coordinated terminal reattach fix.
   3. Daily workflow: draft persistence, conversation search, transcript
      find, fuzzy ranking, terminal links; rail and sidebar fixes and passive
      measurement alongside.
   4. Review workflow, in increments: Ask → context expansion and word
      emphasis → file staging, commit, push → safe hunk mutations.
   5. Checkpoints and rewind, after upstream agreement on storage, retention
      and restore semantics (their recovery primitives land earlier with the
      discard fix).
   6. Unattended automation: Windows lifecycle ownership before scheduling;
      resource visibility before freezing; holders only if decision 1 says so.

## 7. How far to trust this

- Explorer quality followed the ranking. MiniMax, DeepSeek and Luna were
  mostly corrected rather than refuted; Haiku needed broader searches; Gemini
  (WP9) held up on 2 of 12 findings (3 refuted, 7 corrected), including the
  false "zeron lacks Windows snap layouts". Opus's first spot check of WP9
  was incomplete and got F5 and F12 wrong; Sol's full re-review
  (`R2-WP9-gpt-6.1-sol.md`) supersedes `R-WP9-opus-5.5.md` and added §2a.
- Every row in §1 and §2 was checked at the cited lines by Opus or a
  reviewer; Sol's critique caught three errors in the first draft (a wrong
  `HOME` claim, the updater's run-before-verify order, the browser's
  transient profile), all corrected above.
- Unverified everywhere: runtime costs (nothing was profiled), the pinned
  `gpui-base` internals (editor find, multi-cursor, native scrollbar: these
  qualify the editor and scrollbar rows), and Windows behavior of donor code
  nobody ran.
- Implementation-time questions remain at the end of `R-WP1`, `R-WP5` and
  `R-WP7`.
