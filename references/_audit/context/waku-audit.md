# Waku audit: candidate GPUI base for a personal native coding harness

**Repository audited:** Donor repository `references/waku/` at `925c753` (`Add GitHub test workflow`)  
**Audit date:** 2026-08-12  
**Evidence policy:** checked-out source, manifests, first-party docs, tests, migrations, scripts, and local Git history only. No claims below rely on the marketing site as an independent authority. Paths are relative to the workspace root.

## Executive verdict

Waku is an exceptionally feature-rich **native macOS full-workspace client**, not merely a chat shell. It already combines a virtualized agent transcript, full text input and lightweight editor, file tree, syntax-highlighted diff review, native terminal, embedded browser, Git branch/worktree/checkpoint/commit/push flows, searchable history, drafts and attachments, usage analytics, skills management, system notifications, Sparkle updates, macOS vibrancy, and computer use. Its strongest traits for the proposed personal harness are:

- unusually disciplined frame-path performance and state caching;
- a coherent, restrained native visual system with good focus and motion details;
- deep standalone modules for terminal, input, Markdown, persistence, diffing, checkpoints, browser, and query caching;
- broad test coverage of subtle transcript, persistence, keyboard, streaming, Git, and native-view behavior;
- provider protocols already normalized into a single event vocabulary, which is a useful model for a replacement harness seam.

The cost is architectural concentration. `Waku` is a 2,407-line root entity with a very wide state surface (`references/waku/src/app.rs:798`), and most feature files extend it with `impl Waku`. Provider/orchestrator concepts occur in 24 source files; 249 provider/runtime-related references occur across the app layer. The existing driver seam is real—six adapters implement `DriverControl`—but is incomplete: branching, rewind, title generation, model discovery, usage, and some computer-use setup also route through provider-specific helpers and `ProviderKind` predicates outside the seam (`references/waku/src/driver/mod.rs:132`, `references/waku/src/model.rs:9`, and the candid analysis in `references/waku/docs/providers.md:682`). Replacing orchestration is therefore **medium-to-high effort**, not a clean deletion of `src/driver`.

**Candidate score: 8.4/10 as a full-workspace UI/UX base; 6.5/10 for immediate harness substitution.** If the final comparison favors feature richness, native polish, and performance over minimal replacement cost, Waku deserves to be a leading base. If Waku is selected, first deepen one harness interface around session lifecycle, canonical events, permissions, usage, branch/rewind, and capabilities; only then remove the seven provider adapters.

## Evidence and inventory

The native application is one Rust 2024 package, version `0.0.10`, GPL-3.0-only (`references/waku/Cargo.toml:1`). The checkout contains **82 Rust/JavaScript source files and about 84,483 source lines** under `references/waku/src`, plus a 4,013-line Swift computer-use helper, a 1,019-line mock-session seeder, release tooling, and a separate marketing website. Largest native modules are `app/right_panel.rs` (4,273 lines), `persistence.rs` (3,256), `model.rs` (3,226), `input.rs` (3,051), `app/usage_page.rs` (2,993), `driver/codex.rs` (2,956), `app/composer.rs` (2,819), and `app/runtime.rs` (2,770). This is not a small codebase despite the compact file count.

### Directory and manifest inventory

| Area | Primary evidence | What it owns |
| --- | --- | --- |
| Entry/platform | `references/waku/src/main.rs`, `platform.rs`, `theme.rs`, `assets.rs`, `resources/Info.plist`, `build.rs` | one main window, native menus/keybindings, macOS titlebar/sidebar material, notifications, appearance and reduce-motion integration, embedded assets/fonts |
| Application/UI | `references/waku/src/app.rs`, `references/waku/src/app/*.rs` | root state entity plus composer, sidebar, transcript, right panel, settings, palette, branches, Git dialog, usage, skills, streaming, drafts, and background work |
| Reusable UI | `references/waku/src/ui/*.rs`, `input.rs` | menus/popovers, scrollbar, tooltip, text field, full rope-backed multiline input/editor with IME, selections, history, syntax/search painting |
| Content rendering | `references/waku/src/md/*.rs`, `app/components.rs`, `app/transcript*.rs` | Markdown parse/mend/highlight/render/selection, messages, activities, transcript virtualization/folding/navigation |
| Workspace tools | `references/waku/src/terminal.rs`, `browser.rs`, `review_diff.rs`, `git_branch.rs`, `git_commit.rs`, `checkpoint.rs`, `worktree.rs`, `projectless.rs` | native PTY terminal, WKWebView browser, file/diff/editor surfaces, Git state and isolated workspaces |
| Harness/orchestration | `references/waku/src/driver/*.rs`, `model.rs`, `model_catalog.rs`, `*_session.rs`, `composer_complete.rs` | seven provider identities, six transports, canonical events/activity, resume/fork/rewind, models and slash commands |
| State/data | `references/waku/src/persistence.rs`, `blob_store.rs`, `db/schema.ts`, `db/migrations/*.sql`, `query.rs` | SQLite + JSON settings/drafts, lazy transcript hydration, attachment blobs, generation-safe caches |
| Usage/telemetry | `references/waku/src/usage.rs`, `usage_history.rs`, `analytics.rs` | plan quota retrieval, local Codex/Claude usage scans and cost aggregation, opt-in Umami telemetry |
| Computer use | `references/waku/src/computer_use.rs`, `js_repl.rs`, `driver/computer_use.rs`, `driver/support.rs`, `resources/computer-use/*` | bundled persistent QuickJS MCP, native Swift accessibility/screen helper, process monitoring and provider injection |
| Distribution/DX | `references/waku/scripts/*`, `.github/workflows/test.yml`, `CONTRIBUTING.md`, `RELEASING.md`, `CHANGELOG.md`, `.cargo/config.toml` | Bun dev watcher, signed app bundle, Sparkle appcast/release, CI, migrations, mock data |
| Website | `references/waku/website/*` | Vite/React/TanStack Router/Cloudflare marketing site; independent of native runtime |

