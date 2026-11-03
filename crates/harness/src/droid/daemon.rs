//! Droid's background service (`droid daemon`) and what Zeron asks of it.
//!
//! - Only that service runs the automation scheduler: a TUI or `droid exec`
//!   hosts a daemon core of its own that never does. So [`keep_running`]
//!   starts one when Zeron starts, on Factory's default daemon port, and
//!   starts it again if it goes away. It is started detached and outlives
//!   Zeron, like the model proxy ([`super::proxy`]), so automations fire on
//!   schedule while Zeron is closed too.
//! - Zeron drives it as a client ([`super::daemon_client`]), as the Factory
//!   desktop app does: chats, workstreams and automations all go through it.
//! - Like the desktop app, Zeron tells its daemon from another program on the
//!   port by the daemon's health answer (`GET /health` → `factory-daemon ok`,
//!   the desktop's `probeFactoryDaemonOnPort`), and when the daemon is gone
//!   it restarts it the desktop's way ([`ensure_running`]) instead of running
//!   Droid any other way.
//! - The desktop app replaces any Factory daemon it finds on its port when it
//!   launches, so it always runs its own build. Ours outlives Zeron, so it is
//!   replaced only when stale: on another Droid, or older than the installed
//!   build ([`daemon_process::runs_current`]), and only while no run uses it.
//!   A Droid holding the port without answering is stopped too; any other
//!   program is left alone, and the error says which of the desktop's cases
//!   it is (another application, a dead process's socket, a daemon it may
//!   not stop).
use std::{
    io::{Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use super::{DroidHarness, daemon_process};
use crate::HarnessError;

/// Factory's default daemon port (`DEFAULT_PROD_PORT`).
pub(super) const PORT: u16 = 37643;
/// The desktop app's daemon restarts: at most three, 2 s, 4 s and 8 s apart
/// (`MAX_RESTART_ATTEMPTS`, `RESTART_BACKOFF_MS * 2 ** (attempt - 1)`).
const MAX_RESTART_ATTEMPTS: u32 = 3;
const RESTART_BACKOFF: Duration = Duration::from_secs(2);
/// How often [`keep_running`] checks the service is still there.
const CHECK_EVERY: Duration = Duration::from_secs(60);
/// How long a fresh service gets to start listening.
const START_TIMEOUT: Duration = Duration::from_secs(45);

/// What answers on the daemon's port.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OnPort {
    Free,
    /// Droid's daemon (its health answer names it).
    Daemon,
    /// Something else holds the port.
    Other,
}

/// The desktop's probe: a Factory daemon answers `GET /health` with a body
/// naming it (`web-socket-server.ts`; the legacy `ok` counts too).
fn on_port() -> OnPort {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, PORT));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return OnPort::Free;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    if stream
        .write_all(b"GET /health HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n")
        .is_err()
    {
        return OnPort::Other;
    }
    let mut reply = String::new();
    let _ = stream.take(4096).read_to_string(&mut reply);
    let body = reply.split("\r\n\r\n").nth(1).unwrap_or_default().trim();
    if reply.starts_with("HTTP/") && reply.contains(" 200") && (body.contains("factory-daemon") || body == "ok") {
        OnPort::Daemon
    } else {
        OnPort::Other
    }
}

fn listening() -> bool {
    on_port() == OnPort::Daemon
}

static STARTING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// The build of Droid last confirmed to be the one the daemon runs (its
/// executable's modification time), so a run's start needn't look again.
static CONFIRMED: std::sync::Mutex<Option<std::time::SystemTime>> = std::sync::Mutex::new(None);

