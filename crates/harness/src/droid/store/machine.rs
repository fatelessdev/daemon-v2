//! One Droid session's state machine ([`Store`]), as the Factory desktop
//! app's per-session store keeps it: what each of the daemon's
//! notifications and a `load_session` answer make of the session. It knows
//! nothing of the wire; [`super`] feeds it.
use serde_json::Value;
use zeron_proto::droid_session::{
    BackgroundProcess, DroidSessionSettings, DroidSessionState, HookExecution, LlmRetry, QueuedMessage,
    ReturnedDraft, SessionLoop, Subagent, ToolActivity, ToolStep,
};

use super::super::{
    normalize::{OUTPUT_CAP, cap, string},
    permission,
    stale_prompts::{Open, Prompt, Surface, surfaces_of},
    thread::{Piece, Thread, hook_commands},
};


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
    pub(super) state: DroidSessionState,
    pub(super) thread: Thread,
    /// Moves each time what the conversation draws may have changed.
    pub(super) revision: u64,
    /// The session's tags (`settings.tags`), as the app's store keeps them
    /// (`setTags`): a workstream lead's settings change them in place.
    pub(super) tags: Value,
    /// What Droid waits on the person for that no run took, oldest first:
    /// the app's pending questions, permission requests and pickers
    /// (`pendingAskUserRequests`, `pendingPermissions`,
    /// `pendingPickOptionsRequests`, and those it's sent as the session's
    /// listener).
    pub(super) asked: Vec<Held>,
    /// What changed while `load_session` was on its way, until it answers.
    pub(super) loading: Option<LoadWindow>,
    /// What decides which of `asked` the session moved on from.
    pub(super) surface: Surface,
    /// Frames were missed: it shows what it has until it loads again.
    pub(super) stale: bool,
}

/// Live frames that came while the session loaded. Droid's snapshot is taken
/// before its answer goes (`handleLoadSession` awaits after the worker's
/// `loadSession`), so what came meanwhile is newer than the answer
/// (`DroidLoadRace.tla`). As Factory skips an ask-user request settled
/// during the load (R:103214) and keeps a working state that moved
/// (`getWorkingStateRevision`, R:102975), for every kind of request.
#[derive(Debug, Clone, Default)]
pub(super) struct LoadWindow {
    settled: std::collections::HashSet<String>,
    work_moved: bool,
    processes_moved: bool,
    went_inactive: bool,
    attention_moved: bool,
}

/// A request Droid waits on, held until it's answered or settled.
#[derive(Debug, Clone)]
pub(super) struct Held {
    pub(super) id: String,
    questions: Vec<zeron_proto::UserInputQuestion>,
    kind: HeldKind,
    pub(super) prompt: Prompt,
    /// A load named it (`isRestored`, R:103171).
    restored: bool,
    /// A permission's surfaces ([`surfaces_of`]).
    pub(super) surfaces: Vec<String>,
    /// Answered here, and waiting for Droid to settle it: its card has closed,
    /// but it counts until then (`respondToPermission`, R:104219; deviation 105).
    pub(super) answered: bool,
}

/// How a held request's answer is written back.
#[derive(Debug, Clone)]
pub(super) enum HeldKind {
    Ask,
    Permission(permission::Choices, zeron_proto::UserInputQuestion),
    Pick(Vec<(String, String)>),
}

