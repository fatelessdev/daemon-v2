//! One Droid session on Droid's daemon: open (or resume) it, run its turns,
//! and carry Zeron's steering, stops, settings and answers in.
//!
//! - TURNS. Every prompt is `daemon.add_user_message`. Droid echoes it
//!   (`create_message` naming our request id) when it enters the
//!   conversation and ends the turn with `agent_turn_completed` —
//!   authoritative, also for the wake turns Droid starts on its own when
//!   background work (a subagent, a background command) finishes.
//! - STEERING. A prompt sent while a turn runs waits in Droid's queue and
//!   joins that turn at its next response boundary (Droid drains the queue
//!   there, also after a final text reply); its echo confirms it
//!   (`Steered`). One that reaches Droid after the turn ended starts the
//!   next turn, which the run waits for instead of ending.
//! - STOP. `daemon.interrupt_session` ends the turn in place (`cancelled`);
//!   the process, its session and its background work stay. Droid drops
//!   prompts still queued.
//! - SETTINGS. A changed model, effort, access or plan mode applies to the
//!   live session (`daemon.update_session_settings`) before the prompt it
//!   came with. Approving a plan leaves Droid's spec mode; the next turn of
//!   a chat still in plan mode returns to it.
//! - REQUESTS. Permission prompts, questions and pickers are answered from
//!   the run's access mode or asked of the person ([`super::permission`]).
//! - BACKGROUND PROCESSES. Droid's whole set (the load's, then each
//!   `background_processes_changed`) goes to Zeron's task list, each with
//!   its output file; a stop there is Droid's `kill_background_process`, as
//!   the TUI's background tasks panel stops one. The list changes only when
//!   Droid reports it again.
use super::{
    catalog,
    host::{DaemonHost, failed},
    mission::{self, Mission},
    mission_v2,
    normalize::{Normalizer, string, terminal},
    permission::{self, Decision},
    rpc::{Client, Failure, Inbound},
};
use super::stale_prompts::{Counts, OpenPrompts, Prompt};
use crate::{HarnessError, OutputSource, SteerMessage, TurnControl};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot},
    task::{AbortHandle, JoinSet},
};
use zeron_proto::{
    AgentEvent, BackgroundTask, DoneStatus, HarnessId, RunRequest, UserInputAnswer,
    UserInputQuestion,
    droid_session::Autonomy,
    mission::{AgentAttention, MissionCommand, MissionUpdate},
};

mod agents;
mod app_commands;
mod inbound;
mod open;
mod processes;
mod settings;

pub(super) type Input =
    dyn Fn(Vec<UserInputQuestion>) -> oneshot::Receiver<Vec<UserInputAnswer>> + Send + Sync;

/// Droid's own budget for opening a session (its SDK waits as long).
const OPEN_TIMEOUT: Duration = Duration::from_secs(120);

/// Factory's `cwdValidation.unableToVerifyFolderTrust` (I:3741-3742).
pub(super) const UNVERIFIED_TRUST: &str = "Unable to verify folder trust. Please try again.";
/// Factory's `settings.trustFolderDialog` save failure (I:3746).
pub(super) const UNSAVED_TRUST: &str = "Failed to save trust decision.";
/// Image types Droid inlines from a path.
const IMAGE_EXTENSIONS: [&str; 5] = ["png", "jpg", "jpeg", "gif", "webp"];
/// Droid's subagent tools (by tool id): off when Zeron's side chats replace them.
const SUBAGENT_TOOLS: [&str; 3] = ["task-cli", "task-output-cli", "task-stop-cli"];

