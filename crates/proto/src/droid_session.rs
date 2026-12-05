//! A Droid session's live state as Droid's daemon reports it: what the Factory
//! desktop app's per-session store keeps beside the messages (renderer
//! `renderer-index.js:98600-98800`). It never passes through the chat doc:
//! the daemon is its only source, and a fresh watch reads it again.
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Everything a Droid chat shows of its session beside the transcript.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DroidSessionState {
    pub session_id: String,
    /// The daemon answered the watch's load (until then the rest is empty).
    #[serde(default)]
    pub loaded: bool,
    /// Droid's `DroidWorkingState` (`idle`, `thinking`, `executing_tool`,
    /// `waiting_for_tool_confirmation`, `streaming_assistant_message`,
    /// `compacting_conversation`, `authenticating`).
    #[serde(default = "idle")]
    pub working_state: String,
    /// Background work an idle session still waits on (commands, Script
    /// runs, subagent results), any of which wakes it.
    #[serde(default)]
    pub background_work: u32,
    /// A model call Droid is backing off and retrying (`llm_retry`), until
    /// the session shows progress again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry: Option<LlmRetry>,
    /// The first message still shown after a compaction
    /// (`session_compacted.visibleBoundaryMessageId`); earlier ones are hidden.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub render_cutoff: Option<String>,
    /// Tools the session is calling or running, in the order they started.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tools: Vec<ToolActivity>,
    /// Hooks that ran, in the order they started.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hooks: Vec<HookExecution>,
    /// Background processes the session started that are still running.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub background_processes: Vec<BackgroundProcess>,
    /// Messages sent while the session worked, still waiting for their turn.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub queued_messages: Vec<QueuedMessage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub returned_draft: Option<ReturnedDraft>,
    #[serde(default)]
    pub settings: DroidSessionSettings,
    /// The session's scheduled loops (`daemon.list_crons`, its own
    /// `session_prompt` crons that are not cancelled or expired), as the
    /// desktop app's loop indicator lists them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub loops: Vec<SessionLoop>,
    /// The last read of the loops failed; what shows is older
    /// (`isStale`, "Couldn't refresh").
    #[serde(default)]
    pub loops_stale: bool,
    /// The subagents (`Task`) this session started, oldest first: what the
    /// desktop app's Subagents panel lists.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub subagents: Vec<Subagent>,
    /// The last of Factory's app commands a run took in place of a message
    /// (`/compress`, `/handoff`, `/create-skill`), while it runs and until
    /// a window takes what it came to ([`DroidSessionAction::TakeAppCommand`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_command: Option<AppCommand>,
    /// The docs the agent asked the person to look at (`RequestAttention`),
    /// until one is opened or dismissed: the load's `pendingAttentionRequests`,
    /// then each `attention_requests_changed`, which sends the whole list.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attention_requests: Vec<AttentionRequest>,
    /// What the session acted on through its integrations (pull requests,
    /// issues, pages, links): the whole list from the load's settings, then
    /// from each `settings_updated` that carries it (the desktop app's
    /// `a.artifacts !== void 0 && setArtifacts`, R:100239).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artifacts: Vec<SessionArtifact>,
    /// A workstream lead that reaches the person only through MessageUser
    /// (its tag's `userMessaging: "tool"`, the desktop app's `O0t`,
    /// R28:99171): its chat's threads. None for every other session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_threads: Option<Vec<ChatThread>>,
}

/// One thread of a MessageUser chat, as the desktop app's `bye` keeps it
/// (`threadsByRootId`, R28:103771-103883): its root and what was placed in
/// it, in the order the thread's messages came (`QUt`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatThread {
    pub root_id: String,
    /// The message that started it; None when it isn't loaded
    /// (`unloadedThreadRootIds`: "This thread's first message is not
    /// available").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<ThreadEntry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub entries: Vec<ThreadEntry>,
}

