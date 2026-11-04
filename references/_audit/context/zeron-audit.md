# Zeron audit: candidate GPUI base for a personal native coding harness

**Repository audited:** the Zeron native rewrite now rooted at daemon-v2  
**Audit date:** 2026-08-12  
**Evidence policy:** checked-out first-party source, manifests, architecture and parity documents, tests, scripts, and the repository's measured memory report. Paths are relative to the daemon-v2 repository root unless stated otherwise. No test suite was run for this audit. Paths to removed crates and historical documents (`ARCHITECTURE.md`, `docs/PARITY.md`, `docs/memory-plan.md`, `docs/media/`) resolve on the Preserved Base (`main` / `comet-base-3518cc4`), not on `workspace-harness`.

## Executive verdict

Zeron is the cleanest of the three candidates if the intended product is fundamentally a **native transcript-first coding-agent client** rather than a terminal wrapped in workspace chrome. It already has the right center of gravity: a virtualized GPUI conversation, rich composer, durable offline command queue, normalized harness event model, terminal and diff side panels, multi-device routing, local/remote attachment handling, authentication, account switching, and a headless mode. More importantly, those capabilities are divided into unusually legible crates: `comet-proto`, `comet-doc`, `comet-sync`, `comet-harness`, `comet-engine`, `comet-rpc`, and `comet-ui`. The architecture document accurately describes the large seams visible in source rather than merely proposing a future decomposition.

For the stated goal—choose one GPUI T3Code-style clone, remove its existing orchestration, and use the strongest native workspace and interaction foundation—Zeron earns an **8.6/10 base-candidate score**. It is less expansive as an IDE/workspace than Waku or Diri: there is no editable file surface, browser panel, command palette/Quick Open, project-wide search, or mature code-review workflow. Its polish is concentrated around agent conversation rather than around a general-purpose workbench. But it has the lowest conceptual distance to a custom harness: the `Harness` boundary, typed `AgentEvent` stream, `RunRequest`, `RunControls`, and `HarnessRegistry` are already explicit. Removing providers is a bounded engine operation; replacing the durable collaboration/orchestration layer is broader but still follows crisp crate seams.

The crucial selection rule is therefore:

- Choose **Zeron** when the product should feel like a native multi-session Codex/Claude application, with conversation as the primary artifact and terminal/diff as supporting tools.
- Do not choose it solely for the richest full-workspace shell. Waku has a materially deeper editor/browser/file-review surface, while Diri has the stronger terminal-centric workbench.
- If “remove orchestration” means only replacing agent subprocess adapters, Zeron is the easiest candidate. If it means deleting Cloudflare, Loro, WorkOS, remote devices, and all durable command semantics, the removal is still feasible, but touches engine boot, state subscriptions, auth gates, document hosting, and several UX assumptions.

## Evidence quality and repository maturity

The best primary overview is `ARCHITECTURE.md`, supported by the post-M6 audit in `docs/PARITY.md` and the empirical investigation in `docs/memory-plan.md`. The parity document reports **39 done, 6 partial, and 1 deferred** checklist rows. That claim is credible at the feature-inventory level because corresponding source and focused tests exist, although it should not be confused with production readiness on every platform.

This is not a toy UI repository. The Cargo workspace in `Cargo.toml` isolates protocol, CRDT schema, synchronization, harnesses, engine, RPC, UI, updater, and app entry point. The edge service is independently implemented in TypeScript under `edge/src/`, with unit tests, workerd tests, and operational smoke scripts. Rust integration coverage includes real-room convergence (`crates/sync/tests/registry_edge.rs`), reconnect/delta/reseed/GC behavior (`crates/sync/tests/registry_client.rs` and `crates/sync/src/room/tests.rs`), device relay routing (`crates/engine/tests/device_routing.rs`, `crates/rpc/tests/device_room.rs`), auth (`crates/engine/tests/auth.rs`), ACP adapter behavior (`crates/harness/tests/acp.rs`), and race recovery (`crates/engine/tests/born_chat2_race.rs`). The repository also provides `scripts/e2e-smoke.sh`, package scripts, edge compatibility checks, and recorded UI media under `docs/media/`.

The maturity caveat is that several claims depend on environment-specific proof. `docs/PARITY.md` says Claude Code was live-verified against CLI 2.1.215, but Cursor remains deferred; macOS bundle configuration has not been executed on a Mac; production edge deployment is not complete; and hardening gaps remain. This audit deliberately did not run tests, so those first-party reports are evidence, not independently reproduced results.

