//! A Droid session, kept the way the Factory desktop app's per-session store
//! keeps it (renderer `renderer-index.js:98600-98800`, fed by the daemon
//! notification switch at `:100063-100480`): its conversation ([`Thread`]),
//! working state, the model retry status, the compaction cutoff, tool calls
//! while they stream and run, hooks, background processes, the message queue
//! and the session's settings.
//!
//! - SOURCE. Droid's daemon only. [`watch`] loads the session on Zeron's one
//!   daemon connection (`load_session`, as the desktop app does when it shows
//!   a session), then follows that connection's broadcast of every session
//!   notification, run or no run. Nothing here goes through the doc.
//! - SHAPE. [`Store`] is the state machine; it knows nothing of the wire.
//!   [`watch`] hands out a `watch::Receiver` per session. A session nobody
//!   watches any more stays cached, following its frames, until more than
//!   [`CACHED`] are kept on its port and it's the least recently touched that
//!   may go, as the desktop app keeps its session stores (`KHs`,
//!   `findEvictionTarget`). One the daemon let go (inactivity, process exit,
//!   close, unsubscribe) or whose frames were missed loads again on its next
//!   watch. The conversation changes far more often
//!   than anything is drawn, so [`watch_thread`] says only that it changed;
//!   [`thread_view`] reads it when the reader is ready.
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use serde_json::Value;
use tokio::sync::watch as tokio_watch;
use zeron_proto::droid_session::{AppCommand, DroidSessionState, QueuedMessage};

use super::stale_prompts::{Prompt, concurrent_surfaces};
use crate::HarnessError;

mod machine;

use machine::{ASKING, Held, LoadWindow, session_loops};
pub(super) use machine::processes;
pub use machine::{Store, ThreadView};

struct Watched {
    store: Store,
    tx: tokio_watch::Sender<DroidSessionState>,
    revisions: tokio_watch::Sender<u64>,
    /// The [`super::daemon_client::Connection::generation`] that owns this entry.
    generation: u64,
    /// Held by whoever is loading the session, so it loads once however many
    /// watch it at the same moment: only the first answer has a
    /// [`LoadWindow`], and a later one would put its older snapshot back.
    load: Arc<tokio::sync::Mutex<()>>,
    /// When it was last watched or loaded, by [`TOUCHES`]: Factory's
    /// `lastAccessTime`, set by `touchSession` as a session is shown, made or
    /// loaded (`setActiveSessionId`, `ensureSessionManager`,
    /// `initializeSession`), never by its notifications.
    touched: u64,
}

/// Sessions kept per daemon port once nobody watches them, as the desktop app
/// keeps up to 20 session stores (`KHs`, `evictIfNeeded`, R:105465-105481).
const CACHED: usize = 20;

/// The order sessions were touched in ([`Watched::touched`]).
static TOUCHES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn touch() -> u64 {
    TOUCHES.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1
}

impl Watched {
    /// Whether the session holds what lives only in this store: a question
    /// waiting on the person, or messages a stop paused. Factory's store isn't
    /// evicted while it holds a client-only queued message, and keeps a
    /// session's pending prompts apart from its evictable cache
    /// (`findEvictionTarget`, R:105466-105481; `evictCachedSession`,
    /// R:105968).
    fn keeps_for_person(&self) -> bool {
        !self.store.paused().is_empty() || !self.store.asked.is_empty()
    }

    /// It may be evicted: nobody watches it (Factory's active session), no
    /// load is on its way, it's idle, and it keeps nothing for the person
    /// (`findEvictionTarget`, R:105466-105481). It loads again on the next
    /// watch.
    fn evictable(&self) -> bool {
        self.tx.receiver_count() == 0
            && !self.keeps_for_person()
            && !self.store.state.working()
            && self.load.try_lock().is_ok()
    }

    /// Tell the conversation's readers if it moved.
    fn publish_revision(&self) {
        self.revisions.send_if_modified(|sent| {
            let moved = *sent != self.store.revision;
            *sent = self.store.revision;
            moved
        });
    }
}


/// A watch of a session's conversation; the session stays held while it lives,
/// and is cached once the last watch drops, until [`evict_if_needed`] lets it go.
pub struct ThreadWatch {
    pub revisions: tokio_watch::Receiver<u64>,
    state: Option<tokio_watch::Receiver<DroidSessionState>>,
    port: u16,
    session: String,
}

