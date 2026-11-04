# Diri repository audit: suitability as a GPUI full-workspace harness base

**Audit date:** 2026-08-12  
**Repository audited:** Donor repository `references/diri/` at `ede019b` (`diri: soften status chimes and quiet bursts (#47)`)  
**Scope:** checked-out primary sources only: Rust and Swift source, manifests, tests, documentation, build/release scripts, CI, and the locally available Git history.  
**Path convention:** paths below are relative to the checked-out Diri repository root. The active Rust workspace is the nested `references/diri/` directory, so `references/diri/crates/diri-app/src/root.rs` is a repository-relative path.

## Executive verdict

Diri is a **strong feature-rich base, but not a cheap blank canvas**. It already looks and behaves like a compact native coding workspace: persistent project/session sidebar, terminal workbench, auxiliary terminal, four-tab inspector with native code and diff views, command palette and Quick Open, session overview/switcher, Git review actions, artifacts/PR/ports, history, usage, remote-host UI, notifications, menu-bar control, settings, and a carefully verified updater. The checked-in product screenshot (`docs/images/diri.png`) confirms that these pieces compose into a coherent three-column workspace rather than a loose collection of demos.

For the stated priority—feature richness, clean native feel, refined motion, and a full workspace—Diri merits an **8.3/10 base-candidate score**. Its best qualities are the depth of the terminal/workspace experience, disciplined shared UI/terminal crates, unusually thorough tests, and numerous small interaction details. Its main cost is architectural: most product state is expressed in an orchestrator-specific `SessionRecord` domain and driven through `DaemonClient`. Replacing orchestration with a new in-process or provider-backed harness is feasible because `diri-app` does **not** depend directly on `diri-engine`, but it is a substantial store/domain rewrite rather than deleting a daemon launch call.

The decisive distinction is this:

- If the intended harness remains **terminal-centric**—agents still paint TUIs and the app adds workspace chrome, review, code browsing, artifacts, and persistence—Diri is an excellent base.
- If the intended harness is a **transcript-first desktop agent** like a native Codex/Claude desktop, Diri supplies excellent shell/workspace chrome but lacks the central editable document/transcript model. Its only code viewer is explicitly read-only (`references/diri/crates/diri-app/src/code_viewer.rs:1`), and conversation content is fundamentally rendered through a terminal grid. Expect to build the main conversation/editor surface.

## Evidence quality and audit limits

The checkout is a one-commit snapshot: `git rev-list --count HEAD` returned `1`; `main` and `origin/main` both point to `ede019b`. Consequently, repository-wide historical hotspot analysis is impossible. The single commit introduces the full tree, so every file has churn count one and no meaningful temporal ranking can be inferred. File size and responsibility concentration are used below as present-state hotspot proxies, never presented as historical churn.

Verification performed:

- `cargo fmt --all -- --check` from the Rust workspace passed.
- A narrow `cargo test -p diri-proto -p diri-terminal-state` was attempted but did not finish within 120 seconds and produced no result; it is **inconclusive**, not a failure.
- Test inventory found approximately 838 Rust `#[test]`/`#[tokio::test]` functions across the 13 crates (271 app, 317 engine, 60 terminal renderer, 47 updater, 45 protocol, 38 remote helper, and smaller suites elsewhere). Counts are lexical and should not be confused with a completed test run.
- CI itself runs formatting, workspace Clippy with warnings denied, full workspace tests, release builds, remote latency/acceptance, three native Remote Helper targets, a real disposable OpenSSH detach/reconnect soak, unsigned bundle verification, Swift tests, license checks, publishing-guard tests, browser-sidecar integration, CodeQL, and dependency review (`.github/workflows/ci.yml:1-254`, plus `.github/workflows/codeql.yml` and `.github/workflows/dependency-review.yml`).

There is material documentation drift. `AGENTS.md` and `references/diri/REMOTE_PORT.md` declare the bootstrapped Rust Remote PTY Holder complete and forbid reintroducing SSH+tmux, while `README.md:44-47`, `references/diri/README.md:18-30`, and `references/diri/PORT.md:50-60` still describe Swift-default or ssh+tmux-era behavior. Current Rust source and repository instructions were treated as authoritative; stale historical notes are called out as a maturity risk.

## Scorecard for the user's goal

| Dimension | Score | Evidence-backed assessment |
|---|---:|---|
| Full-workspace feature coverage | **9.2/10** | Three-column shell; project/session navigation; terminal + auxiliary terminal; overview; inspector with Info/Review/Code/Artifacts; history, worktrees, Git actions, PRs, ports, usage, remote hosts, notifications, updater. |
| Native UI polish and visual system | **8.7/10** | Central semantic tokens, embedded line-icon family, agent branding, translucent side surfaces, full-size titlebar, native menu bar and notifications, light/dark-aware themes, consistent metrics (`diri-ui`). Some app files still use SF-symbol compatibility calls and many one-off compositions. |
| Interaction and keyboard UX | **9.0/10** | Broad shortcuts, Ctrl-Tab switcher, board/list overview, command palette, Quick Open, find, selection, command-click paths, clipboard image upload, drag reorder, pinned/collapsed state, close/reopen/archive flows. |
| Motion quality | **8.0/10** | Reduce-Motion-aware animations, 260 ms seam slides that avoid PTY resize storms, synchronized status phases, inspector transition, hover marquee/loading polish. Motion vocabulary includes unused spring tokens; status animation is intentionally mostly static for performance. |
| Smoothness/performance engineering | **8.2/10** | Damage-aware terminal, bounded scrollback cache, cached top-level views, 16/50 ms pacing, event-driven idle behavior, MRU parked grids, packaged perf gate. Open issues remain: unvirtualized sidebar, command-palette allocations, main-thread find scan, attachment channel copies/backpressure (`references/diri/PERF-AUDIT.md:13-21`). |
| Architectural reuse/deep modules | **8.4/10** | Strong `diri-ui`, `diri-term`, `diri-proto`, `diri-client`, `diri-updater`, and terminal-state seams. `diri-app` has no direct engine dependency. Large coordinator files and orchestrator-shaped app models lower the score. |
| Codebase maturity (not release age) | **8.1/10** | Extensive deterministic tests, CI, security boundaries, perf records, fixture modes, pinned toolchain/dependencies. Offset by conflicting docs, single-commit history, some very large modules, and incomplete proof from this Windows checkout. |
| DX for extending the UI | **8.0/10** | Preview fixtures, UI gallery, explicit token/icon instructions, dev app identity, modular crates, pure state tests. First build is heavy due pinned GPUI/Zed; Rust 1.95 pin and vendored platform patch increase maintenance burden. |
| Ease of removing orchestration | **6.4/10** | Engine is process-separated and not linked into the app, but sidebar/store/notifications/launcher/usage/inspector all consume session/orchestration concepts. Replacing `StoreRuntime` + `DaemonClient` is straightforward in shape but broad in surface area. |
| Fit for transcript-first harness | **6.7/10** | Markdown parser/view and native code viewer exist, but no conversation document/editor model; live interaction is PTY-grid-first. |
| Fit for terminal-first harness | **9.3/10** | One of the deepest reusable GPUI terminal/workspace implementations in the checkout: attach/replay, scrollback, find, mouse modes, selection, paths/URLs, resize pacing, persistent holders, remote snapshots. |

