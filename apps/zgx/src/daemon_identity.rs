//! Daemon's identity (the `daemon` feature, which turns on `beta`): this
//! interface packaged as Daemon, not as the Zeron app (scripts/
//! package-daemon-windows.ps1). A `beta` build as it stands takes Zeron's
//! identity whole (data, engine port, application id, script state, window
//! title), which a real Zeron installed beside it would share: one engine for
//! both apps, one window answering both Start-menu entries. Daemon has its
//! own of each (docs/zgx/findings/5.33-packaging-and-sign-in.md, A3).
//!
//! The engine's data folder and port reach the engine manager
//! (src/engine/manager.rs `zeron_app`), the engine it launches
//! (crates/launch) and the CLI words forwarded to its helper through the
//! environment, as Zeron.app's do: [`apply`] gives this process Daemon's
//! defaults first thing in `main`, so none of those files changes. The same
//! goes for Droid: the engine finds it through `DROID_EXECUTABLE`
//! (crates/harness/src/droid/mod.rs `resolve_executable`), set here to the
//! `droid.exe` packaged beside this version, as Factory's desktop app runs
//! its own `resources\bin\droid.exe` (main-initLifecycle `DH()`).

use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// The app's name: its window titles (Start menu, taskbar, installer are
/// dist/windows/daemon.iss's).
pub const NAME: &str = "Daemon";
/// The application id: Windows' AppUserModelID and the single-instance
/// pipe's name (zgx-desktop native_events.rs), Zeron's being `sh.zeron.app`.
pub const APPLICATION_ID: &str = "sh.daemon.app";
/// zgx's script state, `%APPDATA%\daemon` (zgx-script persist.rs).
pub const SCRIPT_STATE_ID: &str = "daemon";
/// The engine's data folder under `%LOCALAPPDATA%`, Zeron's being `Zeron`.
pub const DATA_FOLDER: &str = "Daemon";
/// The engine's port: clear of production's 27654/27655, staging's and the
/// test rig's 27871, the sign-in callbacks 27641/27642, the smoke test's
/// 27898 and Droid's 37643.
pub const ENGINE_PORT: u16 = 27690;

/// The variables Daemon gives itself where `var` has none: the engine's
/// data folder and port, and the packaged Droid when `exe` (this app) has
/// one beside its version's files.
pub fn defaults(var: impl Fn(&str) -> Option<OsString>, exe: Option<&Path>) -> Vec<(&'static str, OsString)> {
    let mut set = Vec::new();
    if var("ZERON_DATA_DIR").is_none()
        && let Some(dir) = data_dir(&var)
    {
        set.push(("ZERON_DATA_DIR", dir.into_os_string()));
    }
    if var("ZERON_IPC_PORT").is_none() {
        set.push(("ZERON_IPC_PORT", ENGINE_PORT.to_string().into()));
    }
    if var("DROID_EXECUTABLE").is_none()
        && let Some(droid) = exe.and_then(packaged_droid)
    {
        set.push(("DROID_EXECUTABLE", droid.into_os_string()));
    }
    set
}

/// [`defaults`] from this process's environment, set in it.
pub fn apply() {
    let exe = std::env::current_exe().ok();
    for (name, value) in defaults(|name| std::env::var_os(name), exe.as_deref()) {
        // SAFETY: first thing in main, before any thread is started.
        unsafe { std::env::set_var(name, value) };
    }
}

/// `%LOCALAPPDATA%\Daemon`, found as Zeron finds `%LOCALAPPDATA%\Zeron`
/// (crates/cli/src/paths.rs `resolve_data_dir`): LOCALAPPDATA, else
/// USERPROFILE's; elsewhere `~/.daemon`.
fn data_dir(var: &impl Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    let some = |name: &str| var(name).filter(|value| !value.is_empty()).map(PathBuf::from);
    if cfg!(windows) {
        let local = some("LOCALAPPDATA").or_else(|| some("USERPROFILE").map(|home| home.join("AppData").join("Local")))?;
        Some(local.join(DATA_FOLDER))
    } else {
        Some(some("HOME")?.join(".daemon"))
    }
}

/// `<install>\beta\<version>\bin\droid.exe`, when it's there.
#[cfg(windows)]
fn packaged_droid(exe: &Path) -> Option<PathBuf> {
    let dir = zeron_update::windows::install_directory(exe)?;
    let droid = zeron_update::windows::version_files(&dir, crate::about::APP_VERSION).join("bin").join("droid.exe");
    droid.is_file().then_some(droid)
}

#[cfg(not(windows))]
fn packaged_droid(_exe: &Path) -> Option<PathBuf> {
    None
}
