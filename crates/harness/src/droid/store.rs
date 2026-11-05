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
//!   [`watch`] hands out a `watch::Receiver` per session, and a session nobody
//!   watches any more is forgotten. The conversation changes far more often
//!   than anything is drawn, so [`watch_thread`] says only that it changed;
//!   [`thread_view`] reads it when the reader is ready.
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use serde_json::Value;
use tokio::sync::watch as tokio_watch;
use zeron_proto::droid_session::{
    BackgroundProcess, DroidSessionSettings, DroidSessionState, HookExecution, LlmRetry,
    QueuedMessage, ReturnedDraft, SessionLoop, Subagent, ToolActivity, ToolStep,
};

use super::{
    normalize::{OUTPUT_CAP, cap, string},
    permission,
    thread::{Piece, Thread, hook_commands},
};
use crate::HarnessError;

/// Steps of a subagent kept per tool call.
const STEPS_CAP: usize = 50;

/// The notifications that show the session making progress again, which
/// clear a model retry (Factory's `FHs` set).
const PROGRESS: [&str; 10] = [
    "assistant_text_delta",
    "thinking_text_delta",
    "create_message",
    "tool_call",
    "tool_result",
    "tool_progress_update",
    "tool_execution_phase_changed",
    "droid_working_state_changed",
    "agent_turn_completed",
    "error",
];

/// One session's state machine.
#[derive(Debug, Clone)]
pub struct Store {
    state: DroidSessionState,
    thread: Thread,
    /// Moves each time what the conversation draws may have changed.
    revision: u64,
    /// The session's tags (`settings.tags`), as the app's store keeps them
    /// (`setTags`): a workstream lead's settings change them in place.
    tags: Value,
    /// Questions Droid is waiting on that no run took, by request id: the
    /// app's pending AskUser requests (`pendingAskUserRequests`, and those it
    /// is sent as the session's listener).
    asked: Vec<(String, Vec<zeron_proto::UserInputQuestion>)>,
}

impl Store {
    pub fn new(session: &str) -> Self {
        Self {
            state: DroidSessionState::new(session),
            thread: Thread::default(),
            revision: 0,
            tags: Value::Array(Vec::new()),
            asked: Vec::new(),
        }
    }

    pub fn state(&self) -> &DroidSessionState {
        &self.state
    }

    /// Messages a stop paused. They live only here, so the session is kept
    /// while it holds one, as Factory's store isn't evicted while it holds a
    /// local queued message (`findEvictionTarget`, R:105466-105481).
    fn paused(&self) -> Vec<QueuedMessage> {
        self.state.queued_messages.iter().filter(|m| m.paused).cloned().collect()
    }

    /// What the conversation draws now.
    pub fn view(&self) -> ThreadView {
        ThreadView {
            pieces: self.thread.pieces(&self.state),
            working: self.state.working(),
            loaded: self.state.loaded,
            stopped_at: self.thread.stopped_at().map(str::to_owned),
            asked: self.asked.clone(),
            subagents: self.state.subagents.clone(),
        }
    }

    /// The daemon's `load_session` answer: the session as it is now.
    pub fn loaded(&mut self, result: &Value) {
        let state = &mut self.state;
        state.loaded = true;
        state.working_state = match result["workingState"].as_str() {
            Some(working) => working.to_owned(),
            None if result["isAgentLoopInProgress"] == true => "streaming_assistant_message".into(),
            None => "idle".into(),
        };
        state.background_work = count(&result["backgroundWork"]);
        state.background_processes = processes(&result["backgroundProcesses"]);
        // What a stop paused is the app's own, so a load doesn't touch it.
        let paused = self.paused();
        let state = &mut self.state;
        state.queued_messages = paused
            .into_iter()
            .chain(result["queuedMessages"].as_array().into_iter().flatten().filter_map(queued))
            .collect();
        state.settings = settings(&result["settings"], &DroidSessionSettings::default());
        // The subagents it started, as the app hydrates their summaries
        // (`hydrateSubagentInvocationSummaries`); what this store learned of
        // one live (its call, its state) stays.
        let previous = std::mem::take(&mut self.state.subagents);
        self.state.subagents = result["subagentInvocations"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|summary| {
                let id = optional(summary, "childSessionId")?;
                let known = previous.iter().find(|s| s.session_id == id).cloned().unwrap_or_default();
                Some(Subagent {
                    session_id: id,
                    status: string(summary, "status").to_owned(),
                    subagent_type: string(summary, "subagentType").to_owned(),
                    description: string(summary, "description").to_owned(),
                    duration_ms: summary["durationMs"].as_u64(),
                    ..known
                })
            })
            .collect();
        // The daemon's pending questions, beside the ones this store was
        // handed and still holds (one already sent to a listener may not be
        // in the load); `ask_user_resolved` clears them.
        for request in result["pendingAskUserRequests"].as_array().into_iter().flatten() {
            let Some(id) = request["requestId"].as_str().filter(|id| !id.is_empty()) else {
                continue;
            };
            if !self.asked.iter().any(|(held, _)| held == id) {
                self.asked.push((id.to_owned(), permission::ask_user_questions(request)));
            }
        }
        if result["settings"]["tags"].is_array() {
            self.tags = result["settings"]["tags"].clone();
        }
        let messages = result["session"]["messages"].as_array().map(Vec::as_slice).unwrap_or_default();
        self.thread.load(messages);
        self.revision += 1;
    }