**Weighted base-candidate score: 8.3/10.** This weights UI/UX/features/performance most heavily and discounts release age, licensing, cross-device, and Windows support as requested.

## What the user actually gets

### Window and workspace shell

The desktop composition is a persistent leading sidebar, central workbench, and optional trailing inspector. `RootView` owns the cross-surface policy and layout (`references/diri/crates/diri-app/src/root.rs:40-80`, `:622-795`, `:1078-1117`, `:1868-1905`). Important details:

- Restored window display, bounds, maximized/fullscreen mode, sidebar/inspector visibility and widths, lower-terminal split fraction, and last selected session are persisted in plain JSON (`references/diri/crates/diri-app/src/store/prefs.rs:19-31`, `:64-112`, `:148-187`). Bounds writes are debounced and synchronously flushed at quit (`references/diri/crates/diri-app/src/store/mod.rs:418-423`; `references/diri/crates/diri-app/src/root.rs:31`).
- Full-size content extends under transparent titlebar chrome; minimum size is 900×560 and traffic lights are adjusted (`references/diri/README.md:69-71`; `references/diri/crates/diri-app/src/main.rs:370-433`).
- Sidebar and inspector opening use a pure `SeamSlide` state machine, 260 ms ease-out motion, ignore autorepeated toggles mid-slide, respect Reduce Motion, and deliberately send the PTY only the settled geometry rather than resizing every animation frame (`references/diri/crates/diri-app/src/seam.rs:1-79`; `references/diri/crates/diri-app/src/root.rs:1078-1117`, `:1432-1433`). This is a particularly good implementation to retain.
- A child shell can be mounted as a lower auxiliary terminal owned by the selected parent session; it is keyed by the structured `parent` relation, not title text (`references/diri/crates/diri-app/src/store/mod.rs:37-45`, `:433-447`; `references/diri/crates/diri-app/src/workbench.rs`).
- The screenshot in `docs/images/diri.png` demonstrates dense but readable grouping, a restrained dark palette, native traffic-light/titlebar integration, inline agent/provider badges, a central terminal, and right-hand diff review.

### Sidebar details

The sidebar is not merely a session list. `references/diri/crates/diri-app/src/sidebar/view.rs` (4,295 lines) and its pure projection/state helpers implement:

- Project-grouped sessions, nested child sessions, archived groups, pinned projects/sessions, collapse/expand state, manual drag order, multi-selection, rename, close confirmation, archive/unarchive, resume, retry, and copy-session-ID actions.
- Persistent total ordering that appends new sessions deterministically and cleans dead IDs, preventing dragged rows from snapping back (`references/diri/crates/diri-app/src/store/mod.rs:650-743`). Drag feedback mutates memory and persists only at drop, avoiding per-frame disk writes (`:766-788`).
- Status glyph, needs-input/done-unseen attention, host badges, memory badges, foreground-agent identity, worktree/project grouping, and toolbar update/artifact/usage/remote/account sections.
- `⌘1`–`⌘8` visible row shortcuts, `⌘9` last session, relative session navigation, and a top-level new-agent picker whose chosen machine also becomes the persistent destination for global spawn shortcuts (`references/diri/crates/diri-app/src/root.rs:743-792`; `references/diri/crates/diri-app/src/sidebar/view.rs:1992-2051`, `:3093-3400`).
- Deterministic `typical`, `stress`, `empty`, and `artifacts` fixture scenarios that do not connect to the daemon or read transcripts (`references/diri/README.md:73-85`; `references/diri/crates/diri-app/src/sidebar/fixture.rs`). This is excellent visual-regression and UI-development infrastructure even though no screenshot-golden CI is visible.

Weakness: the sidebar remains unvirtualized and the current performance audit explicitly leaves this partly open (`references/diri/PERF-AUDIT.md:80-84`, status update at `:13-21`). At very large fleets it will be more expensive than the terminal or diff views.

### Navigation, overview, and keyboard model

Diri is keyboard-first and thoughtfully prevents global navigation from stealing ordinary terminal/editor arrows.