Documentation is unusually candid. `docs/memory-plan.md` records a real failure mode—450–600 MB viewer RSS and more than 1 GB after heavy use—then gives raw measurements, identifies exact retention paths, and records landed fixes and remaining GPU-atlas limitations. That level of measurement is a maturity positive even though it reveals significant historical inefficiency.

## Scorecard for the target product

| Dimension | Score | Assessment |
| --- | ---: | --- |
| Transcript-first agent UX | **9.4/10** | Virtualized block rows, streamed markdown, tool folding, optimistic echo, question UI, attachment thumbnails/lightbox, follow-tail behavior, message rail, durable offline commands. |
| Full-workspace breadth | **7.5/10** | Strong terminal and diff support plus repo/worktree pickers, but no editable file explorer/editor, browser, project search, command palette, or LSP surface. |
| Native visual polish | **8.6/10** | Custom titlebar/frost, bundled Geist, coherent monochrome theme, motion kit, responsive pane bounds, native menus, smooth resort/overlay behavior. Reduced-motion remains a documented gap. |
| Performance engineering | **8.4/10** | Virtualized transcript/diff, time-sliced parsing/highlight, bounded replay and channels, delta watches, doc LRU, lazy mirrors, measured cold-open budgets. Some UI clones, terminal cache sizing, and raw-image GPU lifetime remain. |
| Architecture and seam quality | **9.1/10** | Seven focused Rust crates plus a separate edge service; typed RPC boundary works in memory, IPC, and relayed mode; harness and document layers are explicit. |
| DX and testability | **8.7/10** | Pure derivations in `comet-proto::view`, mock harness, deterministic adapter tests, real relay/room integrations, dev auth, scripts, and explicit feature/parity docs. Heavy pinned GPUI builds and cross-language edge setup add cost. |
| Codebase maturity | **8.2/10** | Broad shipped surface and serious failure-mode tests; offset by remaining hardening, packaging, production deployment, Cursor, E2EE, and mobile gaps. |
| Ease of harness replacement | **9.0/10** | `Harness`/`HarnessRegistry` and normalized `AgentEvent` are already the intended adapter seam. UI does not speak provider protocols. |
| Ease of removing all orchestration | **7.2/10** | Crate boundaries help, but workspace/session CRDTs, host ownership, auth gates, remote routing, and document commands are load-bearing application concepts. |

**Weighted base-candidate score: 8.6/10.** The weighting favors native agent UX, replaceable harness architecture, interaction quality, and performance. It does not reward cross-device support in itself, because the target may remove it; it rewards the fact that cross-device code is separated enough to be optional.

## Product surface and interaction quality

### Window shell and information architecture

`crates/ui/src/lib.rs::run_app` establishes the product as a real desktop app rather than a GPUI example. It initializes the Tokio bridge, registers embedded Geist faces, installs appearance, composer, terminal, and application-menu globals, bootstraps one shared `AppState`, attaches graceful shutdown, and supports macOS dock reopen through `ReopenState`. `open_main_window` creates a centered 1320×880 window with a 900×600 minimum, transparent custom titlebar, owned drag region, custom traffic-light position, and platform-dependent frosted background.

The main shell is in `crates/ui/src/shell.rs`; spaces and tabs are separated into `crates/ui/src/shell/spaces.rs` and `crates/ui/src/shell/tabs.rs`. This is a meaningful product choice: a “space” is the synced `(device, folder)` organization unit, while tabs are only the local viewport onto the session list. Closing a tab is not archival. The sidebar remains authoritative and can reopen a session. This avoids the common clone mistake where navigation state and domain state collapse into one tab array.

The parity inventory records a collapsible, drag-resizable 208–400 px sidebar and a 360–760 px changes pane capped at 52 percent of the window. Widths persist in `ui-settings.json`. Sidebar sessions can be grouped by project or shown flat; status is staleness-gated; row context actions cover rename, archive, and delete; resorting uses a glide rather than snapping. App phases include sign-in gate, organization gate, boot splash, and app crossfade. Settings cover accounts, devices, shortcuts, archived chats, appearance, composer, and harnesses under `crates/ui/src/settings/`.

What is missing matters. Native navigation replaces browser routes, but there is no general command palette, file quick-open, editable code tab, history search across message text, browser surface, artifacts system, or PR workflow. Zeron is a complete coding conversation client, not a small IDE. Building those missing surfaces would be net-new work rather than unlocking dormant modules.

