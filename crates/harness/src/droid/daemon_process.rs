//! The process behind Droid's daemon port, read and stopped the way the
//! desktop app does before it starts its own daemon (`main-initLifecycle`):
//! who listens on the port (`Ll`: `Get-NetTCPConnection` / `lsof`), what
//! that process is (`n2`: its executable and start time), and stopping it
//! (`XH`), with the outcomes the app reports: gone, a socket a dead process
//! still holds, or a process it may not stop.
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

/// A running process, as much as the platform tells.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Image {
    pub path: Option<PathBuf>,
    /// When the process started, in Unix milliseconds.
    pub started_ms: Option<i64>,
}

/// How stopping a process ended (`XH`'s `killed` / `zombie_socket` /
/// `kill_privilege_barrier` / `kill_failed_unknown`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Stopped {
    Gone,
    /// The process is gone but the port is still held under its pid.
    ZombieSocket,
    PrivilegeBarrier,
    Failed,
}

/// The pid listening on `port` on this machine, if any.
pub(super) fn listener(port: u16) -> Option<u32> {
    let output = if cfg!(windows) {
        powershell(&format!(
            "(Get-NetTCPConnection -LocalPort {port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess"
        ))
    } else {
        run(Command::new("lsof").args(["-ti", &format!("tcp:{port}"), "-sTCP:LISTEN"]))
    }?;
    output
        .lines()
        .next()?
        .trim()
        .parse()
        .ok()
        .filter(|pid| *pid > 0)
}

/// What process `pid` is; `None` when there is no such process.
pub(super) fn image(pid: u32) -> Option<Image> {
    if cfg!(windows) {
        let json = powershell(&format!(
            "$p = Get-CimInstance Win32_Process -Filter \"ProcessId={pid}\" -ErrorAction SilentlyContinue; \
             if ($p) {{ [pscustomobject]@{{executablePath = $p.ExecutablePath; creationMs = if ($p.CreationDate) {{ [int64]([System.DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds()) }} else {{ $null }} }} | ConvertTo-Json -Compress }}"
        ))?;
        let value: serde_json::Value = serde_json::from_str(json.trim()).ok()?;
        Some(Image {
            path: value["executablePath"].as_str().map(PathBuf::from),
            started_ms: value["creationMs"].as_i64(),
        })
    } else {
        let line = run(Command::new("ps").args(["-p", &pid.to_string(), "-o", "lstart=,comm="]))?;
        let line = line.trim();
        (!line.is_empty()).then(|| Image {
            path: line.split_whitespace().last().map(PathBuf::from),
            started_ms: None,
        })
    }
}

/// Stop `pid`, which holds `port`, and wait for it to go.
pub(super) fn stop(pid: u32, port: u16) -> Stopped {
    let refused = if cfg!(windows) {
        let output = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .output();
        match output {
            Ok(out) if out.status.success() => None,
            Ok(out) => Some(String::from_utf8_lossy(&out.stderr).to_lowercase()),
            Err(error) => Some(error.to_string().to_lowercase()),
        }
    } else {
        match Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .output()
        {
            Ok(out) if out.status.success() => None,
            Ok(out) => Some(String::from_utf8_lossy(&out.stderr).to_lowercase()),
            Err(error) => Some(error.to_string().to_lowercase()),
        }
    };
    match refused {
        Some(why) if why.contains("denied") || why.contains("not permitted") => {
            return Stopped::PrivilegeBarrier;
        }
        Some(_) if image(pid).is_some() => return Stopped::Failed,
        _ => {}
    }
    // As the app does: up to 3 s for the process to go, then the port must
    // have let go of it too.
    for _ in 0..6 {
        if image(pid).is_none() {
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    if image(pid).is_some() {
        return Stopped::Failed;
    }
    if listener(port) == Some(pid) {
        Stopped::ZombieSocket
    } else {
        Stopped::Gone
    }
}

/// Whether the daemon process `image` runs `exe` as it is now: the same
/// executable, started after its last change. A daemon from another Droid,
/// or from before `exe` was rebuilt, is stale.
pub(super) fn runs_current(image: &Image, exe: &Path) -> bool {
    let same = |a: &Path, b: &Path| {
        let canonical = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_owned());
        canonical(a).to_string_lossy().to_lowercase()
            == canonical(b).to_string_lossy().to_lowercase()
    };
    let Some(path) = image.path.as_deref() else {
        return false;
    };
    let built = std::fs::metadata(exe)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64);
    same(path, exe)
        && match (image.started_ms, built) {
            (Some(started), Some(built)) => started >= built,
            _ => true,
        }
}

fn powershell(script: &str) -> Option<String> {
    run(Command::new("powershell.exe").args(["-NoProfile", "-NonInteractive", "-Command", script]))
}

fn run(cmd: &mut Command) -> Option<String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd.output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
        .filter(|s| !s.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_daemon_is_current_only_on_this_exe_since_its_last_build() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("droid.exe");
        std::fs::write(&exe, b"x").unwrap();
        let built = std::fs::metadata(&exe)
            .unwrap()
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        let on = |path: &Path, started_ms| Image {
            path: Some(path.to_owned()),
            started_ms: Some(started_ms),
        };
        assert!(runs_current(&on(&exe, built + 1000), &exe));
        assert!(
            !runs_current(&on(&exe, built - 1000), &exe),
            "started before the rebuild"
        );
        assert!(!runs_current(
            &on(&dir.path().join("other.exe"), built + 1000),
            &exe
        ));
        assert!(!runs_current(
            &Image {
                path: None,
                started_ms: None
            },
            &exe
        ));
    }
}