Dependencies are intentionally compact for a rich app: GPUI and `gpui_platform` from a custom `egoist/zed` branch, `alacritty_terminal`, `wry`, bundled `rusqlite`, `ropey`, `pulldown-cmark`, `rquickjs`, `smol`, `crossbeam-channel`, and direct Objective-C framework bindings (`references/waku/Cargo.toml:9-107`). Release uses thin LTO, one codegen unit, and stripping; dev optimizes app code at level 1 and dependencies at level 2 to keep GPUI shaping/layout usable (`references/waku/Cargo.toml:109-121`).

## User-visible product surface

### Window chrome, information architecture, navigation

Waku opens one centered 1380×880 window with a 980×680 minimum, transparent titlebar, custom traffic-light position, blurred background, and app-owned dragging (`references/waku/src/main.rs:217-240`). The root layout is a resizable three-column workspace: translucent sidebar, central conversation/composer, and tabbed right panel (`references/waku/src/app/render.rs:73-210`). Width fitting explicitly protects central content and editor usability as the window narrows (`references/waku/src/app.rs:359-465`; tests at `references/waku/src/app/tests.rs:405-440`).

The sidebar includes new-task/project actions, search/history, grouped sessions (Today, Yesterday, Previous 7 Days, Previous 30 Days, Older), collapsible date groups, relative timestamps, provider/status identity, inline rename/delete, project selection, settings and an animated updater affordance (`references/waku/src/app/sidebar.rs:22-209`, `394-671`, `748-1188`). Session back/forward history works like browser navigation and also maps to mouse navigation buttons (`references/waku/src/app/sessions.rs:463-521`; tests `references/waku/src/app/tests.rs:225-259`). A projectless task creates a dated private workspace rather than forcing a project choice (`references/waku/src/projectless.rs:1-139`, `references/waku/src/app/sessions.rs:1058`).

The `Cmd-K` palette merges actions, settings pages, task metadata, and full message-content search. Fuzzy ranking runs locally; SQLite message search is asynchronous, and cached results remain on screen while a newer query settles (`references/waku/src/app/command_palette.rs:294-510`, `512-935`; `references/waku/src/persistence.rs:648-771`). This is a particularly strong full-workspace navigation implementation worth preserving.

There is a single application window: the only `open_window` call is `references/waku/src/main.rs:219`, and reopen activates the first existing window (`references/waku/src/main.rs:111-126`). There are no project-window or editor split abstractions in the source.

### Composer and prompting details

The central composer provides provider/model selection, favorite models, model search grouped by provider, reasoning effort and service tier controls, runtime access mode, Build/Plan interaction mode, branch/worktree selection, slash-command completion, `@` file mention completion, attachments, and a workspace footer (`references/waku/src/app/composer.rs:501-1339`, `1340-1679`, `1781-2627`; `references/waku/src/app/autocomplete.rs`; `references/waku/src/composer_complete.rs`). Provider binaries and models are probed in the background, with path overrides and enable/disable controls in Settings (`references/waku/src/model_catalog.rs`; `references/waku/src/app/settings.rs:720-1205`).

Files can be dragged from Finder or pasted from the clipboard. Images render as thumbnails, open in a modal preview, can be revealed in Finder, and are deduplicated into an atomic blob store; ordinary files become chips and provider-facing path mentions while preserving cleaner display text (`references/waku/src/app/composer.rs:1340-1679`, `references/waku/src/app/image_preview.rs`, `references/waku/src/blob_store.rs:94-205`, `references/waku/src/model.rs:1198-1264`). Drafts, including attachments, are saved per session or empty task with debounced generation-safe atomic writes (`references/waku/src/app/drafts.rs:178-214`, `references/waku/src/persistence.rs:75-239`).

During a running turn, plain Enter creates a visible queued follow-up; each chip is editable by clicking and independently removable. `Cmd-Enter` attempts a provider-native live steer and restores the message if rejected (`references/waku/src/app/composer.rs:1680-1780`; `references/waku/src/app/runtime.rs`; `references/waku/docs/providers.md:28-38`). Escape uses a deliberate two-press, expiring confirmation before stopping a turn, avoiding accidental cancellation (`references/waku/src/app/sessions.rs:535-613`; test `references/waku/src/app/tests.rs:78`).

### Transcript and activity UX

The transcript is a GPUI virtualized `ListState`, not a long flex tree (`references/waku/src/app.rs:1146-1151`, `1746-1750`; `references/waku/src/app/transcript_view.rs:105-256`). It renders user/assistant messages, streaming text, reasoning, commands, file edits, searches, plans, generic tools, approvals, images and provider citations through canonical `ActivityItem`/`DriverEvent` types (`references/waku/src/model.rs:1267-1725`, `1377-1439`). Markdown has in-house parsing, streaming mend, syntax highlighting, tables/lists/code/links, selection and clipboard behavior (`references/waku/src/md/*`).

