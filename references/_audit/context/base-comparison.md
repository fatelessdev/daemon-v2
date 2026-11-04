# Base selection and accepted feature map

## Decision

Use Zeron as daemon-v2's Base. Zeron now occupies the repository root. Preserve untouched Zeron on `main` and tag `comet-base-3518cc4`; perform all implementation on `workspace-harness`. Use the intact ignored repositories under `references/waku/` and `references/diri/` as Donors.

Final Base-fitness ranking for a transcript-first personal ADE:

| Candidate | Score | Best fit |
| --- | ---: | --- |
| Zeron | **8.6/10** | Structured conversation, composer, canonical Harness events, motion/theme, attachments, settings, tabs |
| Waku | **8.4/10** | Local full Workspace, checkpoints, editor/browser, persistence, performance/accessibility |
| Diri | **8.3/10** | Terminal-native workbench, Git review, attention, native operations, fixtures |

The detailed source evidence is in `zeron-audit.md`, `waku-audit.md`, and `diri-audit.md` beside this file.

## Updated product direction

The active branch is not a gradual preservation of every Zeron subsystem. It is a clean Windows-first product branch:

- Purge active multi-device/cloud infrastructure.
- Purge active macOS-specific implementation.
- Purge semantics for supervising unrelated agents, hosts, devices, organizations, and fleets.
- Retain or adapt anything that creates, inspects, controls, explains, or recovers work performed by the personal Harness.
- Ignore implementation overhead when classifying feature value.
- Use deterministic Mock execution and a replaceable Scaffolding store to make Windows and feature ports testable before the personal Harness exists.

Removed capabilities remain recoverable from the Preserved Base. They do not remain compiled as speculative compatibility code.

## Keep from Zeron

### Canonical ADE experience

- Structured transcript and in-house Markdown: `crates/ui/src/transcript.rs`, `crates/ui/src/markdown/`.
- Composer, requested-input QuestionPanel, attachments, optimistic echo, and Send/Steer/Stop behavior: `crates/ui/src/composer.rs`, `pickers.rs`, `attachments.rs`.
- Tabs, local Workspace/project shell, terminal and Changes surfaces, settings, shortcuts, archive flows, theme, motion, frost/effects, loaders, message rail, and streaming veil.
- Stable IDs, transcript deltas, virtualization, bounded queues/replay, mimalloc, image/doc eviction, lazy mirrors, and other landed memory work.
- Repository/worktree/diff-capture behavior and run-journal/recovery concepts.

### Retained execution primitives

- Canonical `RunRequest`, `AgentEvent`, `ToolCall`, requested input, steering, interruption, and completion vocabulary: `crates/proto/src/agent.rs`.
- Harness interface and Mock adapter: `crates/harness/src/lib.rs`, `mock.rs`.
- ACP protocol/normalization capability when it serves the personal Harness or future workers: `crates/harness/src/acp/`.
- Generic background/headless subprocess execution, PTY lifecycle, streaming, cancellation escalation, recovery, and journals.

These primitives survive because they are useful to the target. Provider or orchestration assumptions surrounding them do not.

## Purge from the active branch

- Cloudflare Worker/Durable Objects, R2, Loro CRDT room sync, workspace/session rooms, compaction, presence, and nudges.
- Device registry, device switcher/targeting, device-room relay, virtual sockets, remote command routing, and remote attachment ownership.
- WorkOS authentication, organizations, account gates, and cloud onboarding.
- Remote-controlled headless daemon behavior intended to host multi-device sessions.
- macOS-specific window, menus, packaging, notification, updater, native framework, and platform implementation.
- Product concepts whose only purpose is supervising unrelated external agents, hosts, devices, organizations, or fleets.
- Legacy Harness/provider adapters not used by the personal Harness after cutover.

The remotely controlled daemon and generic headless execution are different. The former is purged; the latter remains a Harness primitive. A new local persistent worker is future work only if runs must survive the desktop process.

## Accepted Waku ports

Paths below are relative to `references/waku/`.