- `⌘K` command palette; `⌘P` Quick Open; `⌘⇧H` history; `⌘,` settings; `⌘B` sidebar; `⌘⇧D` inspector; `⌘T` default agent; `⌥⌘T` shell; `⌘⇧N` Codex; `⌥⌘W` worktree overview; `⌘⇧W` archive; `⌘R` rename; `⌘J` auxiliary terminal; `⌘⇧J` next needs-input; `⌘[`/`⌘]` and `⌥⌘` arrows cycle sessions; `⌃⌘↑/↓` reorder (`references/diri/crates/diri-app/src/root.rs:49-80`, `:622-795`).
- Standard app bindings cover new, close, reopen-closed, hide, quit, copy, and paste (`references/diri/crates/diri-app/src/main.rs:72-115`). Terminal bindings cover find/next/previous, zoom, reset zoom, paste, and copy selection (`references/diri/crates/diri-app/src/terminal_pane.rs:95-131`).
- Command palette combines app actions and sessions, with fuzzy matching and highlighted ranges; Quick Open asynchronously loads a disk cache and filesystem scan into separate task slots, debounces rank work by 25 ms, caps results, and adapts overlay height to the live viewport (`references/diri/crates/diri-app/src/navigation.rs:24-115`; `references/diri/crates/diri-app/src/quick_open.rs:22`; `references/diri/crates/diri-app/src/fuzzy.rs`).
- The transient Ctrl-Tab switcher behaves like Cmd-Tab: selection is tentative until Ctrl release/Enter and Escape cancels (`references/diri/crates/diri-app/src/switcher.rs:47-163`).
- Session Overview supports board and list modes, All or attention-lane filters, arrows, type-to-filter, Space selection, `⌘A`, bulk close, and `⌘⇧O` entry (`references/diri/crates/diri-app/src/session_surfaces.rs:189-221`, `:492-791`, `:1314-1316`).
- Query fields share a Unicode/grapheme-aware editing model with selections, words/lines, Emacs-style Ctrl keys, clipboard edits, and platform key mappings (`references/diri/crates/diri-app/src/query_editor.rs`; the prompt composer adds wrapping and visual-line navigation in `composer.rs:34-336`).

### Terminal implementation

The terminal is Diri's deepest user-facing subsystem and its strongest reason to use this base.

- `diri-term` separates buffer/damage, GPUI element paint, key encoding, find, metrics, repaint pacing, scrollback, selection, and themes (`references/diri/crates/diri-term/src/lib.rs:1-11`).
- `GridBuffer` applies full/diff updates and clones only rows damaged since the previous frame (`references/diri/crates/diri-term/src/buffer.rs:36-169`, test at `:343`). Rendering caches shaped history lines by absolute row plus cell digest so unrelated live-grid changes do not reshuffle history shaping (`references/diri/crates/diri-term/src/element.rs:204-220`).
- Scrollback is requested through a renderer-owned `ScrollbackFetcher` trait rather than coupling to the daemon/client/runtime. Decoded rows are bounded to a 512-row window near the viewport (`references/diri/crates/diri-term/src/scrollback.rs:20-40`, `:134-388`). This is a model adapter worth preserving.
- Find is debounced 200 ms, rescans after output at 100 ms, caps at 500 matches, navigates history with a one-third viewport anchor, and highlights results (`references/diri/crates/diri-term/src/find.rs:10-70`). Remaining cost: the scan still has a main-thread half (`references/diri/PERF-AUDIT.md:94-100`).
- Selection uses absolute scroll-invariant rows; mouse routing respects terminal mouse-reporting/alternate-screen modes, with Option-drag retaining local selection (`references/diri/crates/diri-term/src/selection.rs:1-36`; `references/diri/crates/diri-app/src/terminal_pane.rs:2081-2160`).
- Keyboard encoding retains both logical key and platform-produced text, preserving composed characters while Option acts as Meta. It handles named keys, modes, Cmd-Backspace→Ctrl-U, and bracketed paste (`references/diri/crates/diri-term/src/keys.rs:1-7`, `:120-173`).
- Command-click distinguishes HTTP URLs from path/file references. URLs open externally; paths route to the native code viewer. Parsing recognizes compiler/test forms such as `src/main.rs(42,7)` and strips prose punctuation carefully (`references/diri/crates/diri-term/src/element.rs:29-32`, `:1384-1460`; host routing in `references/diri/crates/diri-app/src/terminal_pane.rs:2091-2114`).
- Clipboard paste detects images before text. Local images are staged; remote sessions upload them over SCP and paste the resulting path; staged entries are bounded to 32 (`references/diri/crates/diri-app/src/terminal_pane.rs:1327-1380`; `clipboard_transfer.rs:12-73`).
- Resize input is paced at 16 ms with a gesture gap/reflow hold, and first measured geometry participates in deferred agent launch so banners do not start at the wrong width (`references/diri/crates/diri-app/src/terminal_pane.rs:63-86`, `:3019`, `:3276-3280`; `references/diri/crates/diri-engine/src/session.rs:797-897`).
- Reconnect/archived/exited states are explicit, with resume UI and clear exit messages (`references/diri/crates/diri-app/src/terminal_pane.rs:2221-2275`, `:2442-2478`, `:3348-3352`).

Verified absences/limits: this is not an editable code editor; `CodeViewer` is explicitly “native, read-only” (`code_viewer.rs:1`). The terminal renderer depends on `diri-proto::GridUpdate`, so reusing it with a new harness either retains that compact grid model or adds a narrow translation adapter.

### Inspector, code, review, and artifacts

The trailing inspector is a full workbench, not metadata-only. Its persistent tabs are **Info, Review/Changes, Code, Artifacts** (`references/diri/crates/diri-app/src/store/prefs.rs:33-41`; labels in `references/diri/crates/diri-app/src/inspector.rs:82-84`).

- **Info:** project, branch, host, session metadata, memory/resources, discovered ports, artifacts, and PR summaries (`inspector.rs:950-1090`).
- **Review/Changes:** branch, staged, and working layers; virtualized unified diff; file/hunk navigation; branch comparison against merge-base/default branch; Stage All, file/hunk stage, unstage, guarded discard, commit-message composer, and commit. Local mutation uses literal path arguments, rejects unsafe/oversized/NUL patches, handles unborn branches, and tests real repositories (`references/diri/crates/diri-app/src/git_review.rs:224-431`, `:1154-1341`). Remote changes are intentionally view-only until Git mutation moves into the daemon (`inspector.rs:1748`).
- **Ask agent about changes:** predefined review/risk prompts and structured evidence feed the active agent (`inspector.rs:2558-2566`; `references/diri/crates/diri-app/src/review_prompt.rs`). This is orchestrator-specific behavior but a valuable UX pattern for the future harness.
- **Code:** file and symbol picker, command-click reference resolution, local workspace discovery, Git-backed file inventory with filesystem fallback, lightweight symbol indexing for several languages, lexical highlighting, exact target ranges, and search hits (`references/diri/crates/diri-app/src/code_intelligence.rs:52-473`, `:570-878`; `code_viewer.rs:38-243`, `:479-830`). It is intentionally a fast viewer, not LSP/editor infrastructure.
- **Artifacts:** PRs, Linear issues, previews, links, and ports. PR detail includes state/draft/review/mergeability, additions/deletions/files, checks, discussion threads, and links (`references/diri/crates/diri-proto/src/model.rs:545-632`; `inspector.rs:2842-3811`). Terminal toolbar chips prioritize PRs, expose checks/comments, local port URLs, and collapse lower-priority links (`references/diri/crates/diri-app/src/terminal_pane.rs:148-320`, tests `:3587-3635`).