### Composer

The composer is a standout donor. `crates/ui/src/composer.rs` owns the input and send-state behavior, while `crates/ui/src/pickers.rs`, `crates/ui/src/popover.rs`, and `crates/ui/src/attachments.rs` keep large adjunct behaviors out of the core surface. The UI supports Send → Steer → Stop morphing, compact/expanded measurement, 76–260 px growth, per-chat drafts, optimistic user rows, failure hand-back to the draft, paged question panels, number-key response, harness/model/trait/repository/branch pickers, folder browsing, clone/create, and worktree toggling.

Attachments are not decorative. Paste, drop, and picker input are stripped/staged, chunk-uploaded to the owning host, inserted into provider prompt references, and rendered as inline image blocks for Claude. Per-chat stashes, failure recovery, path-jailed reads, thumbnails, retry backoff, cache seeding, and lightbox behavior are represented across `crates/ui/src/attachments.rs`, engine upload RPC handling, and proto entities. This is a mature end-to-end feature that would be expensive to reconstruct cleanly.

The command semantics are especially valuable if retained. `QueueCommand` carries run, steer, interrupt, and input responses through the session document rather than treating these as best-effort calls to a process. Offline sends survive and the host device executes with a processed-command ledger. A personal single-machine product may not need that machinery, but the UI behavior it enables—optimism without losing intent—is worth preserving behind a smaller local command store.

### Transcript and Markdown

`crates/ui/src/transcript.rs` and `crates/ui/src/markdown/` form Comet's strongest product core. The transcript is a virtualized GPUI list with bottom alignment, block-level rows, stable IDs, stick-to-bottom re-engagement, user-interrupt handling, and a message rail. A settled message is broken into stable markdown/tool blocks; a live turn stays coherent while streaming and is re-split after persistence. Optimistic rows share the client-minted message ID, preventing a persistence flicker.

The markdown subsystem is deliberately owned rather than pulled from GPL Zed crates. `parser.rs`, `mend.rs`, `render.rs`, `highlight.rs`, `selection.rs`, and `veil.rs` separate parsing, incomplete-stream repair, layout/rendering, syntax paint, text selection, and streamed fade. Parsing is intended to coalesce in the background and reparse only from the last stable block boundary. Code is non-wrapping so line count determines height independently of highlighting. Highlighting is paint-only and time-sliced. That design is the right shape for stable frame times.

Tool activity is normalized in `comet-proto::ToolCall` (`crates/proto/src/agent.rs`) and projected through helpers such as `tool_chip_content_raw` and `tool_group_summary` in `crates/proto/src/view.rs`. Tool grouping, input/error chips, selection, syntax highlighting, attachment thumbnails, and a hoverable minimap are already integrated. This is more reusable for a new harness than a provider-specific transcript because the visual layer consumes canonical events rather than Claude/Codex JSON.

### Terminal, changes, accounts, and settings

The terminal stack spans `crates/ui/src/terminal/{emulator,panel,view}.rs` and the engine's PTY service. It supplies session-scoped tabs, drag reorder, middle-click close, adjustable panel height, 1 MB replay followed by live tail, 12 ms input coalescing, resize debounce, ANSI emulation, and detach-without-close semantics. The engine allows 32 PTYs and expires completed shells after 30 minutes. This is a solid supporting terminal, but Diri's terminal is the more deeply optimized and product-dominant implementation.

`crates/ui/src/changes.rs` turns patches into virtualized file/hunk/line rows with per-file collapse, gutters, highlight work slicing, and preparing/clean/error states. `crates/engine/src/diff_sync.rs` watches workspaces, repairs periodically, captures name-status/numstat/patch including untracked content, caps payloads at 3 MiB, hashes them, and publishes a sidecar. The current model watches all checkout patches into engine and UI memory; `docs/memory-plan.md` correctly recommends summary-first, fetch-on-demand as a future phase.

Account settings support device targeting, provider cards, credential activation, forget/switch, browser-poll and paste-code login, usage windows, warning thresholds, and reset times. Auth itself is in `crates/engine/src/auth.rs` and CLI flows in `apps/comet/src/auth_cli.rs`; the edge owns WorkOS exchange/refresh routes. This is deep infrastructure, but a custom local harness may prefer to remove most account UI and rely on provider CLIs.

## Architecture and module seams

