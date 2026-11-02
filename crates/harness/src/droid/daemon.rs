//! Droid's background service (`droid daemon`) and what Zeron asks of it.
//!
//! - Only that service runs the automation scheduler: a TUI or `droid exec`
//!   hosts a daemon core of its own that never does. So [`keep_running`]
//!   starts one when Zeron starts, on Factory's default daemon port, and
//!   starts it again if it goes away. It is started detached and outlives
//!   Zeron, like the model proxy ([`super::proxy`]), so automations fire on
//!   schedule while Zeron is closed too.
//! - [`automation_action`] pauses, resumes, runs or deletes one automation
//!   through `droid automation <verb> <id>`, which changes the automation's
//!   files; the service follows them on its next check (a run request is
//!   taken at once).
use std::{
    net::{Ipv4Addr, SocketAddr, TcpStream},
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use super::DroidHarness;
use crate::HarnessError;

/// Factory's default daemon port (`DEFAULT_PROD_PORT`). Something listening
/// there is taken to be a running service.
const PORT: u16 = 37643;
/// How often [`keep_running`] checks the service is still there.
const CHECK_EVERY: Duration = Duration::from_secs(60);
/// How long a fresh service gets to start listening.
const START_TIMEOUT: Duration = Duration::from_secs(45);

/// What the Automations page can do to an automation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AutomationAction {
    Pause,
    Resume,
    Run,
    Delete,
}

impl AutomationAction {
    fn verb(self) -> &'static str {
        match self {
            Self::Pause => "pause",
            Self::Resume => "resume",
            Self::Run => "run",
            Self::Delete => "delete",
        }
    }
}

fn listening() -> bool {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, PORT));
    TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok()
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
                    && !listening()
                {
                    match start(&exe) {
                        Ok(()) => tracing::info!("droid daemon started on {PORT}"),
                        Err(error) => tracing::warn!("droid daemon: {error}"),
                    }
                }
                std::thread::sleep(CHECK_EVERY);
            }
        });
}

/// `droid automation <verb> <id>`; its error when it reports one.
pub fn automation_action(id: &str, action: AutomationAction) -> Result<(), HarnessError> {
    let exe = DroidHarness::new().resolve_executable()?;
    let mut cmd = Command::new(exe);
    cmd.args(["automation", action.verb(), id])
        .current_dir(crate::executable::home_or_current_dir())
        .stdin(Stdio::null());
    no_window(&mut cmd);
    let output = cmd.output()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let reply = stdout
        .lines()
        .rev()
        .find_map(|line| serde_json::from_str::<serde_json::Value>(line.trim()).ok());
    match reply {
        Some(reply) if reply["success"] == true => Ok(()),
        Some(reply) => Err(HarnessError::Protocol(
            reply["error"]
                .as_str()
                .unwrap_or("droid automation failed")
                .to_owned(),
        )),
        None => Err(HarnessError::Protocol(format!(
            "droid automation {} gave no answer: {}",
            action.verb(),
            String::from_utf8_lossy(&output.stderr).trim()
        ))),
    }
}

fn no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn actions_read_as_the_page_sends_them() {
        let action: AutomationAction = serde_json::from_str("\"resume\"").unwrap();
        assert_eq!(action, AutomationAction::Resume);
        assert_eq!(AutomationAction::Delete.verb(), "delete");
    }
}
