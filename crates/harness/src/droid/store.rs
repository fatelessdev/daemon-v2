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
use zeron_proto::droid_session::{
    AppCommand, BackgroundProcess, DroidSessionSettings, DroidSessionState, HookExecution, LlmRetry,
    QueuedMessage, ReturnedDraft, SessionLoop, Subagent, ToolActivity, ToolStep,
};

use super::{
    normalize::{OUTPUT_CAP, cap, string},
    permission,
    thread::{Piece, Thread, hook_commands},
};
use super::stale_prompts::{Open, Prompt, Surface, concurrent_surfaces, surfaces_of};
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
    /// What Droid waits on the person for that no run took, oldest first:
    /// the app's pending questions, permission requests and pickers
    /// (`pendingAskUserRequests`, `pendingPermissions`,
    /// `pendingPickOptionsRequests`, and those it's sent as the session's
    /// listener).
    asked: Vec<Held>,
    /// What changed while `load_session` was on its way, until it answers.
    loading: Option<LoadWindow>,
    /// What decides which of `asked` the session moved on from.
    surface: Surface,
    /// Frames were missed: it shows what it has until it loads again.
    stale: bool,
}

/// Live frames that came while the session loaded. Droid's snapshot is taken
/// before its answer goes (`handleLoadSession` awaits after the worker's
/// `loadSession`), so what came meanwhile is newer than the answer
/// (`DroidLoadRace.tla`). As Factory skips an ask-user request settled
/// during the load (R:103214) and keeps a working state that moved
/// (`getWorkingStateRevision`, R:102975), for every kind of request.
#[derive(Debug, Clone, Default)]
struct LoadWindow {
    settled: std::collections::HashSet<String>,
    work_moved: bool,
    processes_moved: bool,
    went_inactive: bool,
    attention_moved: bool,
}

/// A request Droid waits on, held until it's answered or settled.
#[derive(Debug, Clone)]
struct Held {
    id: String,
    questions: Vec<zeron_proto::UserInputQuestion>,
    kind: HeldKind,
    prompt: Prompt,
    /// A load named it (`isRestored`, R:103171).
    restored: bool,
    /// A permission's surfaces ([`surfaces_of`]).
    surfaces: Vec<String>,
    /// Answered here, and waiting for Droid to settle it: its card has closed,
    /// but it counts until then (`respondToPermission`, R:104219; deviation 105).
    answered: bool,
}

/// How a held request's answer is written back.
#[derive(Debug, Clone)]
enum HeldKind {
    Ask,
    Permission(permission::Choices, zeron_proto::UserInputQuestion),
    Pick(Vec<(String, String)>),
}

impl Held {
    /// Droid's request as one the person answers; none for one there is
    /// nothing to ask (a mission proposal is its orchestrator run's own).
    fn of(session: &str, id: &str, method: &str, params: &Value) -> Option<Self> {
        let (questions, kind) = match method {
            "daemon.ask_user" => (permission::ask_user_questions(params), HeldKind::Ask),
            "daemon.request_permission" if !permission::is_mission_proposal(params) => {
                match permission::decide(params, false) {
                    permission::Decision::Ask { question, choices } => {
                        (vec![question.clone()], HeldKind::Permission(choices, question))
                    }
                    permission::Decision::Answer(_) => return None,
                }
            }
            "daemon.pick_options" => {
                let (question, rows) = permission::pick_question(params);
                if rows.is_empty() {
                    return None;
                }
                (vec![question], HeldKind::Pick(rows))
            }
            _ => return None,
        };
        let prompt = Prompt::of(method, params, session)?;
        Some(Self {
            id: id.to_owned(),
            questions,
            kind,
            prompt,
            restored: false,
            surfaces: surfaces_of(Some(prompt), session, params),
            answered: false,
        })
    }

    fn answer(&self, answers: &[zeron_proto::UserInputAnswer]) -> Value {
        match &self.kind {
            HeldKind::Ask => permission::ask_user_result(&self.questions, answers),
            HeldKind::Permission(choices, question) => choices.answer(question, answers),
            HeldKind::Pick(rows) => permission::pick_result(rows, answers),
        }
    }
}

/// The methods Droid asks the person through.
const ASKING: [&str; 3] = ["daemon.ask_user", "daemon.request_permission", "daemon.pick_options"];

impl Store {
    pub fn new(session: &str) -> Self {
        Self {
            state: DroidSessionState::new(session),
            thread: Thread::default(),
            revision: 0,
            tags: Value::Array(Vec::new()),
            asked: Vec::new(),
            loading: Some(LoadWindow::default()),
            surface: Surface::default(),
            stale: false,
        }
    }

    /// The session's working state moved: drop the requests that settles
    /// ([`super::stale_prompts`]), and keep a load on its way from showing
    /// them again. `relayed_here`: other sessions' permissions surfacing here.
    fn working_state_moved(&mut self, new_state: &str, relayed_here: usize) {
        let open: Vec<Open> = self
            .asked
            .iter()
            .map(|held| Open { id: &held.id, prompt: held.prompt, restored: held.restored })
            .collect();
        let settled: Vec<String> = self.surface.settled(new_state, &open, relayed_here).into_iter().map(str::to_owned).collect();
        if settled.is_empty() {
            return;
        }
        self.asked.retain(|held| !settled.contains(&held.id));
        if let Some(window) = &mut self.loading {
            window.settled.extend(settled);
        }
        self.revision += 1;
    }

