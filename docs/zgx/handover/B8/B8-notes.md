# B8 notes (worktree zgx-upstream-merge-349f10)

## Code facts (checked in source)
- daemon.rs: PORT=37643 :36; health() :75 uses PORT; check_port :145-178; keep_running :260-279; log info "droid daemon started on {PORT}" :270 (target zeron_harness::droid::daemon).
- daemon_client.rs:107-116 `pub(super) fn port(run_env: &BTreeMap<String,String>) -> u16`: run env, then process env ZERON_DROID_DAEMON_PORT, else daemon::PORT.
- mod.rs:53 `pub use daemon::keep_running as keep_daemon_running`; daemon_host mod.rs:872-886, `if port == daemon::PORT` ensure_running.
- managed.rs:237 only caller of keep_daemon_running. check_port callers: ensure_running :194, keep_running :267.
- daemon_process.rs:40 listener(port) spawns powershell Get-NetTCPConnection.

## Brief error
- B8 step 3 says the exe `target\debug\zeron-engine.exe` is rebuilt by `cargo build --locked -p zeron-engine`. Wrong: package `zeron-engine` (crates/engine) is a lib with no bin; the exe is bin `zeron-engine` of package `zeron` (apps/zeron/Cargo.toml:18-20). Right command: `cargo build --locked -p zeron --bin zeron-engine` (manager.rs:24, session 11 build.ps1). That package depends on zeron-ui, so it compiles the UI crate too.

## Engine log
- crates/cli/src/logging.rs:102-124: `{ZERON_DATA_DIR}/logs/zeron-engine.log`, rotated at launch to .old..; if locked, `zeron-engine.<pid>.log`. File layer with_ansi(false). Lines: `2026-11-15T14:36:21.257042Z  WARN zeron_harness::droid: stopping what holds...`, `INFO zeron_harness::droid::daemon: droid daemon started on 37643`.
- zgx spawn (manager.rs:348+) sets ZERON_DATA_DIR = ZERON_ZGX_ENGINE_DATA, ZERON_IPC_PORT = ZERON_ZGX_ENGINE_PORT or 27871 (STAGING_PORT :76), non-beta build.
