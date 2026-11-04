//! Zeron as a client of Droid's daemon, the way the Factory desktop app is.
//!
//! The desktop app never runs `droid exec`: it keeps one `droid daemon` and
//! speaks to it over one connection (factory-re `notes/10-daemon-plumbing.md`).
//! That daemon hosts every session — a chat, a mission's workers, a
//! workstream's lead and its agents — in one process, and tags every frame
//! with the session it belongs to. Its protocol is exec's stream-jsonrpc with
//! a `daemon.` prefix and a `sessionId` on each call, notification and
//! request (`droid-sdk-core/src/protocol/daemon/schemas/droid.ts`), so the
//! exec driver ([`super::session`]) runs on it unchanged: a [`Scope`] renames
//! its calls, adds the session, and routes the session's frames back to it.
//!
//! - ONE CONNECTION. [`Connection::shared`] opens (and after a drop, reopens)
//!   a WebSocket to the daemon on Factory's default port and authenticates it
//!   as the desktop app does (`daemon.authenticate`, caller `web-desktop`).
//!   Under airgap the daemon's own identity is the synthetic air-gap user, so
//!   any client token resolves to it (`daemon-core/src/server/auth/utils.ts`,
//!   airgap branch); `AIRGAPPED_TOKEN` is that token.
//! - ROUTING. A session's notifications and requests go to the scope that
//!   opened or attached it; a response goes to whoever sent its request.
//!   Working-state and title changes the daemon broadcasts to every
//!   connection reach [`Connection::events`] too.
//! - LIFETIME. A run that ends only stops listening: the session, its
//!   background work and a workstream's agents stay in the daemon, which
//!   outlives Zeron ([`super::daemon`]).
use super::rpc::{Client, Failure, Inbound};
use crate::HarnessError;
use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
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
const AIRGAPPED_TOKEN: &str = "airgapped-token";
/// The desktop app's caller id (`ClientType.WebDesktop`): an interactive
/// connection, so questions and permission requests come to it.
const CALLER: &str = "web-desktop";
const SESSION_NOTIFICATION: &str = "daemon.session_notification";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// A session's frames wait here while its driver is busy.
const SESSION_BUFFER: usize = 512;

/// What a daemon method's answer is to the driver that asked.
#[derive(Clone, Copy)]
enum Answer {
    /// As the daemon sent it.
    Plain,
    /// `get_context_breakdown` read as exec's `get_context_stats`.
    ContextStats,
}

enum Reply {
    Session {
        tx: mpsc::Sender<Result<Inbound, HarnessError>>,
        answer: Answer,
    },
    Call(oneshot::Sender<Result<Value, Failure>>),
}

#[derive(Default)]
struct Routes {
    /// Our request id → who waits for its answer.
    replies: HashMap<String, Reply>,
    /// Session id → the driver listening to it.
    sessions: HashMap<String, mpsc::Sender<Result<Inbound, HarnessError>>>,
    /// The daemon's request id → the session it asked for.
    asked: HashMap<String, String>,
}

