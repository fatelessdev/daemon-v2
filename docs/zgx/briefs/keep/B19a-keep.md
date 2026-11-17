---
title: B19a keep — the debug engine's stack, and running create-skill headless
kind: builder's notes (not a finding)
checked: 28a0aba9
sources:
  - crates/engine/src/droid_session.rs
  - crates/engine/src/rpc.rs
  - crates/rpc/src/server.rs
  - crates/engine/src/lib.rs
  - apps/zeron/src/background.rs
  - apps/zgx/src/engine/manager.rs
  - apps/zgx/src/plugins/droid/session_actions_bridge.rs
  - crates/harness/src/droid/mod.rs
  - apps/zgx/plugins-builtin/droid/create_skill.luau
  - .claude/skills/verify-droid-harness/wider/r26_engine.rs
  - .claude/skills/verify-droid-harness/wider/r26_engine.ps1
---

Part of the zgx move's notes (`docs/zgx/HANDOFF.md`). `checked` is the worktree commit the code was read against; B19a's own edit (`droid_session.rs`) sits uncommitted on top of it.

## The debug engine runs close to its stack limit

- **Worker stacks.** The background engine's runtime is `tokio::runtime::Runtime::new()` (`apps/zeron/src/background.rs:49`): workers get tokio's default 2 MiB stack (or `RUST_MIN_STACK`, which the in-app test launch does not set; every cargo test run here sets 8 MiB, so tests hide it).
- **Each RPC's base cost.** An IPC call is a task (`crates/rpc/src/server.rs` `handle_request`) → `HeadlessRpc::handle` (`crates/engine/src/lib.rs:827`) → `EngineRpc::handle` (`crates/engine/src/rpc.rs`, the giant method match). At opt-level 0 that match's poll frame alone takes about 1.5 MiB (`Mutate`, `BindDroidSession`: 1467-1520 KiB measured).
- **What crossed it.** `DroidSessionAction` (rpc.rs:4171-4175) polled `droid_session::act` inside that frame: 1940-2005 KiB (fork 1940, skills 1961, markdown 1962, rewindPoints 1962, prepareSkillCreation 2005). The IPC layers above add 43-108 KiB (bounds from R27: fork lived, prepare died), so `/create-skill`'s prepare overflowed and the engine process died (`STATUS_STACK_OVERFLOW`). The engine's stderr is `Stdio::null()` (`apps/zgx/src/engine/manager.rs:127`), so nothing is logged; the signs are zgx's "engine: connection ended (… 10054)" then "engine: started", a new `zeron-engine.log`, and Droid's log "WebSocket closed abnormally" (code 1006).
- **The fix (B19a).** `droid_session::act` now runs the action on a task of its own (`AbortOnDropHandle` over `tokio::spawn`, so a cancelled call still ends it); its stack starts at a worker's top. All `DroidSessionAction` calls now measure ~1481 KiB from the handler's thread.
- **Still near the edge, not changed:** `DroidSessionAction` `changeDirectory` (`droid_session::change_directory`, polled in the handler's frame before `act`) and the other Droid arms of `EngineRpc::handle` (`LaunchDroidWorkstream`, `DroidDaemonCall`, shared files, automations…) were not measured. A wider cure is either bigger engine worker stacks (`thread_stack_size` in `background.rs`, a Zeron file) or `RUST_MIN_STACK=8388608` in the test zgx launch; neither was done.

## Measuring a call's stack

- `r26_engine.rs` `measured(run)`: paints 24 MiB below the current frame (one `MaybeUninit` array, so the paint is contiguous), runs `run`, then finds the lowest changed byte. A recursive per-page paint does not work: each frame's return address breaks the run.
- `Rig::served(method, params)` polls `rpc_service().handle` through `Handle::block_on` on a 32 MiB thread inside `measured`, prints `stack <method> <kind>: N KiB`, and fails above `STACK_BUDGET` (2048 − 256 KiB). What the call spawns runs on the runtime's workers.
- Test body on a 64 MiB thread with its own runtime (`thread_stack_size`, default 2 MiB, `B19A_WORKER_STACK` to change), so neither the test's frame nor `RUST_MIN_STACK` decides the outcome. A `#[tokio::test]` body polls `rig.rpc` on the test thread inside the test's own (large) future, which overflows for reasons the engine never meets.

## Running `/create-skill` headless

- `r26_engine.rs` `r27_item15_skill_creation_reaches_droid` (in `r26_engine.ps1`'s default list): a source chat with a run, then `session_actions_bridge.rs` `create_skill_chat`'s calls in order: `DroidSessionAction fork {title}`, `Mutate createChat` (config `plan = true`), `BindDroidSession`, `Mutate renameChat`, `DroidSessionAction prepareSkillCreation`, `startSkillCreation {text}`. Then `WatchDocMessages` until the user entry holds "Create a reusable skill: …" and serve.ts's `echo` answer follows.
- The transcript draws the person's line only (`Create a reusable skill: …`); the `<system-notification>`/`<system-reminder>` parts don't show.
- Run: `serve.ts` with `DROID_EXECUTABLE=<main checkout>\droid\dist\droid.exe`, then `r26_engine.ps1 -Port <p> -Work <w> [-Only r27_item15_skill_creation_reaches_droid]`.

## Create Skill: Factory's rules checked (no change needed)

- Start's guard: Factory's `Cdc` (R:568256-568321) sets `m = description.trim().length > 0 && !starting`, Start is `disabled: !m`, and ⌘/Ctrl+Enter needs `m`. `emptyError` is only reachable when Start runs with an empty field, which the button never allows. `create_skill.luau` (confirm `disabled`, `on_submit`) does the same. R26/R27's "press Start with the field empty and read the line" step cannot happen in Factory either.
- The fork's mode: `HZd` R:867477 `updateSessionSettings(f, { interactionMode: Spec })`, so the Plan chip on the new chat is right (`session_actions.rs` `skill_config`, harness `prepare_skill_creation`).
- Title `$Zd` R:867455-867458: R27's chat was titled "[skill-creation] Skill Creation: Spec desk" (checks.md; shot 27 only cut it short).
- Not built, differences found: Factory's example "Use" buttons are `disabled` while starting (Daemon's stay live); `HZd`'s `addUserMessage` passes `userMessageSource: d3()` (desktop/web; harness `start_skill_creation` sends none).