The largest present-state hotspot is `inspector.rs` at 4,596 lines. It owns async refresh, Git mutation, PR presentation, diff rendering, code-tab composition, artifacts, prompt UI, and many helpers. Behavior is well tested, but future harness work should split tab controllers/models before adding a richer transcript/editor.

### History, projects, and worktrees

- History scans Claude and Codex local transcript formats, extracts titles/first prompts, filters with subsequence matching, caps reads, and creates resume spawn parameters (`references/diri/crates/diri-app/src/history.rs:23-374`). The engine has a separate on-demand bounded implementation (`references/diri/crates/diri-engine/src/history.rs`), and `references/diri/PORT.md:49` records a 500-conversation/0.9 s historical measurement.
- Quick Open discovers folders under configured roots plus project parents, four levels deep according to Settings copy (`references/diri/crates/diri-app/src/surface_shell.rs:1583-1625`).
- Worktree create/list/remove are typed control methods (`references/diri/crates/diri-proto/src/methods.rs:45-49`, `:593-641`) with real Git operations and path canonicalization in `diri-engine/src/git.rs`. UI has a worktree sheet/overview and stale-removal safety (`references/diri/crates/diri-app/src/worktrees.rs:37`; `surface_shell.rs:1223`).
- Session migration supports a WIP commit plus transcript shuttle and host repository location (`references/diri/crates/diri-engine/src/migrate.rs:38-86`, `:274-414`). This is powerful but deeply orchestration-specific.

### Settings and preferences

Settings has General, Terminal, Resources, and Remote tabs (`references/diri/crates/diri-app/src/settings.rs:12-28`; `surface_shell.rs:1344-1399`). User-visible controls include:

- default agent; persistent local/remote spawn destination;
- start at login; confirm close; gentle status chimes;
- automatic update checks, manual Check/Download/Restart, skip-version;
- Quick Open roots;
- terminal color theme and 10–20 pt font size;
- hibernate-idle duration and per-session memory hard limit;
- add/edit/delete remote hosts with name, SSH destination, default cwd, optional node endpoint/token file/node ID, “use by default,” initialize/reinstall, and prefs sync.

Defaults and all persisted fields are visible at `references/diri/crates/diri-app/src/store/prefs.rs:64-145`. Writes use pretty JSON through temporary-file rename (`:176-187`). Host config is independently reloaded on startup and every new-agent picker open, so external edits appear without relaunch (`references/diri/crates/diri-app/src/store/mod.rs:326-333`).

### Notifications, sounds, status, and menu bar

- Status is richer than working/done: Starting, Idle, Working, NeedsInput(permission/question), Exited(reason/code/signal), Unknown; unseen completion derives from `last_turn_completed_at > last_seen_at` (`references/diri/crates/diri-proto/src/model.rs:297-390`, `:643-719`). Needs-input carries source, tool, summary, excerpt, options, risk hint, and occurrence time (`:313-336`).
- Notification policy is platform-neutral and suppresses redundant/focused notifications while keeping in-app banners for failures. It reports remote non-persistence, memory hibernation, completion, needs-input, prefs sync, migration, and reach failures (`references/diri/crates/diri-app/src/notifications.rs:77-202`, `:272-448`).
- macOS notifications expose **Approve** and **Deny** actions. Exact keystrokes come from manifest descriptors; unknown agents conservatively omit quick approval (`notifications.rs:211-265`, tests `:533-625`; bridge in `references/diri/crates/diri-app/src/macos/notifier.rs:89-209`).
- Status sounds are optional, rate-limited to at least 900 ms, and the current commit deliberately softens bursts (`references/diri/crates/diri-app/src/sounds.rs:15`, tests `:327-332`). When synth playback is disabled the notification can use the system sound (`notifications.rs:753-760`).
- A native macOS status-bar panel shows current sessions and attention and can open the app (`references/diri/crates/diri-app/src/macos/menu_bar.rs:1`, `:52-191`, `:558`).

### Agent/provider coverage

The Rust Engine ships **20 manifests** in `references/diri/crates/diri-engine/manifests/`, with a test guarding catalog completeness (`references/diri/crates/diri-engine/src/detect/mod.rs:262`). All 20 also exist under the legacy Swift resource bundle, satisfying the repository instruction that this remain the parity reference.

| Manifest | First-class | Status authority | Resume | Rules |
|---|---:|---|---:|---:|
| aider | yes | screen | yes | 4 |
| amp | yes | screen | no | 6 |
| antigravity | yes | screen | yes | 3 |
| claude-code | yes | hooks | yes | 9 |
| codex | yes | screen + notify input | yes | 5 |
| copilot | yes | screen | yes | 2 |
| cursor | yes | screen | yes | 5 |
| devin | yes | screen | yes | 6 |
| droid | yes | screen | yes | 3 |
| gemini | yes | screen | yes | 5 |
| generic | no | process | no | 0 |
| grok | yes | screen | yes | 11 |
| hermes | yes | screen | yes | 7 |
| kilo | yes | screen | yes | 2 |
| kimi | yes | screen | yes | 6 |
| kiro | yes | screen | yes | 4 |
| opencode | yes | screen | yes | 3 |
| pi | no | process | yes | 0 |
| qoder | yes | screen | yes | 4 |
| shell | no | process | no | 0 |

The schema compiles regexes once, lowercases substring needles at load, sorts rules by descending priority, caches region text, and stops at first match (`references/diri/crates/diri-engine/src/detect/manifest.rs:41-79`, `:142-215`). Regions include OSC title/progress, whole recent screen, prompt-box body, and bottom non-empty lines. Blockers can capture bounded prompt excerpts. Claude receives hooks and MCP injection; Codex receives notify and MCP injection, as shown in `manifests/claude-code.json` and `manifests/codex.json`.

