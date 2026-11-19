---
title: Test zgx launch and Droid's daemon keeper
kind: builder's notes (not a finding)
checked: 39ad63fcf573f295848e36b5d81105df53d442c7
sources:
  - crates/harness/src/droid/daemon.rs
  - crates/harness/src/droid/daemon_client.rs
  - crates/harness/src/droid/daemon_process.rs
  - crates/engine/src/managed.rs
  - crates/cli/src/logging.rs
  - apps/zgx/src/engine/manager.rs
  - apps/zeron/Cargo.toml
---

Not in `sources`, because git ignores `.claude` and `fresh.ts` would always list them as gone: the launch script `.claude/skills/verify-droid-harness/scripts/zgx-test.ps1` and the recipe `.claude/skills/verify-droid-harness/features/zgx-app.md`. They exist only on disk (in the main checkout and in the worktree); check them by hand when this note is checked.

# Launching a test zgx without touching Droid's port 37643

Why: `docs/zgx/findings/5.21-test-engine-droid-port.md (deleted 2026-11-15; in git history)`.

## The engine side

- `crates/engine/src/managed.rs` `run_managed`: every managed engine calls `zeron_harness::droid::keep_daemon_running()` (`droid/mod.rs:53` re-exports `daemon::keep_running`). A zgx-started test engine is a managed engine.
- `crates/harness/src/droid/daemon.rs`:
  - `keeps_factory_port(port)`: the one decision, `port == PORT` (37643).
  - `droid_port()`: `daemon_client::port(&Default::default())`, i.e. `ZERON_DROID_DAEMON_PORT` from the process env, else 37643 (`daemon_client.rs` `port`).
  - `keep_running`: returns before starting its thread when the port is overridden, logging `droid daemon keeper off: the droid port is overridden` (target `zeron_harness::droid`, field `port`). The launch script greps the exe for `droid daemon keeper off`: keep the words.
  - `check_port()` → `check_port_on(port)`: returns `Ready` first when overridden; past the guard it probes `port` (= 37643), so a test calling `check_port_on(0)` can never reach Factory's port.
  - The engine accepts only its own daemon (B13, the user's decision 2026-11-15, deviation 133). `start()` stores the spawned child's pid in `OWN` (beside `LAUNCHED`; `own_pid()` is `None` before a spawn). `stray(own, listener)` is the one decision: a stray only when both pids are known, the listener is non-zero and differs from `own`; unknown (no listener, pid 0, nothing spawned yet) is left alone. With `LAUNCHED` set and the port answering as a daemon, `check_port_on` looks up the listener only when `own` is known; a stray gets a warn `a stray droid daemon holds the droid daemon's port, not the one this engine started` (fields `pid`, `own`), then the first check's path (identify, `must_stop`, the `stopping what holds …` line, `daemon_process::stop` with the tree) and `Free`, so the caller spawns again. `start()`, once something answers, returns `Err("a stray droid daemon (pid N) holds port 37643, not the one started (pid M)")` when `stray` says so; the next `check_port` stops it.
  - Who holds the socket (B13, 2026-11-15): `droid.exe daemon --port 37991` with a scratch `FACTORY_HOME_OVERRIDE`, spawned with no window: the listener Windows named was the spawned pid itself each time (3 of ~21 samples, 700 ms apart; the rest no listener, the same flicker as on 37643). Its children were `conhost.exe` and short-lived `cmd.exe`/`powershell.exe` helpers, none listening. So "own" is the child's pid, no descendant rule.
  - Tests: `only_an_engine_on_factorys_port_keeps_it`, `an_overridden_port_leaves_factorys_port_alone`, and `stray`'s four (`the_daemon_this_engine_spawned_is_not_a_stray`, `another_pid_on_the_port_is_a_stray`, `an_unknown_listener_is_not_a_stray`, `without_a_daemon_of_its_own_nothing_is_a_stray`). Run: `cargo test --locked -p zeron-harness --lib droid::daemon` (14 tests across daemon, daemon_client, daemon_process).
- The engine exe `target\debug\zeron-engine.exe` is the bin `zeron-engine` of package `zeron` (`apps/zeron/Cargo.toml` `[[bin]]`); `cargo build --locked -p zeron --bin zeron-engine`. Package `zeron-engine` (`crates/engine`) is a library: `-p zeron-engine` does not rebuild the exe. Package `zeron` depends on `zeron-ui`, so this build compiles the UI crate too.

## The engine zgx starts (debug, non-beta build)

- `apps/zgx/src/engine/manager.rs` `staging`: port `ZERON_ZGX_ENGINE_PORT` or 27871 (`STAGING_PORT`), data `ZERON_ZGX_ENGINE_DATA`, exe `ZERON_ZGX_ENGINE_BIN`. An engine already answering on the port is used as it is (its env, not the launcher's).
- `spawn`: sets `ZERON_DATA_DIR`/`ZERON_IPC_PORT`/edge vars, removes a few, clears nothing else: the launcher's `ZERON_DROID_DAEMON_PORT` and `FACTORY_HOME_OVERRIDE` reach the engine.
- Its log: `crates/cli/src/logging.rs` `open_log_file`: `{ZERON_DATA_DIR}\logs\zeron-engine.log`, rotated at launch to `.old`, `.old.2`…; `zeron-engine.<pid>.log` when the canonical file is locked. No ANSI. Line shape: `2026-11-15T14:36:21.257042Z  WARN zeron_harness::droid: stopping what holds …`, `… INFO zeron_harness::droid::daemon: droid daemon started on 37643`.

## The launch script

`.claude/skills/verify-droid-harness/scripts/zgx-test.ps1` (pwsh or 5.1), this checkout's builds, data `%USERPROFILE%\.daemon-zgx-test`, launch record `zgx-test-launch.json` there, zgx output `zgx-stdout.log`/`zgx-stderr.log` there.

- `-Port -DroidHome [-DryRun]`: refuses (exit 2, one line) on a missing/non-numeric/37643 port, a missing home folder, a missing engine or zgx exe, an engine exe without `droid daemon keeper off`, an engine listening on 27871 (names pid and path). Records the pid on 37643, sets the env (incl. `ZERON_ZGX_ENGINE_PORT=27871`), starts `zeron-zgx.exe --inspect`. `-DryRun` stops before setting env or launching.
- `-Check`: scans the engine log lines stamped since the launch until launch + 2 min, failing (exit 1) on `zeron_harness::droid: stopping` or `droid daemon started on 37643`; then compares the pid on 37643 with the record: fails if another pid listens there, or the recorded pid has died (a listener that doesn't show while its pid lives is not a change). A failure stops only `zeron-zgx`/`zeron-engine` processes whose exe path is this checkout's (`Get-RealPath` follows only `SymbolicLink`/`Junction`, e.g. `target` → `%LOCALAPPDATA%\mbx\targets\v1\<hash>`; the exes themselves are hard links and must not be followed). Warns if no `keeper off` line appeared.
- Listener lookup `Get-Listener`: `Get-NetTCPConnection` (owner > 0), then `netstat -ano`, sampled up to 10 times 300 ms apart until a real pid shows. Windows reports the listener on 37643 as owned by pid 0, or not at all, much of the time while the user's daemon (pid 17128) runs (2026-11-15: 37 of 40 samples absent), in netstat too; so "none" on 37643 is common and not proof nothing listens.

## Still open

- `features/app-drive.md` (GPUI recipe, step 3 and the line after it) still says the override alone keeps the user's daemon untouched; it launches the installed `zeron.exe`, whose engine has no keeper guard. Not changed by B8.
- `wider/zgx-workstreams.ts` and `wider/zgx-automations.ts` refusal text ("Without it a test zgx takes over your own Droid daemon") is true but no longer the whole story; not changed.
