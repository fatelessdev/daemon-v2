//! Droid's background service (`droid daemon`) and what Zeron asks of it.
//!
//! - Only that service runs the automation scheduler: a TUI or `droid exec`
//!   hosts a daemon core of its own that never does. So [`keep_running`]
//!   starts one when Zeron's engine starts, on Factory's default daemon port,
//!   and starts it again if it goes away. It is started detached and outlives
//!   Zeron, so automations fire on schedule while Zeron is closed too.
//! - Zeron drives it as a client ([`super::daemon_client`]), as the Factory
//!   desktop app does: chats, workstreams and automations all go through it.
//! - Like the desktop app, Zeron tells its daemon from another program on the
//!   port by the daemon's health answer (`GET /health` → `factory-daemon ok`,
//!   the desktop's `r2`), and when the daemon is gone it restarts it the
//!   desktop's way ([`ensure_running`]) instead of running Droid any other way.
//! - Every start clears the port first, as the desktop's does (`XH`, from
//!   `startInternal`). So the first check after the engine launches replaces
//!   any Factory daemon it finds, and a program that answers HTTP as something
//!   else, or that can't be identified, is stopped too. Only a program known
//!   not to be Factory's, that doesn't answer HTTP, is left alone, and then
//!   the error says so in the desktop's words.
//! - After that first check the desktop app trusts any daemon answering on
//!   the port. Zeron's engine still asks whether it is the one it spawned,
//!   and stops a stray as it would at the first check ([`stray`]; the user's
//!   decision, deviation 133).
use std::{
    io::{Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    path::Path,
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, AtomicU32, Ordering},
    time::{Duration, Instant},
};

use super::{
    DroidHarness,
    daemon_process::{self, Identity},
};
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

/// What answers `GET /health` on the daemon's port (the desktop's `r2`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Health {
    /// Droid's daemon: its health answer names it.
    Daemon,
    /// Something else that speaks HTTP.
    Foreign,
    NoResponse,
}

/// `r2`: a successful answer whose body is `factory-daemon ok` (perhaps with
/// more after it) or the legacy `ok` is the daemon; any other HTTP answer is
/// foreign, and anything else is no answer at all.
fn read_health(reply: &str) -> Health {
    if !reply.starts_with("HTTP/") {
        return Health::NoResponse;
    }
    let ok = reply
        .split_whitespace()
        .nth(1)
        .is_some_and(|status| status.starts_with('2'));
    let body = reply.split("\r\n\r\n").nth(1).unwrap_or_default().trim();
    if ok && (body == "factory-daemon ok" || body.starts_with("factory-daemon ok ") || body == "ok") {
        Health::Daemon
    } else {
        Health::Foreign
    }
}

fn health(port: u16) -> Health {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return Health::NoResponse;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    if stream
        .write_all(b"GET /health HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n")
        .is_err()
    {
        return Health::NoResponse;
    }
    let mut reply = String::new();
    let _ = stream.take(4096).read_to_string(&mut reply);
    read_health(&reply)
}

/// Whether this process looks after Factory's port, as the desktop app looks
/// after its daemon's: only when its Droid port is Factory's. A test's own
/// daemon (`ZERON_DROID_DAEMON_PORT`, [`super::daemon_client::port`]) is only
/// connected, as a chat's `daemon_host` treats it (`mod.rs`, `if port ==
/// daemon::PORT`), so such an engine never checks, stops or starts anything
/// on Factory's port. Daemon's test plumbing, not a Factory behaviour.
fn keeps_factory_port(port: u16) -> bool {
    port == PORT
}

/// The Droid port this process's runs use (its env, not a run's).
fn droid_port() -> u16 {
    super::daemon_client::port(&Default::default())
}

/// `XH`: whether what holds the port goes. Only a program known not to be
/// Factory's, that doesn't answer HTTP, stays.
fn must_stop(health: Health, identity: Identity) -> bool {
    match health {
        Health::Daemon | Health::Foreign => true,
        Health::NoResponse => identity != Identity::NotFactory,
    }
}

static STARTING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// This process has cleared the port: a daemon answering now is the one it
/// started, not one to replace, unless it is a [`stray`]. The app's
/// `state === Running` guard.
static LAUNCHED: AtomicBool = AtomicBool::new(false);