The optional `diri-node` is narrower: provider account/session APIs are first-party only for Claude and Codex (`references/diri/crates/diri-node/src/provider/claude.rs`, `provider/codex.rs`). It provides account profiles with separate config homes, device/browser login, SQLite usage, token-cost estimates, and transactional checkpoint move/fork handoff (`references/diri/crates/diri-node/src/service.rs:77-228`; CLI at `main.rs:98-119`, `:303-344`). It rejects public listeners and uses a constant-time token check (`server.rs:24-30`; `config.rs:125-145`). This node is optional and not required by the bootstrapped SSH Holder architecture (`AGENTS.md`).

### MCP and orchestration

The Rust MCP server exposes 13 tools: `spawn_agent`, `list_agents`, `get_status`, `send_prompt`, `wait_for_agent`, `read_output`, `release_agent`, `create_worktree`, `list_worktrees`, `remove_worktree`, `whoami`, `list_children`, and `wait_for_children` (`references/diri/crates/diri-engine/src/mcp/tools.rs:29-183`). Definitions can enumerate the complete manifest-derived agent kinds instead of a hard-coded five (`:40-58`, test `:232-245`).

This is exactly the product layer the user intends to replace. The useful transferable idea is not the tool list itself but the `ToolHost` boundary and typed definitions (`references/diri/crates/diri-engine/src/mcp/mod.rs:25-36`): preserve a provider-neutral command boundary if the new harness may later expose tools.

## Performance, concurrency, and persistence

### Client/UI state

`SessionStore` is a headless state machine; `StoreRuntime` is the async adapter (`references/diri/crates/diri-app/src/store/mod.rs:1-35`). The split is sound:

- state uses `Arc<SessionRecord>` to avoid full-record copies in snapshots;
- daemon events apply immediately but UI/menu publication is coalesced to 50 ms; terminal grids use an independent direct path (`:47-76`, `:141-149`, `:2044-2072`);
- background resource-only events do not wake GPUI or republish menu snapshots while inactive (`:2057-2069`);
- Tokio broadcast/watch channels have explicit capacities for detach/change/status and latest-only snapshots, though several action/effect channels remain unbounded (`:2032-2044`);
- disconnect/reconnect rehydrates catalog then session state and reapplies active/governor settings (`:2094-2153`);
- asynchronous remote directory results carry generations so slow replies cannot overwrite newer navigation (`:125-131`, `:2358-2377`);
- top-level views are cached after the 2026-08-06 audit, and store changes notify them explicitly (`references/diri/crates/diri-app/src/navigation.rs:113-115`; status in `references/diri/PERF-AUDIT.md:3-21`).

The packaged 0.2.0 measurement recorded 62.4 MB / 0.533% idle CPU at 1100×700 and 102.4 MB / 0.317% at 1800×1100. These are dated, not proof for current HEAD (`references/diri/PERF.md:3-19`). The actual release gate launches the packaged app in deterministic stress mode and enforces configurable defaults of 80 MB normal, 140 MB large, 0.75% mean and 1% peak idle CPU (`:100-144`). This is unusually strong performance hygiene for a small GPUI app.

Open performance risks explicitly retained by the source audit are unvirtualized sidebar rows, main-thread find scanning, command-palette candidate rebuilding, node transcript rescanning, attachment copies/unbounded channels, and read-only output-log disk hits (`references/diri/PERF-AUDIT.md:13-21`, `:94-116`, `:256-276`).

### Engine/session durability

Local sessions are holder-owned, not daemon-owned. A daemon/app crash or upgrade can adopt a still-running holder (`references/diri/README.md:11-16`; `references/diri/crates/diri-engine/src/holder/`). The engine stores:

- owner-only control/holder sockets and typed NDJSON control requests;
- a bounded output ring (4 MiB default) plus disk log (8 MiB engine default; holder protocol disk capacity 32 MiB) (`references/diri/crates/diri-engine/src/log.rs:38-42`; `holder/protocol.rs:37`);
- screen checkpoints compatible with the historical format (`references/diri/crates/diri-engine/src/checkpoint.rs`);
- state registry persisted via trailing-edge flusher (`references/diri/crates/diri-engine/src/registry.rs:20-70`);
- live terminal parsing/status even without an attached desktop, with no diff serialization while unattached under the remote baseline (`AGENTS.md`, performance invariants).

The attach protocol supplies a full grid seed then paced diffs, input/resize/scroll/ping, and slow-client reseeding (`references/diri/crates/diri-engine/src/attach.rs`; `references/diri/crates/diri-client/src/attachment.rs`). Protocol maximums include 16 MiB generic frames and 4 MiB control lines (`references/diri/crates/diri-proto/src/frames.rs:12`; `control.rs:8-11`).

### Remote execution

Current remote architecture is a bootstrapped `diri-remote` Helper over `ssh -T`, not tmux. The local Engine retains session/project/orchestration authority; one independent remote Holder owns one PTY/process tree/grid/log/controller lease (`AGENTS.md`; `references/diri/REMOTE_PORT.md:95-164`, `:324-468`). Notable implementation quality:

- exact packaged target selection, length/SHA-256/build/protocol verification, nonce upload, atomic activation, coexistence of versions (`references/diri/crates/diri-engine/src/remote/bootstrap.rs:11-276`; `remote/manager.rs:62-160`);
- fixed OpenSSH channel construction and finite ControlMaster acceleration (`remote/ssh.rs:15-200`);
- structured argv/cwd/environment over a versioned binary protocol, with strict caps on arguments, environment, frames, grid cells, and directory results (`references/diri/crates/diri-proto/src/remote_pty.rs:19-31`, `:51-158`);
- owner-only paths/files, symlink rejection, token authentication, session incarnation, controller epoch, and capability validation (`references/diri/crates/diri-remote/src/paths.rs:105-198`; `state.rs:109-182`; `holder.rs:874-963`);
- measured persistence classification (`native-detach`, `user-supervisor`, `non-persistent`) rather than assuming logout survival (`remote_pty.rs:276-306`; `references/diri/REMOTE_PORT.md:355-383`);
- CI builds/runs the Helper on Linux x86_64/aarch64 musl and macOS arm64 and performs a real ordinary-user SSH detach/reconnect soak (`.github/workflows/ci.yml`, `remote-helper-native` and `remote-ssh-soak` jobs).

