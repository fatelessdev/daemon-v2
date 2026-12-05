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
use super::stale_prompts::{Open, Prompt, Surface, concurrent_surfaces, surfaces_of};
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
    /// Droid's requests waiting on the person, by request id.
    asking: HashMap<String, Asking>,
    /// The ids this session's last load named (`isRestored`, R:103171).
    restored: std::collections::HashSet<String>,
    /// What decides which of `asking` each session moved on from.
    surfaces: HashMap<String, Surface>,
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
    /// request id, with the session that asked (the agent, or one of its
    /// Task subagents), until Droid settles each.
    marks: HashMap<String, Mark>,
    /// What decides which marks each session moved on from.
    mark_surfaces: HashMap<String, Surface>,
    /// The agents' Task subagents this run follows, with their agent: a
    /// subagent waiting on the person shows on its agent's row (`sGe`,
    /// R:200016).
    agent_children: HashMap<String, String>,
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
            asking: HashMap::new(),
            restored: Default::default(),
            surfaces: HashMap::new(),
            mark_surfaces: HashMap::new(),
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
            marks: HashMap::new(),
            agent_children: HashMap::new(),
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

    fn model_id(&self) -> Option<&str> {
        self.request
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty() && *m != "default")
    }

    /// The level this run asks for: the chat's own (Medium included), else
    /// its access mode's.
    fn autonomy(&self) -> Autonomy {
        if self.request.auto_approve {
            Autonomy::High
        } else {
            Autonomy::of(&self.request.model_options, self.request.access)
        }
    }

    /// The session settings this run asks for.
    fn settings(&self) -> Value {
        let autonomy = self.autonomy().wire();
        let mode = if self.mission_mode() || self.lead() {
            "mission"
        } else if self.request.plan {
            "spec"
        } else {
            "auto"
        };
        let mut settings = json!({"interactionMode": mode, "autonomyLevel": autonomy});
        if let Some(model) = self.model_id() {
            settings["modelId"] = json!(model);
        }
        if let Some(effort) = catalog::effort(self.request.reasoning) {
            settings["reasoningEffort"] = json!(effort);
        }
        // The model Spec mode plans with, as the desktop app's spec model
        // picker sets it (`setSpecModeModelId`).
        if let Some(model) = zeron_proto::droid_session::spec_model(&self.request.model_options) {
            settings["specModeModelId"] = json!(model);
            if let Some(effort) = self
                .request
                .model_options
                .get(zeron_proto::droid_session::SPEC_REASONING_OPTION)
                .and_then(Value::as_str)
            {
                settings["specModeReasoningEffort"] = json!(effort);
            }
        }
        if self.request.mcp.as_ref().is_some_and(|m| m.side_chats_only()) {
            settings["disabledToolIds"] = json!(SUBAGENT_TOOLS);
        }
        if let Some(mode) = self.tool_execution_mode() {
            settings["toolExecutionMode"] = json!(mode);
        }
        settings
    }

    /// The chat is in Mission mode.
    fn mission_mode(&self) -> bool {
        zeron_proto::mission::mission_mode(&self.request.model_options)
    }

    /// What a workstream lead's agents run on: the chat's model and
    /// reasoning picks for them (Factory's workstream settings).
    fn agent_settings(&self) -> mission_v2::AgentSettings {
        mission_v2::AgentSettings::inheriting(
            &self.request.model_options,
            self.model_id(),
            catalog::effort(self.request.reasoning),
        )
    }

    /// The chat is a Missions 2.0 lead.
    fn mission_v2(&self) -> bool {
        zeron_proto::mission::mission_v2(&self.request.model_options)
    }

    /// The session is a workstream's lead: the chat says so, or Droid's tag
    /// does. A lead stays one whichever chat opens it (a search result's
    /// carries no workstream option): nothing in Daemon or Factory turns a
    /// lead back into a plain session.
    fn lead(&self) -> bool {
        self.mission_v2() || mission_v2::is_lead(&self.tags)
    }

    /// The chat's Script mode choice.
    fn tool_execution_mode(&self) -> Option<&'static str> {
        catalog::tool_execution_mode(&self.request.model_options)
    }

    /// [`Self::settings`] for a live session: no Script mode choice is a
    /// return to the model's default (null), which a new session needs no
    /// word for.
    fn update_params(&mut self) -> Value {
        let mut settings = self.settings();
        if self.tool_execution_mode().is_none() {
            settings["toolExecutionMode"] = Value::Null;
        }
        // Entering or leaving Mission mode changes what the session is, as
        // the TUI's enterMissionMode / Exit Mission do.
        if !self.session.is_empty() && self.mission_mode() != self.orchestrator {
            self.tags = if self.mission_mode() {
                self.mission.enter();
                mission::orchestrator_tags(&self.tags, &self.session)
            } else {
                mission::without_tag(&self.tags)
            };
            self.orchestrator = self.mission_mode();
            settings["tags"] = self.tags.clone();
        }
        // Missions 2.0: the session becomes the lead of its own mission, its
        // agents on the chat's picks. A chat without the workstream option
        // that opened a lead leaves its tag, agent picks included, as it is.
        if !self.session.is_empty() && self.mission_v2() {
            let agents = self.agent_settings();
            if !mission_v2::is_lead(&self.tags) || mission_v2::agent_settings(&self.tags) != agents {
                self.tags = mission_v2::lead_tags(&self.tags, &self.session, &agents);
                settings["tags"] = self.tags.clone();
            }
        }
        settings
    }

    /// Zeron's MCP server, added to the session beside the user's own. None
    /// for a session its `droidSession` airgaps (Daemon, Hackbot ADR-0003):
    /// that session has no MCP servers at all.
    fn mcp_servers(&self) -> Option<Value> {
        let airgapped = self
            .request
            .model_options
            .get(zeron_proto::mission::DROID_SESSION_OPTION)
            .is_some_and(|launch| launch["sandboxProfile"] == super::HACKBOT_AIRGAP);
        if airgapped {
            return None;
        }
        let mcp = self.request.mcp.as_ref()?;
        Some(json!([{
            "name": mcp.name,
            "command": mcp.command,
            "args": mcp.args,
            "env": mcp.env,
        }]))
    }

    /// Open the session: resume the stored one, or start fresh — also when
    /// the stored one is gone, with a notice (the engine would otherwise try
    /// the same dead id forever). Returns the session's settings.
    async fn open(&mut self, backlog: &mut Vec<Inbound>) -> Result<Value, HarnessError> {
        if let Some(id) = self.request.resume.clone() {
            let mut params = json!({"sessionId": id});
            if let Some(servers) = self.mcp_servers() {
                params["mcpServers"] = servers;
            }
            match self.host.call("daemon.load_session", params, backlog).await? {
                Ok(loaded) => {
                    self.session = id;
                    self.tags = loaded["settings"]["tags"].clone();
                    if !self.tags.is_array() {
                        self.tags = Value::Array(vec![]);
                    }
                    self.orchestrator = mission::is_orchestrator(&loaded["settings"]);
                    if self.orchestrator {
                        self.mission.enter();
                    }
                    self.loaded_mission = self.mission.loaded(&loaded);
                    // What it already runs in the background, before the
                    // first change frame, as the session store reads it.
                    self.report_processes(&loaded["backgroundProcesses"]);
                    // Its usage so far: a load sends no usage notification,
                    // so its answer is where it's read (R:103077-103081).
                    self.usage(&loaded).await?;
                    // What the session already waits on: Droid doesn't send
                    // it again on a connection it asked, so the load is
                    // where it's read, as the desktop app replays it
                    // (`replayBufferedPermissionOnLoad`, R:103101).
                    let pending = [
                        ("pendingPermissions", "daemon.request_permission"),
                        ("pendingAskUserRequests", "daemon.ask_user"),
                        ("pendingPickOptionsRequests", "daemon.pick_options"),
                    ];
                    // A load makes the session active again (R:103313).
                    self.surfaces.entry(self.session.clone()).or_default().loaded();
                    for (key, method) in pending {
                        for request in loaded[key].as_array().into_iter().flatten() {
                            let own = request["sessionId"].as_str().is_none_or(|s| s == self.session);
                            if let Some(request_id) = request["requestId"].as_str().filter(|_| own) {
                                self.restored.insert(request_id.to_owned());
                                backlog.push(Inbound::Request {
                                    id: request_id.to_owned(),
                                    method: method.to_owned(),
                                    params: request.clone(),
                                });
                            }
                        }
                    }
                    let params = self.update_params();
                    // The session runs on what this run just asked for, not
                    // on what the load answered with before that: reported as
                    // loaded, the chat's model flipped back to the session's
                    // old one and then forward again.
                    let mut settings = loaded["settings"].clone();
                    for key in ["modelId", "reasoningEffort"] {
                        if let Some(asked) = params.get(key).filter(|v| !v.is_null()) {
                            settings[key] = asked.clone();
                        }
                    }
                    self.call("daemon.update_session_settings", params, backlog)
                        .await?;
                    // A resumed session keeps the directory it was created
                    // in; pin it to this run's checkout so edits land where
                    // Zeron tracks them.
                    if let Some(cwd) = loaded["cwd"].as_str()
                        && !same_dir(cwd, &self.request.cwd)
                    {
                        let params = json!({"workingDirectory": self.request.cwd});
                        self.call("daemon.change_working_directory", params, backlog)
                            .await?;
                    }
                    return Ok(settings);
                }
                Err(failure) if failure.not_found() => {
                    self.lost_context = Some(format!(
                        "Droid could not restore session {id}; starting a new session without \
                         the previous context."
                    ));
                    self.request.resume = None;
                }
                Err(failure) => return Err(failed("load_session", &failure)),
            }
        }
        self.trust_folder(backlog).await?;
        let mut params = self.settings();
        if self.mission_mode() {
            params["decompSessionType"] = json!("orchestrator");
            self.orchestrator = true;
            self.mission.enter();
        }
        // A Missions 2.0 lead names its own mission, so its id is chosen
        // here, as Droid's new-mission form does.
        if self.mission_v2() {
            let id = uuid::Uuid::new_v4().to_string();
            params["tags"] = mission_v2::lead_tags(&json!([]), &id, &self.agent_settings());
            params["sessionId"] = json!(id);
        }
        // A session opened for a purpose (an automation's run) starts with
        // the launch fields the desktop app gives it.
        if let Some(Value::Object(launch)) = self
            .request
            .model_options
            .get(zeron_proto::mission::DROID_SESSION_OPTION)
        {
            for (key, value) in launch {
                params[key] = value.clone();
            }
        }
        params["machineId"] = json!("local");
        params["cwd"] = json!(self.request.cwd);
        if let Some(servers) = self.mcp_servers() {
            params["mcpServers"] = servers;
        }
        if params["sandboxProfile"] == super::HACKBOT_AIRGAP {
            params["mcpServers"] = json!([]);
        }
        let opened = self.call("daemon.initialize_session", params, backlog).await?;
        self.session = string(&opened, "sessionId").to_owned();
        if opened["settings"]["tags"].is_array() {
            self.tags = opened["settings"]["tags"].clone();
        }
        if self.session.is_empty() {
            return Err(HarnessError::Protocol(
                "Droid opened a session without an id".into(),
            ));
        }
        Ok(opened["settings"].clone())
    }

    /// A new session's folder trusted first, as the Factory desktop app's
    /// `kOo` (R:845478-845650) does before it starts a session on this
    /// computer, with no dialog (the user, 2026-11-16, 5.24: "Folder trust:
    /// no dialog"; deviation 156): `daemon.check_folder_trust` on the
    /// folder and, where it would ask (`promptRequired`), `daemon.trust_folder`
    /// on its root (`trustRootPath`), as Trust folder does
    /// (`confirmTrustPrompt` R:845632-845645). A check that fails stops the
    /// session with Factory's words ("Unable to verify folder trust. Please
    /// try again.", I:3741-3742), a trust that fails with "Failed to save
    /// trust decision." (I:3746), as nothing goes on in Factory either.
    async fn trust_folder(&mut self, backlog: &mut Vec<Inbound>) -> Result<(), HarnessError> {
        let path = json!({"path": self.request.cwd});
        let checked = match self.host.call("daemon.check_folder_trust", path, backlog).await? {
            Ok(checked) => checked,
            Err(_) => return Err(HarnessError::Protocol(UNVERIFIED_TRUST.into())),
        };
        if checked["promptRequired"] != json!(true) {
            return Ok(());
        }
        let root = checked["trustRootPath"].as_str().filter(|r| !r.is_empty()).unwrap_or(&self.request.cwd);
        let root = json!({"path": root});
        match self.host.call("daemon.trust_folder", root, backlog).await? {
            Ok(_) => Ok(()),
            Err(_) => Err(HarnessError::Protocol(UNSAVED_TRUST.into())),
        }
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

    /// Droid's background processes to Zeron's task list: `snapshot` is its
    /// whole set (`background_processes_changed`, or a load's
    /// `backgroundProcesses`), oldest first, each with the file its output
    /// goes to, as Claude's driver reports its shells. Droid's pid has no
    /// place in the row (`references/factory-deviations.md`, row 132).
    fn report_processes(&self, snapshot: &Value) {
        let processes = super::store::processes(snapshot);
        let mut tasks: Vec<BackgroundTask> = processes
            .iter()
            .map(|process| BackgroundTask {
                id: process.id.clone(),
                command: process.command.clone(),
                description: None,
                started_at: chrono::DateTime::from_timestamp_millis(process.started_at_ms)
                    .unwrap_or_default(),
            })
            .collect();
        tasks.sort_by(|a, b| a.started_at.cmp(&b.started_at).then_with(|| a.id.cmp(&b.id)));
        self.turn.set_background_processes(tasks);
        for process in &processes {
            if let Some(file) = &process.output_file {
                self.turn
                    .set_background_output(&process.id, OutputSource::File(file.into()));
            }
        }
    }

    /// The person stopped one of the session's background processes: Droid
    /// kills it and reports the set without it. A refusal is logged
    /// ([`Pending::Other`]) and the list stays as Droid reports it, as the
    /// TUI only logs a failed kill (`BackgroundTasksPanel.tsx:428`). Sent on
    /// this run's own connection, so it reaches the daemon the session lives
    /// on.
    fn kill_process(&mut self, process: &str) -> Result<(), HarnessError> {
        let id = self.client.request(
            super::store::KILL_BACKGROUND_PROCESS,
            super::store::kill_params(&self.session, process),
        )?;
        self.pending.insert(id, Pending::Other("kill_background_process"));
        Ok(())
    }

    /// Ask for the session's custom commands and skills (the `/` popup).
    fn list_commands(&mut self) -> Result<(), HarnessError> {
        let id = self.client.request("daemon.list_commands", json!({}))?;
        self.pending.insert(id, Pending::Commands);
        let id = self.client.request("daemon.list_skills", json!({}))?;
        self.pending.insert(id, Pending::Skills);
        Ok(())
    }

    /// Tell the engine the model the session runs on when it changes: the
    /// chat then shows Droid's own choice, as the desktop app's model shows
    /// the session's `settings_updated` model (`setModelId`).
    async fn report_model(&mut self, settings: &Value) -> Result<(), HarnessError> {
        let Some(model) = settings["modelId"].as_str().filter(|m| !m.is_empty()) else {
            return Ok(());
        };
        if self.reported_model.as_deref() == Some(model) {
            return Ok(());
        }
        self.reported_model = Some(model.to_owned());
        let update = MissionUpdate::SessionModel {
            model: zeron_proto::mission::WorkerModel {
                model_id: model.to_owned(),
                reasoning_effort: settings["reasoningEffort"].as_str().map(str::to_owned),
            },
        };
        self.emit(AgentEvent::Mission { update }).await
    }

    /// The chat follows the mode and autonomy level its session moved to,
    /// as the desktop app's composer reads them from the session's
    /// `settings_updated` (`applyInteractionSettings`, R:100820-100830; `E9`
    /// R:99340: each field it carries replaces the store's). So an approved
    /// spec that keeps the work in this chat takes the chat out of plan mode
    /// at the level picked (`tool-confirmation.ts:661-697`), and its next
    /// turn doesn't plan again; a new-chat approval leaves the session in
    /// Spec (:651-659), and the chat with it. Told once per change: Droid's
    /// echo of what this run asked for moves nothing.
    async fn follow_mode(&mut self, settings: &Value) -> Result<(), HarnessError> {
        let plan = settings["interactionMode"]
            .as_str()
            .map(|mode| mode == "spec")
            .filter(|plan| *plan != self.request.plan);
        let autonomy = settings["autonomyLevel"]
            .as_str()
            .and_then(Autonomy::from_wire)
            .filter(|level| *level != self.autonomy());
        if plan.is_none() && autonomy.is_none() {
            return Ok(());
        }
        // The run's own settings too, so the next message, sent with the
        // chat's settings as they now are, reads as no change.
        if let Some(plan) = plan {
            self.request.plan = plan;
        }
        if let Some(level) = autonomy {
            self.request
                .model_options
                .insert(zeron_proto::droid_session::AUTONOMY_OPTION.to_owned(), json!(level.wire()));
            self.request.access = level.access();
        }
        let update = MissionUpdate::SessionMode {
            plan,
            autonomy: autonomy.map(|level| level.wire().to_owned()),
        };
        self.emit(AgentEvent::Mission { update }).await
    }

    async fn advertise_commands(&mut self) -> Result<(), HarnessError> {
        let offer = self.offer();
        self.advertised = offer;
        let commands = super::commands::slash_commands(&self.commands, &self.skills, super::app_commands::rows(offer));
        super::chat_commands::advertised(super::daemon_client::port(&self.request.env), &self.session, &commands);
        self.emit(AgentEvent::AvailableCommands { commands }).await
    }

    /// The `/` list sent again when what it offers has changed.
    async fn readvertise_commands(&mut self) -> Result<(), HarnessError> {
        if self.offer() != self.advertised {
            self.advertise_commands().await?;
        }
        Ok(())
    }

    /// The guarded commands offered now: `/create-skill` not while the
    /// session's mission holds it ([`Mission::holds_skill_creation`]);
    /// `/rewind-conversation` not in a mission, Droid 1.0's or a Missions 2.0
    /// lead's, nor in a child chat as the engine stamps it (`nb`'s `e2`,
    /// R:875760, as the window's Rewind button:
    /// apps/zgx/src/plugins/droid/rewind.rs `offered`).
    fn offer(&self) -> super::app_commands::Offer {
        super::app_commands::Offer::of(
            &self.request.model_options,
            self.lead(),
            self.mission.holds_skill_creation(),
        )
    }

    /// One of Factory's app commands in place of a message
    /// ([`super::app_commands`]; the user, 2026-11-16: "run by the engine").
    /// `/compress` and `/handoff` are Droid's `compact_session` on this run's
    /// own connection (no 30 s cap: a summary takes longer), as the desktop
    /// app's `S3` and `ly` call `compactSession(session, instructions)` and
    /// `compactSession(session, instructions, "handoff")` (R:876173-876232),
    /// with no idle check of their own (Droid refuses during a turn).
    /// `/create-skill` asks Droid nothing: the window opens its dialog with
    /// the text (`J1`, R:876335-876342). Nor does `/rewind-conversation`:
    /// the window opens the rewind modal at its list (`nA()`, R:875786-875796,
    /// with its idle check). What each comes to goes to the
    /// session store, for the window to take
    /// ([`super::store::take_app_command`]). An idle session's command is a
    /// turn of its own, so the chat shows it working until it ends.
    async fn app_command(&mut self, command: super::app_commands::AppCommand) -> Result<(), HarnessError> {
        use super::app_commands::AppCommand;
        let port = super::daemon_client::port(&self.request.env);
        let seq = super::store::next_command_seq(port, &self.session);
        let opened = !self.active;
        if opened {
            self.begin();
        }
        let mut noted = zeron_proto::droid_session::AppCommand {
            seq,
            name: command.name().to_owned(),
            running: true,
            ..Default::default()
        };
        match command {
            AppCommand::CreateSkill(_) | AppCommand::RewindConversation => {
                noted.running = false;
                noted.text = match command {
                    AppCommand::CreateSkill(text) => text,
                    _ => None,
                };
                super::store::note_app_command(port, &self.session, noted);
                if opened {
                    self.end(DoneStatus::Completed).await?;
                }
            }
            AppCommand::Compress(instructions) | AppCommand::Handoff(instructions) => {
                let handoff = noted.name == "handoff";
                let params = super::compact_params(&self.session, instructions.as_deref(), handoff);
                let id = self.client.request("daemon.compact_session", params)?;
                self.pending.insert(id, Pending::AppCommand { seq, name: if handoff { "handoff" } else { "compress" }, opened });
                super::store::note_app_command(port, &self.session, noted);
            }
        }
        Ok(())
    }

    /// Droid answered an app command's `compact_session`: how many messages
    /// the summary replaced and, for a handoff, its new session; or why not.
    async fn app_command_done(
        &mut self,
        seq: u64,
        name: &str,
        opened: bool,
        result: Result<Value, Failure>,
    ) -> Result<(), HarnessError> {
        let port = super::daemon_client::port(&self.request.env);
        let mut noted = zeron_proto::droid_session::AppCommand {
            seq,
            name: name.to_owned(),
            ..Default::default()
        };
        match result {
            Ok(answer) => {
                noted.removed = answer["removedCount"].as_u64();
                noted.new_session = answer["newSessionId"].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
            }
            Err(failure) => noted.error = Some(failure.message),
        }
        super::store::note_app_command(port, &self.session, noted);
        if opened && self.active {
            self.end(DoneStatus::Completed).await?;
        }
        Ok(())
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

    fn update_settings(&mut self) -> Result<(), HarnessError> {
        let params = self.update_params();
        let id = self
            .client
            .request("daemon.update_session_settings", params)?;
        self.pending
            .insert(id, Pending::Other("update_session_settings"));
        Ok(())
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

    /// Listen to an agent's or worker's own session, as the Factory desktop
    /// app does when it shows one: its stream comes to this run. A
    /// mission worker's requests come with it, for Mission Control to ask.
    /// A workstream agent's requests are the agent's own: this run only
    /// marks the roster while one waits, and the agent's chat (or the
    /// session store, with no chat open) asks the person, as the desktop
    /// app answers one from the agent's view (`gYd`, R:864345).
    fn watch(&mut self, session: &str, title: &str, agent: bool) -> Result<(), HarnessError> {
        if session.is_empty() || session == self.session || self.watched.contains_key(session) {
            return Ok(());
        }
        self.watched.insert(session.to_owned(), title.to_owned());
        if agent {
            self.agents.insert(session.to_owned());
            self.client.observe(session);
        }
        let id = self
            .client
            .request("daemon.load_session", json!({"sessionId": session}))?;
        self.pending.insert(id, Pending::Other("load_session"));
        Ok(())
    }

    /// Listen to a Task child's own session (its history comes with the
    /// load), as the desktop app's Subagents panel does.
    fn watch_child(&mut self, child: &str, tool_use: &str) -> Result<(), HarnessError> {
        if uuid::Uuid::parse_str(child).is_err()
            || tool_use.is_empty()
            || self.children.contains_key(child)
        {
            return Ok(());
        }
        self.children
            .insert(child.to_owned(), super::subagent::DaemonChild::new(child, tool_use));
        let id = self
            .client
            .request("daemon.load_session", json!({"sessionId": child}))?;
        self.pending.insert(id, Pending::Child(child.to_owned()));
        Ok(())
    }

    /// One page of the daemon's workstream sessions, for a resumed lead's
    /// agents.
    fn list_agents(&mut self, end_before: Option<Value>) -> Result<(), HarnessError> {
        let mut params = json!({
            "limit": 100,
            "filter": {"missionSessions": true, "missionVersion": "v2"},
        });
        let end_before_sent = end_before.clone();
        if let Some(cursor) = end_before {
            params["endBefore"] = cursor;
        }
        let id = self.client.request("daemon.list_available_sessions", params)?;
        self.pending.insert(id, Pending::Agents(end_before_sent));
        Ok(())
    }

    /// A lead's new agent (its `SpawnAgent` result) or a mission's new
    /// worker: watch it.
    fn watch_spawned(&mut self, n: &Value) -> Result<(), HarnessError> {
        match string(n, "type") {
            "tool_result" if n["isError"] != true => {
                let spawned = self.norm.tool(string(n, "toolUseId")).and_then(|(name, input)| {
                    super::daemon_client::spawned_agent(name, input, &n["content"])
                });
                if let Some((agent, title)) = spawned {
                    self.watch(&agent, &title, true)?;
                }
            }
            "mission_worker_started" => {
                let worker = string(n, "workerSessionId").to_owned();
                self.watch(&worker, "", false)?;
            }
            _ => {}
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

    /// Mission Control's command, sent to the live session.
    fn mission_command(&mut self, command: MissionCommand) -> Result<(), HarnessError> {
        if self.session.is_empty() {
            return Ok(());
        }
        const WORKSTREAM: &str = "Workstream";
        const MISSION_CONTROL: &str = "Mission Control";
        let (surface, method, params) = match command {
            MissionCommand::KillWorker { worker_session_id } => (
                MISSION_CONTROL,
                "daemon.kill_worker_session",
                json!({"workerSessionId": worker_session_id}),
            ),
            MissionCommand::InterruptWorker { worker_session_id } => (
                MISSION_CONTROL,
                "daemon.interrupt_session",
                json!({"sessionId": worker_session_id}),
            ),
            MissionCommand::MessageWorker { worker_session_id, text } => (
                MISSION_CONTROL,
                "daemon.add_user_message",
                json!({"sessionId": worker_session_id, "text": text}),
            ),
            MissionCommand::Settings { settings } => (
                MISSION_CONTROL,
                "daemon.update_session_settings",
                json!({"missionSettings": settings}),
            ),
            // As the desktop app renames a session (`droidActions.ts`); an
            // agent stops and archives as its own chat (docs/adr/0004).
            MissionCommand::RenameAgent { agent_session_id, title } => (
                WORKSTREAM,
                "daemon.rename_session",
                json!({"sessionId": agent_session_id, "title": title}),
            ),
        };
        self.mission_commands.push_back((surface, method, params));
        self.next_mission_command()
    }

    fn next_mission_command(&mut self) -> Result<(), HarnessError> {
        if self.mission_inflight {
            return Ok(());
        }
        let Some((surface, method, params)) = self.mission_commands.pop_front() else {
            return Ok(());
        };
        let id = self.client.request(method, params)?;
        self.pending.insert(
            id,
            Pending::Mission {
                surface,
                method: method.trim_start_matches("daemon."),
            },
        );
        self.mission_inflight = true;
        Ok(())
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

    async fn frame(&mut self, frame: Inbound) -> Result<(), HarnessError> {
        // A dialog goes with the session that asked, which isn't always this
        // run's: an orchestrator asks for its workers.
        if let Inbound::Notification { session, notification } = &frame {
            let asker = session.clone().unwrap_or_else(|| self.session.clone());
            self.settle_dialogs(&asker, notification);
        }
        match frame {
            Inbound::Response { id, result } => self.response(&id, result).await,
            Inbound::Request { id, method, params } => self.request(id, &method, &params),
            // A watched Task child's own traffic: into its chip's doc; its
            // turn's end settles the chip.
            Inbound::Notification {
                session: Some(session),
                notification,
            } if self.children.contains_key(&session) => {
                let child = self.children.get_mut(&session).expect("checked");
                let (events, ended) = child.notification(&notification);
                for event in events {
                    self.emit(event).await?;
                }
                if ended {
                    self.children.remove(&session);
                }
                Ok(())
            }
            // An agent's subagent: only its settling matters here.
            Inbound::Notification {
                session: Some(session),
                notification,
            } if self.agent_children.contains_key(&session) => {
                self.settle_marks(&session, &notification).await;
                Ok(())
            }
            // A watched agent's or worker's own traffic reaches the mission
            // tagged with its session.
            Inbound::Notification {
                session: Some(session),
                notification,
            } if session != self.session && self.watched.contains_key(&session) => {
                if self.agents.contains(&session) {
                    self.settle_marks(&session, &notification).await;
                    // A Task subagent of the agent: Droid sends its requests
                    // to no one until something loads it, as the desktop app
                    // loads each child it hears of (R:101843). This run
                    // follows it to mark the agent's row; the session store
                    // holds what it asks.
                    if string(&notification, "type") == "child_session_available"
                        && let Some(child) = notification["childSessionId"].as_str().filter(|c| !c.is_empty())
                    {
                        self.follow_agent_child(child, &session)?;
                    }
                }
                let relayed = json!({
                    "type": "mission_worker_notification",
                    "workerSessionId": session,
                    "notification": notification,
                });
                self.notification(&relayed).await
            }
            // Only this session's traffic (streamed tool calls name none).
            Inbound::Notification {
                session: Some(session),
                ..
            } if session != self.session => Ok(()),
            Inbound::Notification { notification, .. } => self.notification(&notification).await,
        }
    }

    async fn response(&mut self, id: &str, result: Result<Value, Failure>) -> Result<(), HarnessError> {
        let Some(pending) = self.pending.remove(id) else {
            return Ok(());
        };
        match (pending, result) {
            (Pending::Prompt, Ok(_)) | (Pending::Other(_), Ok(_)) => {}
            (Pending::Prompt, Err(failure)) => {
                let message = format!("Droid could not take the message: {}", failure.message);
                self.deliveries.remove(id);
                if self.active && self.opener.as_deref() == Some(id) {
                    // The turn this prompt would have opened never began.
                    self.error = Some(message);
                    return self.end(DoneStatus::Errored).await;
                }
                self.emit(AgentEvent::Error { message }).await?;
                self.steer_lost().await?;
            }
            (Pending::Context, Ok(stats)) => self.usage(&stats).await?,
            (Pending::Context, Err(_)) => {}
            (Pending::Commands, Ok(listed)) => {
                self.commands = listed;
                self.advertise_commands().await?;
            }
            (Pending::Skills, Ok(listed)) => {
                self.skills = listed;
                self.advertise_commands().await?;
            }
            (Pending::Commands | Pending::Skills, Err(failure)) => {
                tracing::warn!(target: "zeron_harness::droid", code = failure.code, "listing commands: {}", failure.message);
                // The app's own rows stand without Droid's.
                self.advertise_commands().await?;
            }
            (Pending::AppCommand { seq, name, opened }, result) => {
                self.app_command_done(seq, name, opened, result).await?;
            }
            (Pending::Agents(sent), Ok(listing)) => {
                for (agent, title) in super::daemon_client::lead_agents(&listing, &self.session) {
                    self.watch(&agent, &title, true)?;
                }
                // A cursor that doesn't move would page forever (R:855503).
                if listing["hasMore"] == true
                    && !listing["nextCursor"].is_null()
                    && sent.as_ref() != Some(&listing["nextCursor"])
                {
                    self.list_agents(Some(listing["nextCursor"].clone()))?;
                }
            }
            (Pending::Child(child), Ok(loaded)) => {
                if let Some(state) = self.children.get_mut(&child) {
                    for event in state.loaded(&loaded) {
                        self.emit(event).await?;
                    }
                }
            }
            (Pending::Child(child), Err(failure)) => {
                tracing::warn!(target: "zeron_harness::droid", %child, code = failure.code, "loading a subagent: {}", failure.message);
            }
            (Pending::Agents(_), Err(failure)) => {
                tracing::warn!(target: "zeron_harness::droid", code = failure.code, "listing the lead's agents: {}", failure.message);
            }
            (Pending::Mission { surface, method }, result) => {
                if let Err(failure) = result {
                    tracing::warn!(target: "zeron_harness::droid", %method, code = failure.code, "{}", failure.message);
                    self.emit(AgentEvent::Error {
                        message: format!("{surface}: {method} failed: {}", failure.message),
                    })
                    .await?;
                }
                self.mission_inflight = false;
                self.next_mission_command()?;
            }
            (Pending::Other(method), Err(failure)) => {
                tracing::warn!(target: "zeron_harness::droid", %method, code = failure.code, "{}", failure.message);
                if method == "update_session_settings" {
                    self.emit(AgentEvent::Error {
                        message: format!("Droid kept its previous settings: {}", failure.message),
                    })
                    .await?;
                }
            }
        }
        Ok(())
    }

    /// `session`'s frame settled some of its dialogs: Droid said so (timed
    /// out, answered elsewhere, or the turn ended), or its working state moved
    /// ([`super::stale_prompts`]). Their cards close; nothing answers them.
    fn settle_dialogs(&mut self, session: &str, n: &Value) {
        let kind = string(n, "type");
        let settled: Vec<String> = match kind {
            "permission_resolved" | "ask_user_resolved" => resolved_requests(n),
            "droid_working_state_changed" => {
                self.asking.retain(|_, asking| asking.counts());
                let open: Vec<Open> = self
                    .asking
                    .iter()
                    .filter(|(_, asking)| asking.session == session)
                    .filter_map(|(id, asking)| Some(Open { id, prompt: asking.prompt?, restored: asking.restored }))
                    .collect();
                let relayed_here = self
                    .asking
                    .values()
                    .filter(|asking| asking.session != session && asking.surfaces.iter().any(|s| s == session))
                    .count();
                self.surfaces
                    .entry(session.to_owned())
                    .or_default()
                    .settled(string(n, "newState"), &open, relayed_here)
                    .into_iter()
                    .map(str::to_owned)
                    .collect()
            }
            "session_inactivity" | "session_process_exited" => {
                self.surfaces.entry(session.to_owned()).or_default().went_inactive();
                return;
            }
            _ => return,
        };
        let mut touched = vec![session.to_owned()];
        for id in settled {
            if let Some(asking) = self.asking.remove(&id) {
                asking.task.abort();
                touched.extend(asking.surfaces);
            }
        }
        // `clearDrainedConcurrentPromptMarkers`, when Droid names one (R:101687).
        if kind != "droid_working_state_changed" {
            for surface in touched {
                let pending = self.asking.values().any(|asking| {
                    asking.counts() && (asking.session == surface || asking.surfaces.contains(&surface))
                });
                if !pending {
                    self.surfaces.entry(surface).or_default().drained();
                }
            }
        }
    }

    /// Keep a dialog for one of Droid's requests until it's settled.
    fn keep_asking(&mut self, id: String, method: &str, params: &Value, task: AbortHandle) {
        // Another session's request (a subagent's, a worker's) goes with that
        // session's state, not this one's.
        let session = params["sessionId"].as_str().unwrap_or(&self.session).to_owned();
        let prompt = Prompt::of(method, params, &session);
        let restored = self.restored.remove(&id);
        let surfaces = surfaces_of(prompt, &session, params);
        // It asks, so it's loaded (`markSessionActive`, R:103313).
        self.surfaces.entry(session.clone()).or_default().loaded();
        self.asking.insert(id, Asking { session, task, prompt, restored, surfaces });
        // `markConcurrentPermissionSurfaces`, as a permission arrives (R:102187).
        let permissions: Vec<&[String]> = self.asking.values().map(|asking| asking.surfaces.as_slice()).collect();
        for surface in concurrent_surfaces(&permissions) {
            self.surfaces.entry(surface).or_default().mark_concurrent();
        }
    }

    async fn notification(&mut self, n: &Value) -> Result<(), HarnessError> {
        self.watch_spawned(n)?;
        if let Some(events) = self.mission.notification(&self.session, n) {
            for event in events {
                self.emit(event).await?;
            }
            // The mission took `/create-skill` away or gave it back.
            self.readvertise_commands().await?;
            // Usage also measures the context, below.
            if string(n, "type") != "session_token_usage_changed" {
                return Ok(());
            }
        }
        match string(n, "type") {
            "create_message" => {
                let message = &n["message"];
                match string(message, "role") {
                    "user" => {
                        if let Some(request) = n["requestId"].as_str() {
                            self.confirm_delivery(request).await?;
                        }
                    }
                    "assistant" if self.active => {
                        for event in self.norm.message(message) {
                            if self.shows(&event) {
                                self.emit(event).await?;
                            }
                        }
                    }
                    _ => {}
                }
            }
            kind @ ("assistant_text_delta" | "thinking_text_delta") if self.active => {
                for event in self.norm.delta(n, kind == "thinking_text_delta") {
                    if self.shows(&event) {
                        self.emit(event).await?;
                    }
                }
            }
            "tool_call" => self.norm.tool_streaming(n),
            // Droid took back the reply it was streaming (a retried or
            // fallen-back attempt): it comes off the transcript.
            "assistant_message_retracted" if self.active => {
                if let Some(event) = self.norm.retract(string(n, "messageId")) {
                    self.emit(event).await?;
                }
            }
            "tool_result" if self.active => {
                for event in self.norm.tool_result(n) {
                    self.emit(event).await?;
                }
            }
            "spec_handoff_session_created" => permission::store_spec_handoff(
                &self.session,
                permission::SpecHandoff {
                    new_session_id: string(n, "newSessionId").to_owned(),
                    initial_prompt: string(n, "initialPrompt").to_owned(),
                },
            ),
            "child_session_available" => {
                let (child, tool_use) = (string(n, "childSessionId"), string(n, "toolUseId"));
                self.watch_child(child, tool_use)?;
            }
            "droid_working_state_changed" => {
                if string(n, "newState") == "idle" {
                    self.turn
                        .set_background(n["backgroundWork"].as_u64().unwrap_or(0) as usize);
                } else if !self.active {
                    // A wake: Droid resumed on its own (background work
                    // ended, or a message the run didn't send, such as the
                    // Plan tab's comments). The host hears it as the wake it
                    // is ([`TurnControl::note_wake`]), so a parked run takes
                    // the turn, its questions included (R26 item 7).
                    self.turn.note_wake();
                    self.begin();
                    self.assistant = uuid::Uuid::new_v4().to_string();
                    self.started().await?;
                }
            }
            "background_processes_changed" => self.report_processes(n),
            "agent_turn_completed" if self.active => self.completed(n).await?,
            "error" => {
                let message = string(n, "message").trim().to_owned();
                if self.active {
                    // Shown if it ends the turn; one Droid recovered from is not.
                    self.error = Some(message).filter(|m| !m.is_empty());
                } else if !message.is_empty() {
                    self.emit(AgentEvent::Error { message }).await?;
                }
            }
            "queued_messages_discarded" => {
                if let Some(request) = n["requestId"].as_str() {
                    self.deliveries.remove(request);
                }
                self.steer_lost().await?;
            }
            // The daemon unloaded the session (`session_inactivity`,
            // `session_process_exited`, `session_closed`,
            // `session_unsubscribed`; the desktop app marks it not loaded).
            "session_inactivity" | "session_process_exited" | "session_closed"
            | "session_unsubscribed" => {
                tracing::info!(target: "zeron_harness::droid", session = %self.session, kind = string(n, "type"), "Droid's daemon let the session go");
                if self.active {
                    self.error = Some("Droid's session ended during the turn.".into());
                    self.end(DoneStatus::Errored).await?;
                }
                self.unloaded = true;
            }
            // Droid backing off a failed model call: the turn stays visibly
            // alive, and the session store shows Factory's passing "Retrying
            // the model request" line ([`super::store`]) until it moves again.
            "llm_retry" if self.active => {
                let attempt = n["attempt"].as_u64().unwrap_or(1);
                tracing::info!(target: "zeron_harness::droid", attempt, reason = string(n, "reason"), "model retry");
                self.emit(AgentEvent::ReasoningDelta {
                    text: String::new(),
                })
                .await?;
            }
            // Droid's model-written title; its first-message stand-in and a
            // manual rename are not titles to adopt.
            "session_title_updated" if string(n, "updateType") == "llm_generated" => {
                let title = string(n, "title").trim();
                if !title.is_empty() {
                    self.emit(AgentEvent::SessionTitle {
                        title: title.to_owned(),
                    })
                    .await?;
                }
            }
            "session_token_usage_changed" => self.usage(n).await?,
            "settings_updated" => {
                let settings = &n["settings"];
                if let Some(model) = settings["modelId"].as_str() {
                    // Another model, another window.
                    if model != self.model {
                        self.model = model.to_owned();
                        self.ask_window();
                    }
                }
                self.report_model(settings).await?;
                if settings["tags"].is_array() {
                    self.tags = settings["tags"].clone();
                    self.orchestrator = mission::is_orchestrator(settings);
                    // A Missions 2.0 lead's tag holds `/rewind-conversation`.
                    self.readvertise_commands().await?;
                }
                if self.orchestrator
                    && let Some(event) = mission::settings(&settings["missionSettings"])
                {
                    self.emit(event).await?;
                }
                self.follow_mode(settings).await?;
            }
            _ => {}
        }
        Ok(())
    }

    /// The ring's and the cache row's figures in one of Droid's usage
    /// frames ([`super::usage`]).
    async fn usage(&self, frame: &Value) -> Result<(), HarnessError> {
        for event in super::usage::read(frame) {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Asks Droid for the context breakdown, whose answer gives the ring its
    /// window (the model's compaction limit) and the latest call's count:
    /// at the start of a run, as the model changes, and after each turn, so
    /// the window is known from the first message and follows the model.
    fn ask_window(&mut self) {
        if let Ok(id) = self.client.request("daemon.get_context_breakdown", json!({})) {
            self.pending.insert(id, Pending::Context);
        }
    }

    async fn completed(&mut self, n: &Value) -> Result<(), HarnessError> {
        let usage = &n["tokenUsage"];
        if let (Some(input), Some(output)) = (usage["inputTokens"].as_u64(), usage["outputTokens"].as_u64()) {
            self.emit(AgentEvent::Usage {
                input_tokens: input + usage["cacheReadTokens"].as_u64().unwrap_or(0),
                output_tokens: output,
            })
            .await?;
        }
        let (status, error) = terminal(string(n, "reason"), self.error.take(), self.stopping);
        if status == DoneStatus::Completed && !self.deliveries.is_empty() {
            // A prompt reached Droid after this turn ended: it runs as the
            // next turn, which is still this run's. Should it never land
            // (refused, or dropped from the queue), the turn ends after all.
            self.norm.reset();
            self.awaiting_next = Some(status);
            return Ok(());
        }
        self.error = error;
        self.end(status).await
    }

    async fn end(&mut self, status: DoneStatus) -> Result<(), HarnessError> {
        self.active = false;
        self.awaiting_next = None;
        self.first = false;
        self.stopping = false;
        self.deliveries.clear();
        let error = self.error.take();
        self.emit(AgentEvent::Done {
            status,
            result: None,
            error,
            session_id: Some(self.session.clone()),
        })
        .await?;
        self.norm.reset();
        self.ask_window();
        Ok(())
    }

    /// Droid settled an agent's request (answered in the agent's chat,
    /// timed out, or its turn ended): its roster mark goes, or moves to the
    /// agent's next open request.
    async fn settle_marks(&mut self, session: &str, n: &Value) {
        let settled: Vec<String> = match string(n, "type") {
            "permission_resolved" | "ask_user_resolved" => resolved_requests(n),
            // A turn's end settles what it asked.
            "agent_turn_completed" => self
                .marks
                .iter()
                .filter(|(_, mark)| mark.origin == session)
                .map(|(id, _)| id.clone())
                .collect(),
            // Droid 1.0.0 says nothing else when a question is settled
            // ([`super::stale_prompts`]).
            "droid_working_state_changed" => {
                let open: Vec<Open> = self
                    .marks
                    .iter()
                    .filter(|(_, mark)| mark.origin == session)
                    .map(|(id, mark)| Open { id, prompt: mark.prompt, restored: false })
                    .collect();
                let relayed_here = self
                    .marks
                    .values()
                    .filter(|mark| mark.origin != session && mark.surfaces.iter().any(|s| s == session))
                    .count();
                self.mark_surfaces
                    .entry(session.to_owned())
                    .or_default()
                    .settled(string(n, "newState"), &open, relayed_here)
                    .into_iter()
                    .map(str::to_owned)
                    .collect()
            }
            "session_inactivity" | "session_process_exited" => {
                self.mark_surfaces.entry(session.to_owned()).or_default().went_inactive();
                return;
            }
            _ => return,
        };
        let mut cleared = None;
        let mut touched = vec![session.to_owned()];
        for id in settled {
            if let Some(mark) = self.marks.remove(&id) {
                touched.extend(mark.surfaces);
                cleared = Some(mark.waiting);
            }
        }
        // `clearDrainedConcurrentPromptMarkers`, when Droid names one (R:101687).
        if matches!(string(n, "type"), "permission_resolved" | "ask_user_resolved") {
            for surface in touched {
                let pending = self.marks.values().any(|mark| mark.origin == surface || mark.surfaces.contains(&surface));
                if !pending {
                    self.mark_surfaces.entry(surface).or_default().drained();
                }
            }
        }
        let Some(cleared) = cleared else {
            return;
        };
        let next = self
            .marks
            .values()
            .map(|mark| &mark.waiting)
            .filter(|m| m.agent == cleared.agent)
            .min_by_key(|m| m.since_ms)
            .cloned();
        match next {
            Some(next) => next.set().await,
            None => cleared.clear().await,
        }
    }

    /// A workstream agent's request, or one of its subagent's, that this
    /// run observes: the roster shows the agent waiting on the person until
    /// Droid settles it. Nothing here answers it.
    fn mark(&mut self, id: &str, method: &str, params: &Value) {
        let attention = match method {
            "daemon.request_permission" => AgentAttention::Permission,
            "daemon.ask_user" => AgentAttention::Question,
            _ => return,
        };
        let Some(waiting) = self.agent_waiting(params, attention) else {
            return;
        };
        let origin = params["sessionId"].as_str().unwrap_or_default().to_owned();
        let Some(prompt) = Prompt::of(method, params, &origin) else {
            return;
        };
        // It asks, so it's loaded (`markSessionActive`, R:103313).
        self.mark_surfaces.entry(origin.clone()).or_default().loaded();
        let surfaces = surfaces_of(Some(prompt), &origin, params);
        self.marks.insert(id.to_owned(), Mark { origin, waiting: waiting.clone(), prompt, surfaces });
        // `markConcurrentPermissionSurfaces`, as a permission arrives (R:102187).
        let permissions: Vec<&[String]> = self.marks.values().map(|mark| mark.surfaces.as_slice()).collect();
        for surface in concurrent_surfaces(&permissions) {
            self.mark_surfaces.entry(surface).or_default().mark_concurrent();
        }
        self.dialogs.spawn(async move { waiting.set().await });
    }

    /// Follow one of an agent's Task subagents, observing only.
    fn follow_agent_child(&mut self, child: &str, agent: &str) -> Result<(), HarnessError> {
        if self.agent_children.contains_key(child) || child == self.session {
            return Ok(());
        }
        self.agent_children.insert(child.to_owned(), agent.to_owned());
        self.client.observe(child);
        let id = self.client.request("daemon.load_session", json!({"sessionId": child}))?;
        self.pending.insert(id, Pending::Other("load_session"));
        Ok(())
    }

    /// A workstream agent's prompt (`agentSessionId`): the roster shows the
    /// agent waiting on the person while it's open.
    fn agent_waiting(&self, params: &Value, attention: AgentAttention) -> Option<AgentWaiting> {
        let agent = params["agentSessionId"].as_str().filter(|s| !s.is_empty())?;
        Some(AgentWaiting {
            tx: self.tx.clone(),
            agent: agent.to_owned(),
            attention,
            summary: permission::attention_summary(params, attention),
            since_ms: chrono::Utc::now().timestamp_millis(),
        })
    }

    /// Answer one of Droid's requests, asking the person when it must.
    fn request(&mut self, id: String, method: &str, params: &Value) -> Result<(), HarnessError> {
        // An agent's request names its own session; it's labelled with the
        // agent.
        let agent_params;
        // A subagent's request shows on its agent's row.
        let asker = params["sessionId"].as_str().map(|s| self.agent_children.get(s).map_or(s, String::as_str));
        let params = match asker.and_then(|s| self.watched.get_key_value(s)) {
            Some((agent, title)) if *agent != self.session => {
                let mut labelled = params.clone();
                labelled["agentSessionId"] = json!(agent);
                labelled["agentTitle"] = json!(title);
                agent_params = labelled;
                &agent_params
            }
            _ => params,
        };
        // A workstream agent's request is answered in the agent's own view,
        // as the desktop app answers it (R:864345-864377): the agent's chat
        // or its session store asks, and this run only marks the roster.
        if let Some(agent) = params["agentSessionId"].as_str()
            && self.agents.contains(agent)
        {
            self.mark(&id, method, params);
            return Ok(());
        }
        let input = self.input.clone();
        match method {
            "daemon.request_permission" => {
                match permission::decide(params, false) {
                    Decision::Answer(answer) => self.client.reply(&id, answer),
                    Decision::Ask { mut question, choices } => {
                        permission::label_agent(params, std::slice::from_mut(&mut question));
                        let Some(input) = input else {
                            return self.client.reply(&id, permission::cancel());
                        };
                        let answers = (input)(vec![question.clone()]);
                        let client = self.client.clone();
                        let reply_to = id.clone();
                        let waiting = self.agent_waiting(params, AgentAttention::Permission);
                        let task = self.dialogs.spawn(async move {
                            if let Some(waiting) = &waiting {
                                waiting.set().await;
                            }
                            let answers = answers.await.unwrap_or_default();
                            let _ = client.reply(&reply_to, choices.answer(&question, &answers));
                            if let Some(waiting) = waiting {
                                waiting.clear().await;
                            }
                        });
                        self.keep_asking(id, method, params, task);
                        Ok(())
                    }
                }
            }
            "daemon.ask_user" => {
                let mut questions = permission::ask_user_questions(params);
                permission::label_agent(params, &mut questions);
                let Some(input) = input.filter(|_| !questions.is_empty()) else {
                    return self.client.reply(&id, permission::ask_user_result(&questions, &[]));
                };
                let answers = (input)(questions.clone());
                let client = self.client.clone();
                let reply_to = id.clone();
                let waiting = self.agent_waiting(params, AgentAttention::Question);
                let task = self.dialogs.spawn(async move {
                    if let Some(waiting) = &waiting {
                        waiting.set().await;
                    }
                    let answers = answers.await.unwrap_or_default();
                    let _ = client.reply(&reply_to, permission::ask_user_result(&questions, &answers));
                    if let Some(waiting) = waiting {
                        waiting.clear().await;
                    }
                });
                self.keep_asking(id, method, params, task);
                Ok(())
            }
            "daemon.pick_options" => {
                let (question, rows) = permission::pick_question(params);
                let Some(input) = input.filter(|_| !rows.is_empty()) else {
                    return self.client.reply(&id, permission::pick_result(&rows, &[]));
                };
                let answers = (input)(vec![question]);
                let client = self.client.clone();
                let reply_to = id.clone();
                let task = self.dialogs.spawn(async move {
                    let answers = answers.await.unwrap_or_default();
                    let _ = client.reply(&reply_to, permission::pick_result(&rows, &answers));
                });
                self.keep_asking(id, method, params, task);
                Ok(())
            }
            other => self.client.reply_unknown(&id, other),
        }
    }
}

/// A dialog open for one of Droid's requests.
struct Asking {
    /// The session that asked.
    session: String,
    task: AbortHandle,
    prompt: Option<Prompt>,
    restored: bool,
    /// A permission's surfaces ([`surfaces_of`]).
    surfaces: Vec<String>,
}

impl Asking {
    /// Whether it still counts as open. An answered question has finished; an
    /// answered permission counts until Droid settles it, as Factory keeps it
    /// (`respondToPermission`, R:104219; deviation 105).
    fn counts(&self) -> bool {
        !self.task.is_finished() || matches!(self.prompt, Some(Prompt::Permission { .. }))
    }
}

/// A roster mark for an agent's open request.
struct Mark {
    /// The session that asked: the agent, or one of its Task subagents.
    origin: String,
    waiting: AgentWaiting,
    prompt: Prompt,
    /// A permission's surfaces ([`surfaces_of`]).
    surfaces: Vec<String>,
}

/// The requests a settling frame names: `permission_resolved {requestId}`,
/// `ask_user_resolved {requestIds}`.
fn resolved_requests(n: &Value) -> Vec<String> {
    let one = n["requestId"].as_str();
    let many = n["requestIds"].as_array().into_iter().flatten().filter_map(Value::as_str);
    one.into_iter().chain(many).map(str::to_owned).collect()
}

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
mod background_tests {
    use super::*;
    use super::super::daemon_client::tests::fake_daemon;

    const WAIT: Duration = Duration::from_secs(10);

    fn request(resume: Option<&str>) -> RunRequest {
        RunRequest {
            code_mode: false,
            zeron_mcp_only: false,
            system_instructions: None,
            disable_native_subagents: false,
            mcp: None,
            prompt: "hi".into(),
            harness: None,
            model: None,
            reasoning: None,
            model_options: serde_json::Map::new(),
            cwd: ".".into(),
            sandbox: zeron_proto::SandboxLevel::WorkspaceWrite,
            auto_approve: false,
            access: Default::default(),
            plan: false,
            attachments: Vec::new(),
            worktree: None,
            resume: resume.map(str::to_owned),
            env: Default::default(),
            extra_mcp: Vec::new(),
        }
    }

    /// A run on the fake daemon on `port`, and the stream of what it emits.
    async fn runner(port: u16, resume: Option<&str>) -> (Runner, mpsc::Receiver<Result<AgentEvent, HarnessError>>) {
        let host = DaemonHost::open(port).await.unwrap();
        let (tx, rx) = mpsc::channel(256);
        (Runner::new(host, tx, request(resume)), rx)
    }

    /// Droid's snapshot of two processes, the newer one first and writing
    /// to `output` (the shape `background_processes_changed` and a load's
    /// `backgroundProcesses` share).
    fn snapshot(output: &Path) -> Value {
        json!({"capturedAtMs": 5_000, "processes": [
            {"id": "tool-2", "pid": 42, "command": "npm run dev", "startedAtMs": 2_000,
             "toolUseId": "tool-2", "outputFile": output.to_string_lossy()},
            {"id": "tool-1", "pid": 41, "command": "cargo watch", "startedAtMs": 1_000},
        ]})
    }

    fn task(id: &str, command: &str, started_ms: i64) -> BackgroundTask {
        BackgroundTask {
            id: id.into(),
            command: command.into(),
            description: None,
            started_at: chrono::DateTime::from_timestamp_millis(started_ms).unwrap(),
        }
    }

    fn output_file() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("dev.log");
        std::fs::write(&output, "ready on :3000\n").unwrap();
        (dir, output)
    }

    #[tokio::test]
    async fn a_change_frame_lists_the_processes_and_an_empty_one_clears_them() {
        let port = fake_daemon(|_| vec![]).await;
        let (mut runner, _events) = runner(port, None).await;
        let (_dir, output) = output_file();
        let mut frame = snapshot(&output);
        frame["type"] = json!("background_processes_changed");
        runner.notification(&frame).await.unwrap();

        let listed = runner.turn.watch_background_processes().borrow().clone();
        assert_eq!(listed, vec![task("tool-1", "cargo watch", 1_000), task("tool-2", "npm run dev", 2_000)]);
        let tail = runner.turn.background_output("tool-2").unwrap();
        assert!(tail.text.contains("ready on :3000"), "{tail:?}");
        assert!(runner.turn.background_output("tool-1").unwrap().text.is_empty());

        let empty = json!({"type": "background_processes_changed", "capturedAtMs": 6_000, "processes": []});
        runner.notification(&empty).await.unwrap();
        assert!(runner.turn.watch_background_processes().borrow().is_empty());
        assert!(runner.turn.background_output("tool-2").is_none());
    }

    /// Droid's usage reaches the ring and the cache row from each of its
    /// three frames (a reopened session's load, a usage notification, the
    /// breakdown's answer; what each says is [`super::usage`]'s), and the
    /// window is asked for again as the model changes, not on the same one.
    #[tokio::test]
    async fn droids_usage_reaches_the_ring_from_each_frame_and_the_window_follows_the_model() {
        let usage = json!({
            "tokenUsage": {"inputTokens": 80, "cacheReadTokens": 900, "cacheCreationTokens": 0, "outputTokens": 9},
            "lastCallTokenUsage": {"inputTokens": 225_216, "outputTokens": 619, "cacheReadTokens": 1_000},
        });
        let mut loaded = usage.clone();
        loaded["settings"] = json!({});
        let (calls_tx, mut calls) = mpsc::unbounded_channel::<String>();
        let port = fake_daemon(move |frame| {
            let method = frame["method"].as_str().unwrap().to_owned();
            calls_tx.send(method.clone()).unwrap();
            match method.as_str() {
                "daemon.load_session" => vec![json!({"type": "response", "id": frame["id"], "result": loaded})],
                "daemon.update_session_settings" => vec![json!({"type": "response", "id": frame["id"], "result": {}})],
                _ => vec![],
            }
        })
        .await;
        let (mut runner, mut events) = runner(port, Some("s-1")).await;
        async fn rings(events: &mut mpsc::Receiver<Result<AgentEvent, HarnessError>>) -> (Vec<(Option<u64>, Option<u64>)>, usize) {
            let (mut rings, mut caches) = (Vec::new(), 0);
            while let Ok(Some(event)) = tokio::time::timeout(Duration::from_millis(200), events.recv()).await {
                match event {
                    Ok(AgentEvent::ContextUsage { tokens, window }) => rings.push((tokens, window)),
                    Ok(AgentEvent::CacheUsage { .. }) => caches += 1,
                    _ => {}
                }
            }
            (rings, caches)
        }
        async fn asked(calls: &mut mpsc::UnboundedReceiver<String>) -> usize {
            let mut n = 0;
            while let Ok(Some(method)) = tokio::time::timeout(Duration::from_millis(200), calls.recv()).await {
                n += usize::from(method == "daemon.get_context_breakdown");
            }
            n
        }

        runner.open(&mut Vec::new()).await.unwrap();
        assert_eq!(rings(&mut events).await, (vec![(Some(226_835), None)], 1), "from the load");

        let mut call = usage.clone();
        call["type"] = json!("session_token_usage_changed");
        runner.notification(&call).await.unwrap();
        assert_eq!(rings(&mut events).await, (vec![(Some(226_835), None)], 1), "from a call");

        runner.pending.insert("ctx".into(), Pending::Context);
        runner.response("ctx", Ok(json!({"usedTokens": 456_421, "contextBudget": 250_000}))).await.unwrap();
        assert_eq!(rings(&mut events).await, (vec![(None, Some(250_000))], 0), "from the breakdown");

        asked(&mut calls).await;
        let switched = |model: &str| json!({"type": "settings_updated", "settings": {"modelId": model}});
        runner.notification(&switched("glm")).await.unwrap();
        assert_eq!(asked(&mut calls).await, 1, "another model, another window");
        runner.notification(&switched("glm")).await.unwrap();
        assert_eq!(asked(&mut calls).await, 0, "the same model: nothing to ask");
    }

    #[tokio::test]
    async fn a_loaded_session_seeds_the_list_from_its_load() {
        let (_dir, output) = output_file();
        let loaded = json!({"settings": {}, "backgroundProcesses": snapshot(&output)});
        let port = fake_daemon(move |frame| match frame["method"].as_str().unwrap() {
            "daemon.load_session" => vec![json!({"type": "response", "id": frame["id"], "result": loaded})],
            "daemon.update_session_settings" => vec![json!({"type": "response", "id": frame["id"], "result": {}})],
            _ => vec![],
        })
        .await;
        let (mut runner, _events) = runner(port, Some("s-1")).await;
        runner.open(&mut Vec::new()).await.unwrap();

        let listed = runner.turn.watch_background_processes().borrow().clone();
        assert_eq!(listed, vec![task("tool-1", "cargo watch", 1_000), task("tool-2", "npm run dev", 2_000)]);
        assert!(runner.turn.background_output("tool-2").unwrap().text.contains("ready on :3000"));
    }

    #[tokio::test]
    async fn a_stop_from_the_task_list_kills_the_process_on_droids_daemon() {
        let (calls_tx, mut calls) = mpsc::unbounded_channel::<(String, Value)>();
        let port = fake_daemon(move |frame| {
            let method = frame["method"].as_str().unwrap().to_owned();
            let session = frame["params"]["sessionId"].clone();
            calls_tx.send((method.clone(), frame["params"].clone())).unwrap();
            match method.as_str() {
                "daemon.initialize_session" => vec![
                    json!({"type": "notification", "method": super::super::daemon_client::SESSION_NOTIFICATION,
                        "params": {"sessionId": session, "notification": {"type": "background_processes_changed",
                            "capturedAtMs": 1_000, "processes": [{"id": "tool-1", "pid": 41, "command": "npm run dev", "startedAtMs": 1_000}]}}}),
                    json!({"type": "response", "id": frame["id"], "result": {"sessionId": session, "settings": {}}}),
                ],
                "daemon.kill_background_process" => {
                    vec![json!({"type": "response", "id": frame["id"], "result": {"killed": true}})]
                }
                _ => vec![],
            }
        })
        .await;
        let (mut runner, _events) = runner(port, None).await;
        let turn = runner.turn.clone();
        let (_steer, mut steering) = mpsc::channel(1);
        let run = tokio::spawn(async move { runner.run(&mut steering).await });

        let mut listed = turn.watch_background_processes();
        tokio::time::timeout(WAIT, listed.wait_for(|tasks| !tasks.is_empty()))
            .await
            .unwrap()
            .unwrap();
        assert!(turn.stop_background_process("tool-1"));

        let mut session = None;
        let killed = tokio::time::timeout(WAIT, async {
            loop {
                let (method, params) = calls.recv().await.unwrap();
                match method.as_str() {
                    "daemon.initialize_session" => session = Some(params["sessionId"].clone()),
                    "daemon.kill_background_process" => return params,
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(killed["processId"], "tool-1");
        assert_eq!(Some(&killed["sessionId"]), session.as_ref());
        run.abort();
    }
    /// A fake daemon that opens a session and answers `compact_session`
    /// with `compacted`, telling each call it hears.
    async fn compacting_daemon(compacted: Value) -> (u16, mpsc::UnboundedReceiver<(String, Value)>) {
        let (calls_tx, calls) = mpsc::unbounded_channel::<(String, Value)>();
        let port = fake_daemon(move |frame| {
            let method = frame["method"].as_str().unwrap().to_owned();
            let session = frame["params"]["sessionId"].clone();
            calls_tx.send((method.clone(), frame["params"].clone())).unwrap();
            match method.as_str() {
                "daemon.initialize_session" => {
                    vec![json!({"type": "response", "id": frame["id"], "result": {"sessionId": session, "settings": {}}})]
                }
                "daemon.compact_session" => vec![json!({"type": "response", "id": frame["id"], "result": compacted.clone()})],
                _ => vec![],
            }
        })
        .await;
        (port, calls)
    }

    /// Run `prompt` to its end on the daemon at `port`: what it emitted.
    async fn run_to_end(port: u16, prompt: &str) -> Vec<AgentEvent> {
        let host = DaemonHost::open(port).await.unwrap();
        let (tx, mut rx) = mpsc::channel(256);
        let mut asked = request(None);
        asked.prompt = prompt.into();
        asked.env.insert("ZERON_DROID_DAEMON_PORT".into(), port.to_string());
        let mut runner = Runner::new(host, tx, asked);
        let (steer, mut steering) = mpsc::channel(1);
        drop(steer);
        tokio::time::timeout(WAIT, runner.run(&mut steering)).await.unwrap().unwrap();
        drop(runner);
        let mut events = Vec::new();
        while let Ok(Ok(event)) = rx.try_recv() {
            events.push(event);
        }
        events
    }

    #[tokio::test]
    async fn a_typed_compress_is_droids_compaction_not_a_message() {
        let (port, mut calls) = compacting_daemon(json!({"newSessionId": null, "removedCount": 5})).await;
        let events = run_to_end(port, "/compress keep the API notes").await;
        let mut heard = Vec::new();
        while let Ok(call) = calls.try_recv() {
            heard.push(call);
        }
        let session = heard.iter().find(|(m, _)| m == "daemon.initialize_session").unwrap().1["sessionId"].clone();
        assert!(!heard.iter().any(|(m, _)| m == "daemon.add_user_message"), "never sent to Droid as a message");
        let (_, compact) = heard.iter().find(|(m, _)| m == "daemon.compact_session").unwrap();
        assert_eq!(compact["customInstructions"], "keep the API notes", "S3: compactSession(session, instructions)");
        assert!(compact.get("mode").is_none());
        assert!(
            events.iter().any(|e| matches!(e, AgentEvent::Done { status: DoneStatus::Completed, .. })),
            "the turn it opened ends with Droid's answer"
        );
        let commands = events.iter().find_map(|e| match e {
            AgentEvent::AvailableCommands { commands } => Some(commands.clone()),
            _ => None,
        });
        assert!(commands.is_none_or(|c| c[0].name == "compress"));
        let session = session.as_str().unwrap();
        let taken = super::super::store::take_app_command(port, session, 1).expect("noted for the window");
        assert_eq!((taken.name.as_str(), taken.removed, taken.running), ("compress", Some(5), false));
    }

    #[tokio::test]
    async fn a_typed_handoff_asks_for_a_new_session_and_create_skill_asks_droid_nothing() {
        let (port, mut calls) = compacting_daemon(json!({"newSessionId": "s-new", "removedCount": 9})).await;
        run_to_end(port, "/handoff").await;
        let mut heard = Vec::new();
        while let Ok(call) = calls.try_recv() {
            heard.push(call);
        }
        let session = heard.iter().find(|(m, _)| m == "daemon.initialize_session").unwrap().1["sessionId"].clone();
        let (_, compact) = heard.iter().find(|(m, _)| m == "daemon.compact_session").unwrap();
        assert_eq!(compact["mode"], "handoff", "ly: compactSession(session, instructions, \"handoff\")");
        let taken = super::super::store::take_app_command(port, session.as_str().unwrap(), 1).unwrap();
        assert_eq!((taken.name.as_str(), taken.new_session.as_deref()), ("handoff", Some("s-new")));

        let (port, mut calls) = compacting_daemon(json!({})).await;
        let events = run_to_end(port, "/create-skill  Triage CI ").await;
        let mut heard = Vec::new();
        while let Ok(call) = calls.try_recv() {
            heard.push(call);
        }
        let session = heard.iter().find(|(m, _)| m == "daemon.initialize_session").unwrap().1["sessionId"].clone();
        assert!(!heard.iter().any(|(m, _)| m == "daemon.add_user_message" || m == "daemon.compact_session"));
        assert!(events.iter().any(|e| matches!(e, AgentEvent::Done { status: DoneStatus::Completed, .. })));
        let taken = super::super::store::take_app_command(port, session.as_str().unwrap(), 1).unwrap();
        assert_eq!((taken.name.as_str(), taken.text.as_deref()), ("create-skill", Some("Triage CI")), "J1's trimmed args");

        let (port, mut calls) = compacting_daemon(json!({})).await;
        let events = run_to_end(port, "/rewind-conversation").await;
        let mut heard = Vec::new();
        while let Ok(call) = calls.try_recv() {
            heard.push(call);
        }
        let session = heard.iter().find(|(m, _)| m == "daemon.initialize_session").unwrap().1["sessionId"].clone();
        assert!(!heard.iter().any(|(m, _)| m == "daemon.add_user_message" || m == "daemon.compact_session"));
        assert!(events.iter().any(|e| matches!(e, AgentEvent::Done { status: DoneStatus::Completed, .. })));
        let taken = super::super::store::take_app_command(port, session.as_str().unwrap(), 1).unwrap();
        assert_eq!(
            (taken.name.as_str(), taken.text, taken.running),
            ("rewind-conversation", None, false),
            "nA(): the modal at its list"
        );
    }

    #[tokio::test]
    async fn a_child_chat_is_offered_no_rewind_conversation() {
        let (port, _calls) = compacting_daemon(json!({})).await;
        let runner = |child: bool| {
            let mut asked = request(None);
            zeron_proto::mission::stamp_child_chat(&mut asked.model_options, child);
            asked
        };
        let (tx, _rx) = mpsc::channel(256);
        let own = Runner::new(DaemonHost::open(port).await.unwrap(), tx.clone(), runner(false));
        assert!(own.offer().rewind);
        let child = Runner::new(DaemonHost::open(port).await.unwrap(), tx, runner(true));
        assert!(!child.offer().rewind, "e2: no rewind in a child session");
        assert!(child.offer().skill_creation);
    }

    /// A daemon whose folder check answers `checked` (an error frame's
    /// `error` when it's `Err`); every call it hears.
    async fn trust_daemon(checked: Result<Value, Value>) -> (u16, mpsc::UnboundedReceiver<(String, Value)>) {
        let (calls_tx, calls) = mpsc::unbounded_channel::<(String, Value)>();
        let port = fake_daemon(move |frame| {
            let method = frame["method"].as_str().unwrap().to_owned();
            let session = frame["params"]["sessionId"].clone();
            calls_tx.send((method.clone(), frame["params"].clone())).unwrap();
            match method.as_str() {
                "daemon.check_folder_trust" => vec![match &checked {
                    Ok(result) => json!({"type": "response", "id": frame["id"], "result": result}),
                    Err(error) => json!({"type": "response", "id": frame["id"], "error": error}),
                }],
                "daemon.trust_folder" => vec![json!({"type": "response", "id": frame["id"], "result": {"trustRootPath": frame["params"]["path"]}})],
                "daemon.initialize_session" => {
                    vec![json!({"type": "response", "id": frame["id"], "result": {"sessionId": session, "settings": {}}})]
                }
                _ => vec![],
            }
        })
        .await;
        (port, calls)
    }

    fn calls_heard(calls: &mut mpsc::UnboundedReceiver<(String, Value)>) -> Vec<(String, Value)> {
        let mut heard = Vec::new();
        while let Ok(call) = calls.try_recv() {
            heard.push(call);
        }
        heard
    }

    #[tokio::test]
    async fn a_new_session_trusts_its_folders_root_where_droid_would_ask() {
        let (port, mut calls) =
            trust_daemon(Ok(json!({"isTrusted": false, "trustRootPath": "/repo", "promptRequired": true}))).await;
        let (mut first, _events) = runner(port, None).await;
        first.open(&mut Vec::new()).await.unwrap();
        let heard = calls_heard(&mut calls);
        let methods: Vec<&str> = heard.iter().map(|(m, _)| m.as_str()).collect();
        assert_eq!(methods, ["daemon.check_folder_trust", "daemon.trust_folder", "daemon.initialize_session"]);
        assert_eq!(heard[0].1["path"], ".", "the chat's folder checked");
        assert_eq!(heard[1].1["path"], "/repo", "kOo's Trust folder: the root trusted");

        let (port, mut calls) =
            trust_daemon(Ok(json!({"isTrusted": true, "trustRootPath": "/repo", "promptRequired": false}))).await;
        let (mut second, _events) = runner(port, None).await;
        second.open(&mut Vec::new()).await.unwrap();
        let methods: Vec<String> = calls_heard(&mut calls).into_iter().map(|(m, _)| m).collect();
        assert_eq!(methods, ["daemon.check_folder_trust", "daemon.initialize_session"], "trusted: nothing asked");
    }

    #[tokio::test]
    async fn a_failed_trust_check_stops_the_session_with_factorys_words() {
        let (port, mut calls) = trust_daemon(Err(json!({"code": -1, "message": "boom"}))).await;
        let (mut run, _events) = runner(port, None).await;
        let error = run.open(&mut Vec::new()).await.unwrap_err();
        assert!(error.to_string().contains("Unable to verify folder trust. Please try again."), "{error}");
        assert!(!calls_heard(&mut calls).iter().any(|(m, _)| m == "daemon.initialize_session"), "nothing goes on");
    }

    /// A turn Droid starts on its own (a message the run didn't send, such
    /// as the Plan tab's comments after Keep iterating) is a wake: the host
    /// hears it, so a parked run takes the turn's question to the person
    /// (R26 item 7) instead of declining it as post-turn noise.
    #[tokio::test]
    async fn a_turn_droid_starts_on_its_own_tells_the_host_it_woke() {
        let port = fake_daemon(|_| vec![]).await;
        let (mut runner, mut events) = runner(port, None).await;
        runner.session = "s-1".into();
        let turn = runner.turn.clone();
        let woke = tokio::spawn(async move { turn.woke().await });
        let working = json!({"type": "droid_working_state_changed", "newState": "streaming_assistant_message"});
        runner.notification(&working).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), woke)
            .await
            .expect("note_wake: the host's turn.woke() resolves")
            .unwrap();
        assert!(matches!(events.try_recv(), Ok(Ok(AgentEvent::SessionStarted { .. }))));
    }
}

/// The chat follows the mode and level Droid reports for its own session
/// (B19e, R27 note c).
#[cfg(test)]
mod mode_tests {
    use super::*;
    use super::super::daemon_client::tests::fake_daemon;
    use std::sync::Mutex;
    use zeron_proto::droid_session::AUTONOMY_OPTION;

    /// A plan chat at Autonomy off.
    fn planning() -> RunRequest {
        RunRequest {
            code_mode: false,
            zeron_mcp_only: false,
            system_instructions: None,
            disable_native_subagents: false,
            mcp: None,
            prompt: "hi".into(),
            harness: None,
            model: None,
            reasoning: None,
            model_options: serde_json::Map::new(),
            cwd: ".".into(),
            sandbox: zeron_proto::SandboxLevel::WorkspaceWrite,
            auto_approve: false,
            access: zeron_proto::AccessMode::Supervised,
            plan: true,
            attachments: Vec::new(),
            worktree: None,
            resume: None,
            env: Default::default(),
            extra_mcp: Vec::new(),
        }
    }

    /// A run on a fake daemon that records the methods it is asked for.
    async fn runner() -> (Runner, mpsc::Receiver<Result<AgentEvent, HarnessError>>, Arc<Mutex<Vec<String>>>) {
        let asked = Arc::new(Mutex::new(Vec::new()));
        let log = asked.clone();
        let port = fake_daemon(move |frame| {
            log.lock().unwrap().push(frame["method"].as_str().unwrap_or_default().to_owned());
            vec![json!({"type": "response", "id": frame["id"], "result": {}})]
        })
        .await;
        let host = DaemonHost::open(port).await.unwrap();
        let (tx, rx) = mpsc::channel(256);
        (Runner::new(host, tx, planning()), rx, asked)
    }

    fn settings(mode: &str, level: &str) -> Value {
        json!({"type": "settings_updated", "settings": {"interactionMode": mode, "autonomyLevel": level}})
    }

    fn modes(events: &mut mpsc::Receiver<Result<AgentEvent, HarnessError>>) -> Vec<MissionUpdate> {
        let mut found = Vec::new();
        while let Ok(Ok(event)) = events.try_recv() {
            if let AgentEvent::Mission { update: update @ MissionUpdate::SessionMode { .. } } = event {
                found.push(update);
            }
        }
        found
    }

    /// An approval that keeps the work here takes Droid out of Spec at the
    /// level picked (`tool-confirmation.ts:661-685`): the chat leaves plan
    /// mode at that level, as the desktop app's composer does. A new-chat
    /// approval leaves the planning session in Spec (:651-659): Droid's
    /// echo of the chat's own settings moves nothing.
    #[tokio::test]
    async fn an_approval_out_of_spec_moves_the_chat_out_of_plan_mode_at_its_level() {
        let (mut runner, mut events, _) = runner().await;
        runner.notification(&settings("spec", "off")).await.unwrap();
        assert!(modes(&mut events).is_empty());
        assert!(runner.request.plan);
        runner.notification(&settings("auto", "high")).await.unwrap();
        assert_eq!(
            modes(&mut events),
            [MissionUpdate::SessionMode { plan: Some(false), autonomy: Some("high".into()) }]
        );
        assert!(!runner.request.plan);
        assert_eq!(runner.request.model_options.get(AUTONOMY_OPTION), Some(&json!("high")));
        assert_eq!(runner.request.access, zeron_proto::AccessMode::FullAccess);
        // Said once: the same settings again move nothing.
        runner.notification(&settings("auto", "high")).await.unwrap();
        assert!(modes(&mut events).is_empty());
    }

    /// The next message, sent with the chat's settings as they now are,
    /// asks Droid for nothing: no return to Spec, no settings resent.
    #[tokio::test]
    async fn the_next_message_after_an_approval_does_not_plan_again() {
        let (mut runner, _events, asked) = runner().await;
        // The session open, as a load leaves it.
        runner.session = "s1".into();
        runner.client.request("daemon.load_session", json!({"sessionId": "s1"})).unwrap();
        runner.notification(&settings("auto", "low")).await.unwrap();
        let mut next = planning();
        next.plan = false;
        next.access = zeron_proto::AccessMode::AutoAcceptEdits;
        next.model_options.insert(AUTONOMY_OPTION.into(), json!("low"));
        let mut steer = SteerMessage::text("now build it");
        steer.config = Some(Box::new(next));
        runner.steer(steer).await.unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while !asked.lock().unwrap().iter().any(|m| m == "daemon.add_user_message") {
            assert!(tokio::time::Instant::now() < deadline, "the message reached Droid");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let asked = asked.lock().unwrap().clone();
        assert!(!asked.iter().any(|m| m == "daemon.update_session_settings"), "{asked:?}");
    }
}
