//! The process behind Droid's daemon port, read and stopped the way the
//! desktop app does before it starts its own daemon (`main-initLifecycle`):
//! who listens on the port (`Ll`: `Get-NetTCPConnection` / `lsof`), what
//! that process is (`n2`: its name, executable and command line), and
//! stopping it (`XH`), with the outcomes the app reports: gone, a socket a
//! dead process still holds, or a process it may not stop.
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

/// A running process, as much as the platform tells.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct Image {
    pub name: Option<String>,
    pub path: Option<PathBuf>,
    pub command_line: Option<String>,
}

/// What a process on the port is (`n2`'s `identity`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Identity {
    Factory,
    /// Nothing could be read about it, or it's already gone.
    Unverifiable,
    NotFactory,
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

/// What process `pid` is; `None` when there is no such process, or it can't
/// be asked.
pub(super) fn image(pid: u32) -> Option<Image> {
    if cfg!(windows) {
        let json = powershell(&format!(
            "$p = Get-CimInstance Win32_Process -Filter \"ProcessId={pid}\" -ErrorAction SilentlyContinue; \
             if ($p) {{ [pscustomobject]@{{name = $p.Name; executablePath = $p.ExecutablePath; commandLine = $p.CommandLine}} | ConvertTo-Json -Compress }}"
        ))?;
        let value: serde_json::Value = serde_json::from_str(json.trim()).ok()?;
        let text = |key: &str| {
            value[key]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        };
        Some(Image {
            name: text("name"),
            path: text("executablePath").map(PathBuf::from),
            command_line: text("commandLine"),
        })
    } else {
        let line = run(Command::new("ps").args([
            "-p",
            &pid.to_string(),
            "-o",
            "stat=,comm=,command=",
        ]))?;
        let mut parts = line.trim().splitn(2, char::is_whitespace);
        let stat = parts.next()?;
        if stat.starts_with('Z') {
            return None;
        }
        let rest = parts.next().unwrap_or_default().trim_start();
        let mut words = rest.splitn(2, char::is_whitespace);
        Some(Image {
            name: words
                .next()
                .and_then(|comm| comm.rsplit('/').next())
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            path: None,
            command_line: words
                .next()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
        })
    }
}

/// A file name that is a Droid executable: the app's `droid` / `droid-dev`
/// (`/^droid(-dev)?(\.exe)?$/`), plus our own versioned builds such as
/// `droid-1.0.0.exe`. Other programs that merely start with "droid" don't
/// count.
fn names_droid(file: &str) -> bool {
    let base = file
        .trim_matches(['"', '\''])
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or_default()
        .to_lowercase();
    let stem = base.strip_suffix(".exe").unwrap_or(&base);
    stem == "droid"
        || stem
            .strip_prefix("droid-")
            .is_some_and(|rest| rest == "dev" || rest.starts_with(|c: char| c.is_ascii_digit()))
}

/// What the process on the port is, as the app decides it (`n2`): Droid by
/// its name or executable, or by a command line that runs Droid's `daemon`;
/// unverifiable when nothing can be read about it.
pub(super) fn identify(image: Option<&Image>) -> Identity {
    let Some(image) = image else {
        return Identity::Unverifiable;
    };
    let by_path = image
        .path
        .as_deref()
        .and_then(|p| p.to_str())
        .is_some_and(names_droid);
    if by_path || image.name.as_deref().is_some_and(names_droid) {
        return Identity::Factory;
    }
    if let Some(command_line) = &image.command_line {
        let lower = command_line.to_lowercase();
        let mut words = lower.split_whitespace();
        let runs_droid = words.clone().any(names_droid);
        if runs_droid && words.any(|w| w.trim_matches(['"', '\'']) == "daemon") {
            return Identity::Factory;
        }
    }
    if image.name.is_none() && image.path.is_none() && image.command_line.is_none() {
        return Identity::Unverifiable;
    }
    Identity::NotFactory
}

