//! Zeron as a client of Droid's daemon, the way the Factory desktop app is.
//!
//! The desktop app never runs `droid exec`: it keeps one `droid daemon` and
//! speaks to it over one connection (factory-re `notes/10-daemon-plumbing.md`).
//! That daemon hosts every session — a chat, a mission's workers, a
//! workstream's lead and its agents — in one process, and tags every frame
//! with the session it belongs to, with a `sessionId` on each call,
//! notification and request (`droid-sdk-core/src/protocol/daemon/schemas/droid.ts`).
//! A run's [`Scope`] names its session on the run's calls and routes the
//! session's frames back to it.
//!
//! - ONE CONNECTION. [`Connection::shared`] opens (and after a drop, reopens)
//!   a WebSocket to the daemon on Factory's default port and authenticates it
//!   as the desktop app does (`daemon.authenticate`, caller `web-desktop`).
//!   Under airgap the daemon's own identity is the synthetic air-gap user, so
//!   any client token resolves to it (`daemon-core/src/server/auth/utils.ts`,
//!   airgap branch); `AIRGAPPED_TOKEN` is that token.
//! - ROUTING. Every scope listening to a session hears its notifications,
//!   as every view of a session in the desktop app reads its one store. A
//!   request goes to one scope that takes it, the run driving the session
//!   first. A scope that only observes a session (a workstream lead
//!   following its agents) hears its requests and never answers them, as
//!   the desktop app answers an agent's request from the agent's own view
//!   (`gYd`, R:864345). One no scope takes goes to [`Connection::events`],
//!   where the session store holds it ([`super::store`]). A response goes
//!   to whoever sent its request. Everything reaches [`Connection::events`]
//!   too.
//! - NO BACK-PRESSURE. One reader serves every session, so a run's frames
//!   queue without bound: a run slow to read never stalls another.
//! - LIFETIME. A run that ends only stops listening: the session, its
//!   background work and a workstream's agents stay in the daemon, which
//!   outlives Zeron ([`super::daemon`]).
use super::rpc::{Client, Failure, Inbound};
use crate::HarnessError;
use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

/// The air-gap identity's token (`runtime/auth/src/auth/common/constants.ts`).
/// A non-`fk-` credential travels as `token` (`auth/utils.ts:429`).
pub(super) const AIRGAPPED_TOKEN: &str = "airgapped-token";
/// The desktop app's caller id (`ClientType.WebDesktop`): an interactive
/// connection, so questions and permission requests come to it.
const CALLER: &str = "web-desktop";
pub(super) const SESSION_NOTIFICATION: &str = "daemon.session_notification";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a call waits for its answer, as the desktop app's daemon client
/// gives up on one (30 s). Loading a session gets Droid's own open budget.
/// Factory's request timeout (`dX.requestTimeoutMs`, R:97421).
const CALL_TIMEOUT: Duration = Duration::from_secs(30);
const LOAD_TIMEOUT: Duration = Duration::from_secs(120);

/// Where a run's frames go, queued without bound ([`route`] never waits).
pub(super) type Frames = mpsc::UnboundedSender<Result<Inbound, HarnessError>>;
pub(super) type Incoming = mpsc::UnboundedReceiver<Result<Inbound, HarnessError>>;

enum Reply {
    Session(Frames),
    Call(oneshot::Sender<Result<Value, Failure>>),
}

/// One scope listening to a session.
struct Listener {
    scope: u64,
    tx: Frames,
    /// It answers the session's requests.
    takes: bool,
    /// It's the run driving the session.
    primary: bool,
}

#[derive(Default)]
struct Routes {
    closed: bool,
    /// Our request id → who waits for its answer.
    replies: HashMap<String, Reply>,
    /// Session id → every scope listening to it.
    sessions: HashMap<String, Vec<Listener>>,
    /// The daemon's request id → the session it asked for.
    asked: HashMap<String, String>,
}

static SCOPES: AtomicU64 = AtomicU64::new(1);
static CONNECTIONS: AtomicU64 = AtomicU64::new(1);