The crate graph is Comet's biggest comparative advantage.

| Module | Key paths and symbols | Reuse assessment |
| --- | --- | --- |
| Protocol and pure view logic | `crates/proto/src/agent.rs::{HarnessId, RunRequest, ToolCall, AgentEvent, DoneStatus}`, `entities.rs`, `view.rs`, `motion.rs` | Excellent donor. Keep canonical types and pure derivations even if transport changes. |
| Document model | `crates/doc/src/` including schema, workspace, parts, constants, mirror logic | Deep, specialized module. Keep only if durable/offline/multi-device transcript semantics remain. |
| Sync | `crates/sync/src/room.rs::{RoomClient, RoomEvent, RoomTuning}`, `store.rs::DocsStore` | Well-isolated but operationally complex. Entire crate can disappear for a local-only product. |
| Harness | `crates/harness/src/lib.rs::{Harness, RunControls, SteerMessage}`, ACP/Claude/Codex/mock modules and `HarnessRegistry` | Primary replacement seam. Add or swap adapters here; avoid provider branching in UI. |
| RPC | `crates/rpc/src/lib.rs::{RpcClient, RpcService, memory_client}`, `server.rs::serve_connection`, `device_room.rs` | Strong deep module. In-memory and socket modes share the same protocol; relay code is separable. |
| Engine | `crates/engine/src/lib.rs`, sessions, doc host, RPC service, terminals, repos, diffs, uploads, auth/accounts | Broad coordinator but internally split. Local-only simplification happens here after stable service traits are retained. |
| UI | `crates/ui/src/state.rs::AppState`, `shell.rs::Shell`, transcript/composer/terminal/changes/settings modules | Strong transcript shell donor. State subscriptions are transport-oriented, so provider removal is low impact; sync removal is medium impact. |
| Binary | `apps/comet/src/main.rs`, `daemon.rs`, `auth_cli.rs`, `update_cli.rs` | Clean lifecycle/configuration boundary. Headed and headless modes can be simplified without rewriting UI. |
| Edge | `edge/src/index.ts`, `session-room.ts`, `device-room.ts`, `registry-room.ts`, `blobs.ts`, `auth-routes.ts` | Optional subsystem. Valuable only if multi-device/durable remote control survives. |

The design is “deep” in the practical sense: the UI depends on a typed engine interface rather than on agent processes; the engine depends on `Harness` rather than individual providers; synchronization owns reconnect/backfill/fragmentation; and RPC owns transport multiplexing. `memory_client(service)` means embedded mode still exercises the protocol boundary, while `serve_connection` and device-room virtual sockets use the same service contract. That keeps headed, daemon, and remote behavior from becoming three implementations.

The weakest seam is between engine state and collaborative documents. Session ownership, command execution, registry projection, chat hosting, and subscriptions are distributed across `crates/engine/src/doc_host.rs`, `sessions.rs`, `rpc.rs`, sync clients, and workspace schema. This is justified for Comet's current product, but removing collaboration is not equivalent to deleting `crates/sync`.

## Performance and memory behavior

Zeron has both good frame-path architecture and a documented history of memory mistakes. The initial audit measured 32 MB for an idle headless engine, 35 MB with six lazy chats, 18 ms small-chat cold open, and 62 ms for a 1.6 MB chat. But it also measured roughly 11.6× raw-text resident expansion for a large streamed chat and full-transcript watch frames reaching 1.13 MB every 120 ms through roughly four copies.

The landed Phase 1–2 fixes are material, not cosmetic. Both binaries use mimalloc; attachments have a 64 MB encoded-image LRU; GPUI assets are released on eviction where supported; deleted chats/spaces drop document handles and snapshots; the doc cache is capped at 12 warm docs / an 80 MB estimate with watched/live-writer/pending-command pins; mirrors are lazy; event folding mutates in place; reads are container-scoped; RPC streams are bounded to 256; and `WatchDocMessages` now uses reset/upsert/text-append deltas with resubscription on desynchronization. On a 1.6 MB streamed reply, the report records watch traffic falling from 257 MB to 2.3 MB, a 110× reduction, with 2.7 KB median frames.

These fixes align with the UI's virtualization and background parsing strategy. The transcript and diff panes do not construct the whole document as one GPUI tree. Row height and content identity are designed for local invalidation, and syntax colors do not perturb geometry. The terminal bounds replay. Sync reconnect uses backoff and bounded behavior. The app also avoids a boot warm-open, making startup cheap.