/// A message in a thread: the person's, a MessageUser post, or a question
/// or doc request the lead placed in it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadEntry {
    pub id: String,
    pub from_user: bool,
    pub text: String,
    pub created_at: i64,
    /// An automation's run prompt: the automation's name (`A6n`), empty when
    /// Droid gave none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub automation: Option<String>,
    /// `reply`, `question` (an AskUser call) or `request` (RequestAttention).
    pub kind: String,
    /// A question still waiting on its answer: the thread's row counts it
    /// as a question, an answered one as a reply (`NCc`, R28:158859).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub waiting: bool,
}

/// An artifact the session acted on (`SessionArtifactSchema`,
/// `protocol/session/artifacts/schema.ts:28`). Provider, kind, action and
/// source stay strings: a newer Droid's values pass through, and the pane
/// draws only the ones it knows (apps/zgx/src/plugins/droid/artifacts.rs).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionArtifact {
    /// Droid's identity key (provider plus external id, else the canonical URL).
    pub id: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// `owner/repo#123`, `FAC-123`, a Notion page id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_id: Option<String>,
    pub provider: String,
    pub kind: String,
    /// The connected app a `record` came from (provider `connector`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connector: Option<String>,
    /// `spec` when the file is the agent's spec.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_role: Option<String>,
    /// Records written before it existed are creations (`.default(Create)`).
    #[serde(default = "SessionArtifact::created")]
    pub action: String,
    /// `tool`, or `user_message` when the person linked it.
    pub source: String,
    /// ISO 8601, when `action` happened.
    pub created_at: String,
}

impl SessionArtifact {
    fn created() -> String {
        "create".into()
    }

    /// The list as Droid sends it, keeping every entry this reader can read
    /// and dropping the rest (`SessionArtifactsSchema`'s filter).
    pub fn list(value: &Value) -> Vec<Self> {
        value
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| serde_json::from_value::<Self>(item.clone()).ok())
            .filter(|a| !a.id.is_empty() && !a.url.is_empty())
            .collect()
    }
}

/// A doc in the workstream's shared folder the agent asked the person to
/// look at (`AttentionRequestSchema`, `protocol/droid/schemas/cli.ts:726`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionRequest {
    /// The `RequestAttention` call's id; what clearing it names.
    pub request_id: String,
    /// The file, relative to the shared folder.
    pub path: String,
    /// The section it points at, when it names one.
    #[serde(default)]
    pub heading: Option<AttentionHeading>,
    pub note: String,
    /// Unix epoch milliseconds.
    pub requested_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttentionHeading {
    pub slug: String,
    pub text: String,
}

impl AttentionRequest {
    /// A snapshot list as Droid sends it, skipping any entry this reader can't
    /// read (`readableListSchema`), and any without its required fields.
    pub fn list(value: &Value) -> Vec<Self> {
        value
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| serde_json::from_value::<Self>(item.clone()).ok())
            .filter(|r| !r.request_id.is_empty() && !r.path.is_empty() && r.requested_at >= 0)
            .collect()
    }
}

/// One of Factory's app commands a Droid run took (the desktop app runs them
/// itself: `S3`, `ly`, `J1`, R:876173-876342), and what it came to.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppCommand {
    /// Counts up per session, so a window takes each outcome once.
    pub seq: u64,
    /// `compress`, `handoff` or `create-skill`.
    pub name: String,
    /// Still on its way (Droid summarizing).
    #[serde(default)]
    pub running: bool,
    /// The text after the command: `/create-skill`'s workflow.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// What a compaction answered: how many messages it replaced, and the
    /// handoff's new session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removed: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_session: Option<String>,
    /// Why it failed, as Droid said it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// A subagent a session started: its invocation summary
/// (`subagentInvocations`, `child_session_available`) and its own session's
/// working state while it's followed.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Subagent {
    pub session_id: String,
    /// The `Task` call that started it, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_use_id: Option<String>,
    /// Droid's `TaskInvocationStatus`: `running`, `completed`, `failed` or
    /// `cancelled`.
    pub status: String,
    #[serde(default)]
    pub subagent_type: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// Its session's working state, while followed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_state: Option<String>,
    /// When it last changed state, Unix ms (the Done group's order).
    #[serde(default)]
    pub changed_at_ms: i64,
    /// When it started working, Unix ms, while followed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<i64>,
}