/// Stop `pid`, which holds `port`, and wait for it to go. `tree` takes the
/// process's children with it: a Droid daemon's sessions go with it, while
/// another program loses only the process that holds the port, as the app's
/// `process.kill` does.
pub(super) fn stop(pid: u32, port: u16, tree: bool) -> Stopped {
    #[cfg(unix)]
    let target = signal_target(pid, tree);
    let refused = {
        #[cfg(windows)]
        {
            let mut taskkill = Command::new("taskkill");
            taskkill.args(["/PID", &pid.to_string(), "/F"]);
            if tree {
                taskkill.arg("/T");
            }
            hide_console(&mut taskkill);
            match taskkill.output() {
                Ok(out) if out.status.success() => None,
                Ok(out) => Some(String::from_utf8_lossy(&out.stderr).to_lowercase()),
                Err(error) => Some(error.to_string().to_lowercase()),
            }
        }
        #[cfg(unix)]
        {
            target.and_then(|target| signal(libc::SIGTERM, target))
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = tree;
            None::<String>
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
    // have let go of it too. What ignores SIGTERM gets SIGKILL.
    for _ in 0..6 {
        if image(pid).is_none() {
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    #[cfg(unix)]
    if image(pid).is_some() {
        if let Some(target) = target {
            let _ = signal(libc::SIGKILL, target);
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

/// Target pid for `libc::kill`: `-pid` when `tree` is requested and `pid`
/// leads its own process group (different from ours), otherwise `pid`.
#[cfg(unix)]
fn signal_target(pid: u32, tree: bool) -> Option<libc::pid_t> {
    let pid = libc::pid_t::try_from(pid).ok().filter(|&p| p > 0)?;
    if tree {
        // SAFETY: `getpgid` and `getpgrp` take no pointers and are thread-safe.
        let pgid = unsafe { libc::getpgid(pid) };
        let self_pgid = unsafe { libc::getpgrp() };
        if pgid == pid && pgid != self_pgid {
            return Some(-pid);
        }
    }
    Some(pid)
}

/// Send a signal; the error text when it was refused.
#[cfg(unix)]
fn signal(sig: libc::c_int, target: libc::pid_t) -> Option<String> {
    // SAFETY: `kill` sends `sig` to `target` without dereferencing pointers.
    let rc = unsafe { libc::kill(target, sig) };
    if rc == 0 {
        return None;
    }
    let err = std::io::Error::last_os_error();
    if err.raw_os_error() == Some(libc::EPERM) {
        Some("operation not permitted".into())
    } else {
        Some(err.to_string().to_lowercase())
    }
}

fn powershell(script: &str) -> Option<String> {
    run(Command::new("powershell.exe").args(["-NoProfile", "-NonInteractive", "-Command", script]))
}

/// No console window flashes up for a helper on Windows.
fn hide_console(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

fn run(cmd: &mut Command) -> Option<String> {
    hide_console(cmd);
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

    fn named(name: &str) -> Image {
        Image {
            name: Some(name.into()),
            ..Default::default()
        }
    }

    #[test]
    fn droid_is_known_by_its_name_or_executable() {
        for name in ["droid", "droid.exe", "DROID.EXE", "droid-dev.exe", "droid-1.0.0.exe"] {
            assert_eq!(identify(Some(&named(name))), Identity::Factory, "{name}");
        }
        let at = Image {
            name: Some("something".into()),
            path: Some(PathBuf::from(r"C:\Users\me\bin\droid.exe")),
            ..Default::default()
        };
        assert_eq!(identify(Some(&at)), Identity::Factory);
    }

    #[test]
    fn a_program_that_only_starts_with_droid_is_not_droid() {
        for name in ["droidcam.exe", "droid-helper.exe", "android.exe"] {
            assert_eq!(identify(Some(&named(name))), Identity::NotFactory, "{name}");
        }
    }

    #[test]
    fn a_command_line_counts_only_when_it_runs_droids_daemon() {
        let line = |command: &str| Image {
            name: Some("node.exe".into()),
            command_line: Some(command.into()),
            ..Default::default()
        };
        let daemon = line(r#"node "C:\bin\droid.exe" daemon --port 37643"#);
        assert_eq!(identify(Some(&daemon)), Identity::Factory);
        let exec = line(r#"node "C:\bin\droid.exe" exec"#);
        assert_eq!(identify(Some(&exec)), Identity::NotFactory);
        let other = line("node server.js daemon");
        assert_eq!(identify(Some(&other)), Identity::NotFactory);
    }

    #[test]
    fn a_process_nothing_can_be_read_about_is_unverifiable() {
        assert_eq!(identify(None), Identity::Unverifiable);
        assert_eq!(identify(Some(&Image::default())), Identity::Unverifiable);
    }

    #[cfg(unix)]
    fn ps_stat(pid: u32) -> Option<String> {
        let out = Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "stat="])
            .output()
            .ok()?;
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
            .filter(|s| !s.is_empty())
    }

    #[cfg(unix)]
    #[test]
    fn image_returns_none_for_a_zombie_process() {
        let mut child = Command::new("sh")
            .args(["-c", "exit 0"])
            .spawn()
            .expect("spawn short-lived sh");
        let pid = child.id();

        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while std::time::Instant::now() < deadline {
            if ps_stat(pid).is_some_and(|s| s.starts_with('Z')) {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(
            ps_stat(pid).is_some_and(|s| s.starts_with('Z')),
            "expected child {pid} to enter zombie state before reaping"
        );

        let seen = image(pid);
        let _ = child.wait();
        assert_eq!(seen, None, "zombie process must not be treated as alive");
    }

    #[cfg(unix)]
    #[test]
    fn stop_with_tree_terminates_detached_process_group() {
        use std::io::{BufRead, BufReader};
        use std::os::unix::process::CommandExt;
        use std::process::Stdio;

        let mut cmd = Command::new("sh");
        cmd.args(["-c", "sleep 30 & echo $!; wait"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        cmd.process_group(0);
        let mut leader = cmd.spawn().expect("spawn detached leader");
        let leader_pid = leader.id();

        let mut line = String::new();
        BufReader::new(leader.stdout.take().expect("leader stdout"))
            .read_line(&mut line)
            .expect("read grandchild pid");
        let grandchild_pid: u32 = line.trim().parse().expect("parse grandchild pid");

        assert!(
            image(grandchild_pid).is_some(),
            "grandchild {grandchild_pid} should be running before stop"
        );

        let stopped = stop(leader_pid, 0, true);
        let _ = leader.wait();

        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while std::time::Instant::now() < deadline && image(grandchild_pid).is_some() {
            std::thread::sleep(Duration::from_millis(50));
        }
        let grandchild_still_alive = image(grandchild_pid).is_some();
        if grandchild_still_alive {
            // Clean up leaked grandchild if the assertion is about to fail.
            unsafe {
                libc::kill(grandchild_pid as libc::pid_t, libc::SIGKILL);
            }
        }

        assert_eq!(stopped, Stopped::Gone, "detached leader should stop cleanly");
        assert!(
            !grandchild_still_alive,
            "grandchild {grandchild_pid} in detached process group should have been terminated"
        );
    }
}