Settled work is folded above the final answer; running work stays ordered and visible. Disclosure contents separate arguments, output, images, and file changes, with contextual titles and copy affordances (`references/waku/src/app/transcript.rs:878-1125`, `references/waku/src/app/transcript_view.rs:1351-1832`, `references/waku/src/app/components.rs:809-1135`). Changed files attach to the terminal response footer and open a per-turn checkpoint diff. User messages offer edit/rewind/branch actions; assistant messages offer copy and branch-through-this-turn actions (`references/waku/src/app/transcript_view.rs:761-887`, `1074-1349`).

Scroll anchoring is unusually considered: new turns can pin their prompt near the viewport top, streaming splices preserve row identity and scroll position, a bottom button appears only when the tail is below the viewport, and disclosures do not force unmeasurable scrolls (`references/waku/src/app/transcript.rs:647-877`; tests `references/waku/src/app/tests.rs:443-583`, `815-905`). A compact conversation navigation rail appears only for sufficiently long transcripts, samples ticks when all turns cannot fit, enlarges nearby ticks on hover, previews prompt/latest response, and is fully arrow/Home/End/Enter keyboard operable (`references/waku/src/app/transcript.rs:385-566`; `references/waku/src/app/transcript_view.rs:341-650`; tests `references/waku/src/app/tests.rs:271-404`). These are distinctive details worth porting if another base wins.

Task completion can issue an immediate macOS notification carrying a stable task tag; clicking it activates and selects the task, then dismisses the notification (`references/waku/src/platform.rs:80-129`, `references/waku/src/main.rs:244-260`, `references/waku/src/app/sessions.rs:11`). Toasts pause dismissal on hover, preserve a readable remainder, expose icon plus color, and have keyboard dismissal (`references/waku/src/app.rs:1380-1518`, `references/waku/src/app/render.rs:214-318`).

### Full workspace right panel

The tabbed right panel is Waku's strongest differentiator. Its surfaces are Files, Diff, individual editable files, multiple terminals, multiple browsers, and background process/subagent details (`references/waku/src/app/right_panel.rs:682-776`). Files/Diff are singleton surfaces, each file is reusable, while browser and terminal requests create new tabs. Tabs horizontally scroll, reveal selection, and fade only toward hidden content; active surface and scroll/selection state are isolated per session (`references/waku/src/app/right_panel.rs:762-899`, `1463-1801`; tests `1344-1458`).

The file browser uses an asynchronously cached working-tree snapshot and only descends into expanded folders. The editor is a real rope-backed `ComposerInput` in code-editor mode with syntax coloring, selection, IME, undo/redo and `Cmd-S`; clean files reload when the app regains focus, dirty buffers are protected (`references/waku/src/app/right_panel.rs:2369-2968`, `references/waku/src/input.rs:497-2318`). Find/replace supports case sensitivity, whole word, regex, wraparound next/previous, replacement capture expansion and Replace All with conventional keys (`references/waku/src/app/file_search.rs:67-1127`; `references/waku/src/main.rs:181-193`). This is useful for small edits but not a full IDE: repository search finds no LSP/language-server, diagnostics, completion, refactor, symbol index, debugger, or split-editor implementation.

Diff review supports working tree, last turn, and branch-base sources; file-tree filtering; syntax highlighting; additions/deletions; stable snapshots; collapsed context; and directional or count expansion of 100-line gaps (`references/waku/src/review_diff.rs:35-283`, `414-837`; `references/waku/src/app/right_panel.rs:2969-4273`). The last-turn source uses captured checkpoint refs instead of mutable disk state (`references/waku/src/review_diff.rs:1126-1219`).

The terminal is a substantial native emulator around `alacritty_terminal`: PTY launch/resize/drop, scrollback, selection/copy/paste/select-all, bracketed paste, modified control/function/cursor keys, cursor blink/focus style, ANSI colors, OSC8 and plain URL/path detection, wrapped links, and click-through to browser/editor (`references/waku/src/terminal.rs:158-403`, `559-1235`, `1267-1649`). The browser is a real WKWebView with omnibox URL/search resolution, native focus reconciliation, back/forward/reload/hard reload/stop, progress, developer tools, external open, downloads with collision-free filenames, start/error states, and a snapshot fallback while GPUI overlays cover the child native view (`references/waku/src/browser.rs:389-1291`, `1389-1485`). A custom GPUI fork is pinned specifically so layered GPUI menus/tooltips composite above the webview (`references/waku/Cargo.toml:15-20`), increasing both polish and maintenance risk.

### Git, worktrees, checkpoints, commits

Users can inspect/change/create branches, see ahead/behind and worktree line counts, and create per-task isolated worktrees from the default branch with safe collision-resistant prompt slugs (`references/waku/src/git_branch.rs:14-197`; `references/waku/src/worktree.rs:19-250`; `references/waku/src/app/branches.rs`). New task preparation and pre-turn checkpoints run off-thread before the provider starts (`references/waku/src/app.rs:481-516`; `references/waku/src/app/runtime.rs`).

Every turn can receive hidden Git refs for its exact starting and ending state. Capture uses a temporary index so it does not alter the user's staging area, handles untracked files and branch switches, batches ref operations, and can restore workspace state for rewind (`references/waku/src/checkpoint.rs:24-216`, `217-448`; tests `790-1094`). Provider conversation rollback/fork is then coordinated with the workspace checkpoint. This coupling is complicated but highly valuable for a harness.

