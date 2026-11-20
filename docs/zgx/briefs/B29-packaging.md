# B29: zgx packaged and installed as Daemon on Windows (drafted 2026-11-20, session 45, from research 5.33)

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Follow `briefs/README.md`, "Every brief". **Spec:** `findings/5.33-packaging-and-sign-in.md` (A1 to A7; B5 for sign-in). **Before starting:** the user's answers to 5.33's Q1 to Q3 (`decisions.md`); this brief is written for the recommended picks (Q1 a, Q2 a, Q3 a) and says where another answer changes a part.

**Where:** the main checkout, `daemon/droid`. Builds as HANDOFF's "Repository and rig right now" says (PowerShell, vcvars64, `RUST_MIN_STACK=8388608`, one build per log file), but these are **release** builds: `apps/zgx/target/release` and the root `target/release`, not the debug ones the test rig uses. No build or test may run while an in-app check runs on the main checkout. Never touch port 37643, the user's running Daemon or its engine; the install itself (B29f) happens only on the user's word and with their hands where a process must be ended.

**Each part:** its one check, red first where it is a test; commit once green, the message saying how it was verified and naming the Factory or upstream source. Scratch scripts named `b29-*`. A deviation row only where Daemon departs from Factory (Q3 a: Factory's tray not built, a row in B29b's commit).

## B29a: the `daemon` feature and Daemon's identity

- `apps/zgx/Cargo.toml`: feature `daemon = ["beta"]` (beta: :22-28).
- New `apps/zgx/src/daemon_identity.rs`: the name "Daemon", application id `sh.daemon.app`, script-state id `daemon`, data folder `%LOCALAPPDATA%\Daemon`, engine port 27690 (5.33 A3's table; why each).
- Hooks, each a line or two under `cfg(feature = "daemon")`:
  - `main.rs:172` `APP_ID`; `main.rs:364` the application id; window titles `main.rs:1270`, `:1298`.
  - First thing in `main`, beside the `ZGX_CHECK` default (`main.rs:225-229`): when unset, `ZERON_DATA_DIR` and `ZERON_IPC_PORT` get Daemon's defaults, and `DROID_EXECUTABLE` gets the packaged Droid (`<install>\beta\<APP_VERSION>\bin\droid.exe`) when that file exists (Q2 a; with Q2 b, leave `DROID_EXECUTABLE` out). These reach the manager (`engine/manager.rs:180-184`), the engine it launches (`crates/launch/src/lib.rs:103-125`) and Droid's resolution (`crates/harness/src/droid/mod.rs:869-895`) with no edit to those files.
  - Updates off: skip `set_app_follows_channels` (`main.rs:251-252`); Settings › About's check doesn't ask Zeron's feed (`about.rs:350-360`) and offers no update.
- **Check:** one test beside `a_beta_build_manages_zeron_app_s_engine` (`engine/manager.rs:495-521`), run with `--features daemon`: after the defaults are applied, the managed engine's config is port 27690 and `%LOCALAPPDATA%\Daemon` with production's edge, client and 27641; red without the defaults hook. `cargo test --locked --features daemon --bin zeron-zgx <its name>` from `apps/zgx`, then `cargo check --locked --features daemon` for the rest.

## B29b: a second launch brings the window forward (shortfall 2)

- In Zeron's `on_application_event` (`main.rs:364-371`), on `ApplicationEvent::Reopen`: restore the main window if minimized and focus it (zgx-desktop's window `set_minimized(false)` and `request_focus`, `application.rs` around :494-513), as Factory's `second-instance` → `mo()` does (`main-initLifecycle:49553-49558`, :49856-49860). A small hook: keep the main window's handle where `open_main` builds it. Upstream raises on Linux only (`application.rs:8323-8343`); zgx's Windows pipe already delivers `Reopen` (`native_events.rs:376-380`).
- Deviation row (Q3 a): Daemon has no tray; Factory's "Show menu bar icon" (on by default, `GR`, :7613; strings `i18n-en.js:7489-7491`) is a later row.
- **Check:** in B29e's script after install: start `Daemon.exe` a second time while it runs, minimized: one `Daemon.exe` process remains and its window is the foreground one (Win32 `GetForegroundWindow` owner pid), written to the evidence file.

## B29c: the package script