/// One scheduled loop of a session (a `session_prompt` cron).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLoop {
    pub id: String,
    /// `active`, `paused`, `running` or `error` (Droid's `held` shows as
    /// `paused`, as the desktop app maps it).
    pub status: String,
    /// The cron expression, in UTC.
    pub expression: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<String>,
    #[serde(default)]
    pub fire_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// The prompt it sends the session.
    pub prompt: String,
}

fn idle() -> String {
    "idle".into()
}

impl DroidSessionState {
    pub fn new(session_id: impl Into<String>) -> Self {
        Self {
            session_id: session_id.into(),
            working_state: idle(),
            ..Default::default()
        }
    }

    /// Droid is doing something now (not idle).
    pub fn working(&self) -> bool {
        self.working_state != "idle"
    }

    pub fn tool(&self, tool_use_id: &str) -> Option<&ToolActivity> {
        self.tools.iter().find(|t| t.tool_use_id == tool_use_id)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmRetry {
    pub attempt: u32,
    /// Droid's `LlmRetryReason` (`rate_limited`, `overloaded`, `timeout`,
    /// `network`, `empty_response`, ...).
    pub reason: String,
}

/// A tool call the session is making: its input while it streams, then its
/// live progress while it runs. Dropped once its result is saved.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolActivity {
    pub tool_use_id: String,
    pub name: String,
    /// Droid's `ToolExecutionLifecyclePhase` (`streaming_input`,
    /// `executing`, ...).
    pub phase: String,
    /// The call's input as streamed so far.
    #[serde(default)]
    pub input: Value,
    /// The call as a transcript card shows it (absent for tools that have
    /// no card, like `AskUser`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call: Option<crate::ToolCall>,
    /// Not yet in a saved message: the transcript has no card for it yet.
    #[serde(default)]
    pub unsaved: bool,
    /// An Execute's output so far (its `fullOutput`, capped).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
    /// A subagent's steps, newest last (capped).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub steps: Vec<ToolStep>,
}

/// One step a running tool reported (a subagent's tool call, message,
/// status or error).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolStep {
    /// `tool_call`, `tool_result`, `error`, `status` or `message`.
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    pub text: String,
}

/// One run of a hook (`hook_execution_started` / `_completed`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookExecution {
    pub hook_id: String,
    /// `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, ...
    pub event_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matcher: Option<String>,
    /// The commands it runs, as configured.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commands: Vec<String>,
    /// The tool call it ran around, for tool hooks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// The message it ran after or before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    /// `executing`, `completed` or `error`.
    pub status: String,
    /// It blocked what it ran around.
    #[serde(default)]
    pub prevented_action: bool,
    /// What each command said, as Droid reports it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub results: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundProcess {
    /// Droid's id for it: the tool call that started it, when known.
    pub id: String,
    pub pid: u64,
    pub command: String,
    pub started_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_use_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_file: Option<String>,
}

/// The transcript id (`WatchDocMessages`'s `chatId`) a bare Droid session is
/// watched under: a subagent's or a workstream agent's own session, read from
/// Droid's daemon as the desktop app opens one.
pub const SESSION_TRANSCRIPT_PREFIX: &str = "droid-session:";

/// [`SESSION_TRANSCRIPT_PREFIX`] for `session`.
pub fn session_transcript_id(session: &str) -> String {
    format!("{SESSION_TRANSCRIPT_PREFIX}{session}")
}

/// Who sent a message from another session of a workstream, as Droid's
/// daemon tags it (`sender`: `{kind: "agent", sessionId, title}` or
/// `{kind: "orchestrator", sessionId}`; Factory's `A_i`, R:79599). The
/// transcript shows it the way Zeron shows a message from another chat, keyed
/// by [`DroidSender::chat_key`] in Zeron's routing header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DroidSender {
    Agent { session_id: String, title: String },
    Orchestrator { session_id: String },
}

const SENDER_AGENT: &str = "droid-agent:";
const SENDER_ORCHESTRATOR: &str = "droid-orchestrator:";

