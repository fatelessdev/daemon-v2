//! One Droid session over one process: open (or resume) it, run its turns,
//! and carry Zeron's steering, stops, settings and answers in.
//!
//! - TURNS. Every prompt is `droid.add_user_message`. Droid echoes it
//!   (`create_message` naming our request id) when it enters the
//!   conversation and ends the turn with `agent_turn_completed` —
//!   authoritative, also for the wake turns Droid starts on its own when
//!   background work (a subagent, a background command) finishes.
//! - STEERING. A prompt sent while a turn runs waits in Droid's queue and
//!   joins that turn at its next response boundary (Droid drains the queue
//!   there, also after a final text reply); its echo confirms it
//!   (`Steered`). One that reaches Droid after the turn ended starts the
//!   next turn, which the run waits for instead of ending.
//! - STOP. `droid.interrupt_session` ends the turn in place (`cancelled`);
//!   the process, its session and its background work stay. Droid drops
//!   prompts still queued.
//! - SETTINGS. A changed model, effort, access or plan mode applies to the
//!   live session (`droid.update_session_settings`) before the prompt it
//!   came with. Approving a plan leaves Droid's spec mode; the next turn of
//!   a chat still in plan mode returns to it.
//! - REQUESTS. Permission prompts, questions and pickers are answered from
//!   the run's access mode or asked of the person ([`super::permission`]).
use super::{
    catalog,
    host::{Host, failed},
    mission::{self, Mission},
    mission_v2,
    normalize::{Normalizer, string, terminal},
    permission::{self, Decision},
    rpc::{Client, Failure, Inbound},
    subagent::Subagents,
};
use crate::{HarnessError, SteerMessage, TurnControl};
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
    AgentEvent, CacheUsage, DoneStatus, HarnessId, RunRequest, UserInputAnswer,
    UserInputQuestion,
    droid_session::Autonomy,
    mission::{AgentAttention, MissionCommand, MissionUpdate},
};

pub(super) type Input =
    dyn Fn(Vec<UserInputQuestion>) -> oneshot::Receiver<Vec<UserInputAnswer>> + Send + Sync;

/// Droid's own budget for opening a session (its SDK waits as long).
const OPEN_TIMEOUT: Duration = Duration::from_secs(120);
/// Image types Droid inlines from a path.
const IMAGE_EXTENSIONS: [&str; 5] = ["png", "jpg", "jpeg", "gif", "webp"];
/// Droid's subagent tools (by tool id): off when Zeron's side chats replace them.
const SUBAGENT_TOOLS: [&str; 3] = ["task-cli", "task-output-cli", "task-stop-cli"];
/// A tool id no tool has: restricting a session to it leaves no tools.
const NO_TOOLS: &str = "zeron-title-no-tools";

