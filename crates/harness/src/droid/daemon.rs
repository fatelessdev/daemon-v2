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
use std::{
    io::{Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use super::DroidHarness;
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

/// Droid's daemon is running on its port, started (and restarted) as the
/// desktop app restarts its own: a first start, then up to three more, 2 s,
/// 4 s and 8 s apart. A port another program holds is not taken over: the
/// error says so, as the desktop's does.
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
            match on_port() {
                OnPort::Daemon => return Ok(()),
                OnPort::Other => {
                    return Err(HarnessError::Protocol(format!(
                        "Factory daemon cannot start: port {PORT} is in use by another application"
                    )));
                }
                OnPort::Free => {}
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

fn start(exe: &Path) -> std::io::Result<()> {
    let mut cmd = Command::new(exe);
    cmd.args(["daemon", "--port", &PORT.to_string()])
        .current_dir(crate::executable::home_or_current_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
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
                if let Ok(exe) = DroidHarness::new().resolve_executable()
                    && on_port() == OnPort::Free
                {
                    let _starting = STARTING.lock().unwrap_or_else(|e| e.into_inner());
                    if on_port() == OnPort::Free {
                        match start(&exe) {
                            Ok(()) => tracing::info!("droid daemon started on {PORT}"),
                            Err(error) => tracing::warn!("droid daemon: {error}"),
                        }
                    }
                }
                std::thread::sleep(CHECK_EVERY);
            }
        });
}