/// What a request in flight was for.
enum Pending {
    /// A prompt's `add_user_message`.
    Prompt,
    /// A Mission Control or workstream command; the next one waits for its
    /// answer.
    Mission { surface: &'static str, method: &'static str },
    /// `get_context_breakdown` after a turn.
    Context,
    /// The sessions listing a resumed lead's agents are read from, with the
    /// cursor it was asked from.
    Agents(Option<Value>),
    /// A Task child's `load_session`, whose answer holds its messages so far.
    Child(String),
    /// A watched agent's or worker's `load_session`, whose answer holds its
    /// pending prompts, working state, model, usage, and active subagents.
    Watched { session: String, agent: bool },
    /// A workstream agent's Task child `load_session`, whose pending prompts
    /// mark the parent `agent` on the roster.
    AgentChild { child: String, agent: String },
    /// `list_commands`, for the composer's `/` popup.
    Commands,
    /// `list_skills`, for the same popup.
    Skills,
    /// One of Factory's app commands sent as Droid's `compact_session`
    /// ([`Runner::app_command`]): its number, and whether it opened the turn
    /// its answer ends.
    AppCommand { seq: u64, name: &'static str, opened: bool },
    /// Anything else: only a refusal matters.
    Other(&'static str),
}

pub(super) struct Runner {
    pub host: DaemonHost,
    client: Client,
    pub tx: mpsc::Sender<Result<AgentEvent, HarnessError>>,
    request: RunRequest,
    session: String,
    assistant: String,
    model: String,
    norm: Normalizer,
    /// A turn is running: one of ours, or a wake.
    active: bool,
    /// The first prompt was sent and its turn has not ended.
    first: bool,
    stopping: bool,
    /// What Droid reported going wrong during the turn.
    pub error: Option<String>,
    pending: HashMap<String, Pending>,
    /// Steers sent but not yet seen entering the conversation, by request id.
    deliveries: HashSet<String>,
    /// The request id of the prompt that opened the running turn.
    opener: Option<String>,
    pub input: Option<Arc<Input>>,
    dialogs: JoinSet<()>,
    /// Droid's requests waiting on the person, by request id, each with its
    /// dialog's task.
    asking: OpenPrompts<AbortHandle>,
    /// The ids this session's last load named (`isRestored`, R:103171).
    restored: std::collections::HashSet<String>,
    pub turn: TurnControl,
    lost_context: Option<String>,
    mission: Mission,
    /// The session is a mission orchestrator (Droid tagged it so).
    orchestrator: bool,
    /// The session's tags as Droid last reported them.
    tags: Value,
    /// The loaded session's mission, sent once the session has started.
    loaded_mission: Option<AgentEvent>,
    /// Mission Control's commands waiting for the one in flight: a worker's
    /// interrupt settles (Droid answers once its turn has ended) before the
    /// message that follows it goes out, or Droid's interrupt drops it. Each
    /// with the surface a refusal names.
    mission_commands: std::collections::VecDeque<(&'static str, &'static str, Value)>,
    mission_inflight: bool,
    /// The agents and workers this run listens to, by session, with their
    /// titles ([`Runner::watch`]).
    watched: HashMap<String, String>,
    /// The workstream agents among them: followed, never answered for.
    agents: HashSet<String>,
    /// The roster's "Waiting on you" marks for agents' open requests, by
    /// request id, asked by the agent or one of its Task subagents, until
    /// Droid settles each.
    marks: OpenPrompts<AgentWaiting>,
    /// The agents' Task subagents this run follows, with their agent: a
    /// subagent waiting on the person shows on its agent's row (`sGe`,
    /// R:200016).
    agent_children: HashMap<String, String>,
    /// Live frames received for a watched session or agent child while its
    /// `load_session` is in flight, so delayed load responses do not resurrect
    /// settled prompts or overwrite newer live state.
    watched_loading: HashMap<String, WatchedLoadWindow>,
    /// A turn ended while a steer was still on its way: the run waits for
    /// the turn that steer opens, and ends if the steer never lands.
    awaiting_next: Option<DoneStatus>,
    /// The Task children this run listens to, by session.
    children: HashMap<String, super::subagent::DaemonChild>,
    /// The session's custom commands and skills, as last listed.
    commands: Value,
    skills: Value,
    /// What the `/` list last sent offered of the guarded commands.
    advertised: super::app_commands::Offer,
    /// Droid's daemon let the session go (idle too long, its process ended,
    /// closed): the run ends, and the next message loads it again, as the
    /// desktop app reloads a session "on next interaction".
    unloaded: bool,
    /// The model last reported to the engine as the one the session runs.
    reported_model: Option<String>,
}

/// Live frames observed for a watched session while its `load_session` is in
/// flight (mirroring `LoadWindow` in `store/machine.rs`).
#[derive(Default)]
struct WatchedLoadWindow {
    settled: HashSet<String>,
    work_moved: bool,
    model_moved: bool,
    usage_moved: bool,
    went_inactive: bool,
    turn_ended: bool,
}

/// A workstream agent waiting on the person.
#[derive(Clone)]
struct AgentWaiting {
    tx: mpsc::Sender<Result<AgentEvent, HarnessError>>,
    agent: String,
    attention: AgentAttention,
    /// The roster's attention line ([`permission::attention_summary`]).
    summary: String,
    /// When the prompt arrived, in Unix milliseconds (Factory's `sinceMs`).
    since_ms: i64,
}

impl AgentWaiting {
    async fn set(&self) {
        self.send(Some(self.attention), Some(self.summary.clone()), Some(self.since_ms))
            .await;
    }

    async fn clear(self) {
        self.send(None, None, None).await;
    }

    async fn send(&self, attention: Option<AgentAttention>, summary: Option<String>, since_ms: Option<i64>) {
        let update = MissionUpdate::AgentAttention {
            session_id: self.agent.clone(),
            attention,
            summary,
            since_ms,
        };
        let _ = self.tx.send(Ok(AgentEvent::Mission { update })).await;
    }
}

impl Runner {
    pub fn new(
        host: DaemonHost,
        tx: mpsc::Sender<Result<AgentEvent, HarnessError>>,
        request: RunRequest,
    ) -> Self {
        let client = host.client();
        Self {
            host,
            client,
            tx,
            request,
            session: String::new(),
            assistant: uuid::Uuid::new_v4().to_string(),
            model: String::new(),
            norm: Normalizer::default(),
            active: false,
            first: false,
            stopping: false,
            error: None,
            pending: HashMap::new(),
            deliveries: HashSet::new(),
            opener: None,
            input: None,
            dialogs: JoinSet::new(),
            asking: OpenPrompts::default(),
            restored: Default::default(),
            turn: TurnControl::default(),
            lost_context: None,
            mission: Mission::default(),
            orchestrator: false,
            tags: Value::Array(vec![]),
            loaded_mission: None,
            mission_commands: Default::default(),
            mission_inflight: false,
            watched: HashMap::new(),
            agents: HashSet::new(),
            marks: OpenPrompts::default(),
            agent_children: HashMap::new(),
            watched_loading: HashMap::new(),
            awaiting_next: None,
            children: HashMap::new(),
            commands: Value::Null,
            skills: Value::Null,
            advertised: super::app_commands::Offer::ALL,
            unloaded: false,
            reported_model: None,
        }
    }

    /// Whether the run tells of `event`: not a MessageUser lead's own words,
    /// which the desktop app never shows (`bye` drops its text blocks,
    /// R28:103771); the person hears from it only through its posts.
    fn shows(&self, event: &AgentEvent) -> bool {
        !(matches!(event, AgentEvent::TextDelta { .. }) && mission_v2::message_user(&self.tags))
    }

    async fn emit(&self, event: AgentEvent) -> Result<(), HarnessError> {
        self.tx
            .send(Ok(event))
            .await
            .map_err(|_| HarnessError::Protocol("Droid event consumer closed".into()))
    }

    async fn started(&self) -> Result<(), HarnessError> {
        self.emit(AgentEvent::SessionStarted {
            harness: HarnessId::Droid,
            model: self.model.clone(),
            tools: vec![],
            cwd: self.request.cwd.clone(),
            session_id: self.session.clone(),
            assistant_message_id: self.assistant.clone(),
        })
        .await
    }

    /// The run's last word: an unfinished turn ends (teardown, crash), and
    /// children still running end with the runtime.
    pub async fn finish(&mut self) -> Result<(), HarnessError> {
        self.dialogs.abort_all();
        // Task children still running settle with the run, as a tailed one
        // does.
        for (child, state) in std::mem::take(&mut self.children) {
            let _ = self
                .tx
                .send(Ok(AgentEvent::Subagent {
                    parent_tool_use_id: state.tool_use,
                    event: Box::new(AgentEvent::Done {
                        status: DoneStatus::Interrupted,
                        result: None,
                        error: None,
                        session_id: Some(child),
                    }),
                }))
                .await;
        }
        if !self.active && !self.first {
            return Ok(());
        }
        self.active = false;
        self.first = false;
        let status = if self.error.is_some() {
            DoneStatus::Errored
        } else {
            DoneStatus::Interrupted
        };
        self.emit(AgentEvent::Done {
            status,
            result: None,
            error: self.error.clone(),
            session_id: (!self.session.is_empty()).then(|| self.session.clone()),
        })
        .await
    }

    async fn call(
        &mut self,
        method: &'static str,
        params: Value,
        backlog: &mut Vec<Inbound>,
    ) -> Result<Value, HarnessError> {
        self.host
            .call(method, params, backlog)
            .await?
            .map_err(|f| failed(method.trim_start_matches("daemon."), &f))
    }

    /// Run the opening prompt, then every steer, until steering closes and
    /// the last turn has ended.
    pub async fn run(
        &mut self,
        steering: &mut mpsc::Receiver<SteerMessage>,
    ) -> Result<(), HarnessError> {
        let mut backlog = Vec::new();
        let settings = tokio::time::timeout(OPEN_TIMEOUT, self.open(&mut backlog))
            .await
            .map_err(|_| HarnessError::Protocol("Droid startup timed out".into()))??;
        self.model = settings["modelId"]
            .as_str()
            .or(self.model_id())
            .unwrap_or("default")
            .to_owned();
        self.started().await?;
        self.list_commands()?;
        self.ask_window();
        self.report_model(&settings).await?;
        if mission_v2::is_lead(&self.tags) {
            self.list_agents(None)?;
        }
        if let Some(mission) = self.loaded_mission.take() {
            self.emit(mission).await?;
        }
        if let Some(message) = self.lost_context.take() {
            self.emit(AgentEvent::Error { message }).await?;
        }
        let prompt = self.request.prompt.clone();
        let attachments = self.request.attachments.clone();
        let message_id = self.request.env.get(super::MESSAGE_ID_ENV).cloned();
        if let Some(command) = super::app_commands::parse(&prompt, self.offer()) {
            self.app_command(command).await?;
        } else {
            let opener = self.submit(&prompt, &attachments, message_id)?;
            self.begin();
            self.opener = Some(opener);
            self.first = true;
        }
        for frame in backlog {
            self.frame(frame).await?;
        }
        let mut open = true;
        loop {
            if self.unloaded || (!open && !self.active && self.pending_prompts() == 0) {
                return Ok(());
            }
            tokio::select! {
                frame = self.host.next() => self.frame(frame?).await?,
                steer = steering.recv(), if open => match steer {
                    Some(steer) => self.steer(steer).await?,
                    None => open = false,
                },
                _ = self.turn.stop_requested() => self.stop(),
                command = self.turn.mission_command_requested() => self.mission_command(command)?,
                process = self.turn.background_stop_requested() => self.kill_process(&process)?,
            }
        }
    }

    /// Prompts and app commands Droid has yet to answer: the run waits for
    /// them before it ends.
    fn pending_prompts(&self) -> usize {
        self.pending
            .values()
            .filter(|p| matches!(p, Pending::Prompt | Pending::AppCommand { .. }))
            .count()
    }

    /// `add_user_message` for `prompt`; returns its request id, which Droid
    /// names when the message enters the conversation.
    fn submit(
        &mut self,
        prompt: &str,
        attachments: &[String],
        message_id: Option<String>,
    ) -> Result<String, HarnessError> {
        let images = image_paths(attachments);
        let text = if prompt.trim().is_empty() && images.is_empty() {
            "(no message)"
        } else {
            prompt
        };
        let mut params = json!({
            "messageId": message_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            "text": text,
        });
        // The path refs already ride the prompt text; Droid inlines the
        // images themselves from these.
        if !images.is_empty() {
            params["imagePaths"] = json!(images);
        }
        let id = self.client.request("daemon.add_user_message", params)?;
        self.pending.insert(id.clone(), Pending::Prompt);
        Ok(id)
    }

    async fn steer(&mut self, steer: SteerMessage) -> Result<(), HarnessError> {
        // Settings apply on the live session before the prompt they came
        // with: Droid handles requests in order.
        if let Some(next) = steer.config {
            let changed = next.model != self.request.model
                || next.reasoning != self.request.reasoning
                || catalog::tool_execution_mode(&next.model_options)
                    != catalog::tool_execution_mode(&self.request.model_options)
                || zeron_proto::mission::mission_mode(&next.model_options)
                    != zeron_proto::mission::mission_mode(&self.request.model_options)
                || next.access != self.request.access
                || droid_options(&next.model_options) != droid_options(&self.request.model_options)
                || next.auto_approve != self.request.auto_approve
                || next.plan != self.request.plan;
            self.request.model = next.model;
            self.request.reasoning = next.reasoning;
            self.request.model_options = next.model_options;
            self.request.access = next.access;
            self.request.auto_approve = next.auto_approve;
            self.request.plan = next.plan;
            if changed {
                self.update_settings()?;
            }
            // Mission mode on or off takes `/rewind-conversation` away or
            // gives it back.
            self.readvertise_commands().await?;
        }
        if let Some(command) = super::app_commands::parse(&steer.prompt, self.offer()) {
            // Taken here, so delivered: the engine closes the reply at this
            // boundary and retires the steer, as Droid's echo would have it.
            let old = std::mem::replace(&mut self.assistant, uuid::Uuid::new_v4().to_string());
            self.emit(AgentEvent::Steered {
                assistant_message_id: Some(old),
                next_assistant_message_id: Some(self.assistant.clone()),
            })
            .await?;
            return self.app_command(command).await;
        }
        let id = self.submit(&steer.prompt, &steer.attachments, steer.message_id)?;
        self.deliveries.insert(id.clone());
        if !self.active {
            // Idle: this prompt starts the next turn.
            self.begin();
            self.opener = Some(id);
        }
        Ok(())
    }

    fn begin(&mut self) {
        self.active = true;
        self.awaiting_next = None;
        self.stopping = false;
        self.error = None;
        self.opener = None;
        self.norm.reset();
    }

    /// End the turn in place; `agent_turn_completed` (cancelled) ends it.
    fn stop(&mut self) {
        if !self.active || self.stopping || self.session.is_empty() {
            return;
        }
        self.stopping = true;
        if let Ok(id) = self.client.request("daemon.interrupt_session", json!({})) {
            self.pending.insert(id, Pending::Other("interrupt_session"));
        }
    }

    /// Runtime teardown: stop the turn, give Droid `grace` to confirm.
    pub async fn interrupt(&mut self, grace: Duration) {
        self.dialogs.abort_all();
        if !self.active || self.session.is_empty() {
            return;
        }
        self.stop();
        let _ = tokio::time::timeout(grace, async {
            while self.active {
                let Ok(frame) = self.host.next().await else {
                    break;
                };
                if self.frame(frame).await.is_err() {
                    break;
                }
            }
        })
        .await;
    }

    /// A steer that would have opened the next turn won't: with none left on
    /// its way, the turn that ended before it ends now.
    async fn steer_lost(&mut self) -> Result<(), HarnessError> {
        if self.deliveries.is_empty()
            && let Some(status) = self.awaiting_next.take()
        {
            return self.end(status).await;
        }
        Ok(())
    }

    async fn confirm_delivery(&mut self, request: &str) -> Result<(), HarnessError> {
        if self.deliveries.remove(request) {
            self.awaiting_next = None;
            let old = std::mem::replace(&mut self.assistant, uuid::Uuid::new_v4().to_string());
            self.emit(AgentEvent::Steered {
                assistant_message_id: Some(old),
                next_assistant_message_id: Some(self.assistant.clone()),
            })
            .await?;
        }
        Ok(())
    }
}

/// A dialog still counts while it's open. An answered question has finished;
/// an answered permission counts until Droid settles it, as Factory keeps it
/// (`respondToPermission`, R:104219; deviation 105).
impl Counts for AbortHandle {
    fn counts(&self, prompt: Option<Prompt>) -> bool {
        !self.is_finished() || matches!(prompt, Some(Prompt::Permission { .. }))
    }
}

/// A roster mark counts until Droid settles it.
impl Counts for AgentWaiting {}

/// The attachments Droid inlines as images.
pub(super) fn image_paths(attachments: &[String]) -> Vec<&String> {
    attachments
        .iter()
        .filter(|path| {
            let path = Path::new(path);
            path.is_file()
                && path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| IMAGE_EXTENSIONS.iter().any(|x| e.eq_ignore_ascii_case(x)))
        })
        .collect()
}

/// The chat options that are Droid session settings: its autonomy level and
/// Spec mode model.
fn droid_options(options: &serde_json::Map<String, Value>) -> [Option<&Value>; 3] {
    use zeron_proto::droid_session::{AUTONOMY_OPTION, SPEC_MODEL_OPTION, SPEC_REASONING_OPTION};
    [AUTONOMY_OPTION, SPEC_MODEL_OPTION, SPEC_REASONING_OPTION].map(|key| options.get(key))
}

/// Whether two spellings name one directory (Droid canonicalizes its cwd).
fn same_dir(a: &str, b: &str) -> bool {
    let canonical = |p: &str| std::fs::canonicalize(p).unwrap_or_else(|_| p.into());
    a == b || canonical(a) == canonical(b)
}

/// A Droid `TokenUsage` as the cache split; `None` when it carries no input
/// count (the last call is absent until the first model call).
#[cfg(test)]
mod background_tests;

/// The chat follows the mode and level Droid reports for its own session
/// (B19e, R27 note c).
#[cfg(test)]
mod mode_tests;

#[cfg(test)]
mod watched_tests;