This is excellent engineering but mostly removable for the user's current local-only goal. Keep only abstractions that the new harness can use: structured launch specs, controller/session identities, bounded snapshots/diffs, and provider adapters.

## Architecture and module inventory

The Rust workspace pins edition 2024 / Rust 1.95 and a precise Zed GPUI revision `dc2a339…`; it patches `gpui_macos` locally to avoid full-window path/MSAA allocations and substitutes an Apache no-op tracing shim (`references/diri/Cargo.toml:1-73`; `references/diri/README.md:43-56`). Approximate Rust production+test line counts are included to show weight, not quality.

| Crate | Files / lines | Responsibility and seam quality |
|---|---:|---|
| `diri-app` | 58 / 43,860 | GPUI composition, app state, sidebar, terminal host, inspector, navigation, settings, macOS integration, usage. Richest asset; also most coupled and largest files. Depends on client/proto/term/ui/updater/usage, **not engine** (`references/diri/crates/diri-app/Cargo.toml`). |
| `diri-client` | 6 / 2,146 | Reconnecting control/attach client and optional node client. Good replaceable boundary, but methods mirror orchestrator protocol. |
| `diri-engine` | 66 / 27,440 | Session lifecycle, registry, PTY holders, control dispatch, detection, status, Git/history/artifacts/browser/governor, remote bootstrap, MCP. Deep functionality but not needed as UI base wholesale. |
| `diri-node` | 12 / 3,480 | Optional Claude/Codex accounts, provider APIs, usage ledger, checkpoint handoff, private TCP service. Independent enhancement, not desktop core. |
| `dirijor-mcp` | 1 / 221 | Thin stdio binary around MCP server/registry client. Remove with orchestration. |
| `diri-proto` | 11 / 5,023 | Shared IDs/models, typed control methods, grid codec, host/node and Remote Helper protocols. Stable but contains both reusable terminal grid types and product-specific session schema. |
| `diri-pty` | 2 / 385 | Unix PTY/process-group abstraction. Small, reusable, platform seam. |
| `diri-remote` | 14 / 5,853 | Remote Helper/Holder, state, environment, output, persistence, directories. Excellent but optional for local harness. |
| `diri-terminal-state` | 1 / 1,071 | Headless Alacritty parser/grid/snapshot/diff shared by engine and remote. Deep reusable module despite single file. |
| `diri-term` | 12 / 5,459 | GPUI terminal renderer/input/scrollback/find/selection/theme. Best isolated user-facing module. |
| `diri-ui` | 8 / 2,636 | Tokens, components, icons, branding, status glyphs, SVG parser. Strong reusable design-system nucleus. |
| `diri-usage` | 1 / 151 | Pure Claude/OpenAI cost estimates. Tiny and reusable only if same providers remain. |
| `diri-updater` | 8 / 1,701 | Feed/network/codesign/bundle/install/version. Deep self-contained macOS updater. |

Other repository trees:

- `Sources/`: retired/shipping Swift engine/client/protocol/CLI/MCP/holder/detection/Git modules. It is not the remote-design baseline, but its 20 manifests remain parity reference. Do not base new harness architecture on it (`AGENTS.md`).
- `Tests/`: broad Swift protocol, detection, daemon, core, and CLI suites; useful compatibility evidence but not Rust architecture authority.
- `sidecar/`: Node/Playwright browser control (`server.js`, `browser.js`), used by engine `test.run`/`browser.act` through `diri-engine/src/browser.rs`.
- `references/diri/vendor/gpui_macos`: pinned local renderer patch; valuable performance fix but upgrade burden.
- `references/diri/vendor/ztracing*`: licensing-compatible no-op shim required by pinned GPUI source.
- `references/diri/scripts/`: development bundle, packaging, updater publication, performance gates, Remote Helper build/acceptance/perf/SSH soak.
- `docs/` and root governance/security/release files: user docs, security model, contribution and supply-chain guidance.

## Interface depth, locality, and maintainability

### Deep, reusable modules worth keeping

1. **`diri-term` + `diri-terminal-state`.** Compact public models hide terminal parsing, shaping, caching, selection, modes, and fetch policy. `ScrollbackFetcher` is a genuine adapter seam.
2. **`diri-ui`.** A small public vocabulary—semantic colors, typography, metrics, icons, branded status, surfaces—covers a large visual effect. Assets are embedded and gallery/test instructions are explicit (`references/diri/crates/diri-ui/README.md`).
3. **`diri-updater`.** `Updater::check/download/install` hides host pinning, hash/size, code signature/team/bundle ID/notarization/version checks, staging, and rollback (`references/diri/crates/diri-updater/src/lib.rs:12-18`, `:127-183`).
4. **Headless store + runtime adapter.** Pure `SessionStore` transitions are testable without GPUI/daemon; `StoreRuntime::inert` supports previews (`references/diri/crates/diri-app/src/store/mod.rs:2000-2024`). Preserve the pattern even if the domain changes.
5. **Pure seam/switcher/query models.** Small state machines isolate subtle UX and are heavily unit-tested (`seam.rs`, `switcher.rs`, `query_editor.rs`, `composer.rs`).
6. **Structured manifest catalog.** If the new harness still supports multiple agent providers, data-driven launch/resume/approve/deny/status capability is substantially better than provider switches scattered through UI.

### Concentrated modules and leaky boundaries

- `diri-app/src/inspector.rs` (4,596), `sidebar/view.rs` (4,295), `surface_shell.rs` (4,171), and `terminal_pane.rs` (3,931) are present-state maintenance hotspots. Each mixes rendering, input, async task coordination, and domain actions. They are local enough to navigate but not deep interfaces.
- `diri-engine/src/control.rs` (3,644) is a broad RPC router with method implementations and launch readiness/prompt policy. `registry.rs` (1,475) mixes persistence and live-session authority. These are irrelevant if orchestration is removed but expensive to adapt incrementally.
- The app imports `diri_proto::SessionRecord` throughout. That record combines presentation, lifecycle, Git/worktree, remote persistence, memory, artifacts, PR, ports, parent lineage, and foreground provider (`references/diri/crates/diri-proto/src/model.rs:643-694`). It is convenient for the existing product but too wide as a long-term harness domain object.
- macOS integrations are properly cfg-gated (`diri-app/src/macos/` and target dependencies), but ordinary app rendering still goes through an SF Symbols compatibility bridge in many locations while `diri-ui` documents Diri Line SVGs as the target system. This is an incomplete icon migration, not a functional defect.