pub(super) struct Connection {
    id: u64,
    writer: mpsc::UnboundedSender<Value>,
    next_id: Arc<AtomicU64>,
    routes: Arc<Mutex<Routes>>,
    /// Taken when the socket closes, so everything following the connection
    /// ([`Connection::events`]) hears it close then, not when the last
    /// handle to the connection goes (`DroidReconnect.tla`, `CloseSignal`).
    events: Arc<Mutex<Option<broadcast::Sender<Value>>>>,
    closed: Arc<AtomicBool>,
}

static SHARED: tokio::sync::Mutex<Option<HashMap<u16, Arc<Connection>>>> =
    tokio::sync::Mutex::const_new(None);

/// The daemon port a run uses: Factory's default, unless the run's env (a
/// test's own daemon) or Zeron's names another (`ZERON_DROID_DAEMON_PORT`).
pub(super) fn port(run_env: &std::collections::BTreeMap<String, String>) -> u16 {
    run_env
        .get("ZERON_DROID_DAEMON_PORT")
        .cloned()
        .or_else(|| std::env::var("ZERON_DROID_DAEMON_PORT").ok())
        .and_then(|p| p.parse().ok())
        .unwrap_or(super::daemon::PORT)
}

impl Connection {
    /// The engine's one connection to the daemon on `port`, opened on first
    /// use and again after it drops.
    pub async fn shared(port: u16) -> Result<Arc<Self>, HarnessError> {
        let mut shared = SHARED.lock().await;
        let shared = shared.get_or_insert_with(HashMap::new);
        if let Some(connection) = shared.get(&port).filter(|c| !c.is_closed()) {
            return Ok(connection.clone());
        }
        let connection = Arc::new(Self::connect(port).await?);
        shared.insert(port, connection.clone());
        // The session store follows the connection from its first frame,
        // so a request no run takes is held even before anything shows its
        // session.
        super::store::feed(port, &connection);
        Ok(connection)
    }

    pub(super) fn id(&self) -> u64 {
        self.id
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    /// Open and authenticate a connection to the daemon on `port`.
    pub async fn connect(port: u16) -> Result<Self, HarnessError> {
        let url = format!("ws://127.0.0.1:{port}/");
        let (socket, _) = tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::connect_async(url))
            .await
            .map_err(|_| HarnessError::Protocol("Factory daemon did not answer".into()))?
            .map_err(|e| HarnessError::Protocol(format!("Factory daemon is unreachable: {e}")))?;
        let (mut sink, mut stream) = socket.split();
        let (writer, mut outgoing) = mpsc::unbounded_channel::<Value>();
        let routes = Arc::new(Mutex::new(Routes::default()));
        let (broadcast, _) = broadcast::channel(1024);
        let events = Arc::new(Mutex::new(Some(broadcast)));
        let closed = Arc::new(AtomicBool::new(false));
        tokio::spawn({
            let routes = routes.clone();
            let events = events.clone();
            let closed = closed.clone();
            async move {
                while let Some(frame) = outgoing.recv().await {
                    if sink.send(Message::text(frame.to_string())).await.is_err() {
                        break;
                    }
                }
                hang_up(&routes, &events, &closed);
            }
        });
        tokio::spawn({
            let routes = routes.clone();
            let events = events.clone();
            let closed = closed.clone();
            async move {
                while let Some(message) = stream.next().await {
                    let text = match message {
                        Ok(Message::Text(text)) => text.to_string(),
                        Ok(Message::Binary(bytes)) => String::from_utf8_lossy(&bytes).into_owned(),
                        Ok(Message::Close(_)) | Err(_) => break,
                        Ok(_) => continue,
                    };
                    match serde_json::from_str::<Value>(&text) {
                        Ok(frame) => route(&routes, &events, frame).await,
                        Err(error) => tracing::warn!(
                            target: "zeron_harness::droid",
                            %error,
                            "skipped a non-JSON frame from Droid's daemon"
                        ),
                    }
                }
                hang_up(&routes, &events, &closed);
            }
        });
        let connection = Self {
            id: CONNECTIONS.fetch_add(1, Ordering::Relaxed),
            writer,
            next_id: Arc::new(AtomicU64::new(1)),
            routes,
            events,
            closed,
        };
        let params = json!({
            "token": AIRGAPPED_TOKEN,
            "caller": CALLER,
            "connectionId": uuid::Uuid::new_v4().to_string(),
            "metadata": {"tracing": {"app": "zeron", "daemonTransport": "ws_localhost"}},
        });
        connection
            .call("daemon.authenticate", params)
            .await?
            .map_err(|f| HarnessError::Protocol(format!("Factory daemon refused Zeron: {}", f.message)))?;
        Ok(connection)
    }

