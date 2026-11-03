//! A Droid session's live state, kept the way the Factory desktop app's
//! per-session store keeps it (renderer `renderer-index.js:98600-98800`, fed
//! by the daemon notification switch at `:100150-100480`), for everything
//! Zeron's chat doc doesn't model: working state, the model retry status,
//! the compaction cutoff, tool calls while they stream and run, hooks,
//! background processes, the message queue and the session's settings.
//!
//! - SOURCE. Droid's daemon only. [`watch`] loads the session on Zeron's one
//!   daemon connection (`load_session`, as the desktop app does when it shows
//!   a session), then follows that connection's broadcast of every session
//!   notification, run or no run. Nothing here goes through the doc.
//! - SHAPE. [`Store`] is the state machine; it knows nothing of the wire.
//!   [`watch`] hands out a `watch::Receiver` per session, and a session nobody
//!   watches any more is forgotten.
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use serde_json::Value;
use tokio::sync::watch as tokio_watch;
use zeron_proto::droid_session::{
    BackgroundProcess, CutoffAnchor, DroidSessionSettings, DroidSessionState, HookExecution,
    LlmRetry, QueuedMessage, SessionLoop, ToolActivity, ToolStep,
};

use super::normalize::{OUTPUT_CAP, cap, string};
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

/// A message of the conversation, as far as placing the cutoff needs it.
#[derive(Debug, Clone)]
struct Mark {
    id: String,
    user: bool,
    /// It has text or thinking: the transcript names it on a part.
    text: bool,
}

impl Mark {
    fn of(message: &Value) -> Option<Self> {
        let id = message["id"].as_str().filter(|s| !s.is_empty())?;
        let role = string(message, "role");
        if role != "user" && role != "assistant" {
            return None;
        }
        let blocks = message["content"].as_array();
        let text = blocks.into_iter().flatten().any(|b| {
            matches!(string(b, "type"), "text" | "thinking")
                && !(string(b, "text").is_empty() && string(b, "thinking").is_empty())
        });
        Some(Self {
            id: id.to_owned(),
            user: role == "user",
            text,
        })
    }
}

/// One session's state machine.
#[derive(Debug, Clone)]
pub struct Store {
    state: DroidSessionState,
    /// The conversation's messages in order (ids and roles only).
    order: Vec<Mark>,
}

impl Store {
    pub fn new(session: &str) -> Self {
        Self {
            state: DroidSessionState::new(session),
            order: Vec::new(),
        }
    }

    fn note(&mut self, message: &Value) {
        if let Some(mark) = Mark::of(message)
            && !self.order.iter().any(|m| m.id == mark.id)
        {
            self.order.push(mark);
        }
    }

    /// Place the cutoff among the messages: the first assistant message with
    /// text at or after the boundary, and whether the boundary is a prompt.
    fn anchor(&mut self) {
        let Some(cutoff) = self.state.render_cutoff.clone() else {
            self.state.cutoff_anchor = None;
            return;
        };
        let Some(at) = self.order.iter().position(|m| m.id == cutoff) else {
            // A boundary no longer in the history fails open, as Droid's does.
            self.state.cutoff_anchor = None;
            return;
        };
        self.state.cutoff_anchor = Some(CutoffAnchor {
            assistant_message_id: self.order[at..]
                .iter()
                .find(|m| !m.user && m.text)
                .map(|m| m.id.clone()),
            from_prompt: self.order[at].user,
        });
    }