## Orchestrator coupling and realistic removal cost

### Low-coupling assets: keep almost unchanged

- `diri-ui`, icons, brand rasterization, semantic themes, floating surfaces, motion/state glyph primitives.
- `diri-term`, `diri-terminal-state`, `diri-pty` if the new loop is terminal-backed.
- `query_editor`, `composer`, `seam`, `switcher`, much of `navigation`/`quick_open`/`fuzzy`.
- `code_intelligence`, read-only `code_viewer`, Markdown parser/view, unified diff parser/view, and most `git_review` (local mode).
- window restoration, split/side-panel resizing, dev identity, fonts, macOS menu/notification wrappers, updater.

### Medium coupling: retain UX, replace models/actions

- Sidebar view/projection: replace `SessionRecord`, attention lanes, agent kinds, host/worktree badges, and spawn/archive/resume effects with a new `WorkspaceItem`/`Conversation` model.
- Inspector: keep tabs, diff/code/artifact visual machinery; replace selected-session lookup, `send_prompt`, remote limitations, and orchestrator artifacts with harness commands.
- Launcher/palette/history: keep fuzzy UI and picker state; replace manifest agent catalog and `SessionSpawnParams`.
- Notifications/sounds/menu bar: keep policy and native bridge; feed it new harness state transitions and safe action commands.
- Usage: retain SQLite/incremental watcher only if provider transcript formats and local accounting remain relevant.

### High coupling: replace or delete

- `StoreRuntime` daemon connection/effect executor (`diri-app/src/store/mod.rs:2027-2411`) and most `DaemonClient` calls.
- `diri-engine`, `dirijor-mcp`, `diri-remote`, Remote Helper protocol, holder adoption, status detection, host migration, node checkpoint handoff—unless the new harness wants those exact capabilities.
- Wide `diri_proto::SessionRecord` and control method catalog. Keep `GridUpdate`/terminal codecs in a smaller protocol crate or move them to `diri-term`.
- daemon launch/upgrade identity logic (`diri-app/src/daemon_launch.rs`) once the new loop is in-process.

**Estimated conceptual effort:** medium-high. The mechanical process boundary is clean, but the product vocabulary is not neutral. A safe conversion should introduce a new domain interface first, adapt the existing daemon backend to it, move views to the new interface, and only then replace/delete the daemon. Directly deleting engine crates first would leave the app without authoritative state and make UI regression harder to diagnose.

## DX, build, tests, and documentation maturity

Strengths:

- Exact Rust and GPUI pins; `Cargo.lock` committed; formatting/Clippy/test/release gates documented (`AGENTS.md`; `references/diri/README.md:43-65`).
- `scripts/dev.sh` creates a commit-specific throwaway app name, bundle ID, title, icon, and in-window build marker while sharing real app support/session state; it strips inherited agent-session variables that would interfere (`references/diri/README.md:58-71`).
- Deterministic inert sidebar fixtures and a `diri-ui` gallery shorten visual iteration.
- Tests cover pure state transitions, GPUI test contexts, real temporary Git repositories, PTYs, holders, control sockets, remote protocols, updater helper rollback, parsing, performance invariants, and security limits.
- Release scripts package a universal macOS app, cross-build three helpers, verify bundle contents/signatures, notarize/staple, gate performance, and publish guarded assets (`references/diri/scripts/package.sh`, `release.sh`, `.github/workflows/ci.yml`).
- Security guidance is unusually concrete: owner-only state, fail-closed protocol/capability/identity, no secret logging, structured argv, no elevation, signed update verification (`AGENTS.md`; `docs/SECURITY-MODEL.md`; `references/diri/UPDATING.md`).

Costs/risks:

- First GPUI build is heavy and tied to a future Rust 1.95 pin and exact 2026 Zed commit. Updating GPUI also requires maintaining/testing the vendored `gpui_macos` patch.
- No current-history signal is available from this shallow/squashed checkout. Maturity claims rely on source/tests/CI, not longitudinal commit quality.
- Documentation contradicts current architecture in user-visible places. Anyone modifying remote/session foundations must read `AGENTS.md` and `REMOTE_PORT.md`, not infer from README/PORT.
- The Windows checkout could verify format only; full workspace compilation/testing remains to be independently established on macOS/Linux.
- CI comments document historical Swift test starvation requiring serial execution (`.github/workflows/ci.yml`, engine Test step). This is mostly legacy if Swift is removed, but shows the repository carries two generations of architecture.
- Some feature claims are historical measurements. `PERF.md` explicitly says dated numbers are context rather than current proof (`references/diri/PERF.md:3-6`).

## Maturity and product risks that matter for the new harness

1. **Terminal-first product assumption.** The renderer/workspace is excellent, but a transcript-first harness must add rich message blocks, streaming model state, edits, approvals, attachments, citations, tool timelines, and composer semantics above/beside the terminal.
2. **Wide session model.** New harness concepts will be tempted into the already-wide `SessionRecord`, increasing coupling. Establish a new domain language early.
3. **Coordinator file growth.** Extending `inspector.rs`, `surface_shell.rs`, or `terminal_pane.rs` without tab/presenter extraction will make every feature slower to reason about.
4. **Doc drift.** A rewrite could accidentally revive retired tmux/Swift assumptions. Delete or quarantine legacy docs/code once the new base decision is made.
5. **Mac-native polish is partly platform code.** Native menu bar, notifications, SF Symbols, visual-effect views, updater trust, and GPUI renderer patch are assets for the target experience but increase platform-specific maintenance.
6. **Remote and node breadth can distract.** These are deeply engineered but explicitly lower priority for the user's current goal. Carrying them through a domain rewrite would consume effort without improving the local daily UX.
7. **No LSP/editor substrate.** Code intelligence is heuristic indexing and lexical highlighting, not an editable buffer/project/LSP system (`code_intelligence.rs`, `code_viewer.rs`).
8. **No verified multi-window model.** Source centers on one main `RootView` and restored main window. If the new harness wants detachable conversations/workspaces, treat multi-window state as new work.