Rewrite `scripts/package-daemon-windows.ps1` from upstream's zgx path (`scripts/package-windows.ps1:97-187`, `.github/workflows/zgx-build.yml:243-287`), for this laptop only (no keys, no `~/.factory` files, no `DirectML.dll`, no `ui-settings.json`):
1. Droid: `bun scripts/build.ts` in `droid/` (as today :76-80).
2. The engine: `LUAU_CXXFLAGS=-DNDEBUG`, `cargo build --release --locked -p zeron` at the root → `target/release/zeron.exe`.
3. zgx: from `apps/zgx`, `cargo build --release --locked --features daemon --target-dir target`.
4. Upstream's refusals, kept whole: staging's marks in either binary (:121-126), Luau's asserts in zgx (:127-131) and in the engine (:138-146), the shared command line in the engine (:132-134); and both answer `--version` with the same version.
5. Stage `daemon-<v>-windows-x86_64\`: `Daemon.exe` (the zgx binary), the VC++ runtime DLLs (today's :100-107), `LICENSE`, `THIRD_PARTY_NOTICES.md`, `licenses\` (upstream's paths :155-159, plus `apps/zgx/fonts/*-OFL.txt`), and `beta\<v>\` with `ui\` (no `ui\tests`), `plugins-builtin\` (each with `plugins-sdk/zeron.luau`), `engine\zeron.exe`, `bin\droid.exe` (:160-172). **No `zeron-update.json`** (5.33 A4).
6. ISCC `dist/windows/daemon.iss` (B29d).
- **Check:** the script inspects its own stage as `zgx-build.yml:258-287` does (versions, files present, `ui\tests` absent, no `zeron-update.json`) and writes the lines to `target/package/daemon-<v>-check.txt`; it must fail on a stage missing `beta\<v>\ui\app.luau` (try once by hand, red, then green).

## B29d: the installer

Rewrite `dist/windows/daemon.iss` (keep its AppId `BF9604BE…`, `PrivilegesRequired=lowest`, `{autopf}\Daemon`, `CloseApplications`):
- `[Files]`: the stage, `beta\*` recursive (as `zeron.iss:82-85`). With Q2 a: also `bin\droid.exe` to `{%USERPROFILE}\bin\droid.exe`, the one there renamed aside first if Windows holds it (a `[Code]` step; memory `install-new-builds`' rename-aside rule).
- `[InstallDelete]`: GPUI's `{app}\zeron.exe`, `zeron.exe.old`, `DirectML.dll`.
- `[Icons]`: Start-menu and optional desktop "Daemon" → `{app}\Daemon.exe`.
- `[Registry]`: `zeron://` → `Daemon.exe` (as today :108-112); none of today's `HKCU\Environment` values.
- First run: copy `%LOCALAPPDATA%\Zeron\opencode-go.json` to `%LOCALAPPDATA%\Daemon\` when the latter has none (`onlyifdoesntexist`, `uninsneveruninstall`), so the Go allowance keeps its key source (`crates/engine/src/opencode_go.rs:42`).
- `[UninstallDelete]`: `{app}\beta` (as `zeron.iss:109-110`). User data is never removed.
- **Check:** ISCC compiles it with B29c's stage; the install itself is proven in B29f.

## B29e: the install check

New `scripts/check-daemon-install.ps1`, read-only, one line per check into an evidence folder (5.33 A7): both exes' `--version`; the version folder's files; no `zeron-update.json`; uninstall entry `{BF9604BE-…}_is1` with the version; `Daemon.lnk` → `Daemon.exe`; `zeron://` → `Daemon.exe`; once Daemon has run: an engine listening on 27690 whose log is under `%LOCALAPPDATA%\Daemon\logs`, nothing listening on 27654, `GET http://127.0.0.1:37643/health` answers `factory-daemon ok` and the listener's process path is the packaged Droid (Q2 a); B29b's second-launch check.
- **Check:** run it against a stage-only folder first (the file checks pass, the process checks report "not running"), then in B29f.

## B29f: the install (on the user's word)

1. The user's go-ahead, with no Droid work running and the test zgx stopped.
2. The user quits the GPUI Daemon window and ends its engine (`zeron.exe engine` under `Programs\Daemon`); confirm with `Get-Process`/the port list that nothing listens on 27654.
3. Run the setup silently (`/VERYSILENT /SUPPRESSMSGBOXES /NORESTART`), then launch `Daemon.exe` from the Start-menu link. Its engine replaces the Droid on 37643 (5.33 A5).
4. Run B29e's script; then one Haiku 5.5 read-only in-app check of the installed app (a short brief like `R44-in-app-check.md`, no test data written).
5. Update MEMORY `install-new-builds` (the routine is now: merge upstream, `scripts/package-daemon-windows.ps1`, B29f steps 2-4), and HANDOFF.
- **Check:** B29e's evidence all green, and the user opening Daemon from the Start menu.

## Signing in (no build)

Nothing to build (5.33 B5). After B29f the user signs in by hand: Sign in in Daemon (production's page, loopback 27641), picks the organization, signs the phone app in to the same account. Then, on the user's answer to 5.33 Q5, the test rig is signed out (rename the rig's `session.json` aside while no test zgx runs; the user's word first, since it changes their account's devices).

## Where it stands (the B29 builder, kept current)

- **B29a** done: `daemon` feature, `apps/zgx/src/daemon_identity.rs`, hooks in `main.rs` and `about.rs`; test `a_daemon_build_manages_daemon_s_own_engine` (manager.rs) red with `defaults` stubbed, then green; `cargo check --locked --features daemon` clean.
- **B29b** done: `apps/zgx/src/reopen.rs` (Factory's `mo()`), hooks in `main.rs` (`on_application_event` takes `Reopen`, `open_main` remembers its window); deviation row 219 (no tray). Compiles with and without `daemon`; its check (second launch, one process, window in front) is in B29e's script and runs only after the install (B29f).
- **B29c** done: `scripts/package-daemon-windows.ps1` built Droid, the engine (13 min) and zgx `--features daemon` (12 min) in release, passed upstream's refusals, staged `target/package/daemon-0.3.9-windows-x86_64/` and its check (`target/package/daemon-0.3.9-check.txt`, 21 PASS, 0 failed); red by hand with `uipp.luau` set aside, then green. It stops at the installer step: no ISCC.
- **B29d** written (`dist/windows/daemon.iss`), **not committed**: its check (ISCC compiles it with B29c's stage) waits on Inno Setup 6, which isn't installed on this laptop; installing it (`winget install JRSoftware.InnoSetup`, a download) is the user's call. Then: `pwsh -File scripts/package-daemon-windows.ps1 -SkipBuild` stages again and builds `target/package/daemon-0.3.9-windows-x86_64-setup.exe`; commit B29d once that passes.
- **B29e** done: `scripts/check-daemon-install.ps1`; its stage-only run (evidence `.claude/skills/verify-droid-harness/evidence/2026-11-20T06-28-45Z-daemon-install/checks.txt`): 11 file checks PASS (the packaged droid.exe already matches `~/bin/droid.exe`), the 3 install checks FAIL as they must before an install (no uninstall entry; `Daemon.lnk` and `zeron://` still the GPUI `zeron.exe`), the 6 running checks "not running". The full run, with `-SecondLaunch` (B29b's check), is B29f step 4.
- **B29d** done (`1936d1d5`, session 45 main session): Inno Setup 6.7.3 installed with winget on the user's word; `package-daemon-windows.ps1 -SkipBuild` compiled `target/package/daemon-0.3.9-windows-x86_64-setup.exe` (148 MB) with no warnings, stage check 0 failed.
- **B29f** done (session 45, the user's "Yes, install Daemon"): the GPUI Daemon wasn't running; the setup ran silently (exit 0, log in the session scratchpad) and replaced it in `%LOCALAPPDATA%\Programs\Daemon`. Its Restart Manager closed the user's Droid on 37643 (pid 17932, "Bun", holding `~/bin/droid.exe`); the new `~/bin/droid.exe` is the packaged one (same SHA256). Opened from the Start menu: `Daemon.exe` 16004, its engine 10360 on 27690, data `%LOCALAPPDATA%\Daemon`; the engine started the bundled Droid on 37643, then replaced it once in its first seconds (`stopping what holds the droid daemon's port pid=17336 health=Daemon identity=Factory`, then `droid daemon started on 37643`, now pid 17352). Check with `-SecondLaunch` (evidence `2026-11-20T06-36-26Z-daemon-install`): one Daemon.exe left and its window restored from minimized, but the foreground stayed with Explorer (Windows doesn't let a script-started process take the foreground), and 37643 was mid-restart. Re-run without it (`2026-11-20T06-37-17Z-daemon-install`): no FAIL, `/health` "factory-daemon ok" from the bundled droid. The engine log warns twice `unknown variant 'droid'` for chat configs written by the GPUI Daemon under its old slug (today's is `acp.daemon-droid`); those rows show without their config.
- **After B29f (session 45):** the user found three faults in the installed Daemon, fixed and reinstalled: no harnesses (the signed-in test rig's offline device, also FATELESS; rig signed out, its device removed, `daf20789`), no Workstreams in Zeron's default Activity view (`47787852`), the Mission row smaller than Plan's (`37723b76`). A reinstall over the running Daemon rolled back (exit 5: the Restart Manager can't shut the windowless engine and Droid); `daemon.iss` `StopDaemon` now stops what runs from `{app}` before install and uninstall (`0a653d23`), proved over a running Daemon (check evidence `2026-11-20T07-13-30Z-daemon-install`). Daemon is signed in to the user's account (the sidebar shows their name).
- **Left:** the user's Start-menu second launch while Daemon is open (B29b's foreground); the Haiku read-only in-app check of the installed app (step 4; the release has no inspector); the uninstall path of `StopDaemon`; the phone app signed in to the same account (the user, by hand).