    /// Messages older than the ones `load_session` gave, oldest first.
    pub fn older(&mut self, messages: &[Value]) {
        self.thread.prepend(messages);
        self.revision += 1;
    }

    /// Apply one of the session's notifications. True when what it shows
    /// changed.
    pub fn notification(&mut self, n: &Value) -> bool {
        let before = self.state.clone();
        let kind = string(n, "type");
        self.thread_notification(kind, n);
        if PROGRESS.contains(&kind) {
            self.state.retry = None;
        }
        let state = &mut self.state;
        match kind {
            "droid_working_state_changed" => {
                state.working_state = string(n, "newState").to_owned();
                state.background_work = count(&n["backgroundWork"]);
            }
            "llm_retry" => {
                state.retry = Some(LlmRetry {
                    attempt: count(&n["attempt"]),
                    reason: string(n, "reason").to_owned(),
                });
            }
            "session_compacted" => {
                state.render_cutoff = n["visibleBoundaryMessageId"].as_str().map(str::to_owned);
            }
            // Answered elsewhere, or withdrawn (`ask_user_resolved`).
            // A subagent started (or a finished one was resumed).
            "child_session_available" => {
                let child = string(n, "childSessionId");
                if !child.is_empty() {
                    let at = n["timestamp"].as_i64().unwrap_or_default();
                    let subagents = &mut state.subagents;
                    let subagent = match subagents.iter().position(|s| s.session_id == child) {
                        Some(at) => &mut subagents[at],
                        None => {
                            subagents.push(Subagent { session_id: child.to_owned(), ..Default::default() });
                            subagents.last_mut().expect("just pushed")
                        }
                    };
                    subagent.status = "running".into();
                    subagent.changed_at_ms = at;
                    if let Some(tool) = optional(n, "toolUseId") {
                        subagent.tool_use_id = Some(tool);
                    }
                    if let Some(kind) = optional(n, "subagentType") {
                        subagent.subagent_type = kind;
                    }
                    if let Some(description) = optional(n, "description") {
                        subagent.description = description;
                    }
                }
            }
            "ask_user_resolved" => {
                let resolved: Vec<&str> = n["requestIds"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
                let before = self.asked.len();
                self.asked.retain(|(id, _)| !resolved.contains(&id.as_str()));
                if self.asked.len() != before {
                    self.revision += 1;
                }
            }
            "settings_updated" => {
                state.settings = settings(&n["settings"], &state.settings);
                if n["settings"]["tags"].is_array() {
                    self.tags = n["settings"]["tags"].clone();
                }
            }
            "tool_call" => {
                let tool = &n["toolUse"];
                let id = string(tool, "id");
                if !id.is_empty() {
                    let activity = activity(state, id, string(tool, "name"));
                    activity.input = tool["input"].clone();
                    activity.call = super::normalize::card(&activity.name, &activity.input);
                    if activity.phase.is_empty() {
                        activity.phase = "streaming_input".into();
                    }
                }
            }
            "tool_progress_update" => {
                let id = string(n, "toolUseId");
                if !id.is_empty() {
                    let activity = activity(state, id, string(n, "toolName"));
                    activity.phase = "executing".into();
                    progress(activity, &n["update"]);
                }
            }
            "tool_execution_phase_changed" => {
                let id = string(n, "toolUseId");
                if !id.is_empty() {
                    activity(state, id, string(n, "toolName")).phase = string(n, "phase").to_owned();
                }
            }
            "create_message" => {
                // A saved message carries its tool calls: their cards are the
                // transcript's from here.
                for block in n["message"]["content"].as_array().into_iter().flatten() {
                    if string(block, "type") == "tool_use" {
                        let id = string(block, "id");
                        if let Some(activity) = state.tools.iter_mut().find(|t| t.tool_use_id == id) {
                            activity.unsaved = false;
                        }
                    }
                }
            }
            "tool_result" => {
                let id = string(n, "toolUseId");
                state.tools.retain(|t| t.tool_use_id != id);
            }
            "assistant_message_retracted" => {
                // A retried attempt's calls never ran.
                state.tools.retain(|t| !t.unsaved);
            }
            "agent_turn_completed" => {
                state.tools.clear();
            }
            "hook_execution_started" => {
                let id = string(n, "hookId").to_owned();
                if !id.is_empty() {
                    state.hooks.retain(|h| h.hook_id != id);
                    state.hooks.push(HookExecution {
                        hook_id: id,
                        event_name: string(n, "hookEventName").to_owned(),
                        matcher: optional(n, "hookMatcher"),
                        commands: hook_commands(&n["hookCommands"]),
                        tool_call_id: optional(n, "hookToolCallId"),
                        parent_id: optional(n, "hookParentId"),
                        status: "executing".into(),
                        prevented_action: false,
                        results: vec![],
                    });
                }
            }
            "hook_execution_completed" => {
                let id = string(n, "hookId");
                if let Some(hook) = state.hooks.iter_mut().find(|h| h.hook_id == id) {
                    hook.status = string(n, "hookStatus").to_owned();
                    hook.prevented_action = n["hookPreventedAction"] == true;
                    hook.results = n["hookResults"].as_array().cloned().unwrap_or_default();
                }
            }
            "background_processes_changed" => {
                state.background_processes = processes(n);
            }
            "queued_messages_discarded" => {
                pause_after_stop(state, n["requestId"].as_str());
                let text = string(n, "text");
                if !text.is_empty() {
                    let revision = state.returned_draft.as_ref().map_or(0, |d| d.revision) + 1;
                    state.returned_draft = Some(ReturnedDraft { revision, text: text.to_owned() });
                }
            }
            // The daemon let the session go: it loads again on next use.
            "session_inactivity" | "session_process_exited" | "session_closed"
            | "session_unsubscribed" => {
                state.working_state = "idle".into();
                state.background_processes.clear();
                state.tools.clear();
                state.retry = None;
            }
            _ => {}
        }
        if kind == "create_message"
            && let Some(request) = n["requestId"].as_str()
        {
            state.queued_messages.retain(|m| m.request_id != request);
        }
        let changed = self.state != before;
        if changed {
            self.revision += 1;
        }
        changed
    }

    /// The conversation's part of a notification, as the desktop app's
    /// switch has it (`handleNotification`).
    fn thread_notification(&mut self, kind: &str, n: &Value) {
        match kind {
            "create_message" => self.thread.upsert(&n["message"]),
            "assistant_text_delta" => self.thread.text_delta(string(n, "messageId"), string(n, "textDelta")),
            "thinking_text_delta" => self.thread.thinking_delta(
                string(n, "messageId"),
                n["blockIndex"].as_u64().unwrap_or(0),
                string(n, "textDelta"),
            ),
            "assistant_message_retracted" => self.thread.retract(string(n, "messageId")),
            "tool_call" => self.thread.tool_call(&n["toolUse"]),
            "tool_result" => self.thread.result(n),
            "session_compacted" => self.thread.set_cutoff(optional(n, "visibleBoundaryMessageId")),
            "agent_turn_completed" => self.thread.turn_completed(string(n, "reason")),
            _ => return,
        }
        self.revision += 1;
    }

    /// A message the person sent while the session worked: it waits in
    /// Droid's queue until it enters the conversation.
    pub fn queue(&mut self, message: QueuedMessage) {
        if !self.state.queued_messages.iter().any(|m| m.request_id == message.request_id) {
            self.state.queued_messages.push(message);
        }
    }
}

/// A stop drained Droid's queue (`pauseDaemonQueuedMessagesAfterEsc`,
/// renderer :100710). A steering message's text goes back to the composer, so
/// its row goes; one with images, whose images can't, stays paused. What was
/// waiting for the turn to end stays paused too.
fn pause_after_stop(state: &mut DroidSessionState, discarded: Option<&str>) {
    let messages = std::mem::take(&mut state.queued_messages);
    state.queued_messages = messages
        .into_iter()
        .filter_map(|mut message| {
            if message.paused {
                return Some(message);
            }
            let steering = message.placement != "end_of_loop" || discarded == Some(message.request_id.as_str());
            if steering && message.image_paths.is_empty() {
                return None;
            }
            message.paused = true;
            Some(message)
        })
        .collect();
}

fn activity<'a>(state: &'a mut DroidSessionState, id: &str, name: &str) -> &'a mut ToolActivity {
    let at = match state.tools.iter().position(|t| t.tool_use_id == id) {
        Some(at) => at,
        None => {
            state.tools.push(ToolActivity {
                tool_use_id: id.to_owned(),
                name: String::new(),
                phase: String::new(),
                input: Value::Null,
                call: None,
                unsaved: true,
                output: None,
                exit_code: None,
                steps: vec![],
            });
            state.tools.len() - 1
        }
    };
    let activity = &mut state.tools[at];
    if activity.name.is_empty() && !name.is_empty() {
        activity.name = name.to_owned();
    }
    activity
}