/// The pid of the daemon this process last spawned ([`start`]); 0 before it
/// spawned one. The spawned `droid daemon` holds the port itself, not a child
/// of it (seen on Windows, 2026-11-15, B13: the listener Windows named was
/// the spawned pid every time it named one).
static OWN: AtomicU32 = AtomicU32::new(0);

fn own_pid() -> Option<u32> {
    Some(OWN.load(Ordering::Relaxed)).filter(|pid| *pid > 0)
}

/// The pid of a stray holding the port: a listener that isn't the daemon
/// this process spawned. Only when both are known: Windows often names no
/// listener, or pid 0, while a daemon listens (`reference/zgx-test-launch.md`),
/// and an unknown holder is left alone, so the engine never stops its own
/// daemon on a missed lookup. Daemon's rule, not Factory's (deviation 133).
fn stray(own: Option<u32>, listener: Option<u32>) -> Option<u32> {
    match (own, listener) {
        (Some(own), Some(pid)) if own > 0 && pid > 0 && pid != own => Some(pid),
        _ => None,
    }
}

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
    /// Our daemon is on it.
    Ready,
    /// Free for a new daemon (perhaps after stopping what held it).
    Free,
}

/// Clear the port before a start, as the desktop app does (`XH`). A daemon
/// this launch already started stays.
fn check_port() -> Result<Port, HarnessError> {
    check_port_on(droid_port())
}

/// [`check_port`] for a process whose Droid port is `port`. One that isn't
/// Factory's ([`keeps_factory_port`]) leaves Factory's port alone: what
/// answers on its own port is a test's daemon, only connected. Past that
/// guard `port` is [`PORT`]; the checks below use `port` all the same, so a
/// test reaching them with a port of its own never probes Factory's.
///
/// Once the port was cleared, a daemon answering on it is ours unless
/// Windows names another pid on it ([`stray`]); a stray goes as anything did
/// at the first check.
fn check_port_on(port: u16) -> Result<Port, HarnessError> {
    if !keeps_factory_port(port) {
        return Ok(Port::Ready);
    }
    let health = health(port);
    let listener = if health == Health::Daemon && LAUNCHED.load(Ordering::Relaxed) {
        let own = own_pid();
        // Without a pid of our own there's nothing to compare: no lookup.
        let listener = own.and_then(|_| daemon_process::listener(port));
        let Some(pid) = stray(own, listener) else {
            return Ok(Port::Ready);
        };
        tracing::warn!(target: "zeron_harness::droid", pid, own = own.unwrap_or_default(), "a stray droid daemon holds the droid daemon's port, not the one this engine started");
        Some(pid)
    } else {
        daemon_process::listener(port)
    };
    let Some(pid) = listener else {
        return match health {
            Health::NoResponse => {
                LAUNCHED.store(true, Ordering::Relaxed);
                Ok(Port::Free)
            }
            // It answers but its pid can't be read, so there's nothing to stop.
            Health::Daemon => Ok(Port::Ready),
            Health::Foreign => Err(blocked(Blocked::NotFactory)),
        };
    };
    let identity = daemon_process::identify(daemon_process::image(pid).as_ref());
    if !must_stop(health, identity) {
        tracing::warn!(target: "zeron_harness::droid", pid, ?health, ?identity, "the droid daemon's port is held by another program");
        return Err(blocked(Blocked::NotFactory));
    }
    tracing::warn!(target: "zeron_harness::droid", pid, ?health, ?identity, "stopping what holds the droid daemon's port");
    let tree = health == Health::Daemon || identity == Identity::Factory;
    match daemon_process::stop(pid, port, tree) {
        daemon_process::Stopped::Gone => {
            LAUNCHED.store(true, Ordering::Relaxed);
            Ok(Port::Free)
        }
        daemon_process::Stopped::ZombieSocket => Err(blocked(Blocked::ZombieSocket)),
        daemon_process::Stopped::PrivilegeBarrier | daemon_process::Stopped::Failed => {
            Err(blocked(Blocked::PrivilegeBarrier))
        }
    }
}