impl Held {
    /// Droid's request as one the person answers; none for one there is
    /// nothing to ask (a mission proposal is its orchestrator run's own).
    pub(super) fn of(session: &str, id: &str, method: &str, params: &Value) -> Option<Self> {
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

    pub(super) fn answer(&self, answers: &[zeron_proto::UserInputAnswer]) -> Value {
        match &self.kind {
            HeldKind::Ask => permission::ask_user_result(&self.questions, answers),
            HeldKind::Permission(choices, question) => choices.answer(question, answers),
            HeldKind::Pick(rows) => permission::pick_result(rows, answers),
        }
    }
}

/// The methods Droid asks the person through.
pub(super) const ASKING: [&str; 3] = ["daemon.ask_user", "daemon.request_permission", "daemon.pick_options"];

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
    pub(super) fn working_state_moved(&mut self, new_state: &str, relayed_here: usize) {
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
    pub(super) fn current(&self) -> bool {
        self.state.loaded && !self.stale
    }

    /// Messages a stop paused. They live only here, so the session is kept
    /// while it holds one, as Factory's store isn't evicted while it holds a
    /// local queued message (`findEvictionTarget`, R:105466-105481).
    pub(super) fn paused(&self) -> Vec<QueuedMessage> {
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
        self.thread.set_message_user(super::super::mission_v2::message_user(&self.tags));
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
        self.notification_with_relayed(n, 0)
    }

    /// Apply one of the session's notifications, with `relayed_here` counting
    /// other sessions' permissions surfacing on this one.
    pub(super) fn notification_with_relayed(&mut self, n: &Value, relayed_here: usize) -> bool {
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
                let new_state = string(n, "newState");
                state.working_state = if new_state == "idle"
                    && self.surface.is_inactive()
                    && has_pending_user_action(&self.asked, relayed_here)
                {
                    "waiting_for_tool_confirmation".into()
                } else {
                    new_state.to_owned()
                };
                state.background_work = count(&n["backgroundWork"]);
            }
            "llm_retry" => {
                state.retry = Some(LlmRetry {
                    attempt: count(&n["attempt"]),
                    reason: string(n, "reason").to_owned(),
                });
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
                    self.thread.set_message_user(super::super::mission_v2::message_user(&self.tags));
                    state.chat_threads = self.thread.chat_threads();
                }
            }
            "tool_call" => {
                let tool = &n["toolUse"];
                let id = string(tool, "id");
                if !id.is_empty() {
                    let activity = activity(state, id, string(tool, "name"));
                    activity.input = tool["input"].clone();
                    activity.call = super::super::normalize::card(&activity.name, &activity.input);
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
            "queued_message_handed_back" => {
                if let Some(request) = n["requestId"].as_str() {
                    hand_back_one(state, request);
                }
                return_draft(state, string(n, "text"));
            }
            "queued_messages_discarded" if !is_hand_back_copy_for_older_clients(n) => {
                pause_after_stop(state, n);
                return_draft(state, string(n, "text"));
            }
            // The daemon let the session go: it loads again on next use, as
            // the app's store goes `NotLoaded` on each of these
            // (`SessionStateManager.ts:1760-1809`). A load on its way stands.
            "session_inactivity" | "session_process_exited" => {
                state.working_state = if has_pending_user_action(&self.asked, relayed_here) {
                    "waiting_for_tool_confirmation".into()
                } else {
                    "idle".into()
                };
                state.background_processes.clear();
                state.tools.clear();
                state.retry = None;
                if self.loading.is_none() && state.loaded {
                    self.stale = true;
                }
            }
            "session_closed" => {
                if !self.asked.is_empty() {
                    self.asked.clear();
                    self.revision += 1;
                }
                self.surface.drained();
                state.working_state = "idle".into();
                state.background_processes.clear();
                state.tools.clear();
                state.retry = None;
                if self.loading.is_none() && state.loaded {
                    self.stale = true;
                }
            }
            "session_unsubscribed" => {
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
            "session_compacted" => self.thread.set_cutoff(optional(n, "hiddenThroughMessageId")),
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

/// Whether the session still waits on the person for a permission, blocking
/// question, picker, or permission relayed from another session.
fn has_pending_user_action(asked: &[Held], relayed_here: usize) -> bool {
    relayed_here > 0
        || asked.iter().any(|held| {
            matches!(
                held.prompt,
                Prompt::Permission { .. } | Prompt::Question { blocking: true } | Prompt::Pick
            )
        })
}

/// The copy of a single hand-back Droid sends for older clients
/// (`isHandBackCopyForOlderClients`, `queued-message-hand-back.ts:36`).
fn is_hand_back_copy_for_older_clients(n: &Value) -> bool {
    n.get("drainedRequestIds").and_then(Value::as_array).is_some_and(Vec::is_empty)
}

fn return_draft(state: &mut DroidSessionState, text: &str) {
    if !text.is_empty() {
        let revision = state.returned_draft.as_ref().map_or(0, |d| d.revision) + 1;
        state.returned_draft = Some(ReturnedDraft { revision, text: text.to_owned() });
    }
}

/// Droid handed back one queued prompt unsent (`queued_message_handed_back`):
/// update only that entry, leaving the rest of the queue running.
fn hand_back_one(state: &mut DroidSessionState, request_id: &str) {
    let messages = std::mem::take(&mut state.queued_messages);
    state.queued_messages = messages
        .into_iter()
        .filter_map(|mut message| {
            if message.request_id != request_id {
                return Some(message);
            }
            if message.image_paths.is_empty() {
                return None;
            }
            message.paused = true;
            Some(message)
        })
        .collect();
}

/// A stop drained Droid's queue (`pauseDaemonQueuedMessagesAfterEsc`,
/// `SessionQueue.ts:492`). Scopes to `drainedRequestIds` when present, and
/// uses `messages[].requestId` as the handed-back set when present; a
/// handed-back message's text goes back to the composer, so its row goes
/// (unless it has images, which stay paused), and the rest stays paused.
fn pause_after_stop(state: &mut DroidSessionState, n: &Value) {
    let drained: Option<Vec<&str>> = n
        .get("drainedRequestIds")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).collect());
    let handed_back: Option<Vec<&str>> = n
        .get("messages")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(|m| m["requestId"].as_str()).collect());
    let discarded = n["requestId"].as_str();
    let messages = std::mem::take(&mut state.queued_messages);
    state.queued_messages = messages
        .into_iter()
        .filter_map(|mut message| {
            if message.paused {
                return Some(message);
            }
            if let Some(ids) = &drained
                && !ids.contains(&message.request_id.as_str())
            {
                return Some(message);
            }
            let returning = match &handed_back {
                Some(ids) => ids.contains(&message.request_id.as_str()),
                None => message.placement != "end_of_loop" || discarded == Some(message.request_id.as_str()),
            };
            if returning && message.image_paths.is_empty() {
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
pub(in crate::droid) fn processes(snapshot: &Value) -> Vec<BackgroundProcess> {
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
pub(super) fn session_loops(result: &Value, session: &str) -> Vec<SessionLoop> {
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

#[cfg(test)]
mod tests;
