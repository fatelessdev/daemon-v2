# B8 state: done (2026-11-15), awaiting review and commit

Brief: `docs/zgx/briefs/B8-test-engine-port-guard.md`. Worktree `.claude\worktrees\zgx-upstream-merge-349f10` (HEAD fe2d7034), nothing committed or staged. Keep-file: `B8-keep.md` (here). The scratch notes file was deleted; its facts are in the keep-file and below.

## Against the brief

1. Keeper off when the Droid port is overridden (`crates/harness/src/droid/daemon.rs`): **done, tested.** `keeps_factory_port`, `droid_port`, `keep_running` returns before its thread (logs `droid daemon keeper off: the droid port is overridden`), `check_port_on(port)` returns `Ready` first when overridden and probes only `port` past the guard. No deviation row (per brief).
2. `start()` adopting only its own child: **not built**, waits for the user (as the brief says).
3. Launch script `.claude/skills/verify-droid-harness/scripts/zgx-test.ps1` (git-ignored): **done.**
   - `Get-RealPath` follows only `SymbolicLink`/`Junction` (the exes are hard links; following them broke the path and hung 5.1). Checked in pwsh 7 and 5.1: engine and zgx exes resolve to real files under `%LOCALAPPDATA%\mbx\targets\v1\<hash>\debug\`.
   - Found while dry-checking: Windows often reports the listener on 37643 as pid 0 or absent while the user's daemon (pid 17128) runs (37 of 40 samples absent; netstat agrees). `Get-Listener` now samples up to ~3 s for a real pid, and `-Check` fails only if another pid listens on 37643 or the recorded pid has died (truth table checked with mocked values; `-Check` was not run against real data).
4. `features/zgx-app.md` step 2 (script use, refusals, `-Check` rule incl. the new comparison) and `SKILL.md:42` (points at the script): **done** (git-ignored).

## Results

- Engine rebuilt: `cargo build --locked -p zeron --bin zeron-engine`, exit 0 (8 min); `target\debug\zeron-engine.exe` 2026-11-15 21:25, contains `droid daemon keeper off`.
- Dry check `zgx-test.ps1 -Port 40123 -DroidHome <scratch> -DryRun`: exit 0, `dry run: every check passed; nothing launched`, in pwsh 7 and 5.1 (pid on 37643 reported as 17128 or `none`, per the flicker above). `-Port 37643` refused, exit 2. Parser: 0 errors.
- `cargo test --locked -p zeron-harness --lib droid::daemon`: **10 passed, 0 failed** (603 filtered), both new tests included.

## Findings (for the planning session)

- Brief error, B8 step 3: `-p zeron-engine` is a library; the exe is bin `zeron-engine` of package `zeron` (`apps/zeron/Cargo.toml:18-20`). Fix the brief/handoff wording.
- The 37643 listener flicker above: environment behaviour, not caused by B8 (no test or engine of B8's was running when sampled). Worth knowing for anything that reads "who listens on 37643".

## Open (for the user / planning session)

- B8's optional change (`start()` adopts only the daemon it spawned): the user's call.
- `features/app-drive.md` step 3 and the line after it still say the override alone keeps the user's daemon safe; that recipe launches the installed `zeron.exe`, whose engine lacks the keeper guard. Not a file B8 names; not edited.
- `-Check` failing (and stopping this checkout's test processes) on a changed pid with no log line: kept, now with the "recorded pid died or another pid listens" rule. Confirm or relax.