impl DroidSender {
    /// The `sender` of a Droid message; `None` for one the person sent.
    pub fn of(message: &Value) -> Option<Self> {
        let sender = &message["sender"];
        let session_id = sender["sessionId"].as_str().filter(|s| !s.is_empty())?.to_owned();
        match sender["kind"].as_str()? {
            "agent" => Some(Self::Agent {
                session_id,
                title: sender["title"].as_str().unwrap_or_default().trim().to_owned(),
            }),
            "orchestrator" => Some(Self::Orchestrator { session_id }),
            _ => None,
        }
    }

    /// The chat key the routing header carries for it.
    pub fn chat_key(&self) -> String {
        match self {
            Self::Agent { session_id, .. } => format!("{SENDER_AGENT}{session_id}"),
            Self::Orchestrator { session_id } => format!("{SENDER_ORCHESTRATOR}{session_id}"),
        }
    }

    /// Its name as Factory names it (`X5i`): the agent's title, or
    /// "orchestrator".
    pub fn label(&self) -> &str {
        match self {
            Self::Agent { title, .. } if !title.is_empty() => title,
            Self::Agent { .. } => "agent",
            Self::Orchestrator { .. } => "orchestrator",
        }
    }

    /// The sender a routing header's chat key names, with its label.
    pub fn from_chat_key(key: &str, label: &str) -> Option<Self> {
        if let Some(session_id) = key.strip_prefix(SENDER_AGENT) {
            return Some(Self::Agent { session_id: session_id.to_owned(), title: label.to_owned() });
        }
        key.strip_prefix(SENDER_ORCHESTRATOR)
            .map(|session_id| Self::Orchestrator { session_id: session_id.to_owned() })
    }

    pub fn session_id(&self) -> &str {
        match self {
            Self::Agent { session_id, .. } | Self::Orchestrator { session_id } => session_id,
        }
    }
}

/// A message waiting in Droid's queue (`load_session`'s `queuedMessages`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedMessage {
    pub request_id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub image_paths: Vec<String>,
    /// Droid's `queuePlacement`: `end_of_turn` joins the running turn at its
    /// next boundary, `end_of_loop` waits for it to end.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub placement: String,
    /// A stop took it out of Droid's queue, and it waits here until the person
    /// sends or removes it (`LocalPausedAfterEsc`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub paused: bool,
}

/// What a stop handed back to the person's composer: the steering messages it
/// took out of Droid's queue (`queued_messages_discarded`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReturnedDraft {
    /// Moves each time: a reader takes each once.
    pub revision: u64,
    pub text: String,
}

/// A Droid chat's autonomy level, kept in its config's model options: Zeron's
/// three access modes can't say Medium.
pub const AUTONOMY_OPTION: &str = "droidAutonomy";
/// The model a Droid chat plans with in Spec mode (`specModeModelId`), and
/// its reasoning effort.
pub const SPEC_MODEL_OPTION: &str = "droidSpecModel";
pub const SPEC_REASONING_OPTION: &str = "droidSpecReasoning";

/// Droid's autonomy levels (`AutonomyLevel`), with the Factory desktop app's
/// words for them (`chat.chatComposerAutonomyMenuV3.levels`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Autonomy {
    Off,
    Low,
    Medium,
    High,
}

impl Autonomy {
    pub const ALL: [Autonomy; 4] = [Autonomy::Off, Autonomy::Low, Autonomy::Medium, Autonomy::High];