/// A `tool_progress_update`'s update: an Execute's whole output so far, or
/// a subagent's step.
fn progress(activity: &mut ToolActivity, update: &Value) {
    if let Some(output) = update["fullOutput"].as_str() {
        activity.output = Some(tail(output));
    }
    if let Some(code) = update["exitCode"].as_i64() {
        activity.exit_code = Some(code);
    }
    let text = ["text", "details", "status", "error"]
        .iter()
        .find_map(|key| update[*key].as_str().filter(|s| !s.trim().is_empty()));
    if update["fullOutput"].is_null()
        && let Some(text) = text
    {
        let step = ToolStep {
            kind: string(update, "type").to_owned(),
            tool_name: optional(update, "toolName"),
            text: cap(text.trim(), 2048),
        };
        if activity.steps.last() != Some(&step) {
            activity.steps.push(step);
            let excess = activity.steps.len().saturating_sub(STEPS_CAP);
            activity.steps.drain(..excess);
        }
    }
}

/// The end of a long output: what's newest matters while it runs.
fn tail(output: &str) -> String {
    if output.len() <= OUTPUT_CAP {
        return output.to_owned();
    }
    let mut start = output.len() - OUTPUT_CAP;
    while !output.is_char_boundary(start) {
        start += 1;
    }
    output[start..].to_owned()
}