impl ThreadWatch {
    /// The session was forgotten (its connection closed): watch it again to
    /// follow it on the next connection.
    pub fn closed(&self) -> bool {
        self.revisions.has_changed().is_err()
    }

    /// The session holds what lives only in this store (a question waiting
    /// on the person, messages a stop paused), so letting this watch go
    /// wouldn't free it.
    pub fn keeps_for_person(&self) -> bool {
        let registry = registry();
        let watched = registry.lock().unwrap_or_else(|e| e.into_inner());
        watched.get(&(self.port, self.session.clone())).is_some_and(Watched::keeps_for_person)
    }
}

impl Drop for ThreadWatch {
    fn drop(&mut self) {
        drop(self.state.take());
        evict_if_needed(&mut registry().lock().unwrap_or_else(|e| e.into_inner()), self.port);
    }
}

/// While more than [`CACHED`] sessions on `port` are kept, forget the least
/// recently touched one that may go ([`Watched::evictable`]), as the desktop
/// app's `evictIfNeeded` does. One that can't go stays, over the count. The
/// daemon isn't told (`evictCachedSession`, R:105968): it reaps the session's
/// process after its own inactivity timeout.
fn evict_if_needed(watched: &mut HashMap<(u16, String), Watched>, port: u16) {
    while watched.keys().filter(|(p, _)| *p == port).count() > CACHED {
        let oldest = watched
            .iter()
            .filter(|((p, _), entry)| *p == port && entry.evictable())
            .min_by_key(|(_, entry)| entry.touched)
            .map(|(key, _)| key.clone());
        match oldest {
            Some(key) => {
                watched.remove(&key);
            }
            None => break,
        }
    }
}

/// The sessions someone watches, by daemon port and session id.
type Registry = Mutex<HashMap<(u16, String), Watched>>;

static WATCHED: std::sync::OnceLock<Arc<Registry>> = std::sync::OnceLock::new();
/// What a stop paused in sessions whose connection dropped, until they're
/// watched again.
static KEPT_PAUSED: std::sync::LazyLock<Mutex<HashMap<(u16, String), Vec<QueuedMessage>>>> =
    std::sync::LazyLock::new(Default::default);
/// App commands' outcomes for sessions nobody watches yet, until they are.
static HELD_COMMANDS: std::sync::LazyLock<Mutex<HashMap<(u16, String), AppCommand>>> =
    std::sync::LazyLock::new(Default::default);
/// Each session's last app command number.
static COMMAND_SEQ: std::sync::LazyLock<Mutex<HashMap<(u16, String), u64>>> = std::sync::LazyLock::new(Default::default);

/// The next app command number for `session` on `port`.
pub(super) fn next_command_seq(port: u16, session: &str) -> u64 {
    let mut seqs = COMMAND_SEQ.lock().unwrap_or_else(|e| e.into_inner());
    let seq = seqs.entry((port, session.to_owned())).or_default();
    *seq += 1;
    *seq
}

/// What an app command of `session`'s is doing or came to, in the state its
/// watchers hear (`app_command`); held until it's watched when nobody is.
pub(super) fn note_app_command(port: u16, session: &str, command: AppCommand) {
    let key = (port, session.to_owned());
    let registry = registry();
    let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    match watched.get_mut(&key) {
        Some(entry) => {
            entry.store.state.app_command = Some(command);
            entry.tx.send_replace(entry.store.state().clone());
        }
        None => {
            HELD_COMMANDS.lock().unwrap_or_else(|e| e.into_inner()).insert(key, command);
        }
    }
}

/// App command `seq`'s outcome, once: none while it runs, once taken, or
/// when a later command stands in its place.
pub fn take_app_command(port: u16, session: &str, seq: u64) -> Option<AppCommand> {
    let key = (port, session.to_owned());
    let registry = registry();
    let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    let taken = |held: &mut Option<AppCommand>| {
        held.as_ref().filter(|c| c.seq == seq && !c.running)?;
        held.take()
    };
    if let Some(entry) = watched.get_mut(&key) {
        let found = taken(&mut entry.store.state.app_command);
        if found.is_some() {
            entry.tx.send_replace(entry.store.state().clone());
        }
        return found;
    }
    let mut held = HELD_COMMANDS.lock().unwrap_or_else(|e| e.into_inner());
    let mut one = held.remove(&key);
    let found = taken(&mut one);
    if let Some(left) = one {
        held.insert(key, left);
    }
    found
}