    /// Droid's wire value.
    pub fn wire(self) -> &'static str {
        match self {
            Autonomy::Off => "off",
            Autonomy::Low => "low",
            Autonomy::Medium => "medium",
            Autonomy::High => "high",
        }
    }

    pub fn from_wire(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|level| level.wire() == value)
    }

    /// The menu row's and the chip's label.
    pub fn label(self) -> &'static str {
        match self {
            Autonomy::Off => "Autonomy off",
            Autonomy::Low => "Low Autonomy",
            Autonomy::Medium => "Medium Autonomy",
            Autonomy::High => "High Autonomy",
        }
    }

    pub fn description(self) -> &'static str {
        match self {
            Autonomy::Off => "Always ask before editing files or running commands",
            Autonomy::Low => "Edit files freely, ask before running commands",
            Autonomy::Medium => "Only ask for commands that can't be undone",
            Autonomy::High => "Run most commands without asking",
        }
    }

    /// The next level, as Ctrl+L cycles them.
    pub fn next(self) -> Self {
        let at = Self::ALL.iter().position(|level| *level == self).unwrap_or(0);
        Self::ALL[(at + 1) % Self::ALL.len()]
    }

    /// The level a chat runs at: its own, else the one its access mode maps
    /// to (supervised `off`, auto-accept edits `low`, full access `high`).
    pub fn of(options: &serde_json::Map<String, Value>, access: crate::AccessMode) -> Self {
        options
            .get(AUTONOMY_OPTION)
            .and_then(Value::as_str)
            .and_then(Self::from_wire)
            .unwrap_or(match access {
                crate::AccessMode::Supervised => Autonomy::Off,
                crate::AccessMode::AutoAcceptEdits => Autonomy::Low,
                // (Zeron's Auto, never listed by Droid: carried over from
                // another agent's chat, the nearest of Droid's levels.)
                crate::AccessMode::Auto => Autonomy::Medium,
                crate::AccessMode::FullAccess => Autonomy::High,
            })
    }

    /// The access mode closest to this level, which the rest of Zeron reads.
    pub fn access(self) -> crate::AccessMode {
        match self {
            Autonomy::Off => crate::AccessMode::Supervised,
            Autonomy::Low | Autonomy::Medium => crate::AccessMode::AutoAcceptEdits,
            Autonomy::High => crate::AccessMode::FullAccess,
        }
    }
}

/// A Droid chat's Spec mode model, if it picked one.
pub fn spec_model(options: &serde_json::Map<String, Value>) -> Option<&str> {
    options.get(SPEC_MODEL_OPTION).and_then(Value::as_str).filter(|m| !m.is_empty())
}