| Behavior | Primary evidence | Target value | Priority |
| --- | --- | --- | ---: |
| Per-turn Git checkpoints and conversation-aware rewind/fork | `src/checkpoint.rs`, `src/app/runtime.rs`, `src/review_diff.rs` | Recover code and conversation together | P0 |
| Full surface model for files, editable buffers, terminals, browsers, background work | `src/app/right_panel.rs` | Complete Workspace around conversation | P0 |
| Rope/IME editor and find/replace | `src/input.rs`, `src/app/file_search.rs` | Small contextual edits without leaving app | P1 |
| Embedded browser | `src/browser.rs` | Preview, inspect, and control web work | P1 |
| Transcript anchors and streaming frame budgets | `src/app/streaming.rs`, `src/app/transcript.rs` | Smooth stable long-running conversations | P0 |
| Conversation navigation rail | `src/app/transcript_view.rs` | Navigate long conversations | P1 |
| Generation-safe query cache | `src/query.rs` | Background work without stale results | P0 |
| Lazy/incremental persistence and blob GC | `src/persistence.rs`, `src/blob_store.rs` | Efficient local Workspace state | P0 |
| Visible queued versus live-steered follow-ups | `src/app/composer.rs`, `src/app/runtime.rs` | Clear control during active runs | P0 |
| Command/task/message palette | `src/app/command_palette.rs` | Unified keyboard navigation and history search | P1 |
| Skills catalog | `src/skills.rs`, `src/app/skills_page.rs` | Manage Harness instruction packages | P1 |
| Usage history and plan gauges | `src/usage_history.rs`, `src/usage.rs`, `src/app/usage_page.rs` | Understand resource consumption | P1 |
| Performance/accessibility discipline | `AGENTS.md` | Frame-path, keyboard, focus, reduced-motion invariants | P0 |

Waku Computer Use is accepted as valuable but parked in `docs/plan/future-work.md` and receives no current planning.

## Accepted Diri ports

Paths below are relative to `references/diri/`.

| Behavior | Primary evidence | Target value | Priority |
| --- | --- | --- | ---: |
| Damage-aware terminal and bounded scrollback interface | `diri/crates/diri-term/`, `diri/crates/diri-terminal-state/` | Efficient interactive shell and worker drill-down | P0 |
| Settled-geometry side-panel motion | `diri/crates/diri-app/src/seam.rs` | Refined motion without resize storms | P1 |
| Review cockpit with stage/unstage/hunk/discard/commit | `diri/crates/diri-app/src/git_review.rs`, `diff.rs`, `review_prompt.rs` | Inspect and control code changes | P0 |
| Command-click source references | `diri/crates/diri-term/src/element.rs`, `diri/crates/diri-app/src/code_intelligence.rs` | Connect terminal/tool output to source | P0 |
| Attention and safe native notifications | `diri/crates/diri-app/src/notifications.rs`, `macos/notifier.rs` as behavioral evidence | Find work needing intervention | P1 |
| Deterministic fixtures and inert runtime | `diri/crates/diri-app/src/sidebar/fixture.rs`, store runtime | Reproducible UI development | P0 |
| Ctrl-Tab switcher and board/list overview | `diri/crates/diri-app/src/switcher.rs`, `session_surfaces.rs` | Fast multi-conversation navigation | P1 |
| Clipboard image path flow | `diri/crates/diri-app/src/clipboard_transfer.rs`, `terminal_pane.rs` | Feed visual context to tools/workers | P1 |
| Artifact, PR, and port prioritization | Inspector and terminal toolbar | Keep outputs and previews contextual | P1 |
| Trust-anchored updater behavior | `diri/crates/diri-updater/` | Safe future Windows updater design | P1 |
| Data-driven provider manifests | `diri/crates/diri-engine/src/detect/manifest.rs` | Harness capability metadata without UI switches | P1 |
| Deferred launch at measured terminal geometry | `diri/crates/diri-engine/src/session.rs` | Correct TUI startup and early input | P0 |
| Semantic UI token/icon discipline | `diri/crates/diri-ui/` | Accessible consistent status and controls | P1 |

Diri's original terminal-orchestrator purpose does not disqualify its terminal. In a Claude Desktop/Codex-style ADE it provides direct value for commands, tests, servers, worker inspection, intervention, and artifact navigation.

## Future supervision classification

Some orchestrator-derived behavior is useful when re-owned by the personal Harness:

- Parent/child run lineage.
- Expandable subagent/worker details inside one conversation.
- Background status/output and attention aggregation.
- Approval routing, concurrency/resource limits, interruption, retry, recovery, handoff, provenance, artifacts, and failure isolation.

This future concept is a Harness-owned **Run tree**, not an operations dashboard for unrelated agents. Implementation is parked until explicitly requested.

Multi-machine behavior is also parked. If required, reassess the Preserved Base's relay, durable commands, presence, remote attachments, CRDTs, and recovery against the actual Harness protocol.

## Rejected active-product behavior

- Device/organization/fleet navigation with no personal-Harness use.
- Cross-device synchronization carried speculatively.
- Remote-agent ownership semantics unrelated to Harness workers.
- Multi-platform compatibility code for macOS carried inside the Windows-first branch.
- Dashboard density that displaces the primary coherent conversation.
- Any Donor module kept solely because deletion or later recovery seems expensive.

## Mandatory order

1. Clean active baseline and Windows foundation using Mock plus Scaffolding store.
2. Port every accepted non-future feature with scenarios and highest-seam tests.
3. Specify, build, and switch to the personal Harness; delete unused legacy adapters/scaffolding.

See `docs/plan/roadmap.md` for completion criteria. Future-work documents are parking lots, not authorization to begin those capabilities.
