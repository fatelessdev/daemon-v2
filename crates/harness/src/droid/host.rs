//! Where a run's Droid session lives: Droid's daemon, which hosts every session
//! the way the Factory desktop app uses it.
use super::rpc::{Client, Failure, Inbound};
use crate::HarnessError;
use serde_json::Value;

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

    pub fn client(&self) -> Client {
        self.client.clone()
    }

    pub async fn next(&mut self) -> Result<Inbound, HarnessError> {
        self.incoming
            .recv()
            .await
            .unwrap_or_else(|| Err(HarnessError::Protocol("Factory daemon disconnected".into())))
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
}

/// A refusal as the run's error.
pub(super) fn failed(method: &str, failure: &Failure) -> HarnessError {
    HarnessError::Protocol(format!("Droid {method} failed: {}", failure.message))
}