The commit dialog inspects staged/unstaged counts, optionally includes unstaged files, generates a message by invoking an installed agent, commits, and pushes with upstream setup; operations persist beyond closing the modal (`references/waku/src/git_commit.rs:27-176`, `178-609`; `references/waku/src/app/commit_dialog.rs:100-475`). It is not a general source-control client: verified public operations cover inspect/branch checkout/create/commit/push/checkpoint restore; there is no user-facing per-file stage/unstage, pull, fetch, merge, rebase, stash, conflict editor, or history graph implementation.

### Settings, skills, usage, updates, localization

Settings has searchable keyboard-navigable pages for General, Appearance, Providers, Skills, Usage, and Computer Use (`references/waku/src/app/settings.rs:1-92`). General controls analytics and automatic updates; Appearance offers System/Light/Dark and language; Providers detects binaries, supports overrides and enablement; Computer Use explains and requests/revokes macOS permissions (`references/waku/src/app/settings.rs:389-1640`). Localization includes English, Japanese, and Simplified Chinese (`references/waku/locales/app.yml`, `ja.yml`, `zh-CN.yml`), and changing locale rebuilds native menus (`references/waku/src/main.rs:276-344`, `references/waku/src/i18n.rs`).

Skills scans multiple Claude/Codex/Cursor/OpenCode/Pi-style user and project roots, deduplicates copies, reports size/source/scope/update time, previews Markdown, toggles enablement without deleting live skill files, and supports deletion with confirmation (`references/waku/src/skills.rs:1-527`, `references/waku/src/app/skills_page.rs`). This implementation is useful beyond the current provider set if the new harness retains filesystem-discovered instruction packages.

Usage has two layers. A compact panel fetches provider plan/rate-limit windows for Claude, Codex, OpenCode Go, and Grok (`references/waku/src/usage.rs:35-495`; `references/waku/src/app/usage_meter.rs`). The full Usage page scans local Codex and Claude history, caches pricing, aggregates tokens/cost by day/month/provider/model/project, supports windows and cost/token ranking, charts monotone curves, and presents quality/coverage notices (`references/waku/src/usage_history.rs:363-1253`; `references/waku/src/app/usage_page.rs`). This is unusually complete, though not provider-neutral: history scanners currently support two ecosystems.

Sparkle is dynamically loaded from the bundled release app; scheduled checks surface a native Waku sidebar status while manual checks use standard Sparkle UI. Release scripts derive notes from `CHANGELOG.md`, build/sign/notarize, generate appcasts, and publish (`references/waku/src/updater.rs`, `references/waku/scripts/release.ts`, `references/waku/scripts/appcast.ts`, `references/waku/RELEASING.md`). Non-macOS updater is only a stub (`references/waku/src/updater.rs:814-849`).

## Visual language, interaction polish, motion, accessibility

The visual system is a small explicit `Theme` interface: graphite surfaces, neutral selection/hover layers, coral reserved for brand/live activity, semantic warning/success/danger, matched dark/light palettes, system-following appearance, native titlebar synchronization, and macOS Sidebar vibrancy (`references/waku/src/theme.rs:29-231`; `references/waku/src/platform.rs:264-350`). It uses the system UI font for chrome and bundled JetBrains Mono/Nerd Font symbols for code and terminal (`references/waku/src/assets.rs`, `references/waku/assets/fonts/*`). The result is more disciplined-functional than decorative; there is no generalized token hierarchy for spacing/type/radii, and style literals remain distributed across view files.

Polish is evident in small states: resize handles light only on hover/drag; right-panel tab fades avoid obscuring the selected tab; buttons have hover/pressed/focus states; update label width animates open; working dots wave; live dots pulse; skeletons pulse; scrollbars fade; navigation ticks scale with hover falloff; and image/modal backdrops animate (`references/waku/src/app/render.rs:3-53`, `references/waku/src/app/sidebar.rs:512-635`, `references/waku/src/app/components.rs:6-52`, `references/waku/src/ui/scrollbar.rs`, `references/waku/src/app/transcript_view.rs:341-569`). GPUI `with_animation` honors reduce motion; startup imports the macOS accessibility preference into `App::reduce_motion` (`references/waku/src/main.rs:145`, `references/waku/src/platform.rs:68-78`).

Keyboard coverage is strong. Global bindings include new task/project, settings, sidebars, palette, history back/forward, composer, model picker, usage, save, stop, copy and find; browser-specific bindings use deeper key contexts (`references/waku/src/main.rs:162-211`). Menus, modal groups, settings rows, skill controls, transcript controls, attachment tiles, diff gaps, and many custom buttons use `tab_index`, `tab_group`, `focus_visible`, and conventional Enter/Space/Escape/arrow behavior. `AGENTS.md:42-60` makes keyboard access, focus visibility, reduce motion, non-color-only meaning, and target size explicit engineering requirements.

Limit: `AGENTS.md:44-46` states GPUI does not yet expose a screen-reader tree. Keyboard and visual accessibility are deliberate, but VoiceOver semantics are therefore not comprehensive. The repository includes an extensive first-party reverse-engineering note on macOS Sky accessibility (`references/waku/docs/sky-macos-accessibility-reverse-engineering.md`), not an implemented GPUI accessibility tree.

## Provider and agent capability audit

`ProviderKind` enumerates Codex, Pi, Claude, Amp, Cursor, OpenCode, and Grok with command/name/capability predicates (`references/waku/src/model.rs:9-119`). All use long-lived per-session processes rather than per-turn spawning. The six transport adapters are Codex app-server JSON-RPC, ACP JSON-RPC for Cursor/Grok, OpenCode HTTP+SSE, Pi NDJSON RPC, Claude streaming-input NDJSON, and Amp streaming JSON (`references/waku/docs/providers.md:1-25`).