Remaining risks are explicit: raw-byte image GPU atlas tiles live until window close without a GPUI patch; UI transcript synchronization still makes a full-transcript clone per frame in one path; terminal scrollback can consume 30–50 MB per fully scrolled terminal at 10k lines; diff watches retain patches; render/highlight caches need byte budgets; and the 120-second diff repair can re-capture unchanged checkouts. Reduced-motion is not wired, despite the motion helpers. The memory acceptance target—viewer under 250 MB after browsing 20 image-bearing chats and ±10 percent over eight hours—has not been independently demonstrated here.

Overall, performance is a reason to select Zeron, with a qualification: retain the delta and LRU work. A rewrite that flattens `DocMessageDelta` back into full vectors or bypasses stable row IDs would reintroduce the worst costs.

## Developer experience and testability

The repo is navigable by capability. Names such as `doc_host`, `diff_sync`, `attachments`, `registry_client`, `device_room`, and `shell/spaces` make ownership discoverable. The split also permits narrow compilation and tests. `comet-proto::view` centralizes attention sorting, staleness, tool summaries, and checkout planning as pure functions, reducing duplicated policy between UI and engine.

The harness test surface is unusually useful for a replacement project. `crates/harness/tests/acp.rs` covers mapping chunks/tools/diffs/plans/commands, config, input questions, provider specs, permissions, live and queued steering, turn-end races, interrupt escalation, refusal, resume replay filtering, command discovery, missing binaries, and model discovery/fallback. The mock harness powers engine and end-to-end flows. `crates/engine/tests/device_routing.rs` proves that normal RPC and terminal streams can cross the relay without UI knowledge.

DX costs come from the technology stack: pinned GPUI/Zed revisions are expensive to build, platform UI behavior still needs macOS verification, the full product requires Rust plus Node/Workers tooling, and real WorkOS/Cloudflare validation introduces credentials and remote state. The documentation mitigates this with dev bearers, mocks, scripts, explicit architecture, and narrowly named parity gaps.

## Removing orchestration: concrete plan and cost

There are two very different removal projects.

### Replace only agent providers and routing

This is the favorable case. Preserve `RunRequest`, `AgentEvent`, `ToolCall`, `RunControls`, `Harness`, and `HarnessRegistry`. Implement the new harness under `crates/harness/src/`, register its descriptor, model/options discovery, and run adapter, then remove unused Claude/Codex/ACP modules. The UI should need only branding/catalog changes because it renders canonical events. Engine session/journal behavior, composer, question panel, transcript, tool folding, and stop/steer actions survive intact.

Expected blast radius: `crates/harness`, provider credentials/accounts in `crates/engine`, provider settings/pickers in `crates/ui`, and enum/catalog cases in `crates/proto`. This is the best orchestration-removal story of the three candidates.

### Remove collaboration, cloud edge, and daemon orchestration too

Do this in stages rather than deleting infrastructure first:

1. Define a local `ConversationStore` contract that offers session list snapshots, message delta subscriptions, durable command enqueue, config mutation, and attachment lookup. Match the existing UI-facing behavior, including optimistic IDs and latest-wins watches.
2. Implement that contract on a local SQLite/event-log backend inside the engine. Keep `comet-rpc` and `memory_client`; the RPC boundary is useful even with one process and preserves headless optionality.
3. Move `AppState` subscriptions from CRDT-specific data RPCs to the local contract. UI modules should remain substantially unchanged.
4. Replace host-device command execution with a local scheduler, retaining mark-before-execute or an equivalent idempotent transition. Preserve queued intent across restarts.
5. Remove `comet-sync`, `comet-doc` workspace-room dependencies, `device_room` relay, WorkOS org gating, and `edge/` only after local parity tests cover create/open/run/steer/interrupt/recover/delete.
6. Simplify “spaces” from `(device, folder)` to local workspace folders. Keep stable `spaceId` and tab semantics so the sidebar model need not be redesigned.

Do not merge the UI directly with provider processes. That would sacrifice Comet's strongest architectural property and make future headless, test, or alternate-harness modes harder. Also do not throw away delta watches merely because the backend is local; their memory and streaming benefits remain.

Removal difficulty is **medium**, not trivial. Authentication gates live in app phases; target-device IDs appear in accounts, repos, attachments, and RPC routing; command ownership is embedded in session documents; space rows include device IDs; and some UX communicates offline delivery. These require product decisions, not just code deletion. Still, the dependencies point in the right direction: UI → RPC/proto → engine → harness/store. There is no provider JSON embedded in transcript rendering.

