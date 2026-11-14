Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`. Section numbers (4.4, 5.6, 6a, R8, Q11) are kept from when this was one file, and `HANDOFF.md` says which file holds each.

## 3. What Daemon is today (on GPUI)

Measured as `git diff 3a6c7aa3 HEAD` on `daemon/workstream-parity`.

### 3.1 Shape of the fork

3,705 files changed: **3,631 added, 74 modified**. 86% of the added files are `droid/` (Factory Droid rebuilt). The fork is thin where it touches upstream.

### 3.2 Daemon's code by layer

| Layer | Where | Size | Fate under zgx |
|---|---|---|---|
| Droid itself | `droid/` | ~3,200 files | **Unchanged.** UI-independent. |
| Droid driver | `crates/harness/src/droid/` (26 files) | 12,925 lines | **Unchanged.** The engine is shared by zgx. |
| Engine glue | `crates/engine/src/droid_{transcript,session,child,sync}.rs`, `opencode_go.rs`, hooks in `rpc.rs` (+483), `sessions.rs` (+400), `titles.rs`, `repos.rs`, `doc_host.rs` | ~1,800 new + hooks | **Kept, re-merged** against heavy upstream churn (3.3). |
| Wire types | `crates/proto/src/{mission.rs,mission/,droid_session.rs,automation.rs}`, `crates/rpc` (+131), `crates/doc` (`mission.rs`, `schema.rs` +135, `parts.rs` +117) | ~4,000 lines | **Kept.** zgx's host reaches these through the same RPC. |
| **Harness-mode UI** | `crates/ui/src/harness/` (49 files, 19,069), `shell/` additions (31 files, 8,685), `automations/` (15 files, 6,745), `mission_control/` (6 files, 4,794), `harness_mode.rs`, `pickers/autonomy.rs`, `transcript/pinned_message.rs` | **~40,000 lines of Rust/GPUI** | **Rebuilt in Luau** on zgx, plus a Rust host module. This is the migration. |
| Hooks into Zeron's GPUI | `shell.rs` (+1018), `pickers.rs` (+470), `transcript.rs` (+335), `composer.rs` (+256), `pickers/compact.rs` (+190), `state.rs` (+172), `session_info.rs`, `command_palette.rs`, `settings.rs`, … | ~3,300 lines in 40 files | **Dropped with GPUI**; each needs its zgx equivalent found (section 5). |
| Non-harness Daemon extras | `crates/scene` (lagoon), `ui/theme_scene.rs`, `ui/chat_wallpaper.rs`, `theme/builtins`, `browser/inline_page.rs`, Windows packaging (`dist/windows/daemon.iss`, `scripts/package-daemon-windows.ps1`, uncommitted) | ~2,000 lines | See question Q6. zgx has its own themes, wallpapers and parallax plugin. |

### 3.3 Merge forecast for the shared crates

Upstream churn since the merge base on files Daemon also modified (insertions, deletions):

| File | Upstream | Daemon |
|---|---|---|
| `crates/engine/src/doc_host.rs` | +1370 −116 | +19 −2 |
| `crates/doc/src/schema.rs` | +1077 −20 | +135 −8 |
| `crates/engine/src/sessions.rs` | +810 −75 | +400 −11 |
| `crates/engine/src/rpc.rs` | +730 −48 | +483 −26 |
| `crates/doc/src/transcript_delta.rs` | +617 −14 | +1 |
| `crates/mcp/src/tools.rs` | +430 −109 | +9 −2 |
| `crates/engine/src/managed.rs` | +396 −11 | +4 |
| `crates/rpc/src/lib.rs` | +150 −23 | +131 |
| `crates/proto/src/agent.rs` | +35 | +85 −1 |

None of the 74 files Daemon modified was deleted upstream. `sessions.rs`, `rpc.rs` and `schema.rs` are where the merge will need care.