/// The ports whose connection a feeder already follows, by active connection generation.
static FED: std::sync::LazyLock<Mutex<HashMap<u16, u64>>> = std::sync::LazyLock::new(Default::default);

fn is_active_feeder(port: u16, generation: u64) -> bool {
    FED.lock().unwrap_or_else(|e| e.into_inner()).get(&port).copied() == Some(generation)
}

/// Evict `WATCHED` entries on `port` matching `should_evict`, preserving their
/// paused messages in `KEPT_PAUSED`. Callers holding `FED` preserve the strict
/// lock order `FED` -> `WATCHED` -> `KEPT_PAUSED`.
fn evict_port_entries(registry: &Registry, port: u16, mut should_evict: impl FnMut(&Watched) -> bool) {
    let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    let mut kept = KEPT_PAUSED.lock().unwrap_or_else(|e| e.into_inner());
    watched.retain(|key, entry| {
        if key.0 != port || !should_evict(entry) {
            return true;
        }
        let paused = entry.store.paused();
        if !paused.is_empty() {
            kept.insert(key.clone(), paused);
        }
        false
    });
}

fn registry() -> Arc<Registry> {
    WATCHED.get_or_init(Default::default).clone()
}

/// Follow `session` on the daemon on `port`: its state now, then each change.
pub async fn watch(
    port: u16,
    session: &str,
) -> Result<tokio_watch::Receiver<DroidSessionState>, HarnessError> {
    let connection = super::daemon_client::Connection::shared(port).await?;
    feed(port, &connection);
    let generation = connection.generation();
    let key = (port, session.to_owned());
    let rx = {
        let fed = FED.lock().unwrap_or_else(|e| e.into_inner());
        if fed.get(&port).copied() != Some(generation) {
            return Err(HarnessError::Protocol("Factory daemon disconnected".into()));
        }
        let registry = registry();
        let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
        let entry = watched.entry(key.clone()).or_insert_with(|| {
            let mut store = Store::new(session);
            if let Some(paused) = KEPT_PAUSED.lock().unwrap_or_else(|e| e.into_inner()).remove(&key) {
                store.state.queued_messages = paused;
            }
            if let Some(command) = HELD_COMMANDS.lock().unwrap_or_else(|e| e.into_inner()).remove(&key) {
                store.state.app_command = Some(command);
            }
            let (tx, _) = tokio_watch::channel(store.state().clone());
            let (revisions, _) = tokio_watch::channel(0);
            Watched { store, tx, revisions, generation, load: Default::default(), touched: 0 }
        });
        entry.touched = touch();
        let rx = entry.tx.subscribe();
        if entry.store.current() {
            return Ok(rx);
        }
        let load = entry.load.clone();
        evict_if_needed(&mut watched, port);
        (rx, load)
    };
    let (rx, load) = rx;
    let _loading = load.lock().await;
    {
        let registry = registry();
        let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
        match watched.get_mut(&key) {
            Some(entry) if entry.generation != generation => {
                return Err(HarnessError::Protocol("Factory daemon disconnected".into()));
            }
            // Someone else loaded it while this waited.
            Some(entry) if entry.store.current() => return Ok(rx),
            // A cached session the daemon let go loads again: what comes
            // meanwhile is newer than the answer.
            Some(entry) => {
                entry.store.loading.get_or_insert_with(LoadWindow::default);
            }
            None => {
                return Err(HarnessError::Protocol("Factory daemon disconnected".into()));
            }
        }
    }
    let loaded = connection.load_session(session).await?;
    let older = {
        let registry = registry();
        let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
        let older = match watched.get_mut(&key) {
            Some(entry) if entry.generation == generation => {
                let older = match loaded {
                    Ok(result) => {
                        let older = result["hasOlderMessages"] == true;
                        entry.store.loaded(&result);
                        entry.touched = touch();
                        older
                    }
                    Err(failure) => {
                        return Err(HarnessError::Protocol(format!(
                            "Factory daemon: {}",
                            failure.message
                        )));
                    }
                };
                entry.tx.send_replace(entry.store.state().clone());
                entry.publish_revision();
                older
            }
            _ => {
                return Err(HarnessError::Protocol("Factory daemon disconnected".into()));
            }
        };
        evict_if_needed(&mut watched, port);
        older
    };
    if older {
        load_older(port, session).await;
    }
    refresh_loops(port, session).await;
    let running: Vec<String> = rx
        .borrow()
        .subagents
        .iter()
        .filter(|s| matches!(s.status.as_str(), "running" | "pending"))
        .map(|s| s.session_id.clone())
        .collect();
    for child in running {
        tokio::spawn(follow_child(port, session.to_owned(), child));
    }
    Ok(rx)
}

