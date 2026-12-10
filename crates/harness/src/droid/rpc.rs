//! Droid's frames: JSON-RPC 2.0 in Factory's envelope. Every frame also says
//! what it is (`type`: request, response or notification) and carries the
//! legacy `factoryApiVersion` (fixed at `1.0.0`) and the
//! `factoryProtocolVersion` its sender speaks. Ids are strings. Droid's daemon
//! sends requests of its own (`daemon.request_permission`, `daemon.ask_user`,
//! `daemon.pick_options`) and waits for their answers; everything else it
//! reports arrives as a `daemon.session_notification`.
use crate::HarnessError;
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};
use tokio::sync::mpsc;

/// The protocol release this driver speaks (Droid 1.0.0's
/// `FACTORY_PROTOCOL_VERSION`); Droid tolerates other releases.
pub(super) const PROTOCOL_VERSION: &str = "1.286.0";
/// The envelope's legacy version: the protocol requires exactly this value.
const LEGACY_API_VERSION: &str = "1.0.0";
/// JSON-RPC `ENTITY_NOT_FOUND`: the session to load does not exist.
const ENTITY_NOT_FOUND: i64 = -32004;
pub(super) const METHOD_NOT_FOUND: i64 = -32601;

fn envelope(kind: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "factoryApiVersion": LEGACY_API_VERSION,
        "factoryProtocolVersion": PROTOCOL_VERSION,
        "type": kind,
    })
}

/// A response in Factory's envelope.
pub(super) fn response_frame(id: &str, result: Value) -> Value {
    let mut frame = envelope("response");
    frame["id"] = json!(id);
    frame["result"] = result;
    frame
}

/// A request in Factory's envelope. Every session it creates or loads
/// declares that this client holds a queued (non-blocking) AskUser set across
/// turns: Droid offers one only when every client that opened the session
/// did (`recordNonBlockingAskUserDeclaration`, `ClientCapabilitiesSchema`
/// `protocol/droid/schemas/client.ts:261`), and the store keeps such a
/// question open after its turn (`Prompt::Question { blocking: false }`).
pub(super) fn request_frame(id: &str, method: &str, mut params: Value) -> Value {
    if matches!(method, "daemon.initialize_session" | "daemon.load_session") && params.is_object() {
        params["clientCapabilities"] = json!({"nonBlockingAskUser": true});
    }
    let mut frame = envelope("request");
    frame["id"] = json!(id);
    frame["method"] = json!(method);
    frame["params"] = params;
    frame
}

/// A run's client on the daemon connection: its calls name the run's session,
/// and their answers come back to the run ([`super::daemon_client::Scope`]).
#[derive(Clone)]
pub(super) struct Client {
    writer: mpsc::UnboundedSender<Value>,
    next_id: Arc<AtomicU64>,
    scope: Arc<super::daemon_client::Scope>,
}

impl Client {
    pub(super) fn new(
        writer: mpsc::UnboundedSender<Value>,
        next_id: Arc<AtomicU64>,
        scope: Arc<super::daemon_client::Scope>,
    ) -> Self {
        Self { writer, next_id, scope }
    }

    fn send(&self, frame: Value) -> Result<(), HarnessError> {
        self.writer
            .send(frame)
            .map_err(|_| HarnessError::Protocol("Factory daemon disconnected".into()))
    }

    /// Follow `session` without answering its requests
    /// ([`super::daemon_client::Scope::observe`]); then load it.
    pub fn observe(&self, session: &str) {
        self.scope.observe(session);
    }

    /// Send `method`; returns the id its response will answer.
    pub fn request(&self, method: &str, params: Value) -> Result<String, HarnessError> {
        let id = format!("zeron-{}", self.next_id.fetch_add(1, Ordering::Relaxed));
        let mut frame = request_frame(&id, method, params);
        self.scope.outgoing(&mut frame)?;
        if let Err(err) = self.send(frame) {
            self.scope.cancel_outgoing(&id);
            return Err(err);
        }
        Ok(id)
    }

    /// Clear a daemon request's route when it won't be answered via [`Self::reply`].
    pub fn forget_asked(&self, id: &str) {
        self.scope.forget_asked(id);
    }

    /// Answer one of the daemon's requests.
    pub fn reply(&self, id: &str, mut result: Value) -> Result<(), HarnessError> {
        self.scope.answering(id, &mut result);
        let mut frame = envelope("response");
        frame["id"] = json!(id);
        frame["result"] = result;
        self.send(frame)
    }

    /// Refuse a request this driver does not serve, so Droid never waits on it.
    pub fn reply_unknown(&self, id: &str, method: &str) -> Result<(), HarnessError> {
        self.forget_asked(id);
        let mut frame = envelope("response");
        frame["id"] = json!(id);
        frame["error"] = json!({
            "code": METHOD_NOT_FOUND,
            "message": format!("method not found: {method}"),
        });
        self.send(frame)
    }
}

/// One decoded inbound frame.
#[derive(Debug)]
pub(super) enum Inbound {
    /// A response to one of our requests.
    Response {
        id: String,
        result: Result<Value, Failure>,
    },
    /// Droid asking us something; it waits for the answer.
    Request {
        id: String,
        method: String,
        params: Value,
    },
    /// A session notification. `session` is the session it names, absent on
    /// some (streamed tool calls carry none).
    Notification {
        session: Option<String>,
        notification: Value,
    },
}

/// A JSON-RPC error Droid answered with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Failure {
    pub code: i64,
    pub message: String,
    /// The error's `data`, when it has any (an occupied worktree's
    /// conflict, `checkout_git_branch`); null otherwise.
    pub data: serde_json::Value,
}

impl Failure {
    pub fn not_found(&self) -> bool {
        self.code == ENTITY_NOT_FOUND
    }
}