fn processes(snapshot: &Value) -> Vec<BackgroundProcess> {
    snapshot["processes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| {
            Some(BackgroundProcess {
                id: p["id"].as_str()?.to_owned(),
                pid: p["pid"].as_u64().unwrap_or(0),
                command: string(p, "command").to_owned(),
                started_at_ms: p["startedAtMs"].as_i64().unwrap_or(0),
                tool_use_id: optional(p, "toolUseId"),
                output_file: optional(p, "outputFile"),
            })
        })
        .collect()
}

fn queued(message: &Value) -> Option<QueuedMessage> {
    Some(QueuedMessage {
        request_id: message["requestId"].as_str()?.to_owned(),
        text: string(message, "text").to_owned(),
        image_paths: message["imagePaths"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| p.as_str().map(str::to_owned))
            .collect(),
        placement: string(message, "queuePlacement").to_owned(),
        paused: false,
    })
}

/// Settings as a `settings_updated` (or `load_session`) carries them: a
/// field it leaves out keeps its value, as the desktop app's handler only
/// sets what's present.
fn settings(raw: &Value, previous: &DroidSessionSettings) -> DroidSessionSettings {
    let field = |key: &str, old: &Option<String>| match raw.get(key) {
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Null) => None,
        _ => old.clone(),
    };
    DroidSessionSettings {
        model_id: field("modelId", &previous.model_id),
        reasoning_effort: field("reasoningEffort", &previous.reasoning_effort),
        interaction_mode: field("interactionMode", &previous.interaction_mode),
        autonomy_level: field("autonomyLevel", &previous.autonomy_level),
        spec_mode_model_id: field("specModeModelId", &previous.spec_mode_model_id),
        spec_mode_reasoning_effort: field(
            "specModeReasoningEffort",
            &previous.spec_mode_reasoning_effort,
        ),
    }
}

fn optional(v: &Value, key: &str) -> Option<String> {
    v[key].as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}

/// The session's own loops in a `list_crons` answer, as the desktop app's
/// loop hook keeps them (`Btu`): `session_prompt` crons scoped to it that are
/// not cancelled or expired (`Dyl`), a held one shown as paused (`Rtu`).
fn session_loops(result: &Value, session: &str) -> Vec<SessionLoop> {
    result["crons"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|cron| cron["kind"] == "session_prompt" && cron["scope"]["sessionId"] == session)
        .filter_map(|cron| {
            let status = match cron["status"].as_str()? {
                "cancelled" | "expired" => return None,
                "held" => "paused",
                status => status,
            };
            Some(SessionLoop {
                id: cron["id"].as_str()?.to_owned(),
                status: status.to_owned(),
                expression: string(&cron["schedule"], "expression").to_owned(),
                next_run_at: optional(&cron["schedule"], "nextRunAt"),
                fire_count: count(&cron["stats"]["fireCount"]),
                last_error: optional(&cron["stats"], "lastError"),
                prompt: string(&cron["payload"], "prompt").to_owned(),
            })
        })
        .collect()
}

fn count(v: &Value) -> u32 {
    v.as_u64().unwrap_or(0).min(u32::MAX as u64) as u32
}

struct Watched {
    store: Store,
    tx: tokio_watch::Sender<DroidSessionState>,
    revisions: tokio_watch::Sender<u64>,
}

impl Watched {
    /// Tell the conversation's readers if it moved.
    fn publish_revision(&self) {
        self.revisions.send_if_modified(|sent| {
            let moved = *sent != self.store.revision;
            *sent = self.store.revision;
            moved
        });
    }
}