The actual driver seam is:

- `driver::start(provider, DriverStartOptions, events) -> DriverHandle`;
- `DriverControl` for prompt, cancel, permission response, options, steer, rollback/fork/title/background process controls;
- `DriverEvent` for connection, commands, turns, text/reasoning, usage/plan usage, activity, permissions, computer use, background work, steer results, completion/error/exit (`references/waku/src/driver/mod.rs:72-208`; `references/waku/src/model.rs:1377-1569`).

This is a real seam—six adapters vary behind it—and provides good leverage to the UI. It normalizes tool events into provider-neutral reasoning/command/file/search/plan/tool rows while retaining source IDs/order/details/images (`references/waku/src/driver/activity.rs`; adapter mapping functions). Runtimes are keyed per session, survive navigation and turn completion, drain crossbeam events on the app pump, reap only after 30 idle minutes, and never reap active turns (`references/waku/src/app.rs:726-748`; `references/waku/src/app/runtime.rs`; `references/waku/docs/providers.md:40-89`). All seven support mid-turn steering; all expose reasoning; all retain native resume cursors; interactive approvals exist except Amp/Pi; Computer Use exists for Codex, Pi, OpenCode, and Grok (`references/waku/docs/providers.md:120-139`, `362-382`, `613-619`).

Notable protocol fidelity includes Codex citations/private marker stripping, JSON-RPC approvals and rollback/fork; Claude `can_use_tool`, AskUserQuestion/ExitPlanMode handling, subagent transcripts and task stopping; ACP permission reasons and last-prompt-settles steering; OpenCode permission replies/SSE filtering; provider-native model switching when supported; and emulated fork/rewind for providers without native operations (`references/waku/docs/providers.md:154-598`). Several adapters contain ignored live-provider integration tests alongside deterministic protocol tests (for example `references/waku/src/driver/acp.rs:1311-1709`, `references/waku/src/driver/opencode.rs:843-1243`).

Computer Use is a complete subsystem rather than a flag: a persistent QuickJS MCP with image emission and watchdogs, a native Swift helper for accessibility/screen interaction and permission status, bundled provider-specific injection, previews, registered process tracking, and UI overlays/settings (`references/waku/src/js_repl.rs`, `references/waku/src/computer_use.rs`, `references/waku/src/driver/computer_use.rs`, `references/waku/resources/computer-use/*`). For a replacement harness this may be either a unique asset or the largest irrelevant subsystem.

Verified gaps: ACP explicitly sends empty `mcpServers` (`references/waku/src/driver/acp.rs:657-670`), so Waku has no general user-configurable MCP management UI; its MCP work is private computer-use injection. Pi extension UI requests are auto-cancelled because no extension UI exists (`references/waku/docs/providers.md:280`). There is no general plugin marketplace/runtime or arbitrary harness extension seam in the app model.

## Performance, concurrency, state and persistence

Performance is one of Waku's best-supported claims. The engineering contract bans filesystem/process/network/blocking locks in frame paths and requires background work plus generation guards (`references/waku/AGENTS.md:14-40`). Implementation follows it:

- transcript, sidebar, branches, usage projects, skills, diff and diff-tree collections use GPUI `ListState` virtualization (`references/waku/src/app.rs:1146-1152`, `1746-1750`, `2278-2316`);
- `QueryCache<K,V>` is a deep, reusable bounded cache whose fetch token prevents stale results winning after invalidate/evict and deduplicates in-flight fetches (`references/waku/src/query.rs:1-215`);
- right-panel tests explicitly prove review, tree and editor render paths do no filesystem work (`references/waku/src/app/right_panel.rs:1096-1164`);
- incoming provider deltas are coalesced and split on grapheme/line boundaries with a backlog-sensitive per-frame budget, retaining event order (`references/waku/src/app/streaming.rs:672-819`);
- the event pump is edge-triggered and schedules frame intervals instead of continuously polling (`references/waku/src/app.rs:980-988`, `2044-2077`);
- expensive Git checkpoint captures, file trees, diff collection, model/provider probes, usage scans, skill scans, command indexing and persistence run on the background executor with generation checks;
- markdown/transcript row fingerprints and splices preserve measurement/identity rather than rebuilding the whole list (`references/waku/src/app/transcript.rs:669-877`).

Potential performance risks remain: the central entity owns many maps/caches and `render` coordinates nearly every overlay; markdown/highlight caches and transcript state add complexity; the custom WKWebView overlay workaround requires per-frame native visibility/bounds reconciliation (`references/waku/src/app/render.rs:57-72`, `references/waku/src/browser.rs:789-918`). There are strong tests but no committed benchmark suite, flamegraphs, performance budgets, or automated long-transcript benchmark. The optional FPS counter is observational, not regression enforcement (`references/waku/src/app/render.rs:55-71`).

Persistence is thoughtfully designed. SQLite stores narrow project/session rows, one row per message, and a lazily loaded session-details JSON; sidebar startup avoids deserializing transcripts (`references/waku/db/schema.ts`, `references/waku/src/persistence.rs:977-1164`). WAL + NORMAL synchronization allows independent readers during streaming saves (`references/waku/src/persistence.rs:696-705`, `901-905`). Dirty tracking writes only changed session/message rows in a transaction, and message fingerprints avoid rewriting unchanged bodies (`references/waku/src/persistence.rs:1165-1327`, `1477-1535`). Settings and app-state JSON are separate atomic temp/rename documents, so edits preserve unknown/user-authored settings locality (`references/waku/src/persistence.rs:957-975`). Composer drafts also use atomic generation ordering; blob GC retains references in unloaded sessions and drafts (`references/waku/src/persistence.rs:1329-1459`, tests `2134-2216`).

