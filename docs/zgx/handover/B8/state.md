# B8 handover (stopped mid-task, 2026-11-15/16)

Brief: `docs/zgx/briefs/B8-test-engine-port-guard.md`. Worktree `.claude\worktrees\zgx-upstream-merge-349f10` (HEAD fe2d7034), nothing committed or staged. Notes: `B8-notes.md`, proposed keep-file: `B8-keep.md` (both here).

## Done / left, against the brief

1. Keeper off when overridden (daemon.rs): **done, tested.**
   - `keeps_factory_port(port) -> bool` (`port == PORT`), `droid_port()` = `daemon_client::port(&Default::default())`.
   - `keep_running` returns before the thread, logging `droid daemon keeper off: the droid port is overridden` (target `zeron_harness::droid`, field `port`).
   - `check_port()` now calls `check_port_on(droid_port())`; `check_port_on(port)` returns `Ok(Port::Ready)` first when overridden. Past the guard it uses `port` (not `PORT`) for `health(port)`, `listener(port)`, `stop(pid, port, …)`, so a test reaching it never probes 37643. `health()` now takes a port; `listening()` calls `health(PORT)`.
   - Comments cite `daemon_host`'s "only connected" and 5.21. No deviation row (per brief).
2. `start()` adopting only its own child: not built (waits for the user), as the brief says.
3. Launch script `.claude/skills/verify-droid-harness/scripts/zgx-test.ps1`: **written, partly verified, one bug to fix.**
   - Modes: `-Port -DroidHome [-DryRun]` (refusals, record pid on 37643, launch) and `-Check` (scan test engine log until launch+2 min, fail on `zeron_harness::droid: stopping` / `droid daemon started on 37643`, then compare pid on 37643; a failure stops only this checkout's zeron-zgx/zeron-engine by exe path). Exit 0/1/2. Uses the checkout holding the script (not a hardcoded path), data `%USERPROFILE%\.daemon-zgx-test`, record `zgx-test-launch.json` there, zgx output logs there, sets `ZERON_ZGX_ENGINE_PORT=27871` explicitly. Env is set only for a real launch, not in `-DryRun`.
   - Session 11's original script called nothing else from its scratchpad (it wrote its logs to `$PSScriptRoot`; now to the data folder).
   - **Bug found (unfixed):** `Get-RealPath` follows any `LinkType`, including `HardLink`. The engine/zgx exes are hard links (link count 2), so it resolves the exe to the wrong thing: it returned `...\mbx\targets\v1\<hash>\debug` without the file name, and under Windows PowerShell 5.1 the same test hung (probably recursion). Fix: follow only `SymbolicLink` and `Junction` (`if ($item -and $item.LinkType -in 'SymbolicLink','Junction')`). Then rerun the scratch function test (below). `Get-RealPath` is used only by `Stop-OwnTestProcesses`.
   - Verified with a scratch test (functions extracted via the AST, fake log): log window by timestamp, continuation lines, JSON time round trip in pwsh 7 and 5.1, listener lookup (37643: pid 17128 `C:\Users\dashi\bin\droid.EXE`; 27871: none). Parser: 0 errors.
4. `features/zgx-app.md` step 2 rewritten (script use, what holds now: engine fix, refusals, `-Check`); `SKILL.md:42` points at the script. **Done.**

## Files changed in the worktree

- `crates/harness/src/droid/daemon.rs`: item 1 plus tests `only_an_engine_on_factorys_port_keeps_it`, `an_overridden_port_leaves_factorys_port_alone` (calls `check_port_on(0)`, asserts `Ready` and `LAUNCHED` unchanged; reachable without the env).
- `.claude/skills/verify-droid-harness/scripts/zgx-test.ps1` (new).
- `.claude/skills/verify-droid-harness/features/zgx-app.md` (step 2).
- `.claude/skills/verify-droid-harness/SKILL.md` (line 42).

## Tests

- `cargo test --locked -p zeron-harness droid::daemon` (PowerShell, vcvars64): **10 passed, 0 failed, 600 filtered out** (lib; the filter also matches daemon_client and daemon_process tests). Both new tests pass.
- Dry check, against the engine exe as it was (built 2026-11-15 10:27, before the fix):
  `refused: ...\target\debug\zeron-engine.exe lacks the daemon keeper's port guard ('droid daemon keeper off'): it would keep 37643; rebuild it` (exit 2). Refusals for no `-Port`, `-Port 37643`, `-Port abc` also print one line, exit 2.
- Engine rebuild `cargo build --locked -p zeron --bin zeron-engine` was started in the background and left running at handover (not killed); its result is unknown. Whether the dry check passes against a rebuilt exe: **not yet known.**

## Findings

- **Brief error, B8 step 3:** it says `target\debug\zeron-engine.exe` is rebuilt by `cargo build --locked -p zeron-engine`. Package `zeron-engine` (`crates/engine`) is a library with no bin; the exe is `[[bin]] zeron-engine` of package `zeron` (`apps/zeron/Cargo.toml:18-20`). Right command: `cargo build --locked -p zeron --bin zeron-engine` (as `apps/zgx/src/engine/manager.rs:24` and session 11's `build.ps1` say). It compiles `zeron-ui` too (`apps/zeron/Cargo.toml:25`).
- Nothing in 5.21 was contradicted by the code read (`daemon.rs` lines, `daemon_client.rs:107-116`, `mod.rs:872-886`, `managed.rs:237`, log line shapes in `%USERPROFILE%\.daemon-zgx-test\logs\zeron-engine.log.old:43-44` all match).
- Engine log: `crates/cli/src/logging.rs:102-124` `{ZERON_DATA_DIR}\logs\zeron-engine.log`, or `zeron-engine.<pid>.log` when locked; no ANSI (`:77`).

## Open questions (for the planning session / user)

- `features/app-drive.md` step 3 and line 22 still say the override alone keeps the user's daemon safe; that recipe launches the installed `zeron.exe`, whose engine has no keeper guard, so it carries the same risk. Not a file B8 names; not edited.
- `-Check` also fails (and stops own test processes) when the pid on 37643 changed but no log line appeared; the brief only said "compares". Keep or relax?

## Next steps

1. Fix `Get-RealPath` (only SymbolicLink/Junction), then rerun `pwsh -NoProfile -File <scratch>\fn-test.ps1` style check (extract functions via AST, fake `$Data`; never run `-Check` against the real data, its fail path stops processes).
2. Confirm the engine exe was rebuilt (`target\debug\zeron-engine.exe` newer than the daemon.rs edit; `Select-String -SimpleMatch 'droid daemon keeper off' -Quiet` true). If not, run `cargo build --locked -p zeron --bin zeron-engine` in the background.
3. Rerun the dry check: `pwsh -NoProfile -File .claude\skills\verify-droid-harness\scripts\zgx-test.ps1 -Port 40123 -DroidHome <any existing folder> -DryRun`; expect `dry run: every check passed; nothing launched` unless an engine answers on 27871.
4. Report per the brief; the planning session merges `B8-keep.md` into `docs/zgx/reference/` (fix its Get-RealPath line if changed).