    pub fn state(&self) -> &DroidSessionState {
        &self.state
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
        state.queued_messages = result["queuedMessages"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(queued)
            .collect();
        state.settings = settings(&result["settings"], &DroidSessionSettings::default());
        self.order.clear();
        for message in result["session"]["messages"].as_array().into_iter().flatten() {
            self.note(message);
        }
        self.anchor();
    }

    /// Apply one of the session's notifications. True when what it shows
    /// changed.
    pub fn notification(&mut self, n: &Value) -> bool {
        let before = self.state.clone();
        let kind = string(n, "type");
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
            "settings_updated" => {
                state.settings = settings(&n["settings"], &state.settings);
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
                        commands: n["hookCommands"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|c| c["command"].as_str().or(c.as_str()).map(str::to_owned))
                            .collect(),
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
            // A queued prompt entered the conversation, or Droid dropped it.
            "queued_messages_discarded" => {
                if let Some(request) = n["requestId"].as_str() {
                    state.queued_messages.retain(|m| m.request_id != request);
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
        if kind == "create_message" {
            self.note(&n["message"]);
            if self.state.cutoff_anchor.as_ref().is_some_and(|a| a.assistant_message_id.is_none()) {
                self.anchor();
            }
        }
        if kind == "session_compacted" || kind == "assistant_message_retracted" {
            if kind == "assistant_message_retracted" {
                let gone = string(n, "messageId");
                self.order.retain(|m| m.id != gone);
            }
            self.anchor();
        }
        self.state != before
    }

    /// A message the person sent while the session worked: it waits in
    /// Droid's queue until it enters the conversation.
    pub fn queue(&mut self, request_id: &str, text: &str) {
        if !self.state.queued_messages.iter().any(|m| m.request_id == request_id) {
            self.state.queued_messages.push(QueuedMessage {
                request_id: request_id.to_owned(),
                text: text.to_owned(),
                image_paths: vec![],
            });
        }
    }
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
}

/// The sessions someone watches, by daemon port and session id.
type Registry = Mutex<HashMap<(u16, String), Watched>>;

static WATCHED: std::sync::OnceLock<Arc<Registry>> = std::sync::OnceLock::new();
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
            let store = Store::new(session);
            let (tx, _) = tokio_watch::channel(store.state().clone());
            Watched { store, tx }
        });
        if entry.store.state().loaded {
            return Ok(entry.tx.subscribe());
        }
        entry.tx.subscribe()
    };
    let loaded = connection.load_session(session).await?;
    {
        let registry = registry();
        let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = watched.get_mut(&key) {
            match loaded {
                Ok(result) => entry.store.loaded(&result),
                Err(failure) => {
                    return Err(HarnessError::Protocol(format!(
                        "Factory daemon: {}",
                        failure.message
                    )));
                }
            }
            entry.tx.send_replace(entry.store.state().clone());
        }
    }
    refresh_loops(port, session).await;
    Ok(rx)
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

/// A daemon call about one session on `port`, answered or refused.
pub async fn call(port: u16, method: &str, params: Value) -> Result<Value, HarnessError> {
    let connection = super::daemon_client::Connection::shared(port).await?;
    connection
        .call(method, params)
        .await?
        .map_err(|f| HarnessError::Protocol(format!("Factory daemon: {}", f.message)))
}

/// A message the person sent `session` while it worked, queued in Droid.
pub fn note_queued(port: u16, session: &str, request_id: &str, text: &str) {
    let registry = registry();
    let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(entry) = watched.get_mut(&(port, session.to_owned())) {
        entry.store.queue(request_id, text);
        entry.tx.send_replace(entry.store.state().clone());
    }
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
                Ok(frame) => apply(&registry, port, &frame),
                Err(tokio::sync::broadcast::error::RecvError::Lagged(missed)) => {
                    tracing::warn!(target: "zeron_harness::droid", missed, "session store fell behind the daemon");
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
        FED.lock().unwrap_or_else(|e| e.into_inner()).retain(|p| *p != port);
        // The connection is gone: what was watched loads again on the next
        // watch, from the daemon as it is then.
        registry
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(p, _), _| *p != port);
    });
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
    if entry.tx.receiver_count() == 0 {
        watched.remove(&key);
        return;
    }
    if entry.store.notification(&params["notification"]) {
        entry.tx.send_replace(entry.store.state().clone());
    }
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
    fn the_cutoff_names_the_first_visible_reply() {
        let mut store = Store::new("s");
        let message = |id: &str, role: &str, text: &str| json!({"id": id, "role": role, "content": [{"type": "text", "text": text}]});
        store.loaded(&json!({"settings": {}, "session": {"messages": [
            message("u1", "user", "first"),
            message("a1", "assistant", "one"),
            message("u2", "user", "second"),
            json!({"id": "a2", "role": "assistant", "content": [{"type": "tool_use", "id": "t", "name": "Read", "input": {}}]}),
            message("a3", "assistant", "two"),
        ]}}));
        store.notification(&json!({"type": "session_compacted", "summaryId": "s", "removedCount": 2, "visibleBoundaryMessageId": "u2"}));
        assert_eq!(store.state().cutoff_anchor, Some(CutoffAnchor { assistant_message_id: Some("a3".into()), from_prompt: true }));
        // A boundary with no reply after it yet takes the first one that comes.
        store.notification(&json!({"type": "create_message", "message": message("u3", "user", "third")}));
        store.notification(&json!({"type": "session_compacted", "summaryId": "s2", "removedCount": 5, "visibleBoundaryMessageId": "u3"}));
        assert_eq!(store.state().cutoff_anchor.as_ref().unwrap().assistant_message_id, None);
        store.notification(&json!({"type": "create_message", "message": message("a4", "assistant", "three")}));
        assert_eq!(store.state().cutoff_anchor.as_ref().unwrap().assistant_message_id.as_deref(), Some("a4"));
        // One the history no longer has fails open.
        store.notification(&json!({"type": "session_compacted", "summaryId": "s3", "removedCount": 1, "visibleBoundaryMessageId": "gone"}));
        assert_eq!(store.state().cutoff_anchor, None);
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
        store.queue("r2", "also this");
        store.notification(&json!({"type": "create_message", "requestId": "r1", "message": {"id": "u", "role": "user", "content": []}}));
        store.notification(&json!({"type": "queued_messages_discarded", "requestId": "r2", "text": "also this"}));
        assert!(store.state().queued_messages.is_empty());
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