State recovery handles migrations, legacy projectless workspaces, interrupted streaming messages, interrupted-turn checkpoint capture, session hydration, and build-specific debug storage (`references/waku/src/persistence.rs:518-647`, `775-819`, `910-1164`; `references/waku/src/app.rs:1296-1321`, `1628-1668`). SQLite has no declared foreign keys in the schema, so consistency is application-managed. Most model and root state remains serializable JSON inside `session_details`, which eases evolution but reduces relational inspectability.

## Architecture: modules, interfaces, seams, locality

### Deep modules worth keeping

- **`QueryCache`**: tiny read/peek/fulfill/abandon/invalidate interface hides bounded caching, in-flight ownership, stale-generation rejection and LRU behavior. High depth and excellent tests (`references/waku/src/query.rs`).
- **Persistence**: `StateStore::{load,hydrate,save,session_message_search,blob_sweep}` hides migrations, lazy hydration, incremental SQL, atomic side documents and blob rewriting. High leverage and locality despite a large implementation (`references/waku/src/persistence.rs:821-1338`).
- **Input/editor**: one `ComposerInput` interface supplies plain composer, search field and code editor modes while hiding rope edits, IME, selection, undo, painting and syntax/search spans (`references/waku/src/input.rs:490-2318`). High depth; somewhat large and bespoke.
- **Terminal**: `TerminalView::new`, working directory/panel width/localization plus GPUI `Render` hide PTY, emulator, keyboard, selection and link mechanics (`references/waku/src/terminal.rs:559-968`). High depth and portable within GPUI.
- **Diff/checkpoint/worktree modules**: functional interfaces return snapshots/results, keep subprocess details local, and are extensively tested. `review_diff::collect/expand_gap`, checkpoint capture/restore/ref operations, and worktree creation are especially reusable (`references/waku/src/review_diff.rs:131-283`; `references/waku/src/checkpoint.rs:24-448`; `references/waku/src/worktree.rs:19-250`).
- **Driver seam**: many adapters prove it is real, and canonical events buy provider-neutral transcript rendering. Depth is good for live turns but leaks around lifecycle capabilities (below).
- **Markdown modules**: parsing, streaming repair, highlighting, rendering and selection are separated by concern and reused across transcript, skills and toasts (`references/waku/src/md/*`).

### Shallow/leaky or over-wide areas

- **The root `Waku` module is too broad.** `Waku` owns persisted state, every overlay, all input entities, provider probes, runtimes, Git caches, usage caches, right-panel tabs, browser/terminal entities, skills, transcript measurement, menus, selections, toasts and background work (`references/waku/src/app.rs:798-1225`). Feature files improve source locality, but all share private root fields and methods. Deleting a feature often requires touching root construction, reset, render, settings/palette, persistence and tests.
- **The harness seam is incomplete.** `DriverControl` owns live protocol operations, but provider capabilities are methods on `ProviderKind`; model/command discovery is in `model_catalog.rs`/`composer_complete.rs`; usage has separate provider switches; branch/rewind uses `claude_session.rs`, `amp_session.rs`, `cursor_session.rs`, `grok_session.rs`, and `opencode_session.rs`; titles and access-mode mapping are partly adapter-specific. The first-party provider document explicitly contrasts this split with a wider adapter contract (`references/waku/docs/providers.md:682-697`).
- **UI design tokens are partial.** Colors are centralized in `Theme`, but spacing, typography, dimensions and radii are literals in each renderer. `src/ui` has good menu/scrollbar primitives, yet many buttons/rows repeat focus/hover/active construction. Porting visual behavior requires copying patterns, not simply reusing a complete design-system interface.
- **Right panel has excellent behavior but low locality.** At 4,273 lines it mixes link routing, file icons/tree, tabs, editor lifecycle, diff layout, browser/terminal creation and render code. The surface enum is a useful seam (`references/waku/src/app.rs:468-479`), but implementations remain coupled to root state.
- **Model types combine product and provider concerns.** `AgentSession` contains UI/persistence/harness state including provider identity, resume cursor, modes, queue, turns, messages and workspace (`references/waku/src/model.rs:644-748`). A new harness should preserve conversation/workspace concepts but replace provider-specific cursor and capability data with harness-owned session metadata.

### Harness replacement/removal map

| Layer | Action | Cost/evidence |
| --- | --- | --- |
| Keep almost intact | `md/*`, `ui/*`, `input.rs`, `terminal.rs`, `browser.rs`, `review_diff.rs`, `query.rs`, theme/assets, most right-panel rendering | These modules do not need external-provider semantics, though right-panel methods must be detached from `Waku`. |
| Keep and adapt | `persistence.rs`, `model.rs`, transcript/composer/sidebar/session navigation, checkpoints/worktrees/Git, background work, notifications, skills | Persisted session schema and UI states embed provider, resume, modes, permissions and canonical events; migrate rather than discard. |
| Replace behind a new seam | `driver/*`, `app/runtime.rs`, `app/streaming.rs` event entry, model/catalog discovery, provider settings, usage fetch/scans | A harness should emit the existing canonical events initially, minimizing UI churn. |
| Optional delete | seven `*_session` helpers, provider docs/icons/locales, external CLI detection, provider-specific access controls, plan usage, computer-use injection | Delete only after equivalents move behind the harness interface; computer use and usage may be valuable standalone features. |