/// Why the port can't host our daemon, in the desktop app's words
/// (`startInternal`'s `not_factory` / `zombie_socket` / `privilege_barrier`).
fn blocked(reason: Blocked) -> HarnessError {
    HarnessError::Protocol(match reason {
        Blocked::NotFactory => format!(
            "Factory daemon cannot start: port {PORT} is in use by another application"
        ),
        Blocked::ZombieSocket => format!(
            "Factory daemon cannot start: port {PORT} is held by a process that no longer exists. This is typically caused by endpoint-protection software or a Windows kernel issue preventing socket cleanup. A reboot is usually required to clear it."
        ),
        Blocked::PrivilegeBarrier => format!(
            "Factory daemon cannot start: a previous daemon is still running on port {PORT} and cannot be terminated. Please sign out and back in, or reboot, to clear it."
        ),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Blocked {
    NotFactory,
    ZombieSocket,
    PrivilegeBarrier,
}

/// What a check of the port found.
enum Port {
    /// Our daemon, on the current build of `exe`.
    Ready,
    /// Free for a new daemon (perhaps after stopping a stale one).
    Free,
}

/// Look at what holds the port, as the desktop app does before starting its
/// daemon (`XH`). A Droid daemon on another executable, or started before
/// `exe` was last rebuilt, is stale: it is stopped when `may_replace` (no run
/// of ours is listening to it), else kept until it may be. A Droid that holds
/// the port without answering is stopped. Any other program is left alone.
fn check_port(exe: &Path, may_replace: bool) -> Result<Port, HarnessError> {
    let built = std::fs::metadata(exe).and_then(|m| m.modified()).ok();
    match on_port() {
        OnPort::Free => Ok(Port::Free),
        OnPort::Daemon => {
            let confirmed = CONFIRMED.lock().unwrap_or_else(|e| e.into_inner());
            if built.is_some() && *confirmed == built {
                return Ok(Port::Ready);
            }
            drop(confirmed);
            let Some(pid) = daemon_process::listener(PORT) else {
                return Ok(Port::Ready);
            };
            match daemon_process::image(pid) {
                Some(image) if daemon_process::runs_current(&image, exe) => {
                    *CONFIRMED.lock().unwrap_or_else(|e| e.into_inner()) = built;
                    Ok(Port::Ready)
                }
                Some(_) if !may_replace => {
                    tracing::info!(target: "zeron_harness::droid", pid, "droid daemon is stale; replaced once no run uses it");
                    Ok(Port::Ready)
                }
                Some(image) => {
                    tracing::warn!(target: "zeron_harness::droid", pid, path = ?image.path, "stopping a stale droid daemon");
                    replace(pid)
                }
                None => Err(blocked(Blocked::ZombieSocket)),
            }
        }
        OnPort::Other => {
            let Some(pid) = daemon_process::listener(PORT) else {
                return Err(blocked(Blocked::NotFactory));
            };
            match daemon_process::image(pid) {
                None => Err(blocked(Blocked::ZombieSocket)),
                Some(image) if is_droid(&image) => {
                    tracing::warn!(target: "zeron_harness::droid", pid, "stopping a droid daemon that does not answer");
                    replace(pid)
                }
                Some(_) => Err(blocked(Blocked::NotFactory)),
            }
        }
    }
}

/// A process running a Droid executable (`droid`, `droid.exe`, a renamed
/// build such as `droid-1.0.0.exe`), as the app's identity check names it.
fn is_droid(image: &daemon_process::Image) -> bool {
    image
        .path
        .as_deref()
        .and_then(Path::file_stem)
        .and_then(|s| s.to_str())
        .is_some_and(|stem| stem.to_lowercase().starts_with("droid"))
}

/// Stop `pid` to free the port.
fn replace(pid: u32) -> Result<Port, HarnessError> {
    *CONFIRMED.lock().unwrap_or_else(|e| e.into_inner()) = None;
    match daemon_process::stop(pid, PORT) {
        daemon_process::Stopped::Gone => Ok(Port::Free),
        daemon_process::Stopped::ZombieSocket => Err(blocked(Blocked::ZombieSocket)),
        daemon_process::Stopped::PrivilegeBarrier | daemon_process::Stopped::Failed => {
            Err(blocked(Blocked::PrivilegeBarrier))
        }
    }
}

/// Droid's daemon is running on its port on the current build, started (and
/// restarted) as the desktop app restarts its own: a first start, then up to
/// three more, 2 s, 4 s and 8 s apart. A port another program holds is not
/// taken over: the error says why, in the desktop's words.
pub(super) async fn ensure_running(exe: &Path) -> Result<(), HarnessError> {
    let exe = exe.to_owned();
    tokio::task::spawn_blocking(move || {
        // One start at a time: runs opening together share it.
        let _starting = STARTING.lock().unwrap_or_else(|e| e.into_inner());
        let mut last = String::new();
        for attempt in 0..=MAX_RESTART_ATTEMPTS {
            if attempt > 0 {
                std::thread::sleep(RESTART_BACKOFF * 2u32.pow(attempt - 1));
            }
            match check_port(&exe, !super::daemon_client::in_use())? {
                Port::Ready => return Ok(()),
                Port::Free => {}
            }
            match start(&exe) {
                Ok(()) => return Ok(()),
                Err(error) => {
                    tracing::warn!(target: "zeron_harness::droid", attempt, %error, "droid daemon start");
                    last = error.to_string();
                }
            }
        }
        Err(HarnessError::Protocol(format!(
            "Factory daemon failed to start: {last}"
        )))
    })
    .await
    .map_err(|e| HarnessError::Protocol(e.to_string()))?
}

/// Where the daemon's own output goes: the desktop app keeps it in
/// `desktop-droid.log`; ours sits with Droid's other logs.
fn log_file() -> std::io::Result<std::fs::File> {
    let dir = super::factory_home(&Default::default()).join("logs");
    std::fs::create_dir_all(&dir)?;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(LOG_FILE))
}

/// The daemon's stdout and stderr, under `<factory home>/logs`.
pub(super) const LOG_FILE: &str = "daemon-zeron.log";

fn start(exe: &Path) -> std::io::Result<()> {
    let log = log_file()?;
    let mut cmd = Command::new(exe);
    // `--droid-path`: the sessions it spawns run this same Droid, as the
    // desktop app passes its bundled exe (`DH()`), rather than whatever
    // `droid` the daemon would resolve on PATH.
    cmd.args(["daemon", "--port", &PORT.to_string(), "--droid-path"])
        .arg(exe)
        // As the desktop app starts its daemon: Zeron owns Droid's updates.
        .env("FACTORY_DROID_AUTO_UPDATE_ENABLED", "false")
        .current_dir(crate::executable::home_or_current_dir())
        .stdin(Stdio::null())
        .stdout(log.try_clone()?)
        .stderr(log);
    super::proxy::detach(&mut cmd);
    cmd.spawn()?;
    let deadline = Instant::now() + START_TIMEOUT;
    while Instant::now() < deadline {
        if listening() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    Err(std::io::Error::other(format!(
        "droid daemon did not start listening on {PORT}"
    )))
}

/// Keep a `droid daemon` running while Zeron runs, if Droid is installed.
pub fn keep_running() {
    let _ = std::thread::Builder::new()
        .name("zeron-droid-daemon".into())
        .spawn(|| {
            loop {
                if let Ok(exe) = DroidHarness::new().resolve_executable() {
                    let _starting = STARTING.lock().unwrap_or_else(|e| e.into_inner());
                    // A stale daemon (an older build, another Droid) is
                    // replaced as the desktop app replaces any it finds at
                    // launch, but never under a run that is using it.
                    match check_port(&exe, !super::daemon_client::in_use()) {
                        Ok(Port::Ready) => {}
                        Ok(Port::Free) => match start(&exe) {
                            Ok(()) => tracing::info!("droid daemon started on {PORT}"),
                            Err(error) => tracing::warn!("droid daemon: {error}"),
                        },
                        Err(error) => tracing::warn!("droid daemon: {error}"),
                    }
                }
                std::thread::sleep(CHECK_EVERY);
            }
        });
}