## Donor map: what to keep, adapt, or discard

### Keep nearly intact

- `crates/ui/src/transcript.rs` and `crates/ui/src/markdown/`: the strongest reusable transcript implementation in this candidate.
- `crates/ui/src/composer.rs`, `pickers.rs`, `popover.rs`, and the question-panel behavior; adapt provider choices, keep interaction state.
- `crates/proto/src/agent.rs` and `view.rs`: canonical event vocabulary and pure display policy.
- `crates/harness/src/lib.rs::{Harness, RunControls, SteerMessage}` and registry structure; replace adapters behind it.
- `crates/rpc` in-memory/IPC service boundary, even for a local-first app.
- `crates/ui/src/motion.rs`, `theme.rs`, `appearance.rs`, `frost.rs`, `edge_fade.rs`, `icons.rs`, and embedded font setup as the visual kit.
- `crates/ui/src/terminal/` and `crates/ui/src/changes.rs` if supporting tools remain in scope.

### Adapt deliberately

- `crates/ui/src/state.rs::AppState`: preserve subscription/state ownership but replace auth/org/device boot assumptions.
- `crates/ui/src/shell.rs` and `shell/spaces.rs`: keep layout, tabs, and sidebar attention model; redefine a space as a local project/workspace.
- `crates/engine/src/sessions.rs` and run journals: keep normalized event folding and recovery, replace document hooks with the new store.
- `crates/engine/src/doc_host.rs`: its lifecycle, LRU, lazy watch, and processed-command ideas are useful, but Loro room responsibilities should collapse into local persistence if cloud sync is removed.
- `crates/ui/src/attachments.rs`: retain stash, thumbnail, failure, and cache behavior; simplify remote chunk/read routing.
- `crates/engine/src/repos.rs`, `worktrees.rs`, and `diff_sync.rs`: keep workspace mechanics; change diff transport to summary/fetch-on-demand.

### Discard when building a personal local harness

- `edge/`, `crates/sync`, and device-room relay code in `crates/rpc/src/device_room.rs`.
- WorkOS organization onboarding and refresh plumbing in `crates/engine/src/auth.rs`, `edge/src/auth-routes.ts`, and CLI auth commands.
- Multi-device account targeting and remote attachment reads.
- Registry presence, host-ownership enforcement, nudge delivery, room compaction, R2 mirroring, and workspace CRDT machinery.

### Import from another candidate if Zeron wins

Zeron should not be forced to invent a complete workspace from scratch without studying the other donors. The highest-value imports are Waku's editable right panel, file tree, Quick Open/command palette, browser tabs, checkpoint-based per-turn diffs, and reduce-motion integration; and Diri's deeper terminal renderer, auxiliary terminal/workbench layout, session overview, fixture/gallery discipline, and performance gates. Those are complementary to Comet's transcript core rather than reasons to abandon it.

## Risks and recommendation

The primary product risk is selecting Zeron for “full workspace” and later discovering that transcript polish was mistaken for IDE breadth. Its native shell is refined, but the right side is changes-only and the terminal is a panel, not the product. If an editable file browser, browser preview, artifact management, review/commit/push, project search, and command palette are launch requirements, Waku starts materially closer.

The primary technical risk is over-simplifying during orchestration removal. Comet's smoothness and correctness come from stable message IDs, delta subscriptions, bounded queues, journals, command idempotence, and clear transport boundaries. A local-only fork should remove cloud complexity while keeping those properties.

The remaining maturity risks are manageable but real: Cursor is absent; E2EE and mobile are absent by choice; edge production deployment is unfinished; idle reaping, stall watchdog, parent-PID watchdog, and crash shielding remain; some packaging has not been run on target hardware; and reduced-motion is missing. These do not invalidate Zeron as a base, but they mean “feature parity” is not equivalent to hardened general availability.

**Recommendation:** choose Zeron as the base when the envisioned product is conversation-first and the custom harness should plug into a clean canonical event seam. Begin by freezing `comet-proto` agent events and the UI-facing delta contract, then replace harness adapters, then simplify cloud orchestration behind the engine boundary. Borrow Waku's workspace surfaces selectively instead of transplanting Comet's transcript into a more entangled provider app. This route preserves the highest-value native UX while minimizing the amount of provider-specific logic that must be unwound.