An efficient sequence is: (1) define `HarnessSession` with start/resume/send/steer/cancel/respond/capabilities/branch/rollback/event-stream interfaces; (2) make current drivers a legacy adapter satisfying it; (3) move model discovery, usage, titles, slash commands and fork/rewind capabilities behind that same seam; (4) add the personal harness adapter; (5) switch composition root; (6) remove legacy adapters and migrate `ProviderKind`/`ProviderResumeCursor` persistence. This preserves the polished workspace while reducing a risky flag-day rewrite.

## DX, tests, documentation, release maturity

DX is unusually well documented for a GPUI project. `references/waku/AGENTS.md` gives precise watcher ownership, frame-path, accessibility, T3 Code product-reference and Zed GPUI-reference rules. `CONTRIBUTING.md` specifies macOS/Rust 1.96/Bun setup, `cargo fmt/check/test`, UI validation, and PR expectations. `docs/providers.md` is a detailed first-party protocol/lifetime reference rather than superficial prose. `RELEASING.md` documents signing, notarization, Sparkle and release recovery. The Bun watcher rebuilds, signs and relaunches a debug `.app`; the mock-session seeder provides long/edge-case UI data (`references/waku/scripts/dev.ts`, `bundle.sh`, `seed-mock-sessions.ts`).

The source contains **566 test attributes** (including ignored/live tests). The largest concentrations are app behavior (66 in `app/tests.rs`), persistence (50), Codex driver (31), model (30), input (27), right panel (19), Claude driver (16), Markdown, usage, all other drivers, terminal/browser, Git and caches. Tests cover subtle behavior rather than only constructors: grapheme-safe stream chunks, row identity and scroll anchors, stale cache generations, incremental writes, branch-switch checkpoint bases, IME, terminal escape sequences/link wrapping, browser bitmap layouts/download collision, diff gaps, permissions and protocol ordering.

Validation in this Windows checkout: `cargo fmt --package waku -- --check` passed. `cargo test --locked` did not complete within a 60-second audit timeout and emitted no result; this is **not** evidence of failure. Official CI runs `cargo test --locked` only on `macos-latest` with Rust 1.96 (`references/waku/.github/workflows/test.yml`). There is no separate clippy, rustfmt, website, migration, packaging, accessibility, screenshot, benchmark, coverage, or multi-platform CI job.

Maturity must be split into code maturity and repository provenance:

- **Code maturity is high for breadth and defensive detail:** large focused test corpus, migration system, recovery paths, cancellation/process cleanup, release scripts, performance rules, native focus workarounds, and explicit protocol docs.
- **History evidence is extremely weak:** this checkout contains exactly **one commit**, `925c753`, importing 341 files/110,605 lines at once. There is no local evolution, authorship distribution, issue linkage, review history, regression chronology, or genuine recent-hotspot data to inspect. Every file appears once in `git log --numstat`, so hotspot ranking is meaningless. This prevents history-based confidence and makes safe cherry-picking from prior commits impossible in the supplied repository.
- **Release maturity is early:** package `0.0.10`; changelog lists initial `0.0.8`, small fixes in `0.0.9/0.0.10`, and empty unreleased section (`references/waku/CHANGELOG.md`). The user's definition emphasizes codebase maturity, so this is a risk signal rather than a disqualifier.
- **Platform maturity is macOS-centric:** browser, vibrancy, permissions, notifications and updater are macOS implementations or stubs; README/CONTRIBUTING explicitly require macOS (`references/waku/README.md:35`, `references/waku/CONTRIBUTING.md:7`). This matches the user's current priorities.
- **Dependency risk:** GPUI is a Git dependency on a project-specific fork/branch for unmerged layered scene rendering (`references/waku/Cargo.toml:15-20`). There is no fixed `rev` in the manifest; `Cargo.lock` pins the current checkout, but updating is operationally riskier than upstream GPUI.

## Unique/best implementations to preserve or port

Ranked by likely value to a personal full-workspace harness:

1. **Virtualized, order-preserving transcript with grapheme-budgeted streaming, stable row splices and sophisticated scroll anchoring** — `references/waku/src/app/streaming.rs:672-819`, `app/transcript.rs:647-877`, `app/tests.rs:443-905`.
2. **Conversation navigation rail with sampling, hover falloff, frozen running-turn previews and keyboard navigation** — `references/waku/src/app/transcript.rs:385-566`, `app/transcript_view.rs:341-650`.
3. **Per-turn Git checkpoint system that does not disturb staging and remains branch-switch aware** — `references/waku/src/checkpoint.rs`, `app/runtime.rs` checkpoint preparation, `review_diff.rs` last-turn source.
4. **Multi-surface right panel combining editable files, rich diff, multiple PTY terminals, real WKWebView tabs and background work** — `references/waku/src/app/right_panel.rs`, `terminal.rs`, `browser.rs`.
5. **Incremental/lazy local persistence**: narrow list rows, message-level writes, lazy hydration, WAL, atomic drafts/settings and blob GC — `references/waku/src/persistence.rs`, `db/schema.ts`, `blob_store.rs`.
6. **Generation-safe `QueryCache`** — compact, deep and broadly useful for any GPUI background fetch (`references/waku/src/query.rs`).
7. **Queued-vs-steered follow-up UX** with visible editable chips and provider acknowledgement fallback — `references/waku/src/app/composer.rs:1680-1780`, `app/runtime.rs`.
8. **Full rope/IME-capable input reused as composer, search and code editor**, with in-house syntax/search painting — `references/waku/src/input.rs` and `app/file_search.rs`.
9. **Background process/subagent registry** with live/settled/lost states, bounded ANSI-stripped output, stopping and detached-work continuity — `references/waku/src/app/background_work.rs` plus canonical events in `model.rs:1442-1569`.
10. **Native polish details**: macOS sidebar vibrancy, native-view overlay reconciliation, reduce motion, focus-visible controls, collision-free browser downloads, hover-paused toasts, and animated updater status — `references/waku/src/platform.rs`, `browser.rs`, `app/sidebar.rs`, `app/render.rs`.
11. **Skills catalog across ecosystems** with nondestructive enablement and Markdown detail — `references/waku/src/skills.rs`, `app/skills_page.rs`.
12. **Usage history dashboard and plan gauges** — `references/waku/src/usage_history.rs`, `usage.rs`, `app/usage_page.rs`, if the new harness has compatible usage sources.
13. **Bundled computer-use stack** — `references/waku/src/js_repl.rs`, `computer_use.rs`, `resources/computer-use/*`; high standalone value if desktop control is in scope.
14. **Searchable command/task/content palette** with asynchronous SQLite message hits and cached result stability — `references/waku/src/app/command_palette.rs`, `persistence.rs:648-771`.

## Evidence-backed scoring

Scores assess suitability as the user's **personal, macOS-first, feature-rich full-workspace harness base**, not general market success.

| Criterion | Weight | Score | Evidence summary |
| --- | ---: | ---: | --- |
| Feature completeness | 20% | 9.4 | Full transcript/composer plus file editor, diff, terminal, browser, Git/worktrees/checkpoints, skills, usage, updates, notifications and computer use. Verified IDE/SCM gaps remain. |
| Daily UI/UX and native feel | 15% | 8.8 | Coherent three-pane IA, graphite theme/vibrancy, focus states, motion, palette, navigation rail and many small native conventions; less systematic design tokens and no screen-reader tree. |
| Performance architecture | 15% | 9.2 | Virtualization, no-I/O render contract, generation-safe caches, frame-budget streaming, lazy/incremental state. No committed benchmarks or perf CI. |
| Codebase maturity/robustness | 12% | 8.1 | 566 test attributes, migration/recovery/process cleanup/protocol docs; huge modules and single imported commit weaken confidence. |
| Module depth and locality | 10% | 7.5 | Excellent deep leaf modules; over-wide root entity, 4.3k right panel and incomplete harness seam. |
| Harness replacement fit | 15% | 6.5 | Canonical event/driver seam helps, but provider concepts span model, persistence, UI, catalogs, usage and fork helpers. |
| DX/documentation/testing | 8% | 8.5 | Excellent AGENTS/provider/release docs, watcher, mock seeder and broad tests; mac-only baseline CI and no lint/perf/visual jobs. |
| Dependency/platform risk | 5% | 6.8 | macOS is acceptable to user; project-specific unmerged GPUI branch and native WKWebView/Sparkle/helper increase upkeep. |
| **Weighted total** | **100%** | **8.4/10** | Strong full-workspace base if feature richness and polish dominate removal simplicity. |

## Principal risks and decision implications

1. **Do not equate file count with simplicity.** Eighty-two source files hide ~84k lines and several 2.5–4.3k-line modules.
2. **Do not delete providers before deepening the seam.** Live turns are abstracted, but session identity, capability checks, settings, usage, model discovery, commands, fork/rewind, titles, permissions and computer use still leak across layers.
3. **Preserve canonical transcript events initially.** Reusing `DriverEvent`/`ActivityItem` as the new harness's output vocabulary lets the best UI survive while the engine changes. Rename/generalize after behavior is stable.
4. **Separate workspace state from provider state during migration.** `AgentSession` currently mixes both; retaining message/turn/checkpoint/workspace data while versioning harness metadata minimizes data loss.
5. **Refactor by extraction, not rewrite.** The tested leaf modules are the codebase's value. Extract root-owned coordinators for transcript, workspace panel, usage and harness runtime behind small interfaces.
6. **Pin or upstream the GPUI fork.** The browser/menu composition fix is valuable but should have an explicit revision and an exit plan.
7. **Add performance and end-to-end evidence before large changes.** Preserve the long-transcript mock corpus, add frame-time/stream backlog benchmarks and one packaged macOS smoke test, then refactor.
8. **Treat local Git history as unavailable.** The one-commit import means there are no cherry-pickable Waku feature commits or trustworthy churn hotspots in this checkout; porting will be symbol/file-level extraction unless upstream history is supplied separately.

## Bottom line

Waku is a credible best-base candidate when the priority is “the richest, smoothest native full workspace I will enjoy every day.” Its UI breadth and performance care are stronger than its compact top-level architecture. The selection hinges on the comparison: another repo would need a materially better native shell or deeper internal architecture to outweigh Waku's terminal/browser/editor/diff/checkpoint/transcript package. Conversely, if another candidate matches most of those features behind a cleaner harness seam, Waku's 24-file provider reach and huge root entity could make it the better **donor** than base.

If selected, preserve the deep leaf modules and visual/interaction behavior, introduce a complete harness seam, migrate session persistence, and remove legacy orchestration only after the current seven drivers run through that seam as a compatibility adapter.