    /// Call a daemon method that no session owns (listing automations,
    /// sessions, models) and wait for its answer.
    pub async fn call(&self, method: &str, params: Value) -> Result<Result<Value, Failure>, HarnessError> {
        let id = self.fresh_id();
        self.call_as(&id, method, params).await
    }

    /// A request id of this connection's, for a call whose id matters before
    /// it goes (a message names its request when it enters the conversation).
    pub fn fresh_id(&self) -> String {
        format!("zeron-{}", self.next_id.fetch_add(1, Ordering::Relaxed))
    }

    /// Answer a request the daemon sent about `session`, as the desktop app
    /// answers one (`sendResponse`).
    pub fn answer(&self, id: &str, session: &str, mut result: Value) -> Result<(), HarnessError> {
        if let Some(object) = result.as_object_mut() {
            object.insert("sessionId".into(), json!(session));
        }
        self.send(super::rpc::response_frame(id, result))
    }

    /// [`Self::call`] under `id`. A daemon that stops answering ends the
    /// call with an error, not a spinner that never ends.
    pub async fn call_as(&self, id: &str, method: &str, params: Value) -> Result<Result<Value, Failure>, HarnessError> {
        let budget = if method == "daemon.load_session" { LOAD_TIMEOUT } else { CALL_TIMEOUT };
        self.call_within(id, method, params, budget).await
    }

    /// [`Self::call`] with its own time limit, for a call Factory gives
    /// longer (`initializeSession`'s worktree, R:861380).
    pub async fn call_for(&self, method: &str, params: Value, budget: Duration) -> Result<Result<Value, Failure>, HarnessError> {
        let id = self.fresh_id();
        self.call_within(&id, method, params, budget).await
    }

    async fn call_within(
        &self,
        id: &str,
        method: &str,
        params: Value,
        budget: Duration,
    ) -> Result<Result<Value, Failure>, HarnessError> {
        let (tx, rx) = oneshot::channel();
        {
            let mut routes = self.lock();
            if routes.closed {
                return Err(HarnessError::Protocol("Factory daemon disconnected".into()));
            }
            routes.replies.insert(id.to_owned(), Reply::Call(tx));
        }
        if let Err(err) = self.send(super::rpc::request_frame(id, method, params)) {
            self.lock().replies.remove(id);
            return Err(err);
        }
        match tokio::time::timeout(budget, rx).await {
            Ok(answer) => answer.map_err(|_| HarnessError::Protocol("Factory daemon disconnected".into())),
            Err(_) => {
                self.lock().replies.remove(id);
                Err(HarnessError::Protocol(format!(
                    "Factory daemon did not answer {method} within {} s",
                    budget.as_secs()
                )))
            }
        }
    }

    /// Load `session` on this connection, as the desktop app loads a session
    /// it shows: the daemon answers with its state now and sends its
    /// notifications here from then on (to [`Connection::events`]).
    pub async fn load_session(&self, session: &str) -> Result<Result<Value, Failure>, HarnessError> {
        self.call(
            "daemon.load_session",
            json!({"sessionId": session, "token": AIRGAPPED_TOKEN}),
        )
        .await
    }