    pub fn state(&self) -> &DroidSessionState {
        &self.state
    }

    /// Loaded, and nothing missed since.
    fn current(&self) -> bool {
        self.state.loaded && !self.stale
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
            asked: self
                .asked
                .iter()
                .filter(|held| !held.answered)
                .map(|held| (held.id.clone(), held.questions.clone()))
                .collect(),
            subagents: self.state.subagents.clone(),
        }
    }

    /// The daemon's `load_session` answer: the session as it is now.
    pub fn loaded(&mut self, result: &Value) {
        let window = self.loading.take().unwrap_or_default();
        // A store that missed frames can't tell which of its messages are
        // still Droid's: the load replaces them all, and the older ones are
        // read again after it.
        if std::mem::take(&mut self.stale) {
            self.thread.forget();
        }
        let state = &mut self.state;
        state.loaded = true;
        if !window.work_moved {
            state.working_state = match result["workingState"].as_str() {
                Some(working) => working.to_owned(),
                None if result["isAgentLoopInProgress"] == true => "streaming_assistant_message".into(),
                None => "idle".into(),
            };
            state.background_work = count(&result["backgroundWork"]);
        }
        if !window.processes_moved {
            state.background_processes = processes(&result["backgroundProcesses"]);
        }
        if !window.attention_moved {
            state.attention_requests = zeron_proto::droid_session::AttentionRequest::list(&result["pendingAttentionRequests"]);
        }
        // What a stop paused is the app's own, so a load doesn't touch it.
        let paused = self.paused();
        let state = &mut self.state;
        state.queued_messages = paused
            .into_iter()
            .chain(result["queuedMessages"].as_array().into_iter().flatten().filter_map(queued))
            .collect();
        state.settings = settings(&result["settings"], &DroidSessionSettings::default());
        if result["settings"]["artifacts"].is_array() {
            state.artifacts = zeron_proto::droid_session::SessionArtifact::list(&result["settings"]["artifacts"]);
        }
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
        // What the daemon still waits on, beside what this store was handed
        // and still holds (one already sent to a listener may not be in the
        // load), as the desktop app restores it on load (R:103101).
        // `ask_user_resolved` and `permission_resolved` clear them.
        let pending = [
            ("pendingAskUserRequests", "daemon.ask_user"),
            ("pendingPermissions", "daemon.request_permission"),
            ("pendingPickOptionsRequests", "daemon.pick_options"),
        ];
        // A load makes the session active again (R:103313), unless it was let
        // go after the snapshot.
        if !window.went_inactive {
            self.surface.loaded();
        }
        let session = self.state.session_id.clone();
        for (key, method) in pending {
            for request in result[key].as_array().into_iter().flatten() {
                let Some(id) = request["requestId"].as_str().filter(|id| !id.is_empty()) else {
                    continue;
                };
                if let Some(held) = self.asked.iter_mut().find(|held| held.id == id) {
                    held.restored = true;
                } else if !window.settled.contains(id)
                    && let Some(mut held) = Held::of(&session, id, method, request)
                {
                    held.restored = true;
                    self.asked.push(held);
                }
            }
        }
        if result["settings"]["tags"].is_array() {
            self.tags = result["settings"]["tags"].clone();
        }
        self.thread.set_message_user(super::mission_v2::message_user(&self.tags));
        // Until the rest is read (`load_older`), a reply's root may be
        // missing (the desktop app's `historyUnknown`).
        self.thread.set_unloaded(result["hasOlderMessages"] == true);
        let messages = result["session"]["messages"].as_array().map(Vec::as_slice).unwrap_or_default();
        self.thread.load(messages);
        self.state.chat_threads = self.thread.chat_threads();
        self.revision += 1;
    }

    /// Messages older than the ones `load_session` gave, oldest first.
    pub fn older(&mut self, messages: &[Value]) {
        self.thread.prepend(messages);
        self.thread.set_unloaded(false);
        self.state.chat_threads = self.thread.chat_threads();
        self.revision += 1;
    }

    /// Apply one of the session's notifications. True when what it shows
    /// changed.
    pub fn notification(&mut self, n: &Value) -> bool {
        let kind = string(n, "type");
        // Streamed text only ends a retry notice: the hot path doesn't copy
        // and compare the whole state for it.
        if matches!(kind, "assistant_text_delta" | "thinking_text_delta") {
            self.thread_notification(kind, n);
            return self.state.retry.take().is_some();
        }
        let before = self.state.clone();
        if let Some(window) = &mut self.loading {
            match kind {
                "droid_working_state_changed" => window.work_moved = true,
                "background_processes_changed" => window.processes_moved = true,
                "attention_requests_changed" => window.attention_moved = true,
                "session_inactivity" | "session_process_exited" => window.went_inactive = true,
                "ask_user_resolved" | "permission_resolved" => window.settled.extend(
                    n["requestIds"].as_array().into_iter().flatten().chain([&n["requestId"]]).filter_map(Value::as_str).map(str::to_owned),
                ),
                _ => {}
            }
        }
        if matches!(kind, "session_inactivity" | "session_process_exited") {
            self.surface.went_inactive();
        }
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
            // The whole list, after every change (`emitAttentionRequestsChanged`).
            "attention_requests_changed" => {
                state.attention_requests = zeron_proto::droid_session::AttentionRequest::list(&n["requests"]);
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
            "ask_user_resolved" | "permission_resolved" => {
                let resolved: Vec<&str> = n["requestIds"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .chain(n["requestId"].as_str())
                    .collect();
                let before = self.asked.len();
                self.asked.retain(|held| !resolved.contains(&held.id.as_str()));
                if self.asked.len() != before {
                    self.revision += 1;
                }
            }
            "settings_updated" => {
                state.settings = settings(&n["settings"], &state.settings);
                // The whole list, whenever it grows (`cli.ts:243`).
                if n["settings"]["artifacts"].is_array() {
                    state.artifacts = zeron_proto::droid_session::SessionArtifact::list(&n["settings"]["artifacts"]);
                }
                if n["settings"]["tags"].is_array() {
                    self.tags = n["settings"]["tags"].clone();
                    self.thread.set_message_user(super::mission_v2::message_user(&self.tags));
                    state.chat_threads = self.thread.chat_threads();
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
            // The daemon let the session go: it loads again on next use, as
            // the app's store goes `NotLoaded` on each of these
            // (`SessionStateManager.ts:1760-1809`). A load on its way stands.
            "session_inactivity" | "session_process_exited" | "session_closed"
            | "session_unsubscribed" => {
                state.working_state = "idle".into();
                state.background_processes.clear();
                state.tools.clear();
                state.retry = None;
                if self.loading.is_none() && state.loaded {
                    self.stale = true;
                }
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
            "tool_result" => self.thread.tool_result(n),
            "session_compacted" => self.thread.set_cutoff(optional(n, "visibleBoundaryMessageId")),
            "agent_turn_completed" => self.thread.turn_completed(string(n, "reason")),
            _ => return,
        }
        // Streamed text moves no thread (a MessageUser chat shows none).
        if !matches!(kind, "assistant_text_delta" | "thinking_text_delta") {
            self.state.chat_threads = self.thread.chat_threads();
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

/// A background processes snapshot's processes (`background_processes_changed`,
/// or a load's `backgroundProcesses`). The session's driver reads it too
/// ([`super::session`]), for Zeron's task list.
pub(super) fn processes(snapshot: &Value) -> Vec<BackgroundProcess> {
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

/// One of Droid's queued messages as the person's, for the panel. One with a
/// sender (an agent's report, a lead's reply) isn't the person's to edit or
/// delete, and the desktop app leaves it out (R:97921).
fn queued(message: &Value) -> Option<QueuedMessage> {
    if !message["sender"].is_null() {
        return None;
    }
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
            if let Some(command) = HELD_COMMANDS.lock().unwrap_or_else(|e| e.into_inner()).remove(&key) {
                store.state.app_command = Some(command);
            }
            let (tx, _) = tokio_watch::channel(store.state().clone());
            let (revisions, _) = tokio_watch::channel(0);
            Watched { store, tx, revisions, load: Default::default(), touched: 0 }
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
            // Someone else loaded it while this waited.
            Some(entry) if entry.store.current() => return Ok(rx),
            // A cached session the daemon let go loads again: what comes
            // meanwhile is newer than the answer.
            Some(entry) => {
                entry.store.loading.get_or_insert_with(LoadWindow::default);
            }
            None => {}
        }
    }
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
                    entry.touched = touch();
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
/// watched stores, once per port; a dropped connection's feeder ends, and
/// the next watch starts one on the new connection.
pub(super) fn feed(port: u16, connection: &Arc<super::daemon_client::Connection>) {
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
                Ok(frame) if frame["type"] == "request" && ASKING.iter().any(|m| frame["method"] == *m) => {
                    take_request(port, &frame);
                }
                Ok(frame) => apply(&registry, port, &frame),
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
                            .filter(|((p, _), entry)| *p == port && entry.store.current())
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

/// A request no run took: the session's store holds it for whoever shows
/// the session (an agent's chat, "View Agent"), opening the store if nobody
/// does yet, so it waits there until answered. The daemon doesn't send it
/// again on this connection; a later load names it too.
fn take_request(port: u16, frame: &Value) {
    let params = &frame["params"];
    let (Some(id), Some(session), Some(method)) =
        (frame["id"].as_str(), params["sessionId"].as_str(), frame["method"].as_str())
    else {
        return;
    };
    let Some(held) = Held::of(session, id, method, params) else {
        return;
    };
    if hold(&registry(), port, session, held.clone()) {
        return;
    }
    let session = session.to_owned();
    tokio::spawn(async move {
        if let Ok(state) = watch(port, &session).await {
            hold(&registry(), port, &session, held);
            drop(state);
        }
    });
}

fn hold(registry: &Registry, port: u16, session: &str, held: Held) -> bool {
    let mut watched = registry.lock().unwrap_or_else(|e| e.into_inner());
    let Some(entry) = watched.get_mut(&(port, session.to_owned())) else {
        return false;
    };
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
    // A cached session nobody watches follows its frames too, so it's
    // current when shown again ([`evict_if_needed`] decides when it goes).
    if !watched.contains_key(&key) {
        return;
    }
    let notification = &params["notification"];
    if notification["type"] == "droid_working_state_changed" {
        // Counted as `getPendingPermissionCountForSession` counts (R:101652):
        // a permission another session holds that surfaces on this one.
        let relayed_here = watched
            .iter()
            .filter(|((p, s), _)| *p == port && s != session)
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
        let watched = |paused: bool, touched: u64| {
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
            Watched { store, tx, revisions, load: Default::default(), touched }
        };
        let mut watched_now = registry.lock().unwrap();
        watched_now.insert((1, "held".into()), watched(true, 0));
        watched_now.insert((1, "queued".into()), watched(false, 1));
        for n in 2..=20 {
            watched_now.insert((1, format!("other{n}")), watched(false, n));
        }
        evict_if_needed(&mut watched_now, 1);
        assert!(watched_now.contains_key(&(1, "held".into())), "a paused message was evicted");
        assert!(!watched_now.contains_key(&(1, "queued".into())), "Droid holds this one's queue; it may go");
        assert_eq!(watched_now.len(), CACHED);
    }

    /// `findEvictionTarget` (R:105465-105481) skips the shown session, one
    /// loading and one not idle; with nothing that may go, the cache stays
    /// over the count. Another port's sessions don't count.
    #[test]
    fn a_watched_working_or_loading_session_is_never_evicted() {
        let entry = |touched: u64| {
            let store = store();
            let (tx, _) = tokio_watch::channel(store.state().clone());
            let (revisions, _) = tokio_watch::channel(0);
            Watched { store, tx, revisions, load: Default::default(), touched }
        };
        let mut watched: HashMap<(u16, String), Watched> = HashMap::new();
        let shown = entry(0);
        let _reader = shown.tx.subscribe();
        watched.insert((1, "shown".into()), shown);
        let mut working = entry(1);
        working.store.state.working_state = "streaming_assistant_message".into();
        watched.insert((1, "working".into()), working);
        let loading = entry(2);
        let _load = loading.load.clone().try_lock_owned().unwrap();
        watched.insert((1, "loading".into()), loading);
        for n in 3..CACHED as u64 {
            let mut busy = entry(n);
            busy.store.state.working_state = "executing_tool".into();
            watched.insert((1, format!("busy{n}")), busy);
        }
        for n in 0..5 {
            watched.insert((2, format!("elsewhere{n}")), entry(n));
        }
        watched.insert((1, "idle".into()), entry(100));
        watched.insert((1, "idle2".into()), entry(101));
        assert_eq!(watched.keys().filter(|(p, _)| *p == 1).count(), CACHED + 2);
        evict_if_needed(&mut watched, 1);
        assert!(!watched.contains_key(&(1, "idle".into())) && !watched.contains_key(&(1, "idle2".into())), "the idle ones went");
        assert!(["shown", "working", "loading"].iter().all(|s| watched.contains_key(&(1, (*s).to_owned()))));
        assert_eq!(watched.keys().filter(|(p, _)| *p == 1).count(), CACHED, "only down to the count");
        // Over the count, nothing may go: it stays over.
        watched.insert((1, "one-more-busy".into()), {
            let mut busy = entry(200);
            busy.store.state.working_state = "executing_tool".into();
            busy
        });
        evict_if_needed(&mut watched, 1);
        assert_eq!(watched.keys().filter(|(p, _)| *p == 1).count(), CACHED + 1);
        assert_eq!(watched.keys().filter(|(p, _)| *p == 2).count(), 5, "another port's cache untouched");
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
        // The artifacts too: the load's list (an unreadable entry dropped, a
        // missing action a creation, `SessionArtifactsSchema`), kept by an
        // update without one, replaced whole by one that has it (`cli.ts:243`).
        let pr = json!({"id": "gh:o/r#1", "url": "https://github.com/o/r/pull/1", "provider": "github", "kind": "pull_request", "source": "tool", "createdAt": "2026-12-05T10:00:00Z"});
        store.loaded(&json!({"settings": {"artifacts": [pr, {"id": "no-url"}]}}));
        let artifacts = |store: &Store| store.state().artifacts.iter().map(|a| (a.id.clone(), a.action.clone())).collect::<Vec<_>>();
        assert_eq!(artifacts(&store), [("gh:o/r#1".to_owned(), "create".to_owned())]);
        store.notification(&json!({"type": "settings_updated", "settings": {"specModeModelId": "spec-m"}}));
        assert_eq!(artifacts(&store).len(), 1, "an update without the list keeps it");
        store.notification(&json!({"type": "settings_updated", "settings": {"artifacts": []}}));
        assert!(artifacts(&store).is_empty(), "the whole list, replaced");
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

    /// A store that missed frames loads again. Its older messages aren't in
    /// the load's tail; kept, they would land after it as if they were live.
    #[test]
    fn a_store_that_missed_frames_takes_the_load_as_the_whole_conversation() {
        let mut store = store();
        let message = |id: &str, role: &str, text: &str| json!({"id": id, "role": role, "content": [{"type": "text", "text": text}]});
        let load = |ids: &[&str]| {
            let messages: Vec<Value> = ids.iter().map(|id| message(id, "assistant", id)).collect();
            json!({"settings": {}, "session": {"messages": messages}})
        };
        store.loaded(&load(&["a2", "a3"]));
        store.older(&[message("a1", "assistant", "a1")]);
        let ids = |store: &Store| store.view().pieces.into_iter().map(|p| p.id).collect::<Vec<_>>();
        assert_eq!(ids(&store), ["a1", "a2", "a3"]);
        store.stale = true;
        assert!(!store.current());
        store.loaded(&load(&["a3", "a4"]));
        assert!(store.current());
        assert_eq!(ids(&store), ["a3", "a4"], "the tail's older messages moved after it");
        store.older(&[message("a1", "assistant", "a1"), message("a2", "assistant", "a2")]);
        assert_eq!(ids(&store), ["a1", "a2", "a3", "a4"]);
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

    /// A daemon whose first connection closes when told. Every connection
    /// answers `load_session`; a later one that loads `s` is asked what Droid
    /// waits on, as Droid re-sends a pending request to a connection new to
    /// the session (`dispatchPendingRequestsForListener`).
    async fn droppable_daemon() -> (u16, Arc<tokio::sync::Notify>) {
        scripted_daemon(|nth, id| {
            let mut frames = vec![json!({"type": "response", "id": id, "result": {"messages": [], "settings": {}}})];
            if nth > 1 {
                frames.push(json!({"type": "request", "id": "ask-1", "method": "daemon.ask_user", "params": {
                    "sessionId": "s", "toolCallId": "t", "questions": [{"index": 0, "topic": "Deploy", "question": "Deploy now?", "options": ["Yes", "No"]}]
                }}));
            }
            frames
        })
        .await
    }

    /// A daemon that sends `load(nth connection, request id)` for each
    /// `load_session`, and closes its first connection when told.
    async fn scripted_daemon(load: fn(usize, &Value) -> Vec<Value>) -> (u16, Arc<tokio::sync::Notify>) {
        use futures::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let close_first = Arc::new(tokio::sync::Notify::new());
        let close = close_first.clone();
        tokio::spawn(async move {
            for nth in 1.. {
                let (stream, _) = listener.accept().await.unwrap();
                let close = close.clone();
                tokio::spawn(async move {
                    let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                    loop {
                        let frame = tokio::select! {
                            _ = close.notified(), if nth == 1 => return,
                            frame = socket.next() => frame,
                        };
                        let Some(Ok(Message::Text(text))) = frame else { return };
                        let frame: Value = serde_json::from_str(&text).unwrap();
                        let id = frame["id"].clone();
                        let mut replies = Vec::new();
                        match frame["method"].as_str().unwrap_or_default() {
                            "daemon.authenticate" => replies.push(json!({"type": "response", "id": id, "result": {"userId": "airgapped-user", "orgId": "airgapped-org"}})),
                            "daemon.load_session" => replies.extend(load(nth, &id)),
                            _ => replies.push(json!({"type": "response", "id": id, "result": {}})),
                        }
                        for reply in replies {
                            socket.send(Message::text(reply.to_string())).await.unwrap();
                        }
                    }
                });
            }
        });
        (port, close_first)
    }

    async fn within(what: &str, mut done: impl FnMut() -> bool) {
        let waited = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !done() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await;
        assert!(waited.is_ok(), "{what}");
    }

    /// `DroidReconnect.tla`'s trace on the code before: the socket closes
    /// while a chat is open, and the chat keeps following the dead
    /// connection (`CloseSignal`); once watched again, it shows what Droid
    /// asks on the new one (`Rewatch`).
    #[tokio::test]
    async fn a_closed_connection_closes_the_chats_watch_and_the_next_shows_the_ask() {
        let (port, close_first) = droppable_daemon().await;
        let watch = watch_thread(port, "s").await.unwrap();
        assert!(!watch.closed());
        close_first.notify_one();
        within("the chat's watch closes with its connection", || watch.closed()).await;

        let again = watch_thread(port, "s").await.unwrap();
        within("Droid's request shows in the chat watched again", || {
            thread_view(port, "s").is_some_and(|view| !view.asked.is_empty())
        })
        .await;
        assert!(!again.closed());
    }

    /// `DroidLoadRace.tla`'s trace: Droid re-sends its question to the new
    /// listener, the worker takes its snapshot, the question is answered
    /// elsewhere and the session goes idle, and only then does the reply come,
    /// with the snapshot from before. The store must show what Droid has now.
    #[tokio::test]
    async fn a_load_keeps_what_changed_while_it_was_on_its_way() {
        let (port, _) = scripted_daemon(|_, id| {
            let question = json!({"index": 0, "topic": "Deploy", "question": "Deploy now?", "options": ["Yes", "No"]});
            let note = |notification: Value| {
                json!({"type": "notification", "method": "daemon.session_notification", "params": {"sessionId": "s", "notification": notification}})
            };
            vec![
                json!({"type": "request", "id": "ask-1", "method": "daemon.ask_user", "params": {"sessionId": "s", "toolCallId": "t", "questions": [question]}}),
                note(json!({"type": "ask_user_resolved", "requestIds": ["ask-1"]})),
                note(json!({"type": "droid_working_state_changed", "newState": "idle"})),
                json!({"type": "response", "id": id, "result": {
                    "messages": [], "settings": {}, "workingState": "streaming_assistant_message",
                    "pendingAskUserRequests": [{"requestId": "ask-1", "toolCallId": "t", "questions": [question]}],
                }}),
            ]
        })
        .await;
        let _watch = watch_thread(port, "s").await.unwrap();
        let view = thread_view(port, "s").unwrap();
        assert!(view.asked.is_empty(), "a question answered during the load shows again: {:?}", view.asked);
        assert!(!view.working, "the session went idle during the load, but shows working");
    }

    /// A chat opening watches its session from several places at once (its
    /// transcript, its state). Each used to send its own `load_session`, and
    /// only the first answer had a load window: a later answer, its snapshot
    /// older than a frame already applied, put the old state back (here
    /// "working" over the idle that came between).
    #[tokio::test]
    async fn watchers_opening_a_session_together_load_it_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static LOADS: AtomicUsize = AtomicUsize::new(0);
        let (port, _) = scripted_daemon(|_, id| {
            let answer = json!({"type": "response", "id": id, "result": {
                "messages": [], "settings": {}, "workingState": "streaming_assistant_message",
            }});
            if LOADS.fetch_add(1, Ordering::SeqCst) == 0 {
                vec![answer]
            } else {
                vec![state_note("idle"), answer]
            }
        })
        .await;
        let (first, second) = tokio::join!(watch_thread(port, "s"), watch_thread(port, "s"));
        let _watches = (first.unwrap(), second.unwrap());
        assert_eq!(LOADS.load(Ordering::SeqCst), 1, "each watcher loaded the session");
        assert!(thread_view(port, "s").unwrap().loaded);
    }

    fn state_note(state: &str) -> Value {
        json!({"type": "notification", "method": "daemon.session_notification", "params": {"sessionId": "s", "notification": {
            "type": "droid_working_state_changed", "newState": state,
        }}})
    }

    fn ask_frame(id: &str) -> Value {
        json!({"type": "request", "id": id, "method": "daemon.ask_user", "params": {
            "sessionId": "s", "toolCallId": id, "questions": [{"index": 0, "topic": "Deploy", "question": "Deploy now?", "options": ["Yes", "No"]}],
        }})
    }

    /// Measured on real Droid (`journeys/question-elsewhere.ts`,
    /// `stop-while-asking.ts`): nothing says a question was settled but the
    /// session moving on, so the card goes then (`clearStalePromptsOnResume`,
    /// R:101651).
    #[tokio::test]
    async fn a_question_settled_elsewhere_closes_when_the_session_moves_on() {
        let (port, _) = scripted_daemon(|_, id| {
            vec![
                json!({"type": "response", "id": id, "result": {"messages": [], "settings": {}}}),
                state_note("waiting_for_tool_confirmation"),
                ask_frame("ask-1"),
            ]
        })
        .await;
        let _watch = watch_thread(port, "s").await.unwrap();
        within("the question shows", || thread_view(port, "s").is_some_and(|view| !view.asked.is_empty())).await;
        // The session keeps waiting: the card stays.
        apply(&registry(), port, &state_note("waiting_for_tool_confirmation"));
        assert_eq!(thread_view(port, "s").unwrap().asked.len(), 1);
        apply(&registry(), port, &state_note("streaming_assistant_message"));
        assert!(thread_view(port, "s").unwrap().asked.is_empty(), "the card outlives the question");
    }

    /// Two open at once: which one the session moved on from isn't known, so
    /// both stay (R:101660).
    #[tokio::test]
    async fn two_questions_open_stay_when_the_session_moves_on() {
        let (port, _) = scripted_daemon(|_, id| {
            vec![
                json!({"type": "response", "id": id, "result": {"messages": [], "settings": {}}}),
                ask_frame("ask-1"),
                ask_frame("ask-2"),
            ]
        })
        .await;
        let _watch = watch_thread(port, "s").await.unwrap();
        within("both show", || thread_view(port, "s").is_some_and(|view| view.asked.len() == 2)).await;
        apply(&registry(), port, &state_note("streaming_assistant_message"));
        assert_eq!(thread_view(port, "s").unwrap().asked.len(), 2);
    }

    /// A load's pending request survives its tool's running state (R:101731):
    /// the tool that asked is still the one executing.
    #[tokio::test]
    async fn a_loaded_question_survives_its_tool_still_executing() {
        let (port, _) = scripted_daemon(|_, id| {
            vec![json!({"type": "response", "id": id, "result": {
                "messages": [], "settings": {},
                "pendingAskUserRequests": [{"requestId": "ask-1", "toolCallId": "t", "questions": [
                    {"index": 0, "topic": "Deploy", "question": "Deploy now?", "options": ["Yes", "No"]},
                ]}],
            }})]
        })
        .await;
        let _watch = watch_thread(port, "s").await.unwrap();
        assert_eq!(thread_view(port, "s").unwrap().asked.len(), 1);
        apply(&registry(), port, &state_note("executing_tool"));
        assert_eq!(thread_view(port, "s").unwrap().asked.len(), 1);
        apply(&registry(), port, &state_note("streaming_assistant_message"));
        assert!(thread_view(port, "s").unwrap().asked.is_empty());
    }

    fn plain_daemon() -> impl std::future::Future<Output = (u16, Arc<tokio::sync::Notify>)> {
        scripted_daemon(|_, id| vec![json!({"type": "response", "id": id, "result": {"messages": [], "settings": {}}})])
    }

    /// Watch and let go of `count` sessions named `{prefix}{n}`, one after the other.
    async fn show_and_leave(port: u16, prefix: &str, count: std::ops::RangeInclusive<usize>) {
        for n in count {
            drop(watch_thread(port, &format!("{prefix}{n}")).await.unwrap());
        }
    }

    /// The last watch dropping keeps the session cached, as the app keeps a
    /// session's store after it's left (`KHs`).
    #[tokio::test]
    async fn the_last_watch_dropping_keeps_the_session_cached() {
        let (port, _) = plain_daemon().await;
        let first = watch_thread(port, "s").await.unwrap();
        let second = watch_thread(port, "s").await.unwrap();
        drop(first);
        drop(second);
        assert!(thread_view(port, "s").is_some(), "nobody watches it, and it was dropped");
        apply(&registry(), port, &state_note("idle"));
        assert!(thread_view(port, "s").is_some(), "its next frame dropped it");
    }

    /// The 21st session evicts the least recently touched one nobody watches
    /// (`evictIfNeeded`, `findEvictionTarget`); one watched stays, and
    /// showing a cached one touches it.
    #[tokio::test]
    async fn the_twenty_first_session_evicts_the_least_recently_touched() {
        let (port, _) = plain_daemon().await;
        let held = watch_thread(port, "s0").await.unwrap();
        show_and_leave(port, "s", 1..=19).await;
        assert!((0..=19).all(|n| thread_view(port, &format!("s{n}")).is_some()), "twenty fit");
        show_and_leave(port, "s", 20..=20).await;
        assert!(thread_view(port, "s1").is_none(), "the oldest left one stayed");
        assert!(thread_view(port, "s0").is_some(), "the watched one was evicted");
        show_and_leave(port, "s", 2..=2).await;
        show_and_leave(port, "s", 21..=21).await;
        assert!(thread_view(port, "s2").is_some(), "showing it again didn't touch it");
        assert!(thread_view(port, "s3").is_none());
        drop(held);
    }

    /// What lives only in the store keeps it from eviction: a question waiting
    /// on the person, messages a stop paused.
    #[tokio::test]
    async fn a_session_keeping_something_for_the_person_is_not_evicted() {
        let (port, _) = scripted_daemon(|_, id| {
            vec![json!({"type": "response", "id": id, "result": {"messages": [], "settings": {}}}), ask_frame("ask-1")]
        })
        .await;
        let watch = watch_thread(port, "s").await.unwrap();
        within("the question shows", || thread_view(port, "s").is_some_and(|view| !view.asked.is_empty())).await;
        assert!(watch.keeps_for_person());
        drop(watch);
        show_and_leave(port, "o", 1..=20).await;
        assert!(thread_view(port, "s").is_some(), "the question was evicted");
        assert!(thread_view(port, "o1").is_none());

        let (port, _) = plain_daemon().await;
        let watch = watch_thread(port, "s").await.unwrap();
        assert!(!watch.keeps_for_person());
        registry().lock().unwrap().get_mut(&(port, "s".to_owned())).unwrap().store.state.queued_messages.push(QueuedMessage {
            request_id: "r1".into(),
            text: "later".into(),
            image_paths: vec![],
            placement: "end_of_turn".into(),
            paused: true,
        });
        assert!(watch.keeps_for_person());
        drop(watch);
        show_and_leave(port, "o", 1..=20).await;
        assert!(thread_view(port, "s").is_some(), "the paused message was evicted");
        assert!(thread_view(port, "o1").is_none());
    }

    /// A cached session shows again without a load while its frames come; one
    /// the daemon let go (`session_inactivity`) loads again, as the app's
    /// store goes `NotLoaded`.
    #[tokio::test]
    async fn a_cached_session_the_daemon_let_go_loads_again() {
        static LOADS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let (port, _) = scripted_daemon(|_, id| {
            LOADS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            vec![json!({"type": "response", "id": id, "result": {"messages": [], "settings": {}}})]
        })
        .await;
        let loads = || LOADS.load(std::sync::atomic::Ordering::SeqCst);
        drop(watch_thread(port, "s").await.unwrap());
        drop(watch_thread(port, "s").await.unwrap());
        assert_eq!(loads(), 1, "a cached session loaded again");
        apply(
            &registry(),
            port,
            &json!({"type": "notification", "method": "daemon.session_notification", "params": {"sessionId": "s", "notification": {"type": "session_inactivity"}}}),
        );
        drop(watch_thread(port, "s").await.unwrap());
        assert_eq!(loads(), 2, "a session the daemon let go showed its cache");
        drop(watch_thread(port, "s").await.unwrap());
        assert_eq!(loads(), 2);
    }

    /// An unloaded session's questions wait for its next load (R:101652).
    #[tokio::test]
    async fn an_inactive_sessions_question_waits_for_its_next_load() {
        let (port, _) = scripted_daemon(|_, id| {
            vec![
                json!({"type": "response", "id": id, "result": {"messages": [], "settings": {}}}),
                ask_frame("ask-1"),
                json!({"type": "notification", "method": "daemon.session_notification", "params": {"sessionId": "s", "notification": {"type": "session_process_exited"}}}),
            ]
        })
        .await;
        let _watch = watch_thread(port, "s").await.unwrap();
        within("the question shows", || thread_view(port, "s").is_some_and(|view| !view.asked.is_empty())).await;
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        apply(&registry(), port, &state_note("idle"));
        assert_eq!(thread_view(port, "s").unwrap().asked.len(), 1);
    }

    #[test]
    fn an_app_commands_outcome_is_taken_once_when_it_has_finished() {
        let (port, session) = (9, "app-command-held");
        let seq = next_command_seq(port, session);
        assert_eq!(next_command_seq(port, session), seq + 1, "each command its own number");
        let running = AppCommand { seq, name: "compress".into(), running: true, ..Default::default() };
        note_app_command(port, session, running);
        assert_eq!(take_app_command(port, session, seq), None, "still summarizing");
        let done = AppCommand { seq, name: "compress".into(), removed: Some(4), ..Default::default() };
        note_app_command(port, session, done.clone());
        assert_eq!(take_app_command(port, session, seq + 1), None, "another number");
        assert_eq!(take_app_command(port, session, seq), Some(done));
        assert_eq!(take_app_command(port, session, seq), None, "taken once");
    }

    /// A turn of Droid's replies, as its notifications come (the order the
    /// verify-droid-harness `agent-loop` wire shows): each reply's thinking
    /// and text streamed or not, its calls (each told once with its input
    /// empty, once whole), the saved reply, then each call's result under a
    /// tool message of its own; a turn may end on a reply of words alone
    /// (Droid's loop goes on only after a call's result, so only its last
    /// reply has none). However they fall, the conversation holds each call
    /// once (a call held twice is a turn's row listing it twice,
    /// zgx's "duplicate virtual list child key").
    #[derive(Debug, Clone)]
    struct Reply {
        thinks: bool,
        says: bool,
        calls: usize,
        told_twice: bool,
    }

    fn reply() -> impl proptest::strategy::Strategy<Value = Reply> {
        use proptest::prelude::*;
        (any::<bool>(), any::<bool>(), 1..3usize, any::<bool>())
            .prop_map(|(thinks, says, calls, told_twice)| Reply { thinks, says, calls, told_twice })
    }

    proptest::proptest! {
        #[test]
        fn a_streamed_turn_holds_each_call_once(turns in proptest::collection::vec((proptest::collection::vec(reply(), 1..5), proptest::bool::ANY), 1..4)) {
            let mut store = store();
            let mut calls = 0;
            for (t, (replies, ends_in_words)) in turns.iter().enumerate() {
                store.notification(&json!({"type": "create_message", "message": {"id": format!("u{t}"), "role": "user", "content": [{"type": "text", "text": "go"}]}}));
                for (r, reply) in replies.iter().enumerate() {
                    let id = format!("a{t}-{r}");
                    let mut content = Vec::new();
                    if reply.thinks {
                        store.notification(&json!({"type": "thinking_text_delta", "messageId": id, "blockIndex": 0, "textDelta": "weighing"}));
                        content.push(json!({"type": "thinking", "thinking": "weighing"}));
                    }
                    if reply.says {
                        store.notification(&json!({"type": "assistant_text_delta", "messageId": id, "blockIndex": 1, "textDelta": "doing it"}));
                        content.push(json!({"type": "text", "text": "doing it"}));
                    }
                    let mine: Vec<String> = (0..reply.calls).map(|_| { calls += 1; format!("call{calls}") }).collect();
                    for call in &mine {
                        let input = json!({"command": format!("echo {call}")});
                        if reply.told_twice {
                            store.notification(&json!({"type": "tool_call", "toolUse": {"type": "tool_use", "id": call, "name": "Execute", "input": {}}}));
                        }
                        store.notification(&json!({"type": "tool_call", "toolUse": {"type": "tool_use", "id": call, "name": "Execute", "input": input}}));
                        content.push(json!({"type": "tool_use", "id": call, "name": "Execute", "input": input}));
                    }
                    if !content.is_empty() {
                        store.notification(&json!({"type": "create_message", "message": {"id": id, "role": "assistant", "content": content}}));
                    }
                    for call in &mine {
                        store.notification(&json!({"type": "tool_result", "toolUseId": call, "messageId": format!("result-{call}"), "content": "ok"}));
                    }
                }
                if *ends_in_words {
                    let id = format!("a{t}-end");
                    store.notification(&json!({"type": "assistant_text_delta", "messageId": id, "blockIndex": 0, "textDelta": "done"}));
                    store.notification(&json!({"type": "create_message", "message": {"id": id, "role": "assistant", "content": [{"type": "text", "text": "done"}]}}));
                }
            }
            let mut held: HashMap<String, Vec<String>> = HashMap::new();
            for piece in store.view().pieces {
                for part in &piece.parts {
                    if let zeron_doc::MessagePart::Tool { id, .. } = part {
                        held.entry(id.clone()).or_default().push(piece.id.clone());
                    }
                }
            }
            let twice: Vec<_> = held.iter().filter(|(_, pieces)| pieces.len() > 1).collect();
            proptest::prop_assert!(twice.is_empty(), "calls held twice: {twice:?}");
            proptest::prop_assert_eq!(held.len(), calls, "every call shows");
        }
    }
}