/// Something the person does to a Droid session directly on Droid's daemon,
/// outside a turn.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DroidSessionAction {
    /// What app command `seq` came to, taken once ([`AppCommand`]; null
    /// when it still runs, was taken, or a later one stands).
    #[serde(rename_all = "camelCase")]
    TakeAppCommand { seq: u64 },
    /// `/create-skill`'s fork made ready as the desktop app readies it
    /// (`HZd`, R:867461-867505, steps 3-5): loaded, put in Spec mode, its
    /// skills listed. Answers the skills' files.
    PrepareSkillCreation,
    /// `/create-skill`'s ready fork sent `text` as the person's message
    /// (`HZd` step 6, `add_user_message`). Answers `{}`.
    #[serde(rename_all = "camelCase")]
    StartSkillCreation { text: String },
    /// A MessageUser lead: the person's reply in the thread of `reply_to`
    /// (a root's id), sent as the desktop app's `SN` sends it
    /// (`add_user_message` with `replyTo: [id]`, R28:393963). Answers `{}`.
    #[serde(rename_all = "camelCase")]
    ReplyInThread { text: String, reply_to: String },
    /// The new session a spec's approval made for this client to start, once
    /// (`spec_handoff_session_created`). Answers `SpecHandoff` or null.
    TakeSpecHandoff,
    /// `/cwd`: move the session to another folder
    /// (`change_working_directory`), and its chat with it. Answers
    /// `{resolvedPath}`. Sent with the chat's id (`chatId`).
    #[serde(rename_all = "camelCase")]
    ChangeDirectory { working_directory: String },
    /// A workstream lead's model picks, applied at once
    /// (`update_session_settings`, the agents' as the lead's tags).
    #[serde(rename_all = "camelCase")]
    ApplyWorkstreamModels {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning: Option<crate::ReasoningLevel>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent_model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent_reasoning: Option<String>,
    },
    /// A workstream's symbol, on its lead's tag (`changeSymbol`, the desktop
    /// app's R:1060715).
    #[serde(rename_all = "camelCase")]
    SetWorkstreamSymbol { symbol: String },
    /// End a background process (`kill_background_process`).
    #[serde(rename_all = "camelCase")]
    KillBackgroundProcess { process_id: String },
    /// `/compress`: compact the session in place, or `/handoff`: summarize it
    /// into a new session (`compact_session`, `mode: "handoff"`). Answers
    /// `{newSessionId, removedCount}`.
    #[serde(rename_all = "camelCase")]
    Compact {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        instructions: Option<String>,
        #[serde(default)]
        handoff: bool,
    },
    /// `/context`: the context window's breakdown (`get_context_breakdown`).
    ContextBreakdown,
    /// Pause a scheduled loop (`update_cron`, `status: "paused"`).
    #[serde(rename_all = "camelCase")]
    PauseLoop { cron_id: String },
    /// Resume a paused loop (`update_cron`, `status: "active"`).
    #[serde(rename_all = "camelCase")]
    ResumeLoop { cron_id: String },
    /// Stop a loop for good (`delete_cron`).
    #[serde(rename_all = "camelCase")]
    StopLoop { cron_id: String },
    /// The person opened or dismissed the doc the agent asked them to look
    /// at (`clear_attention_request`).
    #[serde(rename_all = "camelCase")]
    ClearAttention { request_id: String },
    /// The messages the session can rewind to (`[RewindPoint]`).
    RewindPoints,
    /// "Copy as Markdown": the session as the desktop app writes it
    /// (`C0a`); answers `{markdown}`.
    Markdown,
    /// Rewind to just before a message (`execute_rewind`); answers
    /// `{newSessionId}`.
    #[serde(rename_all = "camelCase")]
    Rewind { message_id: String, fork_title: String },
    /// Fork the session under `title` (`fork_session`); answers
    /// `{newSessionId}`.
    #[serde(rename_all = "camelCase")]
    Fork { title: String },
    /// The skill files the session can use (`list_skills`, each skill's
    /// `filePath`).
    Skills,
    /// A message sent while the session works, into Droid's queue
    /// (`add_user_message`). `wait_for_turn_end` queues it for after the turn
    /// (`end_of_loop`), else it steers into it. Answers `{requestId}`.
    #[serde(rename_all = "camelCase")]
    QueueMessage {
        text: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        image_paths: Vec<String>,
        #[serde(default)]
        wait_for_turn_end: bool,
    },
    /// A queued message steers instead of waiting (`resolve_queued_user_message`,
    /// `update_queue`, `end_of_turn`).
    #[serde(rename_all = "camelCase")]
    SendQueuedNow { request_id: String },
    /// A queued message leaves the queue (`resolve_queued_user_message`,
    /// `delete`).
    #[serde(rename_all = "camelCase")]
    RemoveQueued { request_id: String },
    /// A file in the session's folder, its bytes in base64
    /// (`get_workspace_file_content`, `encoding: "base64"`), as the desktop
    /// app reads a picture a spec names (`IWd`, R:859185). Answers
    /// `{content, mimeType?}`, or `{failed}` with what Droid said when it
    /// answered with an error (a connection that failed is an error).
    #[serde(rename_all = "camelCase")]
    WorkspaceFile { file_path: String },
}

/// A message of the person's a session can rewind to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindPoint {
    pub message_id: String,
    /// Its text, the content's text parts joined (`Npn`).
    pub text: String,
}

impl RewindPoint {
    /// A user message with text, else nothing.
    pub fn of(message: &Value) -> Option<Self> {
        if message["role"] != "user" {
            return None;
        }
        let text = match &message["content"] {
            Value::String(text) => text.clone(),
            Value::Array(parts) => parts
                .iter()
                .filter(|p| p["type"] == "text")
                .filter_map(|p| p["text"].as_str())
                .filter(|t| !t.is_empty())
                .collect::<Vec<_>>()
                .join("\n"),
            _ => String::new(),
        };
        let text = text.trim();
        let id = message["id"].as_str().filter(|id| !id.is_empty())?;
        (!text.is_empty()).then(|| Self { message_id: id.to_owned(), text: text.to_owned() })
    }

    /// The modal's line for it (`Bri`): whitespace folded, 160 characters.
    pub fn preview(&self) -> String {
        let folded = self.text.split_whitespace().collect::<Vec<_>>().join(" ");
        if folded.chars().count() <= 160 {
            folded
        } else {
            format!("{}\u{2026}", folded.chars().take(160).collect::<String>())
        }
    }
}