/// The whole of a long session: `load_session` gives its tail, and
/// `get_session_messages` the rest, newest first, a page at a time. The
/// desktop app pages these in as the transcript scrolls up; Zeron's transcript
/// holds a chat whole.
async fn load_older(port: u16, session: &str) {
    let mut messages = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let mut params = serde_json::json!({"sessionId": session, "limit": 100});
        if let Some(cursor) = cursor.take() {
            params["cursor"] = serde_json::json!(cursor);
        }
        let page = match call(port, "daemon.get_session_messages", params).await {
            Ok(page) => page,
            Err(error) => {
                tracing::warn!(target: "zeron_harness::droid", %session, %error, "reading a session's older messages");
                return;
            }
        };
        messages.extend(page["messages"].as_array().into_iter().flatten().cloned());
        match page["nextCursor"].as_str().filter(|_| page["hasMore"] == true) {
            Some(next) => cursor = Some(next.to_owned()),
            None => break,
        }
    }
    messages.reverse();
    let registry = registry();
    let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(entry) = watched.get_mut(&(port, session.to_owned())) {
        entry.store.older(&messages);
        entry.tx.send_replace(entry.store.state().clone());
        entry.publish_revision();
    }
}

/// Follow `session`'s conversation on the daemon on `port`: its revision moves
/// each time what [`thread_view`] gives may have changed.
pub async fn watch_thread(port: u16, session: &str) -> Result<ThreadWatch, HarnessError> {
    let state = watch(port, session).await?;
    let registry = registry();
    let watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    let entry = watched
        .get(&(port, session.to_owned()))
        .ok_or_else(|| HarnessError::Protocol("Factory daemon disconnected".into()))?;
    Ok(ThreadWatch {
        revisions: entry.revisions.subscribe(),
        state: Some(state),
        port,
        session: session.to_owned(),
    })
}

/// A person's image in a watched session, by its part's id: (media type,
/// base64 data).
pub fn thread_image(port: u16, session: &str, part: &str) -> Option<(String, String)> {
    let registry = registry();
    let watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    watched.get(&(port, session.to_owned()))?.store.thread.image(part).cloned()
}

/// A call in a watched session, by its tool use id ([`super::thread::Thread::call`]).
pub fn thread_call(port: u16, session: &str, tool: &str) -> Option<super::thread::Call> {
    let registry = registry();
    let watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    watched.get(&(port, session.to_owned()))?.store.thread.call(tool)
}

/// What `session`'s conversation draws now, while it's watched.
pub fn thread_view(port: u16, session: &str) -> Option<ThreadView> {
    let registry = registry();
    let watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    watched.get(&(port, session.to_owned())).map(|entry| entry.store.view())
}

/// Read `session`'s loops again (`daemon.list_crons`), as the desktop app
/// does on showing it and on every `daemon.cron.state_changed`. A daemon
/// without crons has none; a failed read keeps what showed, marked stale.
pub async fn refresh_loops(port: u16, session: &str) {
    let answer = match super::daemon_client::Connection::shared(port).await {
        Ok(connection) => connection
            .call("daemon.list_crons", serde_json::json!({"sessionId": session}))
            .await
            .ok(),
        Err(_) => None,
    };
    let loops = match answer {
        Some(Ok(result)) => Some(session_loops(&result, session)),
        Some(Err(failure)) if failure.code == super::rpc::METHOD_NOT_FOUND => Some(Vec::new()),
        _ => None,
    };
    let registry = registry();
    let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(entry) = watched.get_mut(&(port, session.to_owned())) {
        let state = &mut entry.store.state;
        match loops {
            Some(loops) => {
                state.loops = loops;
                state.loops_stale = false;
            }
            None => state.loops_stale = true,
        }
        entry.tx.send_replace(entry.store.state().clone());
    }
}

/// End one of `session`'s background processes on the daemon on `port`.
pub async fn kill(port: u16, session: &str, process: &str) -> Result<(), HarnessError> {
    call(port, KILL_BACKGROUND_PROCESS, kill_params(session, process))
        .await
        .map(drop)
}

/// The daemon call that ends one background process, as the TUI's
/// background tasks panel makes it (`killBackgroundProcess`).
pub(super) const KILL_BACKGROUND_PROCESS: &str = "daemon.kill_background_process";