/// What a session's conversation draws now.
#[derive(Debug, Clone, PartialEq)]
pub struct ThreadView {
    pub pieces: Vec<Piece>,
    pub working: bool,
    pub loaded: bool,
    /// The last message of a turn that was stopped.
    pub stopped_at: Option<String>,
    /// Questions Droid is waiting on that no run took: (request id, questions).
    pub asked: Vec<(String, Vec<zeron_proto::UserInputQuestion>)>,
    /// The subagents it started, each with the call that started it if known.
    pub subagents: Vec<Subagent>,
}

/// A watch of a session's conversation; the session stays held while it lives.
pub struct ThreadWatch {
    pub revisions: tokio_watch::Receiver<u64>,
    _state: tokio_watch::Receiver<DroidSessionState>,
}

/// The sessions someone watches, by daemon port and session id.
type Registry = Mutex<HashMap<(u16, String), Watched>>;

static WATCHED: std::sync::OnceLock<Arc<Registry>> = std::sync::OnceLock::new();
/// What a stop paused in sessions whose connection dropped, until they're
/// watched again.
static KEPT_PAUSED: std::sync::LazyLock<Mutex<HashMap<(u16, String), Vec<QueuedMessage>>>> =
    std::sync::LazyLock::new(Default::default);
/// The ports whose connection a feeder already follows.
static FED: Mutex<Vec<u16>> = Mutex::new(Vec::new());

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
    let key = (port, session.to_owned());
    let rx = {
        let registry = registry();
        let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
        let entry = watched.entry(key.clone()).or_insert_with(|| {
            let mut store = Store::new(session);
            if let Some(paused) = KEPT_PAUSED.lock().unwrap_or_else(|e| e.into_inner()).remove(&key) {
                store.state.queued_messages = paused;
            }
            let (tx, _) = tokio_watch::channel(store.state().clone());
            let (revisions, _) = tokio_watch::channel(0);
            Watched { store, tx, revisions }
        });
        if entry.store.state().loaded {
            return Ok(entry.tx.subscribe());
        }
        entry.tx.subscribe()
    };
    let loaded = connection.load_session(session).await?;
    let older = {
        let registry = registry();
        let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
        let mut older = false;
        if let Some(entry) = watched.get_mut(&key) {
            match loaded {
                Ok(result) => {
                    older = result["hasOlderMessages"] == true;
                    entry.store.loaded(&result);
                }
                Err(failure) => {
                    return Err(HarnessError::Protocol(format!(
                        "Factory daemon: {}",
                        failure.message
                    )));
                }
            }
            entry.tx.send_replace(entry.store.state().clone());
            entry.publish_revision();
        }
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
        _state: state,
    })
}