/// One session Droid's search found (`daemon.search_sessions`), with the
/// first snippet of its best hit; and, as the desktop app's search reads it
/// (`Che` R:922707-922717), how many hits it has and every hit's snippets,
/// as Droid wrote them (`<mark>` on the match).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchHit {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Unix milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
    /// `hits.length`.
    #[serde(default)]
    pub hit_count: usize,
    /// Every hit's snippets, in order (`hits.flatMap(h => h.snippets)`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub snippets: Vec<String>,
}

impl SessionSearchHit {
    /// The sessions of a `search_sessions` answer, in its order.
    pub fn from_result(result: &Value) -> Vec<Self> {
        result["sessions"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|session| {
                Some(Self {
                    session_id: session["sessionId"].as_str()?.to_owned(),
                    title: session["title"].as_str().filter(|t| !t.trim().is_empty()).map(str::to_owned),
                    updated_at: session["updatedAt"].as_f64().map(|t| t as i64),
                    snippet: session["hits"]
                        .as_array()
                        .and_then(|hits| hits.first())
                        .and_then(|hit| hit["snippets"].as_array()?.first()?.as_str())
                        .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" ")),
                    hit_count: session["hits"].as_array().map_or(0, Vec::len),
                    snippets: session["hits"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .flat_map(|hit| hit["snippets"].as_array().into_iter().flatten())
                        .filter_map(|s| s.as_str().map(str::to_owned))
                        .collect(),
                })
            })
            .collect()
    }
}

/// The session's own settings (`settings_updated`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DroidSessionSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    /// `auto`, `spec` or `mission`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interaction_mode: Option<String>,
    /// `off`, `low`, `medium` or `high`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub autonomy_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spec_mode_model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spec_mode_reasoning_effort: Option<String>,
}

#[cfg(test)]
mod sender_tests {
    use super::*;

    #[test]
    fn a_senders_key_survives_zerons_routing_header() {
        let agent = DroidSender::of(&serde_json::json!({
            "sender": {"kind": "agent", "sessionId": "s-1", "title": "Question Asker"}
        }))
        .expect("agent");
        let text = crate::agent_messages::agent_message(agent.label(), &agent.chat_key(), "Coffee.");
        let (sender, body) = crate::agent_messages::agent_message_sender(&text).expect("header");
        assert_eq!(body, "Coffee.");
        assert_eq!(DroidSender::from_chat_key(&sender.chat_id, &sender.title), Some(agent));
        let lead = DroidSender::of(&serde_json::json!({"sender": {"kind": "orchestrator", "sessionId": "s-0"}}))
            .expect("lead");
        assert_eq!(lead.label(), "orchestrator");
        assert_eq!(DroidSender::from_chat_key(&lead.chat_key(), "orchestrator"), Some(lead));
        assert!(DroidSender::of(&serde_json::json!({"role": "user"})).is_none());
        assert!(DroidSender::from_chat_key("chat-1", "x").is_none());
    }
}

#[cfg(test)]
mod search_tests {
    use super::*;

    #[test]
    fn a_hit_counts_its_hits_and_keeps_every_snippet_as_the_app_reads_them() {
        let hits = SessionSearchHit::from_result(&serde_json::json!({"sessions": [
            {"sessionId": "s-1", "title": " ", "updatedAt": 5.0, "hits": [
                {"snippets": ["a <mark>cat</mark>", "two\n<mark>cats</mark>"]},
                {"snippets": ["three"]},
            ]},
            {"sessionId": "s-2", "title": "Two"},
        ]}));
        assert_eq!(hits[0].title, None);
        assert_eq!((hits[0].hit_count, hits[0].snippets.len()), (2, 3), "Che: hits.length, the snippets flattened");
        assert_eq!(hits[0].snippets[1], "two\n<mark>cats</mark>", "as Droid wrote them");
        assert_eq!(hits[0].snippet.as_deref(), Some("a <mark>cat</mark>"));
        assert_eq!((hits[1].hit_count, hits[1].snippets.len()), (0, 0));
    }
}