/// [`KILL_BACKGROUND_PROCESS`]'s parameters.
pub(super) fn kill_params(session: &str, process: &str) -> Value {
    serde_json::json!({"sessionId": session, "processId": process})
}

/// A watched session's tags, as the daemon last reported them.
pub(super) fn tags(port: u16, session: &str) -> Option<Value> {
    let registry = registry();
    let watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    watched.get(&(port, session.to_owned())).map(|entry| entry.store.tags.clone())
}

/// A daemon call about one session on `port`, answered or refused.
pub async fn call(port: u16, method: &str, params: Value) -> Result<Value, HarnessError> {
    let connection = super::daemon_client::Connection::shared(port).await?;
    connection
        .call(method, params)
        .await?
        .map_err(|f| HarnessError::Protocol(format!("Factory daemon: {}", f.message)))
}

/// Drop the session's doc request once the person opened the doc or
/// dismissed it (`daemon.clear_attention_request`). Droid answers every
/// window with the session's list (`clearAttentionRequest`), which the store
/// takes from `attention_requests_changed`.
pub async fn clear_attention_request(port: u16, session: &str, request: &str) -> Result<(), HarnessError> {
    call(port, "daemon.clear_attention_request", serde_json::json!({"sessionId": session, "requestId": request}))
        .await
        .map(drop)
}

/// [`call`] with its own time limit.
pub async fn call_for(
    port: u16,
    method: &str,
    params: Value,
    budget: std::time::Duration,
) -> Result<Value, HarnessError> {
    let connection = super::daemon_client::Connection::shared(port).await?;
    connection
        .call_for(method, params, budget)
        .await?
        .map_err(|f| HarnessError::Protocol(format!("Factory daemon: {}", f.message)))
}

/// Change what a watched session's state says.
fn change_state(port: u16, session: &str, change: impl FnOnce(&mut Store)) {
    let registry = registry();
    let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(entry) = watched.get_mut(&(port, session.to_owned())) {
        change(&mut entry.store);
        entry.tx.send_replace(entry.store.state().clone());
    }
}

/// Send `session` a message while it works, as the desktop app does
/// (`addUserMessage`): it waits in Droid's queue, in the panel from now on, till
/// it enters the conversation or is taken back. Answers its request id.
pub async fn queue_message(
    port: u16,
    session: &str,
    text: &str,
    image_paths: &[String],
    wait_for_turn_end: bool,
) -> Result<String, HarnessError> {
    let connection = super::daemon_client::Connection::shared(port).await?;
    let request_id = connection.fresh_id();
    let placement = if wait_for_turn_end { "end_of_loop" } else { "end_of_turn" };
    change_state(port, session, |store| {
        store.queue(QueuedMessage {
            request_id: request_id.clone(),
            text: text.to_owned(),
            image_paths: image_paths.to_vec(),
            placement: placement.to_owned(),
            paused: false,
        });
    });
    let mut params = serde_json::json!({
        "sessionId": session,
        "messageId": uuid::Uuid::new_v4().to_string(),
        "text": zeron_proto::invocation::invocation_prompt(text),
        "queuePlacement": placement,
    });
    let images = super::session::image_paths(image_paths);
    if !images.is_empty() {
        params["imagePaths"] = serde_json::json!(images);
    }
    let answered = connection.call_as(&request_id, "daemon.add_user_message", params).await;
    let refused = match answered {
        Ok(Ok(_)) => None,
        Ok(Err(failure)) => Some(HarnessError::Protocol(format!("Factory daemon: {}", failure.message))),
        Err(error) => Some(error),
    };
    if let Some(error) = refused {
        forget_queued(port, session, &request_id);
        return Err(error);
    }
    Ok(request_id)
}

fn paused_message(port: u16, session: &str, request_id: &str) -> Option<QueuedMessage> {
    let registry = registry();
    let watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    let entry = watched.get(&(port, session.to_owned()))?;
    entry
        .store
        .state()
        .queued_messages
        .iter()
        .find(|m| m.paused && m.request_id == request_id)
        .cloned()
}

fn forget_queued(port: u16, session: &str, request_id: &str) {
    change_state(port, session, |store| {
        store.state.queued_messages.retain(|m| m.request_id != request_id);
    });
}