## Diri implementations most worth porting even if it is not chosen

These are the repository's strongest, relatively self-contained contributions:

1. **Settled-geometry seam animation** — `references/diri/crates/diri-app/src/seam.rs` plus `RootView::begin_sidebar_slide`/`begin_inspector_slide`. Refined motion without resize churn.
2. **Terminal damage/shape/scrollback architecture** — `diri-term::{buffer,element,scrollback,repaint}`. Especially absolute-row caches and the `ScrollbackFetcher` seam.
3. **Command-click source references** — `TerminalReference` parsing in `diri-term/src/element.rs:29-32`, `:1384-1460` connected to `CodeIntelligence::open_reference` and `CodeViewer`.
4. **Native review cockpit** — `diff.rs`, `git_review.rs`, `review_prompt.rs`, and Inspector Review tab. File/hunk stage/unstage/discard and contextual “ask agent” prompts are unusually complete.
5. **Attention model and safe actionable notifications** — `SessionRecord::attention`, `notifications.rs`, `macos/notifier.rs`; quick approve only when a manifest declares verified keystrokes.
6. **Deterministic sidebar fixtures and inert runtime** — `sidebar/fixture.rs` + `StoreRuntime::inert`; excellent for iterative UI work.
7. **Ctrl-Tab plus board/list overview state machines** — `switcher.rs` and `session_surfaces.rs`; clean keyboard semantics with cancellation and bulk selection.
8. **Clipboard image path flow** — `terminal_pane.rs:1327-1380` + `clipboard_transfer.rs`; a small, delightful agent-workflow feature.
9. **Artifact/PR/port toolbar prioritization** — `TerminalPane` chip projection and Inspector artifact detail; keeps high-value links one click away.
10. **Manual, trust-anchored updater with rollback** — `diri-updater`; checks HTTPS host, size/hash, exact promised version, Developer ID/team/bundle ID/notarization, then swaps via helper and restores old bundle on failure (`references/diri/UPDATING.md:16-30`, `:59-73`).
11. **Event-driven usage scanning** — app usage ledger stores validated append offsets and refreshes after filesystem/store changes rather than timers (`references/diri/PERF.md:68-79`; `diri-app/src/usage/store.rs`).
12. **Data-driven provider manifest catalog** — launch/resume/env scrub/injection/approve/deny/status in JSON, with completeness regression test.
13. **First measured client geometry for deferred launch** — `diri-engine/src/session.rs:797-897`; prevents TUI startup at bogus default width and safely queues early input.
14. **Remote slow-client snapshot recovery and controller epoch** — `diri-proto/src/remote_pty.rs` + `diri-remote/src/holder.rs`; useful if remote returns later.
15. **Dev bundle identity** — `scripts/dev.sh` and `diri-app/src/dev_build.rs`; makes simultaneous installed/dev use visually obvious.

## Recommended extraction plan if Diri becomes the base

1. **Freeze visual behavior before domain work.** Add screenshot/golden captures for typical/stress/empty/artifacts, command palette, launcher, overview, settings, inspector tabs, terminal reconnect/exit, and close dialogs. Existing deterministic fixtures make this tractable.
2. **Define a harness-neutral domain.** Separate `Workspace`, `Conversation`, `Run`, `Provider`, `Attention`, `Artifact`, and `TerminalHandle`. Do not reuse the current `SessionRecord` as the new aggregate merely because views already accept it.
3. **Introduce a `WorkspaceBackend` boundary.** Mirror what views actually need: snapshot subscription, select/open/close/rename/archive, send input/message, attach terminal, load diff/code/artifacts, and execute safe actions. Implement it first with an adapter over `StoreRuntime`/`DaemonClient` so the UI stays live.
4. **Move UI projections off `SessionRecord`.** Start with sidebar projection and inspector selection. Convert wide protocol records into small immutable view models; keep `Arc` snapshots and 50 ms publication policy.
5. **Choose the primary surface.** For terminal-first, preserve `TerminalPane` and replace only transport. For transcript-first, make a new conversation surface beside the retained terminal and use the existing Markdown, composer/query, code, diff, artifact, and notification primitives.
6. **Split hotspots before feature expansion.** Extract Inspector tab controllers/models, remote settings, launcher state, and terminal-toolbar projection. Keep pure state in small modules and GPUI rendering thin.
7. **Replace orchestration backend.** Add the new provider/harness loop behind `WorkspaceBackend`; only after parity delete daemon launch, MCP, remote/node/holder/status-detection code that is genuinely unused.
8. **Shrink protocol ownership.** Move reusable `GridCell/GridUpdate` and terminal modes into a terminal protocol/core crate; remove orchestrator-only methods/models from the app dependency graph.
9. **Retain the best operational pieces.** Keep updater, dev bundle, perf gate, security path rules, UI gallery, fixture previews, and narrow CI gates. Update stale README/PORT/remote docs immediately when the old architecture is removed.
10. **Then import competitors' unique strengths.** Diri's stable seams for this are the design system, inspector tabs, navigation overlay, store projections, and backend adapter—not direct edits to the existing daemon protocol.

## Bottom line

Diri is best understood as a **terminal-native coding workspace with unusually rich surrounding product UX**, not as a neutral shell. It is already close to the desired Zed/Linear/Raycast-style compact desktop feel, and its terminal, review, navigation, notification, updater, fixture, and motion implementations provide a high ceiling. The architecture is sufficiently separated to replace the backend without forking the engine into the UI, but the existing domain language pervades the app, so successful reuse depends on inserting a neutral backend/domain seam before deleting orchestration.

Choose Diri as the base if the comparison confirms that its terminal-centric central surface is acceptable or if the team is willing to build a new transcript/editor surface. Do not choose it merely to obtain GPUI scaffolding: the value is the complete workspace UX, and extracting that value requires preserving its small state machines and deep crates while deliberately retiring the wide orchestrator session model.