/// A person's image in a watched session, by its part's id: (media type,
/// base64 data).
pub fn thread_image(port: u16, session: &str, part: &str) -> Option<(String, String)> {
    let registry = registry();
    let watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    watched.get(&(port, session.to_owned()))?.store.thread.image(part).cloned()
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
    call(
        port,
        "daemon.kill_background_process",
        serde_json::json!({"sessionId": session, "processId": process}),
    )
    .await
    .map(drop)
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
/// watched stores, once per port; a dropped connection's feeder ends, and
/// the next watch starts one on the new connection.
fn feed(port: u16, connection: &Arc<super::daemon_client::Connection>) {
    {
        let mut fed = FED.lock().unwrap_or_else(|e| e.into_inner());
        if fed.contains(&port) {
            return;
        }
        fed.push(port);
    }
    let mut events = connection.events();
    let registry = registry();
    tokio::spawn(async move {
        loop {
            match events.recv().await {
                Ok(frame) if frame["method"] == "daemon.cron.state_changed" => {
                    let sessions: Vec<String> = registry
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .keys()
                        .filter(|(p, _)| *p == port)
                        .map(|(_, session)| session.clone())
                        .collect();
                    for session in sessions {
                        tokio::spawn(async move { refresh_loops(port, &session).await });
                    }
                }
                Ok(frame) if frame["type"] == "request" && frame["method"] == "daemon.ask_user" => {
                    ask(&registry, port, &frame);
                }
                Ok(frame) => apply(&registry, port, &frame),
                Err(tokio::sync::broadcast::error::RecvError::Lagged(missed)) => {
                    tracing::warn!(target: "zeron_harness::droid", missed, "session store fell behind the daemon");
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
        FED.lock().unwrap_or_else(|e| e.into_inner()).retain(|p| *p != port);
        // The connection is gone: what was watched loads again on the next
        // watch, from the daemon as it is then. What a stop paused is the
        // app's own and outlives the connection, as Factory's store does.
        let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
        let mut kept = KEPT_PAUSED.lock().unwrap_or_else(|e| e.into_inner());
        watched.retain(|key, entry| {
            if key.0 != port {
                return true;
            }
            let paused = entry.store.paused();
            if !paused.is_empty() {
                kept.insert(key.clone(), paused);
            }
            false
        });
    });
}

/// A question no run took, for the session's watchers to show.
fn ask(registry: &Registry, port: u16, frame: &Value) {
    let params = &frame["params"];
    let (Some(id), Some(session)) = (frame["id"].as_str(), params["sessionId"].as_str()) else {
        return;
    };
    hold_question(registry, port, session, id, permission::ask_user_questions(params));
}

/// A question for `session` to show while it's watched (a workstream agent's,
/// which its lead's run hands over). One it doesn't hold now comes with the
/// session's load (`pendingAskUserRequests`).
pub(super) fn take_question(port: u16, session: &str, id: &str, questions: Vec<zeron_proto::UserInputQuestion>) {
    if hold_question(&registry(), port, session, id, questions.clone()) {
        return;
    }
    // Nothing shows the session yet: open its store, which keeps the
    // question until it's answered.
    let (session, id) = (session.to_owned(), id.to_owned());
    tokio::spawn(async move {
        if let Ok(state) = watch(port, &session).await {
            hold_question(&registry(), port, &session, &id, questions);
            drop(state);
        }
    });
}

fn hold_question(
    registry: &Registry,
    port: u16,
    session: &str,
    id: &str,
    questions: Vec<zeron_proto::UserInputQuestion>,
) -> bool {
    let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    let Some(entry) = watched.get_mut(&(port, session.to_owned())) else {
        return false;
    };
    let asked = &mut entry.store.asked;
    asked.retain(|(held, _)| held != id);
    asked.push((id.to_owned(), questions));
    entry.store.revision += 1;
    entry.publish_revision();
    true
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
        let holds = |entry: &Watched| entry.store.asked.iter().find(|(id, _)| id == request).map(|(_, q)| q.clone());
        watched
            .get(&(port, session.to_owned()))
            .and_then(|entry| holds(entry).map(|q| (session.to_owned(), q)))
            .or_else(|| {
                watched
                    .iter()
                    .filter(|((p, _), _)| *p == port)
                    .find_map(|((_, s), entry)| holds(entry).map(|q| (s.clone(), q)))
            })
    };
    let Some((session, questions)) = held else {
        return Ok(false);
    };
    let session = session.as_str();
    let connection = super::daemon_client::Connection::shared(port).await?;
    connection.answer(request, session, permission::ask_user_result(&questions, answers))?;
    let registry = registry();
    let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(entry) = watched.get_mut(&(port, session.to_owned())) {
        entry.store.asked.retain(|(id, _)| id != request);
        entry.store.revision += 1;
        entry.publish_revision();
    }
    Ok(true)
}

fn apply(registry: &Registry, port: u16, frame: &Value) {
    if frame["method"] != "daemon.session_notification" {
        return;
    }
    let params = &frame["params"];
    let Some(session) = params["sessionId"].as_str() else {
        return;
    };
    let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    let key = (port, session.to_owned());
    let Some(entry) = watched.get_mut(&key) else {
        return;
    };
    // Nobody watches it any more: forgotten, unless it holds what a stop
    // paused, which lives nowhere else (Factory's `findEvictionTarget` skips
    // such a session, R:105466-105481).
    // A session waiting on the person isn't idle, so it isn't evicted either.
    if entry.tx.receiver_count() == 0 && entry.store.paused().is_empty() && entry.store.asked.is_empty() {
        watched.remove(&key);
        return;
    }
    let notification = &params["notification"];
    if entry.store.notification(notification) {
        entry.tx.send_replace(entry.store.state().clone());
    }
    entry.publish_revision();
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
                    return;
                };
                let Some(subagent) = entry.store.state.subagents.iter_mut().find(|s| s.session_id == child) else {
                    return;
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
                return;
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn store() -> Store {
        let mut store = Store::new("s");
        store.loaded(&json!({"settings": {"modelId": "m", "autonomyLevel": "low"}}));
        store
    }

    #[test]
    fn an_unwatched_session_is_kept_while_it_holds_a_paused_message() {
        let registry: Registry = Default::default();
        let watched = |paused: bool| {
            let mut store = store();
            store.state.queued_messages.push(QueuedMessage {
                request_id: "q".into(),
                text: "later".into(),
                image_paths: Vec::new(),
                placement: "end_of_loop".into(),
                paused,
            });
            let (tx, _) = tokio_watch::channel(store.state().clone());
            let (revisions, _) = tokio_watch::channel(0);
            Watched { store, tx, revisions }
        };
        registry.lock().unwrap().insert((1, "held".into()), watched(true));
        registry.lock().unwrap().insert((1, "queued".into()), watched(false));
        let note = |session: &str| {
            json!({"method": "daemon.session_notification", "params": {"sessionId": session, "notification": {"type": "session_token_usage_changed"}}})
        };
        apply(&registry, 1, &note("held"));
        apply(&registry, 1, &note("queued"));
        let left: Vec<String> = registry.lock().unwrap().keys().map(|(_, s)| s.clone()).collect();
        assert_eq!(left, ["held"], "Droid holds the other's queue; only a paused message keeps a session");
    }

    #[test]
    fn a_retry_shows_until_the_session_moves_again() {
        let mut store = store();
        assert!(store.notification(&json!({"type": "llm_retry", "attempt": 2, "reason": "overloaded"})));
        assert_eq!(store.state().retry, Some(LlmRetry { attempt: 2, reason: "overloaded".into() }));
        // Usage and titles are not progress (they're outside Factory's FHs).
        store.notification(&json!({"type": "session_token_usage_changed"}));
        assert!(store.state().retry.is_some());
        store.notification(&json!({"type": "assistant_text_delta", "messageId": "a", "textDelta": "x"}));
        assert_eq!(store.state().retry, None);
    }

    #[test]
    fn a_compaction_sets_the_cutoff_and_settings_keep_what_is_left_out() {
        let mut store = store();
        store.notification(&json!({"type": "session_compacted", "summaryId": "sum", "removedCount": 4, "visibleBoundaryMessageId": "m9"}));
        assert_eq!(store.state().render_cutoff.as_deref(), Some("m9"));
        store.notification(&json!({"type": "settings_updated", "settings": {"specModeModelId": "spec-m"}}));
        let settings = &store.state().settings;
        assert_eq!(settings.model_id.as_deref(), Some("m"));
        assert_eq!(settings.autonomy_level.as_deref(), Some("low"));
        assert_eq!(settings.spec_mode_model_id.as_deref(), Some("spec-m"));
        store.notification(&json!({"type": "settings_updated", "settings": {"specModeModelId": null}}));
        assert_eq!(store.state().settings.spec_mode_model_id, None);
    }

    #[test]
    fn the_conversation_follows_the_notifications_and_a_compaction_cuts_it() {
        let mut store = Store::new("s");
        let message = |id: &str, role: &str, text: &str| json!({"id": id, "role": role, "content": [{"type": "text", "text": text}]});
        store.loaded(&json!({"settings": {}, "session": {"messages": [
            message("u1", "user", "first"),
            message("a1", "assistant", "one"),
        ]}}));
        store.notification(&json!({"type": "create_message", "requestId": "r", "message": message("u2", "user", "second")}));
        let before = store.revision;
        store.notification(&json!({"type": "assistant_text_delta", "messageId": "a2", "textDelta": "tw"}));
        assert!(store.revision > before, "a delta moves the conversation without changing the state");
        store.notification(&json!({"type": "create_message", "message": message("a2", "assistant", "two")}));
        let ids = |store: &Store| store.view().pieces.into_iter().map(|p| p.id).collect::<Vec<_>>();
        assert_eq!(ids(&store), ["u1", "a1", "u2", "a2"]);
        store.notification(&json!({"type": "session_compacted", "summaryId": "s", "removedCount": 2, "visibleBoundaryMessageId": "u2"}));
        assert_eq!(ids(&store), ["u2", "a2"]);
        store.notification(&json!({"type": "assistant_message_retracted", "messageId": "a2"}));
        assert_eq!(ids(&store), ["u2"]);
    }

    #[test]
    fn a_tool_streams_runs_and_leaves_with_its_result() {
        let mut store = store();
        store.notification(&json!({"type": "tool_call", "toolUse": {"id": "t1", "name": "Execute", "input": {"command": "cargo t"}}}));
        let tool = store.state().tool("t1").unwrap();
        assert_eq!((tool.phase.as_str(), tool.unsaved), ("streaming_input", true));
        store.notification(&json!({"type": "create_message", "message": {"id": "a1", "role": "assistant", "content": [{"type": "tool_use", "id": "t1", "name": "Execute", "input": {}}]}}));
        assert!(!store.state().tool("t1").unwrap().unsaved);
        store.notification(&json!({"type": "tool_progress_update", "toolUseId": "t1", "toolName": "Execute", "update": {"type": "status", "fullOutput": "Compiling\n"}}));
        store.notification(&json!({"type": "tool_progress_update", "toolUseId": "t1", "toolName": "Execute", "update": {"type": "status", "fullOutput": "Compiling\nRunning 3 tests\n"}}));
        let tool = store.state().tool("t1").unwrap();
        assert_eq!(tool.phase, "executing");
        assert_eq!(tool.output.as_deref(), Some("Compiling\nRunning 3 tests\n"));
        assert!(tool.steps.is_empty());
        store.notification(&json!({"type": "tool_result", "toolUseId": "t1", "messageId": "u1", "content": "ok"}));
        assert!(store.state().tools.is_empty());
    }

    #[test]
    fn a_subagent_reports_steps() {
        let mut store = store();
        let step = |text: &str| json!({"type": "tool_progress_update", "toolUseId": "task", "toolName": "Task", "update": {"type": "tool_call", "toolName": "Read", "text": text}});
        store.notification(&step("Read src/lib.rs"));
        store.notification(&step("Read src/lib.rs"));
        store.notification(&step("Read src/main.rs"));
        let steps = &store.state().tool("task").unwrap().steps;
        assert_eq!(steps.len(), 2, "a repeated update is one step");
        assert_eq!(steps[1].tool_name.as_deref(), Some("Read"));
    }

    #[test]
    fn hooks_start_and_complete() {
        let mut store = store();
        store.notification(&json!({"type": "hook_execution_started", "hookId": "h1", "hookEventName": "PreToolUse", "hookMatcher": "Execute", "hookCommands": [{"type": "command", "command": "./check.sh"}], "hookToolCallId": "t1"}));
        let hook = &store.state().hooks[0];
        assert_eq!((hook.status.as_str(), hook.commands.as_slice()), ("executing", &["./check.sh".to_owned()][..]));
        store.notification(&json!({"type": "hook_execution_completed", "hookId": "h1", "hookStatus": "completed", "hookPreventedAction": true, "hookResults": [{"stdout": "blocked"}]}));
        let hook = &store.state().hooks[0];
        assert_eq!(hook.status, "completed");
        assert!(hook.prevented_action);
        assert_eq!(hook.results.len(), 1);
    }

    #[test]
    fn background_processes_and_the_queue_follow_the_daemon() {
        let mut store = Store::new("s");
        store.loaded(&json!({
            "settings": {},
            "workingState": "executing_tool",
            "backgroundProcesses": {"capturedAtMs": 1, "processes": [{"id": "p1", "pid": 42, "command": "npm run dev", "startedAtMs": 5}]},
            "queuedMessages": [{"requestId": "r1", "text": "and then?"}],
        }));
        assert!(store.state().working());
        assert_eq!(store.state().background_processes[0].pid, 42);
        assert_eq!(store.state().queued_messages[0].text, "and then?");
        store.notification(&json!({"type": "background_processes_changed", "capturedAtMs": 2, "processes": []}));
        assert!(store.state().background_processes.is_empty());
        store.queue(QueuedMessage {
            request_id: "r2".into(),
            text: "also this".into(),
            image_paths: vec![],
            placement: "end_of_turn".into(),
            paused: false,
        });
        assert_eq!(store.state().queued_messages[1].placement, "end_of_turn");
        store.notification(&json!({"type": "create_message", "requestId": "r1", "message": {"id": "u", "role": "user", "content": []}}));
        store.notification(&json!({"type": "queued_messages_discarded", "requestId": "r2", "text": "also this"}));
        assert!(store.state().queued_messages.is_empty());
    }

    fn waiting(id: &str, placement: &str, images: usize) -> QueuedMessage {
        QueuedMessage {
            request_id: id.into(),
            text: id.into(),
            image_paths: vec!["a.png".into(); images],
            placement: placement.into(),
            paused: false,
        }
    }

    #[test]
    fn a_stop_returns_steering_text_and_pauses_the_rest() {
        let mut store = store();
        store.queue(waiting("steer", "end_of_turn", 0));
        store.queue(waiting("steer-image", "end_of_turn", 1));
        store.queue(waiting("wait", "end_of_loop", 0));
        store.notification(&json!({"type": "queued_messages_discarded", "text": "steer\nsteer-image"}));
        let left: Vec<(&str, bool)> = store
            .state()
            .queued_messages
            .iter()
            .map(|m| (m.request_id.as_str(), m.paused))
            .collect();
        assert_eq!(left, [("steer-image", true), ("wait", true)]);
        let draft = store.state().returned_draft.clone().unwrap();
        assert_eq!((draft.revision, draft.text.as_str()), (1, "steer\nsteer-image"));
        // A later load keeps what's paused: it's the app's, not Droid's.
        store.loaded(&json!({"settings": {}, "queuedMessages": [{"requestId": "new", "text": "n"}]}));
        let left: Vec<&str> = store.state().queued_messages.iter().map(|m| m.request_id.as_str()).collect();
        assert_eq!(left, ["steer-image", "wait", "new"]);
    }

    #[test]
    fn an_unloaded_session_settles() {
        let mut store = store();
        store.notification(&json!({"type": "droid_working_state_changed", "newState": "thinking"}));
        store.notification(&json!({"type": "llm_retry", "attempt": 1, "reason": "timeout"}));
        store.notification(&json!({"type": "session_inactivity"}));
        assert!(!store.state().working());
        assert_eq!(store.state().retry, None);
    }
}