pub(super) struct Connection {
    writer: mpsc::UnboundedSender<Value>,
    next_id: Arc<AtomicU64>,
    routes: Arc<Mutex<Routes>>,
    events: broadcast::Sender<Value>,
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
        Ok(connection)
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Relaxed)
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
        let (events, _) = broadcast::channel(1024);
        let closed = Arc::new(AtomicBool::new(false));
        tokio::spawn({
            let closed = closed.clone();
            async move {
                while let Some(frame) = outgoing.recv().await {
                    if sink.send(Message::text(frame.to_string())).await.is_err() {
                        break;
                    }
                }
                closed.store(true, Ordering::Relaxed);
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
                closed.store(true, Ordering::Relaxed);
                hang_up(&routes);
            }
        });
        let connection = Self {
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
        let id = self.id();
        self.call_as(&id, method, params).await
    }

    /// A request id of this connection's, for a call whose id matters before
    /// it goes (a message names its request when it enters the conversation).
    pub fn fresh_id(&self) -> String {
        self.id()
    }

    /// [`Self::call`] under `id`.
    pub async fn call_as(&self, id: &str, method: &str, params: Value) -> Result<Result<Value, Failure>, HarnessError> {
        let (tx, rx) = oneshot::channel();
        self.lock().replies.insert(id.to_owned(), Reply::Call(tx));
        self.send(super::rpc::request_frame(id, method, params))?;
        rx.await
            .map_err(|_| HarnessError::Protocol("Factory daemon disconnected".into()))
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
    pub fn events(&self) -> broadcast::Receiver<Value> {
        self.events.subscribe()
    }

    /// A driver's link to the daemon: its client, and the frames of the
    /// sessions it opens or attaches.
    pub fn scope(self: &Arc<Self>) -> (Client, mpsc::Receiver<Result<Inbound, HarnessError>>) {
        let (tx, rx) = mpsc::channel(SESSION_BUFFER);
        let scope = Arc::new(Scope {
            connection: self.clone(),
            tx,
            sessions: Mutex::new(Vec::new()),
            primary: Mutex::new(None),
        });
        (Client::scoped(self.writer.clone(), self.next_id.clone(), scope), rx)
    }

    fn id(&self) -> String {
        format!("zeron-{}", self.next_id.fetch_add(1, Ordering::Relaxed))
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
    connection: Arc<Connection>,
    tx: mpsc::Sender<Result<Inbound, HarnessError>>,
    sessions: Mutex<Vec<String>>,
    /// The session the run drives: the one it started, else the first it
    /// loaded. A load that failed (a session Droid no longer has) gives way
    /// to the fresh session the run starts instead; agents loaded later never
    /// take its place.
    primary: Mutex<Option<String>>,
}

impl Scope {
    /// Listen to `session`'s frames too (a workstream agent the run watches).
    pub fn attach(&self, session: &str) {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if !sessions.iter().any(|s| s == session) {
            sessions.push(session.to_owned());
        }
        self.connection
            .lock()
            .sessions
            .insert(session.to_owned(), self.tx.clone());
    }

    /// The session its run drives.
    fn primary(&self) -> Option<String> {
        self.primary.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Rewrite a request the exec driver built into its daemon form, and
    /// note where its answer goes. Called with the frame's id already set.
    pub(super) fn outgoing(&self, frame: &mut Value) -> Result<(), HarnessError> {
        let id = frame["id"].as_str().unwrap_or_default().to_owned();
        let method = frame["method"].as_str().unwrap_or_default().to_owned();
        let params = &mut frame["params"];
        if !params.is_object() {
            *params = json!({});
        }
        let (method, answer) = daemon_method(&method, params);
        match method.as_str() {
            "daemon.initialize_session" | "daemon.load_session" => {
                // The daemon routes by session from its first frame on, so
                // the id is chosen before the session opens.
                if params["sessionId"].as_str().is_none_or(str::is_empty) {
                    params["sessionId"] = json!(uuid::Uuid::new_v4().to_string());
                }
                params["token"] = json!(AIRGAPPED_TOKEN);
                let session = params["sessionId"].as_str().unwrap_or_default().to_owned();
                self.attach(&session);
                let mut primary = self.primary.lock().unwrap_or_else(|e| e.into_inner());
                if method == "daemon.initialize_session" || primary.is_none() {
                    *primary = Some(session);
                }
            }
            "daemon.list_models"
            | "daemon.list_available_sessions"
            | "daemon.list_opened_sessions" => {}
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
        frame["method"] = json!(method);
        self.connection.lock().replies.insert(
            id,
            Reply::Session {
                tx: self.tx.clone(),
                answer,
            },
        );
        Ok(())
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
    fn drop(&mut self) {
        let sessions = std::mem::take(self.sessions.get_mut().unwrap_or_else(|e| e.into_inner()));
        let mut routes = self.connection.lock();
        for session in sessions {
            if routes.sessions.get(&session).is_some_and(|tx| tx.same_channel(&self.tx)) {
                routes.sessions.remove(&session);
            }
        }
    }
}

/// The daemon method for an exec method, with what its answer becomes.
/// Exec-only additions of ours map onto the daemon's own calls on the
/// target session, as the desktop app makes them (`droidActions.ts`:
/// `stopDroid` interrupts the session; rename is `rename_session`).
fn daemon_method(method: &str, params: &mut Value) -> (String, Answer) {
    let retarget = |params: &mut Value, key: &str| {
        if let Some(session) = params.get(key).cloned() {
            params["sessionId"] = session;
        }
    };
    match method {
        "droid.get_context_stats" => ("daemon.get_context_breakdown".into(), Answer::ContextStats),
        "droid.send_worker_message" => {
            retarget(params, "workerSessionId");
            ("daemon.add_user_message".into(), Answer::Plain)
        }
        "droid.interrupt_worker_session" => {
            retarget(params, "workerSessionId");
            ("daemon.interrupt_session".into(), Answer::Plain)
        }
        "droid.stop_agent_session" => {
            retarget(params, "agentSessionId");
            ("daemon.interrupt_session".into(), Answer::Plain)
        }
        "droid.rename_agent_session" => {
            retarget(params, "agentSessionId");
            ("daemon.rename_session".into(), Answer::Plain)
        }
        "droid.archive_agent_session" => {
            retarget(params, "agentSessionId");
            ("daemon.archive_session".into(), Answer::Plain)
        }
        other => (
            match other.strip_prefix("droid.") {
                Some(rest) => format!("daemon.{rest}"),
                None => other.to_owned(),
            },
            Answer::Plain,
        ),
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

/// Send one inbound frame where it belongs.
async fn route(routes: &Mutex<Routes>, events: &broadcast::Sender<Value>, frame: Value) {
    let lock = || routes.lock().unwrap_or_else(|e| e.into_inner());
    match frame["type"].as_str() {
        Some("response") => {
            let id = frame["id"].as_str().unwrap_or_default().to_owned();
            let result = match frame.get("error").filter(|e| !e.is_null()) {
                Some(error) => Err(Failure {
                    code: error["code"].as_i64().unwrap_or(0),
                    message: error["message"].as_str().unwrap_or("request failed").into(),
                }),
                None => Ok(frame.get("result").cloned().unwrap_or(Value::Null)),
            };
            let reply = lock().replies.remove(&id);
            match reply {
                Some(Reply::Call(tx)) => {
                    let _ = tx.send(result);
                }
                Some(Reply::Session { tx, answer }) => {
                    let result = result.map(|value| answer.read(value));
                    let _ = tx.send(Ok(Inbound::Response { id, result })).await;
                }
                None => {}
            }
        }
        Some("request") => {
            let id = frame["id"].as_str().unwrap_or_default().to_owned();
            let params = frame.get("params").cloned().unwrap_or(Value::Null);
            let session = params["sessionId"].as_str().unwrap_or_default().to_owned();
            let tx = {
                let mut routes = lock();
                let tx = routes.sessions.get(&session).cloned();
                if tx.is_some() {
                    routes.asked.insert(id.clone(), session);
                }
                tx
            };
            // Unrouted, it stays unanswered: the daemon replays a pending
            // request to the next listener of its session.
            if let Some(tx) = tx {
                let method = frame["method"].as_str().unwrap_or_default();
                let method = method.replacen("daemon.", "droid.", 1);
                let _ = tx.send(Ok(Inbound::Request { id, method, params })).await;
            }
        }
        Some("notification") if frame["method"] == SESSION_NOTIFICATION => {
            let params = &frame["params"];
            let session = params["sessionId"].as_str().map(str::to_owned);
            let tx = session.as_ref().and_then(|s| lock().sessions.get(s).cloned());
            if let Some(tx) = tx {
                let _ = tx
                    .send(Ok(Inbound::Notification {
                        session,
                        notification: params["notification"].clone(),
                    }))
                    .await;
            }
            let _ = events.send(frame);
        }
        _ => {
            let _ = events.send(frame);
        }
    }
}

impl Answer {
    fn read(self, value: Value) -> Value {
        match self {
            Answer::Plain => value,
            Answer::ContextStats => json!({
                "used": value["usedTokens"],
                "limit": value["contextBudget"],
            }),
        }
    }
}

/// The connection dropped: every listener and caller hears it.
fn hang_up(routes: &Mutex<Routes>) {
    let mut routes = routes.lock().unwrap_or_else(|e| e.into_inner());
    routes.replies.clear();
    for (_, tx) in routes.sessions.drain() {
        let _ = tx.try_send(Err(HarnessError::Protocol("Factory daemon disconnected".into())));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    /// A stand-in daemon: authenticates, then answers per `serve`.
    async fn fake_daemon(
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
            let method = frame["method"].as_str().unwrap().to_owned();
            let session = frame["params"]["sessionId"].clone();
            match method.as_str() {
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
                _ => vec![],
            }
        })
        .await;
        let connection = Arc::new(Connection::connect(port).await.unwrap());
        let (client, mut incoming) = connection.scope();
        let id = client
            .request("droid.initialize_session", json!({"sessionId":"lead","cwd":"."}))
            .unwrap();
        let mut frames = Vec::new();
        for _ in 0..3 {
            frames.push(incoming.recv().await.unwrap().unwrap());
        }
        assert!(matches!(&frames[0], Inbound::Notification { session: Some(s), notification } if s == "lead" && notification["type"] == "mine"));
        assert!(matches!(&frames[1], Inbound::Request { method, .. } if method == "droid.ask_user"));
        assert!(matches!(&frames[2], Inbound::Response { id: answered, result: Ok(_) } if *answered == id));

        let id = client.request("droid.get_context_stats", json!({})).unwrap();
        match incoming.recv().await.unwrap().unwrap() {
            Inbound::Response { id: answered, result: Ok(stats) } => {
                assert_eq!(answered, id);
                assert_eq!(stats["used"], 10);
                assert_eq!(stats["limit"], 100);
            }
            other => panic!("{other:?}"),
        }
        client
            .request("droid.stop_agent_session", json!({"agentSessionId":"agent-1"}))
            .unwrap();
        assert!(matches!(incoming.recv().await.unwrap().unwrap(), Inbound::Response { result: Ok(_), .. }));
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

    #[test]
    fn exec_methods_map_onto_the_daemons() {
        let mut params = json!({"workerSessionId":"w","text":"hi"});
        let (method, _) = daemon_method("droid.send_worker_message", &mut params);
        assert_eq!(method, "daemon.add_user_message");
        assert_eq!(params["sessionId"], "w");
        let (method, _) = daemon_method("droid.update_session_settings", &mut json!({}));
        assert_eq!(method, "daemon.update_session_settings");
    }
}