    /// Everything the daemon sends that a [`Scope`] does not consume:
    /// daemon-wide notifications (working state and titles of every
    /// session, archive changes, automation and cron changes).
    /// Ends when the connection closes.
    pub fn events(&self) -> broadcast::Receiver<Value> {
        match &*self.events.lock().unwrap_or_else(|e| e.into_inner()) {
            Some(events) => events.subscribe(),
            // Closed already: a receiver that says so at once.
            None => broadcast::channel(1).1,
        }
    }

    /// A driver's link to the daemon: its client, and the frames of the
    /// sessions it opens or attaches.
    pub fn scope(self: &Arc<Self>) -> (Client, Incoming) {
        let (tx, rx) = mpsc::unbounded_channel();
        let scope = Arc::new(Scope {
            id: SCOPES.fetch_add(1, Ordering::Relaxed),
            connection: self.clone(),
            tx,
            sessions: Mutex::new(Vec::new()),
            observed: Mutex::new(HashSet::new()),
            primary: Mutex::new(None),
        });
        (Client::new(self.writer.clone(), self.next_id.clone(), scope), rx)
    }

    fn send(&self, frame: Value) -> Result<(), HarnessError> {
        self.writer
            .send(frame)
            .map_err(|_| HarnessError::Protocol("Factory daemon disconnected".into()))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Routes> {
        self.routes.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// One driver's view of the daemon: the sessions it listens to.
pub(super) struct Scope {
    id: u64,
    connection: Arc<Connection>,
    tx: Frames,
    sessions: Mutex<Vec<String>>,
    /// Sessions it follows without answering their requests.
    observed: Mutex<HashSet<String>>,
    /// The session the run drives: the one it started, else the first it
    /// loaded. A load that failed (a session Droid no longer has) gives way
    /// to the fresh session the run starts instead; agents loaded later never
    /// take its place.
    primary: Mutex<Option<String>>,
}

impl Scope {
    /// Listen to `session`'s frames too (an agent or worker the run
    /// watches), beside every other scope that listens to it.
    fn attach_locked(&self, routes: &mut Routes, session: &str, takes: bool, primary: bool) {
        if routes.closed {
            return;
        }
        let listeners = routes.sessions.entry(session.to_owned()).or_default();
        listeners.retain(|l| l.scope != self.id);
        listeners.push(Listener { scope: self.id, tx: self.tx.clone(), takes, primary });
    }

    /// Follow `session` without answering its requests: they go to the run
    /// that drives it, else to the session store. Called before loading it.
    pub fn observe(&self, session: &str) {
        self.observed.lock().unwrap_or_else(|e| e.into_inner()).insert(session.to_owned());
        if let Some(listener) = self
            .connection
            .lock()
            .sessions
            .get_mut(session)
            .and_then(|l| l.iter_mut().find(|l| l.scope == self.id))
        {
            listener.takes = false;
        }
    }

    /// The session its run drives.
    fn primary(&self) -> Option<String> {
        self.primary.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Name the session a request is about, and note where its answer goes.
    /// Called with the frame's id already set.
    pub(super) fn outgoing(&self, frame: &mut Value) -> Result<(), HarnessError> {
        let id = frame["id"].as_str().unwrap_or_default().to_owned();
        let method = frame["method"].as_str().unwrap_or_default().to_owned();
        let params = &mut frame["params"];
        if !params.is_object() {
            *params = json!({});
        }
        let mut attach_session = None;
        match method.as_str() {
            "daemon.initialize_session" | "daemon.load_session" => {
                // The daemon routes by session from its first frame on, so
                // the id is chosen before the session opens.
                if params["sessionId"].as_str().is_none_or(str::is_empty) {
                    params["sessionId"] = json!(uuid::Uuid::new_v4().to_string());
                }
                params["token"] = json!(AIRGAPPED_TOKEN);
                let session = params["sessionId"].as_str().unwrap_or_default().to_owned();
                let (takes, primary) = {
                    let mut primary_slot = self.primary.lock().unwrap_or_else(|e| e.into_inner());
                    let observed = self.observed.lock().unwrap_or_else(|e| e.into_inner()).contains(&session);
                    if method == "daemon.initialize_session" || (primary_slot.is_none() && !observed) {
                        *primary_slot = Some(session.clone());
                    }
                    (!observed, primary_slot.as_deref() == Some(session.as_str()))
                };
                attach_session = Some((session, takes, primary));
            }
            "daemon.list_models"
            | "daemon.list_available_sessions"
            | "daemon.list_opened_sessions"
            // A folder's trust, asked before a new session opens there.
            | "daemon.check_folder_trust"
            | "daemon.trust_folder" => {}
            _ => {
                if params["sessionId"].as_str().is_none_or(str::is_empty) {
                    let Some(session) = self.primary() else {
                        return Err(HarnessError::Protocol(format!(
                            "{method} before the Droid session opened"
                        )));
                    };
                    params["sessionId"] = json!(session);
                }
            }
        }
        {
            let mut routes = self.connection.lock();
            if routes.closed {
                return Err(HarnessError::Protocol("Factory daemon disconnected".into()));
            }
            if let Some((ref session, takes, primary)) = attach_session {
                self.attach_locked(&mut routes, session, takes, primary);
            }
            routes.replies.insert(id, Reply::Session(self.tx.clone()));
        }
        if let Some((session, _, _)) = attach_session {
            let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            if !sessions.iter().any(|s| s == &session) {
                sessions.push(session);
            }
        }
        Ok(())
    }

    /// Roll back a `routes.replies` entry when sending its frame fails.
    pub(super) fn cancel_outgoing(&self, id: &str) {
        self.connection.lock().replies.remove(id);
    }

    /// The daemon wants each answer to name the session it asked for.
    pub(super) fn answering(&self, id: &str, result: &mut Value) {
        let session = self.connection.lock().asked.remove(id).or_else(|| self.primary());
        if let (Some(session), Some(object)) = (session, result.as_object_mut()) {
            object.insert("sessionId".into(), json!(session));
        }
    }
}

impl Drop for Scope {
    /// The run ended: it stops listening, and every other scope keeps its
    /// own route.
    fn drop(&mut self) {
        let sessions = std::mem::take(self.sessions.get_mut().unwrap_or_else(|e| e.into_inner()));
        let mut routes = self.connection.lock();
        for session in sessions {
            if let Some(listeners) = routes.sessions.get_mut(&session) {
                listeners.retain(|l| l.scope != self.id);
                if listeners.is_empty() {
                    routes.sessions.remove(&session);
                    routes.asked.retain(|_, s| s != &session);
                }
            }
        }
    }
}

/// The agent a lead's `SpawnAgent` started, with its title: the result is
/// `{"sessionId": …}`, read as the desktop app reads it (renderer `lnn`).
pub(super) fn spawned_agent(name: &str, input: &Value, content: &Value) -> Option<(String, String)> {
    if name != "SpawnAgent" {
        return None;
    }
    let text = super::normalize::content_text(content)?;
    let result: Value = serde_json::from_str(text.trim()).ok()?;
    let session = result["sessionId"].as_str().filter(|s| !s.is_empty())?;
    let title = input["title"].as_str().unwrap_or_default().trim();
    Some((session.to_owned(), title.to_owned()))
}

/// `lead`'s agents in a `daemon.list_available_sessions` answer: sessions
/// tagged `mission-v2` `{kind: "agent", missionId: lead}`, unarchived, as
/// Droid's roster keeps them.
pub(super) fn lead_agents(listing: &Value, lead: &str) -> Vec<(String, String)> {
    listing["sessions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|session| session["archivedAt"].is_null() && session["isArchived"] != true)
        .filter(|session| {
            session["tags"].as_array().into_iter().flatten().any(|tag| {
                tag["name"] == super::mission_v2::TAG
                    && tag["metadata"]["kind"] == "agent"
                    && tag["metadata"]["missionId"] == lead
            })
        })
        .filter_map(|session| {
            let id = session["sessionId"].as_str()?;
            Some((id.to_owned(), session["title"].as_str().unwrap_or_default().to_owned()))
        })
        .collect()
}

fn emit_event(events: &Mutex<Option<broadcast::Sender<Value>>>, frame: Value) {
    if let Some(tx) = events.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        let _ = tx.send(frame);
    }
}

/// Send one inbound frame where it belongs.
async fn route(routes: &Mutex<Routes>, events: &Mutex<Option<broadcast::Sender<Value>>>, frame: Value) {
    let lock = || routes.lock().unwrap_or_else(|e| e.into_inner());
    match frame["type"].as_str() {
        Some("response") => {
            let id = frame["id"].as_str().unwrap_or_default().to_owned();
            let result = match frame.get("error").filter(|e| !e.is_null()) {
                Some(error) => Err(Failure {
                    code: error["code"].as_i64().unwrap_or(0),
                    message: error["message"].as_str().unwrap_or("request failed").into(),
                    data: error.get("data").cloned().unwrap_or(Value::Null),
                }),
                None => Ok(frame.get("result").cloned().unwrap_or(Value::Null)),
            };
            let reply = lock().replies.remove(&id);
            match reply {
                Some(Reply::Call(tx)) => {
                    let _ = tx.send(result);
                }
                Some(Reply::Session(tx)) => {
                    let _ = tx.send(Ok(Inbound::Response { id, result }));
                }
                None => {}
            }
        }
        Some("request") => {
            let id = frame["id"].as_str().unwrap_or_default().to_owned();
            let method = frame["method"].as_str().unwrap_or_default().to_owned();
            let params = frame.get("params").cloned().unwrap_or(Value::Null);
            let session = params["sessionId"].as_str().unwrap_or_default().to_owned();
            let (delivered, observers) = {
                let mut routes = lock();
                let listeners = routes.sessions.get(&session).map(Vec::as_slice).unwrap_or_default();
                // The run driving the session, else the latest that takes it.
                let taker = listeners
                    .iter()
                    .filter(|l| l.takes && !l.tx.is_closed())
                    .max_by_key(|l| l.primary)
                    .map(|l| l.tx.clone());
                let observers: Vec<Frames> = listeners.iter().filter(|l| !l.takes).map(|l| l.tx.clone()).collect();
                let delivered = taker.is_some_and(|tx| {
                    tx.send(Ok(Inbound::Request {
                        id: id.clone(),
                        method: method.clone(),
                        params: params.clone(),
                    }))
                    .is_ok()
                });
                if delivered {
                    routes.asked.insert(id.clone(), session);
                }
                (delivered, observers)
            };
            // An observer hears it to mark who waits; it never answers it.
            for tx in observers {
                let _ = tx.send(Ok(Inbound::Request {
                    id: id.clone(),
                    method: method.clone(),
                    params: params.clone(),
                }));
            }
            // A run's request goes to the run. One no run takes goes to the
            // session store ([`super::store`]), as the desktop app holds a
            // loaded session's request until it's answered.
            if !delivered {
                emit_event(events, frame);
            }
        }
        Some("notification") if frame["method"] == SESSION_NOTIFICATION => {
            let params = &frame["params"];
            let session = params["sessionId"].as_str().map(str::to_owned);
            let listeners: Vec<Frames> = session
                .as_ref()
                .and_then(|s| lock().sessions.get(s).map(|l| l.iter().map(|l| l.tx.clone()).collect()))
                .unwrap_or_default();
            for tx in listeners {
                let _ = tx.send(Ok(Inbound::Notification {
                    session: session.clone(),
                    notification: params["notification"].clone(),
                }));
            }
            emit_event(events, frame);
        }
        _ => {
            emit_event(events, frame);
        }
    }
}

/// The connection dropped: every listener and caller hears it, and `events`
/// closes immediately. Idempotent across writer and reader exits.
fn hang_up(
    routes: &Mutex<Routes>,
    events: &Mutex<Option<broadcast::Sender<Value>>>,
    closed: &AtomicBool,
) {
    closed.store(true, Ordering::Release);
    events.lock().unwrap_or_else(|e| e.into_inner()).take();
    let mut routes = routes.lock().unwrap_or_else(|e| e.into_inner());
    if routes.closed {
        return;
    }
    routes.closed = true;
    for (_, reply) in routes.replies.drain() {
        if let Reply::Session(tx) = reply {
            let _ = tx.send(Err(HarnessError::Protocol("Factory daemon disconnected".into())));
        }
    }
    for listener in routes.sessions.drain().flat_map(|(_, l)| l) {
        let _ = listener.tx.send(Err(HarnessError::Protocol("Factory daemon disconnected".into())));
    }
    routes.asked.clear();
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use tokio::net::TcpListener;

    /// A stand-in daemon: authenticates, then answers per `serve`.
    pub(crate) async fn fake_daemon(
        serve: impl Fn(Value) -> Vec<Value> + Send + 'static,
    ) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = socket.next().await {
                let frame: Value = serde_json::from_str(&text).unwrap();
                let replies = if frame["method"] == "daemon.authenticate" {
                    vec![json!({"type":"response","id":frame["id"],"result":{"userId":"airgapped-user","orgId":"airgapped-org"}})]
                } else if frame["method"] == "daemon.check_folder_trust" {
                    // Every folder trusted, unless `serve` says otherwise.
                    let answered = serve(frame.clone());
                    if answered.is_empty() {
                        vec![json!({"type":"response","id":frame["id"],"result":{"isTrusted":true,"trustRootPath":frame["params"]["path"],"promptRequired":false}})]
                    } else {
                        answered
                    }
                } else {
                    serve(frame)
                };
                for reply in replies {
                    socket.send(Message::text(reply.to_string())).await.unwrap();
                }
            }
        });
        port
    }

    #[tokio::test]
    async fn a_scope_speaks_daemon_and_hears_only_its_sessions() {
        let port = fake_daemon(|frame| {
            let Some(method) = frame["method"].as_str() else {
                return vec![];
            };
            let session = frame["params"]["sessionId"].clone();
            match method {
                "daemon.initialize_session" => {
                    assert_eq!(frame["params"]["token"], AIRGAPPED_TOKEN);
                    vec![
                        json!({"type":"notification","method":SESSION_NOTIFICATION,"params":{"sessionId":"other","notification":{"type":"x"}}}),
                        json!({"type":"notification","method":SESSION_NOTIFICATION,"params":{"sessionId":session,"notification":{"type":"mine"}}}),
                        json!({"type":"request","id":"ask-1","method":"daemon.ask_user","params":{"sessionId":session,"questions":[]}}),
                        json!({"type":"response","id":frame["id"],"result":{"sessionId":session,"settings":{}}}),
                    ]
                }
                "daemon.get_context_breakdown" => {
                    assert_eq!(frame["params"]["sessionId"], "lead");
                    vec![json!({"type":"response","id":frame["id"],"result":{"usedTokens":10,"contextBudget":100}})]
                }
                "daemon.interrupt_session" => {
                    assert_eq!(frame["params"]["sessionId"], "agent-1");
                    vec![json!({"type":"response","id":frame["id"],"result":{}})]
                }
                "daemon.trigger_request" => vec![
                    json!({"type":"request","id":"ask-2","method":"daemon.ask_user","params":{"sessionId":session,"questions":[]}}),
                    json!({"type":"response","id":frame["id"],"result":{}}),
                ],
                _ => vec![],
            }
        })
        .await;
        let connection = Arc::new(Connection::connect(port).await.unwrap());
        let mut events = connection.events();
        let (client, mut incoming) = connection.scope();
        let id = client
            .request("daemon.initialize_session", json!({"sessionId":"lead","cwd":"."}))
            .unwrap();
        let mut frames = Vec::new();
        for _ in 0..3 {
            frames.push(incoming.recv().await.unwrap().unwrap());
        }
        assert!(matches!(&frames[0], Inbound::Notification { session: Some(s), notification } if s == "lead" && notification["type"] == "mine"));
        assert!(matches!(&frames[1], Inbound::Request { method, .. } if method == "daemon.ask_user"));
        assert!(matches!(&frames[2], Inbound::Response { id: answered, result: Ok(_) } if *answered == id));

        client.reply_unknown("ask-1", "daemon.ask_user").unwrap();
        assert!(connection.lock().asked.is_empty());

        let id = client.request("daemon.get_context_breakdown", json!({})).unwrap();
        match incoming.recv().await.unwrap().unwrap() {
            Inbound::Response { id: answered, result: Ok(stats) } => {
                assert_eq!(answered, id);
                assert_eq!(stats["usedTokens"], 10);
                assert_eq!(stats["contextBudget"], 100);
            }
            other => panic!("{other:?}"),
        }
        client
            .request("daemon.interrupt_session", json!({"sessionId":"agent-1"}))
            .unwrap();
        assert!(matches!(incoming.recv().await.unwrap().unwrap(), Inbound::Response { result: Ok(_), .. }));

        drop(incoming);
        connection
            .call("daemon.trigger_request", json!({"sessionId": "lead"}))
            .await
            .unwrap()
            .unwrap();
        let forwarded = tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let ev = events.recv().await.unwrap();
                if ev["type"] == "request" && ev["id"] == "ask-2" {
                    return ev;
                }
            }
        })
        .await
        .expect("dropped receiver must forward request to events");
        assert_eq!(forwarded["id"], "ask-2");
        assert!(connection.lock().asked.is_empty());
        drop(client);
    }

    #[test]
    fn agents_come_from_spawns_and_the_session_listing() {
        let spawned = spawned_agent(
            "SpawnAgent",
            &json!({"title": "Keeper", "prompt": "…"}),
            &json!("{\"sessionId\":\"a-1\"}"),
        );
        assert_eq!(spawned, Some(("a-1".into(), "Keeper".into())));
        assert_eq!(spawned_agent("Read", &json!({}), &json!("{\"sessionId\":\"x\"}")), None);
        let tag = |kind: &str, mission: &str| json!([{"name": "mission-v2", "metadata": {"kind": kind, "missionId": mission}}]);
        let listing = json!({"sessions": [
            {"sessionId": "lead", "tags": tag("orchestrator", "lead")},
            {"sessionId": "a-1", "title": "Keeper", "tags": tag("agent", "lead")},
            {"sessionId": "a-2", "title": "Gone", "tags": tag("agent", "lead"), "archivedAt": 1},
            {"sessionId": "b-1", "tags": tag("agent", "other")},
        ]});
        assert_eq!(lead_agents(&listing, "lead"), vec![("a-1".to_owned(), "Keeper".to_owned())]);
    }

    #[tokio::test]
    async fn disconnect_before_attach_returns_error() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = socket.next().await {
                let frame: Value = serde_json::from_str(&text).unwrap();
                if frame["method"] == "daemon.authenticate" {
                    let reply = json!({
                        "type": "response",
                        "id": frame["id"],
                        "result": {"userId": "airgapped-user", "orgId": "airgapped-org"},
                    });
                    socket.send(Message::text(reply.to_string())).await.unwrap();
                } else if frame["method"] == "daemon.check_folder_trust" {
                    drop(socket);
                    break;
                }
            }
        });

        let connection = Arc::new(Connection::connect(port).await.unwrap());
        let (client, mut incoming) = connection.scope();
        client
            .request("daemon.check_folder_trust", json!({"path": "."}))
            .unwrap();
        let result = tokio::time::timeout(Duration::from_secs(1), incoming.recv())
            .await
            .expect("incoming must receive disconnect error within a second")
            .expect("incoming must yield disconnect error");
        assert!(result.is_err(), "expected disconnect error, got {result:?}");
    }

}