/// What a request in flight was for.
enum Pending {
    /// A prompt's `add_user_message`.
    Prompt,
    /// A Mission Control command; the next one waits for its answer.
    Mission(&'static str),
    /// `get_context_stats` after a turn.
    Context,
    /// On Droid's daemon: the sessions listing a resumed lead's agents
    /// are read from.
    Agents,
    /// On Droid's daemon: a Task child's `load_session`, whose answer holds
    /// its messages so far.
    Child(String),
    /// `list_commands`, for the composer's `/` popup.
    Commands,
    /// `list_skills`, for the same popup.
    Skills,
    /// Anything else: only a refusal matters.
    Other(&'static str),
}

pub(super) struct Runner {
    pub host: Host,
    client: Client,
    pub tx: mpsc::Sender<Result<AgentEvent, HarnessError>>,
    request: RunRequest,
    title: bool,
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
    /// The chat is in plan mode and an approved plan took Droid out of it.
    left_plan: bool,
    pub input: Option<Arc<Input>>,
    dialogs: JoinSet<()>,
    /// Droid's requests waiting on the person, by request id.
    asking: HashMap<String, AbortHandle>,
    pub turn: TurnControl,
    subagents: Subagents,
    lost_context: Option<String>,
    /// A browser sign-in the model needs before the first prompt.
    pub sign_in: Option<super::proxy::SignIn>,
    mission: Mission,
    /// The session is a mission orchestrator (Droid tagged it so).
    orchestrator: bool,
    /// The session's tags as Droid last reported them.
    tags: Value,
    /// The loaded session's mission, sent once the session has started.
    loaded_mission: Option<AgentEvent>,
    /// Mission Control's commands waiting for the one in flight: a worker's
    /// interrupt settles (Droid answers once its turn has ended) before the
    /// message that follows it goes out, or Droid's interrupt drops it.
    mission_commands: std::collections::VecDeque<(&'static str, Value)>,
    mission_inflight: bool,
    /// On Droid's daemon: the agents and workers this run listens to, by
    /// session, with their titles ([`Runner::watch`]).
    watched: HashMap<String, String>,
    /// On Droid's daemon: the Task children this run listens to, by session.
    children: HashMap<String, super::subagent::DaemonChild>,
    /// The session's custom commands and skills, as last listed.
    commands: Value,
    skills: Value,
    /// Droid's daemon let the session go (idle too long, its process ended,
    /// closed): the run ends, and the next message loads it again, as the
    /// desktop app reloads a session "on next interaction".
    unloaded: bool,
    /// The model last reported to the engine as the one the session runs.
    reported_model: Option<String>,
}

/// A workstream agent waiting on the person for a relayed prompt.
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
        host: Host,
        tx: mpsc::Sender<Result<AgentEvent, HarnessError>>,
        request: RunRequest,
        title: bool,
    ) -> Self {
        let client = host.client();
        let subagents = Subagents::new(tx.clone(), &request.env);
        Self {
            host,
            client,
            tx,
            request,
            title,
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
            left_plan: false,
            input: None,
            dialogs: JoinSet::new(),
            asking: HashMap::new(),
            turn: TurnControl::default(),
            subagents,
            lost_context: None,
            sign_in: None,
            mission: Mission::default(),
            orchestrator: false,
            tags: Value::Array(vec![]),
            loaded_mission: None,
            mission_commands: Default::default(),
            mission_inflight: false,
            watched: HashMap::new(),
            children: HashMap::new(),
            commands: Value::Null,
            skills: Value::Null,
            unloaded: false,
            reported_model: None,
        }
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
        self.subagents.stop();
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

    /// The session settings this run asks for. A title run is spec mode with
    /// no autonomy (and, at open, no tools).
    fn settings(&self) -> Value {
        let (mode, autonomy) = if self.title {
            ("spec", "off")
        } else {
            // The chat's own level (Medium included), else its access mode's.
            let autonomy = if self.request.auto_approve {
                Autonomy::High
            } else {
                Autonomy::of(&self.request.model_options, self.request.access)
            }
            .wire();
            let mode = if self.mission_mode() || self.mission_v2() {
                "mission"
            } else if self.request.plan {
                "spec"
            } else {
                "auto"
            };
            (mode, autonomy)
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
        if !self.title
            && let Some(model) = zeron_proto::droid_session::spec_model(&self.request.model_options)
        {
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

    /// The chat is in Mission mode (a title never is).
    fn mission_mode(&self) -> bool {
        !self.title && zeron_proto::mission::mission_mode(&self.request.model_options)
    }

    /// The model a workstream lead's agents spawn on: the chat's pick, else
    /// its own model.
    fn agent_model(&self) -> Option<&str> {
        zeron_proto::mission::workstream_agent_model(&self.request.model_options)
            .or_else(|| self.model_id())
    }

    /// What a workstream lead's agents run on: the chat's model and
    /// reasoning picks for them (Factory's workstream settings).
    fn agent_settings(&self) -> mission_v2::AgentSettings {
        mission_v2::AgentSettings {
            model: self.agent_model().map(str::to_owned),
            reasoning: zeron_proto::mission::workstream_agent_reasoning(&self.request.model_options)
                .map(str::to_owned),
        }
    }

    /// The chat is a Missions 2.0 lead (a title never is).
    fn mission_v2(&self) -> bool {
        !self.title && zeron_proto::mission::mission_v2(&self.request.model_options)
    }

    /// The chat's Script mode choice; a title keeps the model's default.
    fn tool_execution_mode(&self) -> Option<&'static str> {
        (!self.title)
            .then(|| catalog::tool_execution_mode(&self.request.model_options))
            .flatten()
    }

    /// [`Self::settings`] for a live session: no Script mode choice is a
    /// return to the model's default (null), which a new session needs no
    /// word for.
    fn update_params(&mut self) -> Value {
        let mut settings = self.settings();
        if !self.title && self.tool_execution_mode().is_none() {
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
        // Missions 2.0: the session becomes (or stops being) the lead of its
        // own mission; its agents run on the chat's model.
        let agents = self.agent_settings();
        let retag = self.mission_v2() != mission_v2::is_lead(&self.tags)
            || (self.mission_v2() && mission_v2::agent_settings(&self.tags) != agents);
        if !self.session.is_empty() && retag {
            self.tags = if self.mission_v2() {
                mission_v2::lead_tags(&self.tags, &self.session, &agents)
            } else {
                mission_v2::without_tag(&self.tags)
            };
            settings["tags"] = self.tags.clone();
        }
        settings
    }

    /// Zeron's MCP server, added to the session beside the user's own.
    fn mcp_servers(&self) -> Option<Value> {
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
            match self.host.call("droid.load_session", params, backlog).await? {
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
                    let params = self.update_params();
                    self.call("droid.update_session_settings", params, backlog)
                        .await?;
                    // A resumed session keeps the directory it was created
                    // in; pin it to this run's checkout so edits land where
                    // Zeron tracks them.
                    if let Some(cwd) = loaded["cwd"].as_str()
                        && !same_dir(cwd, &self.request.cwd)
                    {
                        let params = json!({"workingDirectory": self.request.cwd});
                        self.call("droid.change_working_directory", params, backlog)
                            .await?;
                    }
                    return Ok(loaded["settings"].clone());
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
        if self.title {
            params["restrictToolIds"] = json!([NO_TOOLS]);
            params["autoRejectPermissionRequests"] = json!(true);
            params["disableBuiltinSkills"] = json!(true);
        }
        let opened = self.call("droid.initialize_session", params, backlog).await?;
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

    async fn call(
        &mut self,
        method: &'static str,
        params: Value,
        backlog: &mut Vec<Inbound>,
    ) -> Result<Value, HarnessError> {
        self.host
            .call(method, params, backlog)
            .await?
            .map_err(|f| failed(method.trim_start_matches("droid."), &f))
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
        if !self.title {
            self.list_commands()?;
            self.report_model(&settings).await?;
        }
        if self.client.scope().is_some() && mission_v2::is_lead(&self.tags) {
            self.list_agents(None)?;
        }
        if let Some(mission) = self.loaded_mission.take() {
            self.emit(mission).await?;
        }
        if let Some(message) = self.lost_context.take() {
            self.emit(AgentEvent::Error { message }).await?;
        }
        // The model's provider lost its sign-in at the proxy: sign in
        // through the browser before the prompt goes out.
        if let Some(sign_in) = self.sign_in.take() {
            let mut login = sign_in.start()?;
            let url = login.url().await;
            let message = sign_in.notice(url.as_deref());
            self.emit(AgentEvent::Error { message }).await?;
            login.finish().await?;
        }
        let prompt = if self.title {
            format!(
                "{}\n\n<session_request>\n{}\n</session_request>",
                crate::TITLE_INSTRUCTIONS,
                self.request.prompt
            )
        } else {
            self.request.prompt.clone()
        };
        let attachments = self.request.attachments.clone();
        let opener = self.submit(&prompt, &attachments)?;
        self.begin();
        self.opener = Some(opener);
        self.first = true;
        for frame in backlog {
            self.frame(frame).await?;
        }
        let mut open = !self.title;
        loop {
            if self.unloaded || (!open && !self.active && self.pending_prompts() == 0) {
                return Ok(());
            }
            tokio::select! {
                frame = self.host.next() => self.frame(frame?).await?,
                steer = steering.recv(), if open => match steer {
                    Some(steer) => self.steer(steer)?,
                    None => open = false,
                },
                _ = self.turn.stop_requested() => self.stop(),
                command = self.turn.mission_command_requested() => self.mission_command(command)?,
            }
        }
    }

    /// Ask for the session's custom commands and skills (the `/` popup).
    fn list_commands(&mut self) -> Result<(), HarnessError> {
        let id = self.client.request("droid.list_commands", json!({}))?;
        self.pending.insert(id, Pending::Commands);
        let id = self.client.request("droid.list_skills", json!({}))?;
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

    async fn advertise_commands(&self) -> Result<(), HarnessError> {
        self.emit(AgentEvent::AvailableCommands {
            commands: super::commands::slash_commands(&self.commands, &self.skills),
        })
        .await
    }

    fn pending_prompts(&self) -> usize {
        self.pending
            .values()
            .filter(|p| matches!(p, Pending::Prompt))
            .count()
    }

    /// `add_user_message` for `prompt`; returns its request id, which Droid
    /// names when the message enters the conversation.
    fn submit(&mut self, prompt: &str, attachments: &[String]) -> Result<String, HarnessError> {
        let images: Vec<&String> = attachments
            .iter()
            .filter(|path| {
                let path = Path::new(path);
                path.is_file()
                    && path
                        .extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(|e| IMAGE_EXTENSIONS.iter().any(|x| e.eq_ignore_ascii_case(x)))
            })
            .collect();
        let text = if prompt.trim().is_empty() && images.is_empty() {
            "(no message)"
        } else {
            prompt
        };
        let mut params = json!({
            "messageId": uuid::Uuid::new_v4().to_string(),
            "text": text,
        });
        // The path refs already ride the prompt text; Droid inlines the
        // images themselves from these.
        if !images.is_empty() {
            params["imagePaths"] = json!(images);
        }
        let id = self.client.request("droid.add_user_message", params)?;
        self.pending.insert(id.clone(), Pending::Prompt);
        Ok(id)
    }

    fn update_settings(&mut self) -> Result<(), HarnessError> {
        let params = self.update_params();
        let id = self
            .client
            .request("droid.update_session_settings", params)?;
        self.pending
            .insert(id, Pending::Other("update_session_settings"));
        Ok(())
    }

    fn steer(&mut self, steer: SteerMessage) -> Result<(), HarnessError> {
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
                self.left_plan = false;
                self.update_settings()?;
            }
        }
        if !self.active && self.request.plan && self.left_plan {
            // A new turn of a chat still in plan mode plans again.
            self.left_plan = false;
            self.update_settings()?;
        }
        let id = self.submit(&steer.prompt, &steer.attachments)?;
        self.deliveries.insert(id.clone());
        if !self.active {
            // Idle: this prompt starts the next turn.
            self.begin();
            self.opener = Some(id);
        }
        Ok(())
    }

    /// On Droid's daemon, listen to an agent's or worker's own session, as
    /// the Factory desktop app does when it shows one: its stream comes to
    /// this run, and its questions and permission requests (which the
    /// daemon sends only to a session's listeners) with it.
    fn watch(&mut self, session: &str, title: &str) -> Result<(), HarnessError> {
        if session.is_empty() || session == self.session || self.watched.contains_key(session) {
            return Ok(());
        }
        self.watched.insert(session.to_owned(), title.to_owned());
        let id = self
            .client
            .request("droid.load_session", json!({"sessionId": session}))?;
        self.pending.insert(id, Pending::Other("load_session"));
        Ok(())
    }

    /// On Droid's daemon, listen to a Task child's own session (its history
    /// comes with the load), as the desktop app's Subagents panel does.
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
            .request("droid.load_session", json!({"sessionId": child}))?;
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
        if let Some(cursor) = end_before {
            params["endBefore"] = cursor;
        }
        let id = self.client.request("droid.list_available_sessions", params)?;
        self.pending.insert(id, Pending::Agents);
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
                    self.watch(&agent, &title)?;
                }
            }
            "mission_worker_started" => {
                let worker = string(n, "workerSessionId").to_owned();
                self.watch(&worker, "")?;
            }
            _ => {}
        }
        Ok(())
    }

    fn begin(&mut self) {
        self.active = true;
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
        let (method, params) = match command {
            MissionCommand::KillWorker { worker_session_id } => (
                "droid.kill_worker_session",
                json!({"workerSessionId": worker_session_id}),
            ),
            MissionCommand::InterruptWorker { worker_session_id } => (
                "droid.interrupt_worker_session",
                json!({"workerSessionId": worker_session_id}),
            ),
            MissionCommand::MessageWorker {
                worker_session_id,
                text,
            } => (
                "droid.send_worker_message",
                json!({"workerSessionId": worker_session_id, "text": text}),
            ),
            MissionCommand::Settings { settings } => (
                "droid.update_session_settings",
                json!({"missionSettings": settings}),
            ),
            MissionCommand::StopAgent { agent_session_id } => (
                "droid.stop_agent_session",
                json!({"agentSessionId": agent_session_id}),
            ),
            MissionCommand::RenameAgent {
                agent_session_id,
                title,
            } => (
                "droid.rename_agent_session",
                json!({"agentSessionId": agent_session_id, "title": title}),
            ),
            MissionCommand::ArchiveAgent {
                agent_session_id,
                stop,
            } => {
                if stop {
                    self.mission_commands.push_back((
                        "droid.stop_agent_session",
                        json!({"agentSessionId": agent_session_id}),
                    ));
                }
                (
                    "droid.archive_agent_session",
                    json!({"agentSessionId": agent_session_id, "force": stop}),
                )
            }
        };
        self.mission_commands.push_back((method, params));
        self.next_mission_command()
    }

    fn next_mission_command(&mut self) -> Result<(), HarnessError> {
        if self.mission_inflight {
            return Ok(());
        }
        let Some((method, params)) = self.mission_commands.pop_front() else {
            return Ok(());
        };
        let id = self.client.request(method, params)?;
        self.pending
            .insert(id, Pending::Mission(method.trim_start_matches("droid.")));
        self.mission_inflight = true;
        Ok(())
    }

    /// End the turn in place; `agent_turn_completed` (cancelled) ends it.
    fn stop(&mut self) {
        if !self.active || self.stopping || self.session.is_empty() {
            return;
        }
        self.stopping = true;
        if let Ok(id) = self.client.request("droid.interrupt_session", json!({})) {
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

    async fn confirm_delivery(&mut self, request: &str) -> Result<(), HarnessError> {
        if self.deliveries.remove(request) {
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
        match frame {
            Inbound::Response { id, result } => self.response(&id, result).await,
            Inbound::Request { id, method, params } => self.request(id, &method, &params),
            // A watched Task child's own traffic, on Droid's daemon: into its
            // chip's doc; its turn's end settles the chip.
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
            // A watched agent's or worker's own traffic, on Droid's daemon:
            // it reaches the mission as exec's relay delivers it.
            Inbound::Notification {
                session: Some(session),
                notification,
            } if session != self.session && self.watched.contains_key(&session) => {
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
            }
            (Pending::Context, Ok(stats)) => {
                let tokens = |key: &str| stats[key].as_f64().map(|n| n.max(0.0).round() as u64);
                self.emit(AgentEvent::ContextUsage {
                    tokens: tokens("used"),
                    window: tokens("limit"),
                })
                .await?;
            }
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
            }
            (Pending::Agents, Ok(listing)) => {
                for (agent, title) in super::daemon_client::lead_agents(&listing, &self.session) {
                    self.watch(&agent, &title)?;
                }
                if listing["hasMore"] == true && !listing["nextCursor"].is_null() {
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
            (Pending::Agents, Err(failure)) => {
                tracing::warn!(target: "zeron_harness::droid", code = failure.code, "listing the lead's agents: {}", failure.message);
            }
            (Pending::Mission(method), result) => {
                if let Err(failure) = result {
                    tracing::warn!(target: "zeron_harness::droid", %method, code = failure.code, "{}", failure.message);
                    let surface = if method.ends_with("_agent_session") {
                        "Workstream"
                    } else {
                        "Mission Control"
                    };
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

    async fn notification(&mut self, n: &Value) -> Result<(), HarnessError> {
        if self.client.scope().is_some() {
            self.watch_spawned(n)?;
        }
        if let Some(events) = self.mission.notification(&self.session, n) {
            for event in events {
                self.emit(event).await?;
            }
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
                            self.emit(event).await?;
                        }
                    }
                    _ => {}
                }
            }
            kind @ ("assistant_text_delta" | "thinking_text_delta") if self.active => {
                for event in self.norm.delta(n, kind == "thinking_text_delta") {
                    self.emit(event).await?;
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
            "child_session_available" => {
                let (child, tool_use) = (string(n, "childSessionId"), string(n, "toolUseId"));
                if self.client.scope().is_some() {
                    self.watch_child(child, tool_use)?;
                } else {
                    self.subagents.bind(child, tool_use);
                }
            }
            "droid_working_state_changed" => {
                if string(n, "newState") == "idle" {
                    self.turn
                        .set_background(n["backgroundWork"].as_u64().unwrap_or(0) as usize);
                } else if !self.active {
                    // A wake: Droid resumed on its own (background work ended).
                    self.begin();
                    self.assistant = uuid::Uuid::new_v4().to_string();
                    self.started().await?;
                }
            }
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
            }
            "permission_resolved" => {
                // Settled without this run's answer (Droid timed out, or the
                // turn ended): stop asking.
                if let Some(task) = self.asking.remove(string(n, "requestId")) {
                    task.abort();
                }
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
            // Questions answered elsewhere, or withdrawn: their cards close,
            // as the desktop app drops them from its pending store
            // (`ask_user_resolved {requestIds}`).
            "ask_user_resolved" => {
                for request in n["requestIds"].as_array().into_iter().flatten() {
                    if let Some(task) = request.as_str().and_then(|r| self.asking.remove(r)) {
                        task.abort();
                    }
                }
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
            "session_token_usage_changed" => {
                let last = &n["lastCallTokenUsage"];
                if let Some(input) = last["inputTokens"].as_u64() {
                    self.emit(AgentEvent::ContextUsage {
                        tokens: Some(input + last["cacheReadTokens"].as_u64().unwrap_or(0)),
                        window: None,
                    })
                    .await?;
                }
                // Droid keeps cached input apart from the rest, for the
                // session (restored on resume) and the latest call.
                let session = cache_usage(&n["tokenUsage"]);
                let last_call = cache_usage(last);
                if session.is_some() || last_call.is_some() {
                    self.emit(AgentEvent::CacheUsage { session, last_call })
                        .await?;
                }
            }
            "settings_updated" => {
                let settings = &n["settings"];
                if let Some(model) = settings["modelId"].as_str() {
                    self.model = model.to_owned();
                }
                if !self.title {
                    self.report_model(settings).await?;
                }
                if settings["tags"].is_array() {
                    self.tags = settings["tags"].clone();
                    self.orchestrator = mission::is_orchestrator(settings);
                }
                if self.orchestrator
                    && let Some(event) = mission::settings(&settings["missionSettings"])
                {
                    self.emit(event).await?;
                }
                if self.request.plan && settings["interactionMode"].as_str().is_some_and(|m| m != "spec")
                {
                    self.left_plan = true;
                }
            }
            _ => {}
        }
        Ok(())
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
            // next turn, which is still this run's.
            self.norm.reset();
            return Ok(());
        }
        self.error = error;
        self.end(status).await
    }

    async fn end(&mut self, status: DoneStatus) -> Result<(), HarnessError> {
        self.active = false;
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
        if let Ok(id) = self.client.request("droid.get_context_stats", json!({})) {
            self.pending.insert(id, Pending::Context);
        }
        Ok(())
    }

    /// A workstream agent's prompt its lead relayed (`agentSessionId`): the
    /// roster shows the agent waiting on the person while the card is up.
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
        // On Droid's daemon an agent's request names its own session; it
        // reads as exec's relay labels it.
        let agent_params;
        let params = match params["sessionId"].as_str().and_then(|s| self.watched.get_key_value(s)) {
            Some((agent, title)) if *agent != self.session => {
                let mut labelled = params.clone();
                labelled["agentSessionId"] = json!(agent);
                labelled["agentTitle"] = json!(title);
                agent_params = labelled;
                &agent_params
            }
            _ => params,
        };
        let input = self.input.clone().filter(|_| !self.title);
        match method {
            "droid.request_permission" if !self.title && permission::mission_proposal(params).is_some() => {
                let question = permission::mission_proposal(params).expect("checked");
                // Droid pins the proposal into its transcript above the menu;
                // here it reads as the reply's own markdown.
                if let Some(proposal) = permission::mission_proposal_body(params) {
                    let _ = self.tx.try_send(Ok(AgentEvent::TextDelta {
                        text: format!("

{proposal}

"),
                    }));
                }
                let Some(input) = input else {
                    return self.client.reply(&id, json!({"selectedOption": "cancel"}));
                };
                let client = self.client.clone();
                let reply_to = id.clone();
                let task = self.dialogs.spawn(async move {
                    let answers = (input)(vec![question.clone()]).await.unwrap_or_default();
                    // The TUI's mapping: both proceeds approve once, the
                    // comment rides along; "No and explain why" cancels and
                    // the person explains in the chat.
                    let answer = match permission::mission_choice(&question, &answers) {
                        Some(permission::PROCEED) => json!({"selectedOption": "proceed_once"}),
                        Some(permission::PROCEED_WITH_COMMENT) => {
                            let comment = permission::mission_comment();
                            let typed = (input)(vec![comment.clone()]).await.unwrap_or_default();
                            match typed
                                .iter()
                                .find(|a| a.question_id == comment.id)
                                .map(|a| a.labels.join("
"))
                            {
                                Some(text) if !text.trim().is_empty() => {
                                    json!({"selectedOption": "proceed_once", "comment": text.trim()})
                                }
                                Some(_) => json!({"selectedOption": "proceed_once"}),
                                None => json!({"selectedOption": "cancel"}),
                            }
                        }
                        _ => json!({"selectedOption": "cancel"}),
                    };
                    let _ = client.reply(&reply_to, answer);
                });
                self.asking.insert(id, task);
                Ok(())
            }
            "droid.request_permission" => {
                match permission::decide(params, self.title) {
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
                        self.asking.insert(id, task);
                        Ok(())
                    }
                }
            }
            "droid.ask_user" => {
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
                self.asking.insert(id, task);
                Ok(())
            }
            "droid.pick_options" => {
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
                self.asking.insert(id, task);
                Ok(())
            }
            other => self.client.reply_unknown(&id, other),
        }
    }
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
fn cache_usage(usage: &Value) -> Option<CacheUsage> {
    let count = |key: &str| usage[key].as_u64().unwrap_or(0);
    usage["inputTokens"]
        .as_u64()
        .map(|input_tokens| CacheUsage {
            input_tokens,
            cache_read_tokens: count("cacheReadTokens"),
            cache_write_tokens: count("cacheCreationTokens"),
            output_tokens: count("outputTokens"),
        })
}