/// Droid's daemon is running on its port, started (and restarted) as the
/// desktop app restarts its own: a first start, then up to three more, 2 s,
/// 4 s and 8 s apart. When the port can't be cleared, the error says why, in
/// the desktop's words.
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
            match check_port()? {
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

/// Reap the spawned daemon once it exits so it never lingers as a Unix
/// `<defunct>` zombie while Zeron stays alive.
fn reap_in_background(mut child: std::process::Child) {
    let pid = child.id();
    if let Err(error) = std::thread::Builder::new()
        .name(format!("zeron-droid-reap-{pid}"))
        .spawn(move || {
            let _ = child.wait();
        })
    {
        tracing::warn!(
            target: "zeron_harness::droid",
            pid,
            %error,
            "failed to spawn droid daemon reaper thread"
        );
    }
}

/// Terminate and reap a daemon child whose startup failed (timeout or stray
/// listener), and clear `OWN` if it still points to this child.
fn cleanup_failed_start(child: &mut std::process::Child, own: u32, port: u16) {
    if matches!(child.try_wait(), Ok(None)) {
        let _ = daemon_process::stop(own, port, true);
        if matches!(child.try_wait(), Ok(None)) {
            let _ = child.kill();
        }
        let _ = child.wait();
    }
    let _ = OWN.compare_exchange(own, 0, Ordering::Relaxed, Ordering::Relaxed);
}

fn start(exe: &Path) -> std::io::Result<()> {
    start_on(exe, PORT, START_TIMEOUT)
}

fn start_on(exe: &Path, port: u16, timeout: Duration) -> std::io::Result<()> {
    let log = log_file()?;
    let mut cmd = Command::new(exe);
    // `--droid-path`: the sessions it spawns run this same Droid, as the
    // desktop app passes its bundled exe (`DH()`), rather than whatever
    // `droid` the daemon would resolve on PATH.
    cmd.args(["daemon", "--port", &port.to_string(), "--droid-path"])
        .arg(exe)
        // As the desktop app starts its daemon: Zeron owns Droid's updates.
        .env("FACTORY_DROID_AUTO_UPDATE_ENABLED", "false")
        .current_dir(crate::executable::home_or_current_dir())
        .stdin(Stdio::null())
        .stdout(log.try_clone()?)
        .stderr(log);
    detach(&mut cmd);
    let mut child = cmd.spawn()?;
    let own = child.id();
    OWN.store(own, Ordering::Relaxed);
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if health(port) == Health::Daemon {
            // Something took the port before our daemon could: not ours. The
            // next check stops it and starts again ([`check_port_on`]).
            if let Some(pid) = stray(Some(own), daemon_process::listener(port)) {
                cleanup_failed_start(&mut child, own, port);
                return Err(std::io::Error::other(format!(
                    "a stray droid daemon (pid {pid}) holds port {port}, not the one started (pid {own})"
                )));
            }
            reap_in_background(child);
            return Ok(());
        }
        if let Some(status) = child.try_wait()? {
            let _ = OWN.compare_exchange(own, 0, Ordering::Relaxed, Ordering::Relaxed);
            return Err(std::io::Error::other(format!(
                "droid daemon (pid {own}) exited before listening on {port} ({status})"
            )));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        std::thread::sleep(Duration::from_millis(200).min(remaining));
    }
    cleanup_failed_start(&mut child, own, port);
    Err(std::io::Error::other(format!(
        "droid daemon did not start listening on {port}"
    )))
}

/// Keep a `droid daemon` running while Zeron's engine runs, if Droid is
/// installed. Only the app's background engine may call this: its first check
/// replaces whatever daemon is on the port, so a test or a second process that
/// did would take down the daemon in use.
///
/// An engine whose Droid port is overridden (a test engine on a `serve.ts`
/// Droid) keeps nothing: its daemon is only connected, as `daemon_host`
/// treats it. Without this a test engine stopped the user's daemon on
/// Factory's port and started one with the test's Droid home
/// (`docs/zgx/findings/5.21-test-engine-droid-port.md`). The launch script
/// in the `verify-droid-harness` skill finds this message in the engine's
/// exe before it launches one, so keep its words.
pub fn keep_running() {
    let port = droid_port();
    if !keeps_factory_port(port) {
        tracing::info!(target: "zeron_harness::droid", port, "droid daemon keeper off: the droid port is overridden");
        return;
    }
    let _ = std::thread::Builder::new()
        .name("zeron-droid-daemon".into())
        .spawn(|| {
            loop {
                if let Ok(exe) = DroidHarness::new().resolve_executable() {
                    let _starting = STARTING.lock().unwrap_or_else(|e| e.into_inner());
                    match check_port() {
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

/// A hidden console, and not in Zeron's process group: the process outlives
/// Zeron. The console is there but has no window, as the Factory desktop
/// app starts its daemon (`windowsHide`, which Node turns into
/// `CREATE_NO_WINDOW`): what the process starts shares that console, so a
/// console program it runs without asking to be hidden (Droid's ripgrep
/// for Glob and Grep, `grep-utils.ts`) opens no window. `DETACHED_PROCESS`
/// would leave it no console at all, and each such program a visible one.
fn detach(cmd: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_health_answer_names_the_daemon() {
        let ok = |body: &str| format!("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n{body}");
        assert_eq!(read_health(&ok("factory-daemon ok")), Health::Daemon);
        assert_eq!(read_health(&ok("factory-daemon ok v2")), Health::Daemon);
        assert_eq!(read_health(&ok("ok")), Health::Daemon, "the legacy answer");
        assert_eq!(read_health(&ok("hello")), Health::Foreign);
        assert_eq!(read_health(&ok("factory-daemon-ish")), Health::Foreign);
        assert_eq!(
            read_health("HTTP/1.1 404 Not Found\r\n\r\nfactory-daemon ok"),
            Health::Foreign
        );
        assert_eq!(read_health(""), Health::NoResponse);
        assert_eq!(read_health("SSH-2.0-OpenSSH"), Health::NoResponse);
    }

    #[test]
    fn what_holds_the_port_goes_as_the_app_decides() {
        use Health::{Daemon, Foreign, NoResponse};
        use Identity::{Factory, NotFactory, Unverifiable};
        // `confirmed_http`, whatever the process looks like.
        assert!(must_stop(Daemon, NotFactory));
        // `aggressive_foreign_http`.
        assert!(must_stop(Foreign, NotFactory));
        // `confirmed_identity`.
        assert!(must_stop(NoResponse, Factory));
        // `aggressive_unverifiable`.
        assert!(must_stop(NoResponse, Unverifiable));
        // `not_factory`: the only case left alone.
        assert!(!must_stop(NoResponse, NotFactory));
    }

    /// The spawned pid is the listener itself (B13 saw no launcher in
    /// between), so only that pid is ours.
    #[test]
    fn the_daemon_this_engine_spawned_is_not_a_stray() {
        assert_eq!(stray(Some(23896), Some(23896)), None);
    }

    #[test]
    fn another_pid_on_the_port_is_a_stray() {
        assert_eq!(stray(Some(23896), Some(17128)), Some(17128));
        // A child of ours is not ours: the spawned daemon holds the port.
        assert_eq!(stray(Some(23896), Some(23897)), Some(23897));
    }

    /// Windows often names no listener, or pid 0, while a daemon listens:
    /// unknown is left alone, never stopped.
    #[test]
    fn an_unknown_listener_is_not_a_stray() {
        assert_eq!(stray(Some(23896), None), None);
        assert_eq!(stray(Some(23896), Some(0)), None);
    }

    /// Before this engine spawned a daemon (one it found at its first check
    /// answered, but no pid could be read) there's nothing to compare.
    #[test]
    fn without_a_daemon_of_its_own_nothing_is_a_stray() {
        assert_eq!(stray(None, Some(17128)), None);
        assert_eq!(stray(Some(0), Some(17128)), None);
        assert_eq!(stray(None, None), None);
    }

    #[test]
    fn only_an_engine_on_factorys_port_keeps_it() {
        assert!(keeps_factory_port(37643));
        assert!(keeps_factory_port(PORT));
        for port in [0, 1, 37642, 37644, 40123, u16::MAX] {
            assert!(!keeps_factory_port(port), "{port}");
        }
    }

    /// The overridden branch answers before any probe: no connection, no
    /// listener lookup, no stop. Port 0 can't be listened on, so even with
    /// the guard broken this test would find nothing to stop, and it never
    /// probes Factory's port.
    #[test]
    fn an_overridden_port_leaves_factorys_port_alone() {
        let launched = LAUNCHED.load(Ordering::Relaxed);
        assert!(matches!(check_port_on(0), Ok(Port::Ready)));
        assert_eq!(LAUNCHED.load(Ordering::Relaxed), launched, "nothing was cleared");
    }

    #[cfg(unix)]
    fn free_port() -> u16 {
        std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .expect("bind ephemeral port")
            .local_addr()
            .expect("local addr")
            .port()
    }

    #[cfg(unix)]
    fn write_executable_script(dir: &Path, name: &str, body: &str) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, body).expect("write script");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))
            .expect("chmod script");
        path
    }

    #[cfg(unix)]
    fn ps_exists(pid: u32) -> bool {
        Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "stat="])
            .output()
            .is_ok_and(|out| {
                out.status.success() && !String::from_utf8_lossy(&out.stdout).trim().is_empty()
            })
    }

    #[cfg(unix)]
    #[test]
    fn start_on_reaps_spawned_child_when_stopped() {
        let _starting = STARTING.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().expect("tempdir");
        let script = write_executable_script(
            dir.path(),
            "fake-daemon.py",
            r#"#!/usr/bin/env python3
import http.server, socketserver, sys
port = int(sys.argv[sys.argv.index('--port') + 1])
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'factory-daemon ok')
    def log_message(self, *args): pass
socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(('127.0.0.1', port), H) as s:
    s.serve_forever()
"#,
        );
        let port = free_port();
        start_on(&script, port, Duration::from_secs(5)).expect("daemon should start");
        let pid = own_pid().expect("own pid recorded");

        let stopped = daemon_process::stop(pid, port, true);

        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && ps_exists(pid) {
            std::thread::sleep(Duration::from_millis(50));
        }
        let still_in_process_table = ps_exists(pid);

        assert_eq!(
            stopped,
            daemon_process::Stopped::Gone,
            "stopping our spawned daemon should return Stopped::Gone"
        );
        assert!(
            !still_in_process_table,
            "stopped daemon {pid} should be reaped, not left as a zombie"
        );
    }

    #[cfg(unix)]
    #[test]
    fn start_on_fails_fast_when_daemon_exits_immediately() {
        let _starting = STARTING.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().expect("tempdir");
        let script = write_executable_script(dir.path(), "crash.sh", "#!/bin/sh\nexit 1\n");
        let port = free_port();

        let started = Instant::now();
        let result = start_on(&script, port, Duration::from_secs(6));
        let elapsed = started.elapsed();

        assert!(result.is_err(), "immediate exit must return Err");
        assert!(
            elapsed < Duration::from_secs(2),
            "immediate exit should fail fast, took {elapsed:?}"
        );
        assert_eq!(own_pid(), None, "failed start must reset OWN to 0");
    }

    #[cfg(unix)]
    #[test]
    fn start_on_cleans_up_child_on_timeout() {
        let _starting = STARTING.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().expect("tempdir");
        let pid_file = dir.path().join("child.pid");
        let script = write_executable_script(
            dir.path(),
            "hang.sh",
            &format!("#!/bin/sh\necho $$ > \"{}\"\nexec sleep 30\n", pid_file.display()),
        );
        let port = free_port();

        let result = start_on(&script, port, Duration::from_millis(600));
        assert!(result.is_err(), "timeout must return Err");

        let spawned_pid: u32 = std::fs::read_to_string(&pid_file)
            .expect("child should have written its pid")
            .trim()
            .parse()
            .expect("parse child pid");

        let still_in_process_table = ps_exists(spawned_pid);
        if still_in_process_table {
            // Clean up leaked child if the assertion is about to fail.
            unsafe {
                libc::kill(-(spawned_pid as libc::pid_t), libc::SIGKILL);
            }
        }

        assert_eq!(own_pid(), None, "timed-out start must reset OWN to 0");
        assert!(
            !still_in_process_table,
            "timed-out child {spawned_pid} should be terminated and reaped"
        );
    }
}
