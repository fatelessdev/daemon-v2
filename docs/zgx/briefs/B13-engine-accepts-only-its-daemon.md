# B13: the engine accepts only the Droid daemon it spawned

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`. Follow `briefs/README.md`, "Every brief". Opus 5.5 at high effort. Code in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`. Do not commit; the planning session reviews and commits.

## Why

The user's decision (`decisions.md`, "The Droid engine accepts only its own daemon", 2026-11-15): if a stray Droid daemon holds port 37643, Daemon's engine closes it and accepts only its own.

Today (`crates/harness/src/droid/daemon.rs`, read it whole first; map in `reference/zgx-test-launch.md`):

- At an engine's first check, `check_port` stops whatever Droid-like thing holds 37643 (Factory's `XH`, `must_stop`) and sets `LAUNCHED`. That part stays as it is.
- After that, `check_port` returns `Port::Ready` for anything that answers as a Droid daemon while `LAUNCHED` is set (Factory's `state === Running` guard), without asking whether it is the process this engine spawned.
- `start()` spawns `droid daemon --port 37643` and returns `Ok` as soon as anything listens on the port, even if a stray took the port first and the spawned child failed to bind.

So a stray that takes the port after the first check (this engine's daemon died, or a race at start) is trusted as the engine's own.

## What to build

1. **Remember the spawned child.** `start()` keeps the spawned child's pid (`cmd.spawn()`'s `Child::id()`), in a static beside `LAUNCHED`.
2. **First verify which pid listens.** Before relying on "the listener's pid is the spawned child's pid", check it: Droid's exe may hand the socket to a child process (a launcher). Start `droid daemon --port <a free port that is not 37643>` with `FACTORY_HOME_OVERRIDE` set to a scratch folder, compare `daemon_process::listener(port)` with the spawned pid a few times, then stop only that process by its pid. Never use 37643 for this. If the listener is a descendant rather than the child itself, "own" means the child or any of its descendants. Write down what you found.
3. **A pure decision function**, unit-tested: given this engine's own pid (if any) and the pid Windows names on the port (if any), is the holder a stray? A stray only when both are known, the listener pid is non-zero, and it is not this engine's own (per item 2). **Unknown means leave it alone.** B8's builder saw no listener, or pid 0, on 37643 in 37 of 40 samples while the user's daemon ran (`reference/zgx-test-launch.md`), so a strict check would close the engine's own daemon or restart it in a loop.
4. **`check_port` with `LAUNCHED` set:** when the decision says stray, don't return `Ready`. Treat the port as not ours, as at the first check: the same `must_stop` and identity rules, the same `daemon_process::stop`, and the same log line, plus a warn line saying it was a stray (its pid and the engine's own). The next start spawns a new child and records its pid.
5. **`start()`:** once something listens, apply the same decision. If a stray holds the port, return an error (the next tick's `check_port` stops it and starts again) rather than `Ok`.
6. **B8's guard stays:** an engine whose Droid port is overridden (`keeps_factory_port` false) still does nothing at all on 37643. Keep the message `droid daemon keeper off` word for word: the launch script looks for it in the engine exe.
7. **Deviation row** in the worktree's `references/factory-deviations.md`, the next free number (check the file; B11 may be editing row 126 at the same time, so edit only your new row's line). What Daemon does: after its first check the engine still checks that the daemon on 37643 is the one it spawned, and closes a stray. What Factory does: after its first check it trusts any daemon answering on the port (the `state === Running` guard; the desktop app's `startInternal`, as `daemon.rs` comments name it). Why: the user's decision, so a stray Droid never stands in for Daemon's own. Decided by: **user**, 2026-11-15, `docs/zgx/decisions.md`. State: in place.

## Tests and checks

- Unit tests for the decision function: own and listener equal (not a stray), different (stray), listener unknown or 0 (not a stray), own unknown (not a stray), and whatever item 2 found about descendants.
- `cargo test --locked -p zeron-harness --lib droid::daemon` (10 before; all pass, plus yours).
- Build the engine exe: `cargo build --locked -p zeron --bin zeron-engine` (a running test engine locks it; nothing should be running).
- Never touch the user's daemon on 37643 or the installed Daemon (`zeron.exe`). Don't launch zgx. Item 2's daemon runs on another port with a scratch home, and you stop only the process you started, by pid.
- Builds from PowerShell with vcvars64 loaded. Helper: `C:\Users\dashi\AppData\Local\Temp\claude\f4444dd1f2385d75\5eabe282-7553-4b7b-837c-b305af67f55d\scratchpad\cargo-at.ps1 <dir> <cargo args...>` (sets vcvars64, `RUST_MIN_STACK`, `ZERON_DROID_DAEMON_PORT=9`). Note that this helper sets the port override, so code under test sees an overridden port; the decision function's tests must not depend on the environment. B11's builder runs zgx builds in the same worktree at the same time, so cargo may wait on the target lock.

## Report

Files changed. What item 2 found (child or descendant holds the socket). Tests and counts. The engine build's result. The deviation row's text. Anything that needs the user. Update `reference/zgx-test-launch.md` with the new rule (it is the topic's reference; move its `checked` to the worktree HEAD you checked against) instead of writing a separate keep-file.