/// A queued message steers instead of waiting. One a stop paused is sent
/// again, as a steering message (`NT`).
pub async fn send_queued_now(port: u16, session: &str, request_id: &str) -> Result<(), HarnessError> {
    if let Some(message) = paused_message(port, session, request_id) {
        forget_queued(port, session, request_id);
        queue_message(port, session, &message.text, &message.image_paths, false).await?;
        return Ok(());
    }
    call(
        port,
        "daemon.resolve_queued_user_message",
        serde_json::json!({
            "sessionId": session,
            "requestId": request_id,
            "action": "update_queue",
            "queuePlacement": "end_of_turn",
        }),
    )
    .await?;
    change_state(port, session, |store| {
        if let Some(message) = store.state.queued_messages.iter_mut().find(|m| m.request_id == request_id) {
            message.placement = "end_of_turn".to_owned();
        }
    });
    Ok(())
}

/// A queued message leaves the queue: Droid's, or the app's if a stop paused
/// it (`c2`).
pub async fn remove_queued(port: u16, session: &str, request_id: &str) -> Result<(), HarnessError> {
    if paused_message(port, session, request_id).is_some() {
        forget_queued(port, session, request_id);
        return Ok(());
    }
    call(
        port,
        "daemon.resolve_queued_user_message",
        serde_json::json!({"sessionId": session, "requestId": request_id, "action": "delete"}),
    )
    .await?;
    forget_queued(port, session, request_id);
    Ok(())
}

