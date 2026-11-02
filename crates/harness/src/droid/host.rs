//! Where a run's Droid session lives: one owned `droid exec` process
//! speaking stream-jsonrpc ([`ExecHost`]), or Droid's daemon, which hosts
//! every session the way the Factory desktop app uses it ([`DaemonHost`]).
//! Both serve the driver the same calls.
use super::rpc::{Client, Failure, Inbound, Transport};
use crate::{
    HarnessError,
    process::{Command, Stdio, owned::Child},
};
use serde_json::Value;
use std::{path::Path, time::Duration};

const ARGS: [&str; 5] = [
    "exec",
    "--input-format",
    "stream-jsonrpc",
    "--output-format",
    "stream-jsonrpc",
];

pub(super) struct ExecHost {
    pub child: Child,
    pub transport: Transport,
    pub tail: crate::StderrTail,
    stderr_task: tokio::task::JoinHandle<()>,
    exit_deadline: Option<tokio::time::Instant>,
}

impl Drop for ExecHost {
    fn drop(&mut self) {
        self.stderr_task.abort();
    }
}

impl ExecHost {
    pub fn spawn(
        exe: &Path,
        cwd: &Path,
        run_env: &std::collections::BTreeMap<String, String>,
    ) -> Result<Self, HarnessError> {
        let mut cmd = Command::new(exe);
        crate::process::owned::configure(&mut cmd);
        crate::compose_child_path(&mut cmd, exe);
        // Zeron updates Droid itself: no self-update replacing the binary
        // under a live session.
        cmd.env("FACTORY_DROID_AUTO_UPDATE_ENABLED", "false");
        crate::apply_run_env(&mut cmd, run_env);
        cmd.args(ARGS)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = Child::new(cmd.spawn().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound && !exe.exists() {
                HarnessError::NotInstalled(crate::executable::binary_hint(exe))
            } else {
                HarnessError::Io(e)
            }
        })?);
        let tail = crate::StderrTail::default();
        let mut lines =
            crate::lossy_lines::LossyLines::new(child.stderr.take().expect("piped stderr"));
        let stderr = tail.clone();
        let stderr_task = tokio::spawn(async move {
            while let Ok(Some(line)) = lines.next_line().await {
                stderr.push(&line);
            }
            stderr.close();
        });
        let transport = Transport::new(
            child.stdin.take().expect("piped stdin"),
            child.stdout.take().expect("piped stdout"),
        );
        Ok(Self {
            child,
            transport,
            tail,
            stderr_task,
            exit_deadline: None,
        })
    }

    pub fn client(&self) -> Client {
        self.transport.client.clone()
    }

    /// The next frame. Droid's own requests are returned: they are the
    /// permission prompts and questions the run answers.
    pub async fn next(&mut self) -> Result<Inbound, HarnessError> {
        loop {
            return tokio::select! {
                // Drain buffered output before reporting death: a descendant
                // may keep stdout open, so EOF alone cannot govern liveness.
                biased;
                _ = async {
                    match self.exit_deadline {
                        Some(deadline) => tokio::time::sleep_until(deadline).await,
                        None => std::future::pending().await,
                    }
                } => Err(HarnessError::Protocol("Droid exited".into())),
                status = self.child.wait(), if self.exit_deadline.is_none() => {
                    status?;
                    self.exit_deadline = Some(tokio::time::Instant::now() + Duration::from_millis(100));
                    continue;
                }
                frame = self.transport.incoming.recv() => frame.unwrap_or_else(|| {
                    Err(HarnessError::Protocol("Droid disconnected".into()))
                }),
            };
        }
    }

    /// Send `method` and wait for its answer; frames that arrive meanwhile
    /// are kept, in order, in `backlog`. The outer error is the transport;
    /// the inner one Droid's refusal.
    pub async fn call(
        &mut self,
        method: &str,
        params: Value,
        backlog: &mut Vec<Inbound>,
    ) -> Result<Result<Value, Failure>, HarnessError> {
        let id = self.transport.client.request(method, params)?;
        loop {
            match self.next().await? {
                Inbound::Response {
                    id: answered,
                    result,
                } if answered == id => return Ok(result),
                frame => backlog.push(frame),
            }
        }
    }

    pub async fn shutdown(&mut self, grace: Duration) {
        self.child.shutdown(grace).await;
    }
}

/// A run's session on Droid's daemon: its scope on the shared connection.
pub(super) struct DaemonHost {
    client: Client,
    incoming: tokio::sync::mpsc::Receiver<Result<Inbound, HarnessError>>,
}

impl DaemonHost {
    pub async fn open(port: u16) -> Result<Self, HarnessError> {
        let connection = super::daemon_client::Connection::shared(port).await?;
        let (client, incoming) = connection.scope();
        Ok(Self { client, incoming })
    }

    async fn next(&mut self) -> Result<Inbound, HarnessError> {
        self.incoming
            .recv()
            .await
            .unwrap_or_else(|| Err(HarnessError::Protocol("Factory daemon disconnected".into())))
    }
}

pub(super) enum Host {
    Exec(ExecHost),
    Daemon(DaemonHost),
}

impl Host {
    pub fn client(&self) -> Client {
        match self {
            Host::Exec(host) => host.client(),
            Host::Daemon(host) => host.client.clone(),
        }
    }

    pub async fn next(&mut self) -> Result<Inbound, HarnessError> {
        match self {
            Host::Exec(host) => host.next().await,
            Host::Daemon(host) => host.next().await,
        }
    }

    /// Send `method` and wait for its answer; frames that arrive meanwhile
    /// are kept, in order, in `backlog`.
    pub async fn call(
        &mut self,
        method: &str,
        params: Value,
        backlog: &mut Vec<Inbound>,
    ) -> Result<Result<Value, Failure>, HarnessError> {
        let id = self.client().request(method, params)?;
        loop {
            match self.next().await? {
                Inbound::Response {
                    id: answered,
                    result,
                } if answered == id => return Ok(result),
                frame => backlog.push(frame),
            }
        }
    }

    /// End the run's hold on Droid. An exec process is stopped; a daemon
    /// session stays, with its background work and a workstream's agents.
    pub async fn shutdown(&mut self, grace: Duration) {
        if let Host::Exec(host) = self {
            host.shutdown(grace).await;
        }
    }

    /// The run's error: an exec process that died says how.
    pub async fn crash(&mut self, error: HarnessError) -> String {
        if let Host::Exec(host) = self
            && let Some(status) = host.child.try_wait().ok().flatten()
        {
            host.tail.wait_closed().await;
            return crate::crash_message("Droid", Some(status), &host.tail);
        }
        error.to_string()
    }
}

/// A refusal as the run's error.
pub(super) fn failed(method: &str, failure: &Failure) -> HarnessError {
    HarnessError::Protocol(format!("Droid {method} failed: {}", failure.message))
}