/// Follow `connection`'s broadcast of session notifications into the
/// watched stores, once per connection generation on `port`; a dropped or
/// superseded connection's feeder ends without disturbing a newer generation.
pub(super) fn feed(port: u16, connection: &Arc<super::daemon_client::Connection>) {
    let generation = connection.generation();
    let registry = registry();
    {
        let mut fed = FED.lock().unwrap_or_else(|e| e.into_inner());
        if fed.get(&port).is_some_and(|&active| active >= generation) {
            return;
        }
        fed.insert(port, generation);
        // Evict any older generation's entries on this port while preserving
        // their paused messages in `KEPT_PAUSED` (lock order: FED -> WATCHED -> KEPT_PAUSED).
        evict_port_entries(&registry, port, |entry| entry.generation < generation);
    }
    let mut events = connection.events();
    tokio::spawn(async move {
        loop {
            if !is_active_feeder(port, generation) {
                break;
            }
            let event = events.recv().await;
            if !is_active_feeder(port, generation) {
                break;
            }
            match event {
                Ok(frame) if frame["method"] == "daemon.cron.state_changed" => {
                    let sessions: Vec<String> = registry
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .iter()
                        .filter(|((p, _), entry)| *p == port && entry.generation == generation)
                        .map(|((_, session), _)| session.clone())
                        .collect();
                    for session in sessions {
                        tokio::spawn(async move { refresh_loops(port, &session).await });
                    }
                }
                Ok(frame) if frame["type"] == "request" && ASKING.iter().any(|m| frame["method"] == *m) => {
                    take_request(port, generation, &frame);
                }
                Ok(frame) => apply(&registry, port, generation, &frame),
                Err(tokio::sync::broadcast::error::RecvError::Lagged(missed)) => {
                    tracing::warn!(target: "zeron_harness::droid", missed, "session store fell behind the daemon");
                    // The frames it missed are gone, and one of them may be
                    // a message or the turn's end. Every store on the port
                    // is stale; a watched one loads again now, with a load
                    // window for what comes meanwhile, as a store new to the
                    // session would, and a cached one on its next watch.
                    let sessions: Vec<String> = {
                        let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
                        watched
                            .iter_mut()
                            .filter(|((p, _), entry)| {
                                *p == port && entry.generation == generation && entry.store.current()
                            })
                            .filter_map(|((_, session), entry)| {
                                entry.store.stale = true;
                                (entry.tx.receiver_count() > 0).then(|| {
                                    entry.store.loading = Some(LoadWindow::default());
                                    session.clone()
                                })
                            })
                            .collect()
                    };
                    for session in sessions {
                        tokio::spawn(async move {
                            if let Err(error) = watch(port, &session).await {
                                tracing::warn!(target: "zeron_harness::droid", %session, %error, "reloading a session the store fell behind on");
                            }
                        });
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
        // Strict lock order: FED -> WATCHED -> KEPT_PAUSED.
        let mut fed = FED.lock().unwrap_or_else(|e| e.into_inner());
        if fed.get(&port).copied() == Some(generation) {
            fed.remove(&port);
        }
        // The connection is gone: what was watched on this generation loads
        // again on the next watch, from the daemon as it is then. What a stop
        // paused is the app's own and outlives the connection, as Factory's
        // store does.
        evict_port_entries(&registry, port, |entry| entry.generation == generation);
    });
}

/// A request no run took: the session's store holds it for whoever shows
/// the session (an agent's chat, "View Agent"), opening the store if nobody
/// does yet, so it waits there until answered. The daemon doesn't send it
/// again on this connection; a later load names it too.
fn take_request(port: u16, generation: u64, frame: &Value) {
    let params = &frame["params"];
    let (Some(id), Some(session), Some(method)) =
        (frame["id"].as_str(), params["sessionId"].as_str(), frame["method"].as_str())
    else {
        return;
    };
    let Some(held) = Held::of(session, id, method, params) else {
        return;
    };
    if hold(&registry(), port, generation, session, held.clone()) {
        return;
    }
    if !is_active_feeder(port, generation) {
        return;
    }
    let session = session.to_owned();
    tokio::spawn(async move {
        if let Ok(state) = watch(port, &session).await {
            hold(&registry(), port, generation, &session, held);
            drop(state);
        }
    });
}

fn hold(registry: &Registry, port: u16, generation: u64, session: &str, held: Held) -> bool {
    let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    let Some(entry) = watched.get_mut(&(port, session.to_owned())) else {
        return false;
    };
    if entry.generation != generation {
        return true;
    }
    let asked = &mut entry.store.asked;
    asked.retain(|h| h.id != held.id);
    asked.push(held);
    entry.store.revision += 1;
    entry.publish_revision();
    mark_concurrent(&mut watched, port);
    true
}

/// `markConcurrentPermissionSurfaces`, as a permission arrives (R:102187). A
/// surface may be another session's, so this reads every store on the port.
fn mark_concurrent(watched: &mut HashMap<(u16, String), Watched>, port: u16) {
    let on_port = watched.iter().filter(|((p, _), _)| *p == port);
    let permissions: Vec<&[String]> =
        on_port.flat_map(|(_, entry)| &entry.store.asked).map(|held| held.surfaces.as_slice()).collect();
    for session in concurrent_surfaces(&permissions) {
        if let Some(entry) = watched.get_mut(&(port, session)) {
            entry.store.surface.mark_concurrent();
        }
    }
}

/// `clearDrainedConcurrentPromptMarkers`, when Droid names what it settled (R:101687).
fn drain_concurrent(watched: &mut HashMap<(u16, String), Watched>, port: u16) {
    let surfaced: Vec<String> = watched
        .iter()
        .filter(|((p, _), _)| *p == port)
        .flat_map(|(_, entry)| &entry.store.asked)
        .flat_map(|held| held.surfaces.clone())
        .collect();
    for ((p, session), entry) in watched.iter_mut() {
        if *p == port && entry.store.asked.is_empty() && !surfaced.contains(session) {
            entry.store.surface.drained();
        }
    }
}

/// Answer a question no run took, as the desktop app answers one
/// (`sendAskUserResponse`). False when the session isn't waiting on it.
pub async fn answer(
    port: u16,
    session: &str,
    request: &str,
    answers: &[zeron_proto::UserInputAnswer],
) -> Result<bool, HarnessError> {
    // The chat's own session first, else the one that holds it (a
    // workstream agent's, answered from the agent's view in its lead's chat).
    let held = {
        let registry = registry();
        let watched = registry.lock().unwrap_or_else(|e| e.into_inner());
        let holds = |entry: &Watched| entry.store.asked.iter().find(|h| h.id == request && !h.answered).cloned();
        watched
            .get(&(port, session.to_owned()))
            .and_then(|entry| holds(entry).map(|h| (session.to_owned(), h)))
            .or_else(|| {
                watched
                    .iter()
                    .filter(|((p, _), _)| *p == port)
                    .find_map(|((_, s), entry)| holds(entry).map(|h| (s.clone(), h)))
            })
    };
    let Some((session, held)) = held else {
        return Ok(false);
    };
    let session = session.as_str();
    let connection = super::daemon_client::Connection::shared(port).await?;
    connection.answer(request, session, held.answer(answers))?;
    let registry = registry();
    let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(entry) = watched.get_mut(&(port, session.to_owned())) {
        // A question has no settling frame on Droid 1.0.0, so it goes now.
        entry.store.asked.retain(|h| h.id != request || matches!(h.prompt, Prompt::Permission { .. }));
        if let Some(permission) = entry.store.asked.iter_mut().find(|h| h.id == request) {
            permission.answered = true;
        }
        entry.store.revision += 1;
        entry.publish_revision();
    }
    Ok(true)
}

fn apply(registry: &Registry, port: u16, generation: u64, frame: &Value) {
    if frame["method"] != "daemon.session_notification" {
        return;
    }
    let params = &frame["params"];
    let Some(session) = params["sessionId"].as_str() else {
        return;
    };
    let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    let key = (port, session.to_owned());
    // A cached session nobody watches follows its frames too, so it's
    // current when shown again ([`evict_if_needed`] decides when it goes).
    if !watched.get(&key).is_some_and(|entry| entry.generation == generation) {
        return;
    }
    let notification = &params["notification"];
    if notification["type"] == "droid_working_state_changed" {
        // Counted as `getPendingPermissionCountForSession` counts (R:101652):
        // a permission another session holds that surfaces on this one.
        let relayed_here = watched
            .iter()
            .filter(|((p, s), entry)| *p == port && s != session && entry.generation == generation)
            .flat_map(|(_, other)| &other.store.asked)
            .filter(|held| held.surfaces.iter().any(|id| id == session))
            .count();
        if let Some(entry) = watched.get_mut(&key) {
            entry.store.working_state_moved(notification["newState"].as_str().unwrap_or_default(), relayed_here);
        }
    }
    let Some(entry) = watched.get_mut(&key) else {
        return;
    };
    if entry.store.notification(notification) {
        entry.tx.send_replace(entry.store.state().clone());
    }
    entry.publish_revision();
    if matches!(notification["type"].as_str(), Some("permission_resolved" | "ask_user_resolved")) {
        drain_concurrent(&mut watched, port);
    }
    // A subagent started: follow its own session, as the app keeps a store
    // for each child it shows (`handleChildSessionAvailable`).
    if notification["type"] == "child_session_available"
        && let Some(child) = notification["childSessionId"].as_str().filter(|c| !c.is_empty())
    {
        tokio::spawn(follow_child(port, session.to_owned(), child.to_owned()));
    }
}

/// Mirror a subagent's own working state into its parent's list, until it
/// settles: a turn that ends ends the invocation (`updateSubagentInvocationSummaryFromState`).
fn follow_child(port: u16, parent: String, child: String) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    // Boxed and named Send: it watches a session, and a watch follows its
    // children with this.
    Box::pin(async move {
        let Ok(mut rx) = watch(port, &child).await else {
            return;
        };
        let mut worked = false;
        // Until it settles, or its parent is evicted.
        loop {
            let (working_state, failed) = {
                let state = rx.borrow_and_update();
                (state.working_state.clone(), state.retry.is_some())
            };
            // This watch loads the child as it starts, so its prompt can land
            // after the load's snapshot and before the daemon sends this
            // connection the child's messages. Read them again as it gets to
            // work and as it settles, so the prompt isn't lost.
            let started = !worked && working_state != "idle";
            worked |= working_state != "idle";
            let settled = worked && working_state == "idle";
            if started || settled {
                load_older(port, &child).await;
            }
            let now = chrono::Utc::now().timestamp_millis();
            let registry = registry();
            {
                let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
                let Some(entry) = watched.get_mut(&(port, parent.clone())) else {
                    break;
                };
                let Some(subagent) = entry.store.state.subagents.iter_mut().find(|s| s.session_id == child) else {
                    break;
                };
                if subagent.working_state.as_deref() != Some(working_state.as_str()) {
                    if working_state != "idle" && subagent.started_at_ms.is_none() {
                        subagent.started_at_ms = Some(now);
                    }
                    subagent.working_state = Some(working_state.clone());
                    subagent.changed_at_ms = now;
                    if settled && subagent.status == "running" {
                        subagent.status = if failed { "failed" } else { "completed" }.into();
                        subagent.duration_ms = subagent.started_at_ms.map(|at| (now - at).max(0) as u64);
                    }
                    entry.tx.send_replace(entry.store.state().clone());
                }
            }
            if settled || rx.changed().await.is_err() {
                break;
            }
        }
        // The child's store stays cached like any other ([`evict_if_needed`]).
        drop(rx);
        evict_if_needed(&mut registry().lock().unwrap_or_else(|e| e.into_inner()), port);
    })
}

#[cfg(test)]
mod tests;
