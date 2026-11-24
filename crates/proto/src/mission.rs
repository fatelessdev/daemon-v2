//! Droid's missions (Factory's Missions 1.0): the mission snapshot a Droid
//! orchestrator chat carries, and what Mission Control derives from it.
//!
//! - The wire types mirror Droid's protocol schemas field for field
//!   (`droid-sdk-core` `mission-decomposition.ts`, `client.ts`
//!   `MissionStateSchema`), camelCase like the wire, so a snapshot parses
//!   straight off `load_session` and the mission notifications.
//! - [`MissionSnapshot::apply`] is Droid's `MissionStore` (`daemon-sdk`):
//!   how each [`MissionUpdate`] changes the snapshot.
//! - The derivations below are Droid's (`@factory/utils/mission`, Mission
//!   Control's `utils/`), ported so every Zeron surface shows the same
//!   numbers the TUI does.
use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::{DateTime, Datelike, Local, TimeZone, Timelike, Utc};
use serde::{Deserialize, Serialize};

/// The mission runner's state (`MissionState`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MissionState {
    /// In planning, before the run is initialized.
    Planning,
    /// Idle, waiting for the person.
    #[default]
    AwaitingInput,
    /// Creating mission artifacts after the proposal was accepted.
    Initializing,
    /// The runner spawns and watches workers.
    Running,
    /// Paused by the person (or automatically); resumable.
    Paused,
    /// A worker handed back or failed; the orchestrator acts next.
    OrchestratorTurn,
    /// Every feature is done.
    Completed,
}

impl MissionState {
    /// The states the mission clock runs in (`isMissionStateTimingActive`).
    pub fn timing_active(self) -> bool {
        matches!(
            self,
            Self::Initializing | Self::Running | Self::OrchestratorTurn
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FeatureStatus {
    Pending,
    InProgress,
    Completed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FeatureSuccessState {
    Success,
    Partial,
    Failure,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IssueSeverity {
    Blocking,
    NonBlocking,
    Suggestion,
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MissionPauseReason {
    #[serde(rename = "unrecoverable_usage_402")]
    UnrecoverableUsage402,
    FeatureRetryLimitExceeded,
    ScopeGrowthLimitExceeded,
    #[serde(other)]
    Other,
}

impl MissionPauseReason {
    /// Pauses the person must act on: Mission Control closes when one lands
    /// while it is open.
    pub fn exits_mission_control(self) -> bool {
        !matches!(self, Self::Other)
    }
}

/// One feature of the mission plan (`MissionFeatureSchema`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionFeature {
    pub id: String,
    pub description: String,
    pub status: FeatureStatus,
    pub skill_name: String,
    #[serde(default)]
    pub preconditions: Vec<String>,
    #[serde(default)]
    pub expected_behavior: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fulfills: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub milestone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_session_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_worker_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_worker_session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredIssue {
    pub severity: IssueSeverity,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggested_fix: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerificationCommand {
    pub command: String,
    pub exit_code: f64,
    pub observation: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveCheck {
    pub action: String,
    pub observed: String,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Verification {
    #[serde(default)]
    pub commands_run: Vec<VerificationCommand>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interactive_checks: Option<Vec<InteractiveCheck>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestCase {
    pub name: String,
    pub verifies: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestFile {
    pub file: String,
    #[serde(default)]
    pub cases: Vec<TestCase>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tests {
    #[serde(default)]
    pub added: Vec<TestFile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated: Option<Vec<String>>,
    #[serde(default)]
    pub coverage: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillDeviation {
    pub step: String,
    pub what_i_did_instead: String,
    pub why: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillFeedback {
    pub followed_procedure: bool,
    #[serde(default)]
    pub deviations: Vec<SkillDeviation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggested_changes: Option<Vec<String>>,
}

/// A worker's completion handoff (`HandoffSchema`).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Handoff {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub salient_summary: Option<String>,
    #[serde(default)]
    pub what_was_implemented: String,
    #[serde(default)]
    pub what_was_left_undone: String,
    #[serde(default)]
    pub verification: Verification,
    #[serde(default)]
    pub tests: Tests,
    #[serde(default)]
    pub discovered_issues: Vec<DiscoveredIssue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_feedback: Option<SkillFeedback>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DismissalRecord {
    #[serde(rename = "type")]
    pub kind: String,
    pub source_feature_id: String,
    pub summary: String,
    pub justification: String,
}

/// One progress log entry (`ProgressLogEntrySchema`); entries of a type this
/// build does not know read as [`ProgressLogEntry::Unknown`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ProgressLogEntry {
    MissionAccepted {
        timestamp: String,
        title: String,
    },
    #[serde(rename_all = "camelCase")]
    MissionPaused {
        timestamp: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pause_reason: Option<MissionPauseReason>,
    },
    #[serde(rename_all = "camelCase")]
    MissionResumed {
        timestamp: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resume_worker_session_id: Option<String>,
    },
    MissionRunStarted {
        timestamp: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    WorkerStarted {
        timestamp: String,
        worker_session_id: String,
        #[serde(default)]
        spawn_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        feature_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        substituted_from_model_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    WorkerSelectedFeature {
        timestamp: String,
        worker_session_id: String,
        feature_id: String,
    },
    #[serde(rename_all = "camelCase")]
    WorkerCompleted {
        timestamp: String,
        worker_session_id: String,
        feature_id: String,
        success_state: FeatureSuccessState,
        #[serde(default)]
        return_to_orchestrator: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        commit_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        repo_path: Option<String>,
        exit_code: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        validators_passed: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        handoff: Option<Box<Handoff>>,
    },
    #[serde(rename_all = "camelCase")]
    WorkerFailed {
        timestamp: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        worker_session_id: Option<String>,
        #[serde(default)]
        spawn_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exit_code: Option<i64>,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        failure_reason: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    WorkerPaused {
        timestamp: String,
        worker_session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        feature_id: Option<String>,
    },
    HandoffItemsDismissed {
        timestamp: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        dismissals: Option<Vec<DismissalRecord>>,
    },
    #[serde(rename_all = "camelCase")]
    MilestoneValidationTriggered {
        timestamp: String,
        milestone: String,
        feature_id: String,
    },
    #[serde(other)]
    Unknown,
}

impl ProgressLogEntry {
    pub fn timestamp(&self) -> Option<&str> {
        use ProgressLogEntry::*;
        match self {
            MissionAccepted { timestamp, .. }
            | MissionPaused { timestamp, .. }
            | MissionResumed { timestamp, .. }
            | MissionRunStarted { timestamp, .. }
            | WorkerStarted { timestamp, .. }
            | WorkerSelectedFeature { timestamp, .. }
            | WorkerCompleted { timestamp, .. }
            | WorkerFailed { timestamp, .. }
            | WorkerPaused { timestamp, .. }
            | HandoffItemsDismissed { timestamp, .. }
            | MilestoneValidationTriggered { timestamp, .. } => Some(timestamp),
            Unknown => None,
        }
    }

    /// `getMissionProgressLogEntryWorkerSessionId`.
    pub fn worker_session_id(&self) -> Option<&str> {
        use ProgressLogEntry::*;
        match self {
            WorkerStarted {
                worker_session_id, ..
            }
            | WorkerSelectedFeature {
                worker_session_id, ..
            }
            | WorkerCompleted {
                worker_session_id, ..
            }
            | WorkerPaused {
                worker_session_id, ..
            } => Some(worker_session_id),
            WorkerFailed {
                worker_session_id, ..
            } => worker_session_id.as_deref(),
            _ => None,
        }
    }

    /// `getMissionProgressLogEntryFeatureId`.
    pub fn feature_id(&self) -> Option<&str> {
        use ProgressLogEntry::*;
        match self {
            WorkerStarted { feature_id, .. } | WorkerPaused { feature_id, .. } => {
                feature_id.as_deref()
            }
            WorkerSelectedFeature { feature_id, .. }
            | WorkerCompleted { feature_id, .. }
            | MilestoneValidationTriggered { feature_id, .. } => Some(feature_id),
            _ => None,
        }
    }

    fn timestamp_ms(&self) -> Option<i64> {
        self.timestamp().and_then(parse_ms)
    }
}

/// When a worker started and ended (`WorkerStateInfoSchema`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerStateInfo {
    pub started_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
}

/// A session's token usage (`TokenUsageSchema`).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionTokenUsage {
    #[serde(default)]
    pub input_tokens: f64,
    #[serde(default)]
    pub output_tokens: f64,
    #[serde(default)]
    pub cache_creation_tokens: f64,
    #[serde(default)]
    pub cache_read_tokens: f64,
    #[serde(default)]
    pub thinking_tokens: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub factory_credits: Option<f64>,
}

impl MissionTokenUsage {
    fn add(&mut self, other: &Self) {
        self.input_tokens += other.input_tokens;
        self.output_tokens += other.output_tokens;
        self.cache_creation_tokens += other.cache_creation_tokens;
        self.cache_read_tokens += other.cache_read_tokens;
        self.thinking_tokens += other.thinking_tokens;
        if let Some(credits) = other.factory_credits {
            *self.factory_credits.get_or_insert(0.0) += credits;
        }
    }

    /// `formatMissionFactoryStandardCredits`.
    pub fn credits_display(&self) -> String {
        format_token_count(self.factory_credits.unwrap_or(0.0))
    }
}

/// The per-role mission models and validator switches
/// (`MissionModelSettingsSchema`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionModelSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub validation_worker_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub validation_worker_reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skip_scrutiny: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skip_user_testing: Option<bool>,
}

/// A mission orchestrator's state (`MissionStateSchema`, the store's
/// `getSnapshot`).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionSnapshot {
    pub state: MissionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_directory: Option<String>,
    #[serde(default)]
    pub features: Vec<MissionFeature>,
    #[serde(default)]
    pub progress_log: Vec<ProgressLogEntry>,
    #[serde(default)]
    pub worker_session_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub worker_states: BTreeMap<String, WorkerStateInfo>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub token_usage_by_session_id: BTreeMap<String, MissionTokenUsage>,
    /// Zeron's: each worker's model, from its own session settings (the
    /// session viewer's "Model:"). Droid's store reads it live instead.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub worker_models: BTreeMap<String, WorkerModel>,
    /// Zeron's: the orchestrator session's own `missionSettings`, as Droid
    /// last reported them (Mission Models, progress estimates).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mission_settings: Option<MissionModelSettings>,
    /// Zeron's: each live worker's working state and since when (the session
    /// viewer's activity line).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub worker_activity: BTreeMap<String, WorkerActivity>,
    /// Each workstream agent's latest step, from its own messages (the
    /// roster's activity line, Factory's `latestActivity`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub worker_step: BTreeMap<String, String>,
    /// Zeron's: what a workstream agent needs from the person, by its
    /// session: a question or a permission its lead relayed, or a failed
    /// turn. Absent while it needs nothing (Factory's roster "attention").
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub agent_attention: BTreeMap<String, AgentAttention>,
    /// The roster's attention line for each agent in `agent_attention`, in
    /// Factory's words (`gYd`: "Needs approval to run Execute", "Has 2
    /// questions for you").
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub agent_attention_summary: BTreeMap<String, String>,
    /// Since when each agent in `agent_attention` has waited, in Unix
    /// milliseconds (the request's `timestamp`, Factory's `sinceMs`): the
    /// lead's attention card shows the longest-waiting agent first (`xYd`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub agent_attention_since: BTreeMap<String, i64>,
}

/// Why a workstream agent needs the person: Factory's
/// `missionAgentAttentionKind`, a pending prompt only (a failed turn is not
/// one; Factory's roster reads that agent as ready).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentAttention {
    /// It asked a question (AskUser) and waits for the answer.
    Question,
    /// It waits for a tool approval.
    Permission,
}

/// A worker's model and reasoning effort, as its session settings name them.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerModel {
    pub model_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

/// A worker's working state (`DroidWorkingState`) and when it entered it.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerActivity {
    /// `idle`, `streaming_assistant_message`, `executing_tool`,
    /// `waiting_for_tool_confirmation`, `compacting_conversation`, … as
    /// Droid names them.
    pub state: String,
    pub changed_at_ms: i64,
}

/// A session's working state as Droid's daemon broadcasts it to every
/// connection (`droid_working_state_changed`), stamped when it arrived, as
/// the desktop app's runtime stamps `lastBroadcast` (`bindBroadcasts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingStateBroadcast {
    pub session_id: String,
    #[serde(flatten)]
    pub activity: WorkerActivity,
}

/// The phase Mission Control's worker activity line shows
/// (`MissionWorkerActivityStatus`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerPhase {
    Starting,
    WaitingForModel,
    RunningTool,
    WaitingForApproval,
    Compacting,
}

impl WorkerActivity {
    /// The phase for the line (the TUI's `mapWorkingState`, which reads an
    /// unknown state as idle). The line shows nothing for
    /// [`WorkerPhase::WaitingForModel`] once the worker's latest message has
    /// text.
    pub fn phase(&self) -> WorkerPhase {
        match self.state.as_str() {
            "thinking" | "authenticating" | "streaming_assistant_message" => {
                WorkerPhase::WaitingForModel
            }
            "executing_tool" => WorkerPhase::RunningTool,
            "waiting_for_tool_confirmation" => WorkerPhase::WaitingForApproval,
            "compacting_conversation" => WorkerPhase::Compacting,
            _ => WorkerPhase::Starting,
        }
    }
}

/// What Mission Control asks of the running orchestrator (beyond Stop and
/// a prompt, which are the chat's own).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MissionCommand {
    /// `droid.kill_worker_session`.
    #[serde(rename_all = "camelCase")]
    KillWorker { worker_session_id: String },
    /// `droid.interrupt_worker_session` (the session viewer's `s`).
    #[serde(rename_all = "camelCase")]
    InterruptWorker { worker_session_id: String },
    /// `droid.send_worker_message`.
    #[serde(rename_all = "camelCase")]
    MessageWorker {
        worker_session_id: String,
        text: String,
    },
    /// `missionSettings` on `droid.update_session_settings`: only the fields
    /// set change (Mission Models).
    Settings { settings: MissionModelSettings },
    /// The person's rename of one of a workstream lead's agents
    /// (`droid.rename_agent_session`); the lead keeps that name.
    #[serde(rename_all = "camelCase")]
    RenameAgent {
        agent_session_id: String,
        title: String,
    },
}

/// The chat-level model option that puts a Droid chat in Mission mode
/// (`"on"`). It rides `model_options` like Droid's Script mode, so it moves
/// with the chat config; pickers keep it across model switches
/// ([`is_chat_level_option`]).
pub const MISSION_MODE_OPTION: &str = "missionMode";

/// The doc a mission worker's transcript streams into: a subagent-style doc
/// of the orchestrator chat (`{chatId}--sub--mw-{worker}`), kept within the
/// doc id alphabet and length (`^[A-Za-z0-9_-]{1,128}$`). Engine and every
/// client derive it here.
pub fn worker_doc_id(chat_id: &str, worker_session_id: &str) -> String {
    let id: String = format!("{chat_id}--sub--mw-{worker_session_id}")
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    id.chars().take(128).collect()
}

/// Options that belong to the chat, not to a model: no model offers them,
/// and a model switch keeps them.
pub fn is_chat_level_option(id: &str) -> bool {
    id == MISSION_MODE_OPTION
        || id == WORKSTREAM_AGENT_MODEL_OPTION
        || id == WORKSTREAM_AGENT_REASONING_OPTION
        || id == DROID_SESSION_OPTION
}

/// Extra `initialize_session` fields a Droid chat's session starts with
/// (an object: `tags`, `sessionSource`, `title`, `blockOnMcpLoad`, ...), as
/// the Factory desktop app passes them when it opens a session for a
/// purpose (an automation's run). Only a fresh session takes them.
pub const DROID_SESSION_OPTION: &str = "droidSession";

/// Daemon: set by the host engine on a Droid run whose chat is a child chat
/// (a workstream agent, a subagent, a mission worker: the chat has a parent),
/// so the Droid driver offers no `/rewind-conversation` there, as Factory's
/// `e2` offers no rewind in a worker, child or called session (R:875760).
/// Never the chat's own: the host stamps it on every run and replaces a
/// sender's ([`stamp_child_chat`]).
pub const CHILD_CHAT_OPTION: &str = "zeronChildChat";

/// Whether the host stamped the run as a child chat's.
pub fn child_chat(options: &serde_json::Map<String, serde_json::Value>) -> bool {
    options.get(CHILD_CHAT_OPTION) == Some(&serde_json::Value::Bool(true))
}

/// The host's stamp: `child` set, anything a sender put there replaced.
pub fn stamp_child_chat(options: &mut serde_json::Map<String, serde_json::Value>, child: bool) {
    if child {
        options.insert(CHILD_CHAT_OPTION.into(), serde_json::Value::Bool(true));
    } else {
        options.remove(CHILD_CHAT_OPTION);
    }
}

/// A workstream lead chat's model for the agents it spawns (Factory's
/// roster Settings: "agent model"); unset, they run on the chat's model.
pub const WORKSTREAM_AGENT_MODEL_OPTION: &str = "workstreamAgentModel";

/// The chat's pick for its workstream agents' model, if any.
pub fn workstream_agent_model(options: &serde_json::Map<String, serde_json::Value>) -> Option<&str> {
    options
        .get(WORKSTREAM_AGENT_MODEL_OPTION)
        .and_then(|v| v.as_str())
        .filter(|m| !m.is_empty())
}

/// A workstream lead chat's reasoning effort for its agents, as Droid names
/// efforts (Factory's workstream settings "Agent reasoning"); unset, they
/// inherit.
pub const WORKSTREAM_AGENT_REASONING_OPTION: &str = "workstreamAgentReasoning";

/// The chat's pick for its workstream agents' reasoning effort, if any.
pub fn workstream_agent_reasoning(options: &serde_json::Map<String, serde_json::Value>) -> Option<&str> {
    options
        .get(WORKSTREAM_AGENT_REASONING_OPTION)
        .and_then(|v| v.as_str())
        .filter(|e| !e.is_empty())
}

/// Whether a chat's options put it in Mission mode.
pub fn mission_mode(options: &serde_json::Map<String, serde_json::Value>) -> bool {
    options.get(MISSION_MODE_OPTION).and_then(|v| v.as_str()) == Some("on")
}

/// [`MISSION_MODE_OPTION`]'s value for a Missions 2.0 lead.
pub const MISSION_V2: &str = "v2";

/// Whether a chat's options make it a Missions 2.0 lead: Droid's
/// `mission-v2` orchestrator, whose agents are sessions of their own (Droid
/// 1.0's missions are [`mission_mode`]).
pub fn mission_v2(options: &serde_json::Map<String, serde_json::Value>) -> bool {
    options.get(MISSION_MODE_OPTION).and_then(|v| v.as_str()) == Some(MISSION_V2)
}

/// A Missions 2.0 mission on a device's disk: its lead session and the
/// agents it spawned, read from Droid's session files (each tagged
/// `mission-v2`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionV2Listing {
    /// The lead's session, which is the mission's id.
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// When the lead's transcript last changed (RFC 3339).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub agents: Vec<MissionV2Agent>,
    /// Every pull request the lead and its agents opened, changed, closed
    /// or merged (their session `artifacts`), one per URL as the desktop
    /// app's PRs tab merges them (`jke`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pull_requests: Vec<WorkstreamPullRequest>,
    /// The workstream's shared folder, recorded on the lead's tag
    /// (`metadata.spaceId`, the desktop app's `U7r`), once Droid made it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_id: Option<String>,
    /// The workstream runs on the Ledger (`metadata.ledger` on the lead's
    /// tag, the desktop app's `qwn`): its Migration tab shows.
    #[serde(default)]
    pub ledger: bool,
    /// The workstream's symbol (`metadata.symbol` on the lead's tag, the
    /// desktop app's `V7r`), when one was chosen; Factory's name for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
    /// Daemon (Hackbot HQ): the workstream's profile, mirrored on the lead's
    /// tag (`metadata.workstreamProfile`, only `hackbot-hq`); Droid's session
    /// settings hold the authority. Factory has no such field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workstream_profile: Option<String>,
    /// The lead's session is archived in Droid (`archivedAt`); the sidebar
    /// leaves such a workstream out, as the desktop app's does (`utf`,
    /// R:1058106).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub archived: bool,
}

/// A pull request a workstream's sessions recorded (a `pull_request`
/// session artifact).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkstreamPullRequest {
    pub url: String,
    pub number: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The weightiest thing a session did to it: `create`, `update`,
    /// `close` or `merge` (merge outranks close outranks the rest).
    pub last_action: String,
    /// When it was last recorded, in Unix milliseconds.
    pub recorded_at_ms: i64,
}

/// One agent of a Missions 2.0 mission.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionV2Agent {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub status: MissionV2AgentStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    /// Its latest assistant text, for a one-line preview.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_text: Option<String>,
    /// Questions it has open for the person (Droid's daemon counts them).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub pending_questions: u32,
    /// Permission requests it has open for the person.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub pending_permissions: u32,
    /// The pull requests its own session recorded (its roster row's badge,
    /// Factory's `giu`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pull_requests: Vec<WorkstreamPullRequest>,
    /// The listener that started it, by the listener agent's session; a
    /// listener agent carries its own (`listenerId` on its tag).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listener_id: Option<String>,
    /// The item a listener started it for (`listenerItem`, Factory's `tbr`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listener_item: Option<ListenerItem>,
}

/// What a listener picked up (`listenerItem`): an issue, an alert, a message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListenerItem {
    /// Where it came from (`github`, `linear`, `sentry`, …).
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// What an agent's transcript says it is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MissionV2AgentStatus {
    /// Its last turn has not ended.
    Working,
    /// Its last turn ended; it waits for a message.
    Idle,
    /// It waits on the person: a question or permission request is open,
    /// or it waits for a tool confirmation (the desktop roster's
    /// `WaitingOnYou`).
    WaitingOnYou,
    /// Archived (the desktop roster's `Archived` group).
    Archived,
}

/// A mission on a device's disk, as Droid's `/missions` lists it
/// (`readMissionArtifactMetadataForSession`), keyed by its orchestrator
/// session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionListing {
    pub session_id: String,
    pub state: MissionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_directory: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub elapsed_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_features: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_features: Option<usize>,
    /// A Missions 2.0 mission ([`MissionV2Listing`]) listed beside 1.0 ones:
    /// how many agents it has. None for a 1.0 mission.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub v2_agents: Option<usize>,
}

impl MissionV2Listing {
    /// This mission as a row of the Missions page: running while an agent
    /// works, else waiting on the lead's next message.
    pub fn as_listing(&self) -> MissionListing {
        let working = self
            .agents
            .iter()
            .any(|agent| agent.status == MissionV2AgentStatus::Working);
        MissionListing {
            session_id: self.session_id.clone(),
            state: if working {
                MissionState::Running
            } else {
                MissionState::AwaitingInput
            },
            title: self.title.clone(),
            working_directory: self.cwd.clone(),
            created_at: None,
            updated_at: self.updated_at.clone(),
            elapsed_ms: None,
            completed_features: None,
            total_features: None,
            v2_agents: Some(self.agents.len()),
        }
    }
}

/// One change to a mission, as Droid's notifications carry it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MissionUpdate {
    /// `load_session`'s mission: replaces everything.
    #[serde(rename_all = "camelCase")]
    Snapshot { snapshot: Box<MissionSnapshot> },
    /// `mission_state_changed`.
    #[serde(rename_all = "camelCase")]
    State {
        state: MissionState,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        updated_at: Option<String>,
    },
    /// `mission_features_changed`: the whole plan.
    Features { features: Vec<MissionFeature> },
    /// `mission_progress_entry`: the whole log.
    #[serde(rename_all = "camelCase")]
    ProgressLog { progress_log: Vec<ProgressLogEntry> },
    /// `mission_worker_started`.
    #[serde(rename_all = "camelCase")]
    WorkerStarted {
        worker_session_id: String,
        /// When the driver saw it (the store stamps `new Date()`).
        at: String,
    },
    /// `mission_worker_completed`.
    #[serde(rename_all = "camelCase")]
    WorkerCompleted {
        worker_session_id: String,
        exit_code: i64,
        at: String,
    },
    /// A worker's model, from its relayed `settings_updated`.
    #[serde(rename_all = "camelCase")]
    WorkerModel {
        worker_session_id: String,
        model: WorkerModel,
    },
    /// A worker's relayed `droid_working_state_changed`.
    #[serde(rename_all = "camelCase")]
    WorkerActivity {
        worker_session_id: String,
        activity: WorkerActivity,
    },
    /// What a workstream agent is doing now, from its latest messages
    /// ("Running 2 commands"; Factory's `latestActivity`); `None` clears it.
    #[serde(rename_all = "camelCase")]
    WorkerStep {
        worker_session_id: String,
        step: Option<String>,
    },
    /// The model the chat's own Droid session runs on, as its
    /// `settings_updated` reports it (the desktop app's `setModelId`).
    SessionModel { model: WorkerModel },
    /// The mode and autonomy level the chat's own Droid session moved to, as
    /// its `settings_updated` reports them (the desktop app's
    /// `applyInteractionSettings`, R:100820-100830): `plan` is Spec mode,
    /// `autonomy` Droid's wire level. Only what changed is set.
    SessionMode {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        plan: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        autonomy: Option<String>,
    },
    /// What a workstream agent now needs from the person (`None`: nothing).
    #[serde(rename_all = "camelCase")]
    AgentAttention {
        session_id: String,
        attention: Option<AgentAttention>,
        /// Its attention line ([`MissionSnapshot::agent_attention_summary`]).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        /// When the prompt arrived ([`MissionSnapshot::agent_attention_since`]).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        since_ms: Option<i64>,
    },
    /// The orchestrator's `missionSettings` from its `settings_updated`.
    Settings { settings: MissionModelSettings },
    /// `session_token_usage_changed` for the orchestrator or a known worker.
    #[serde(rename_all = "camelCase")]
    TokenUsage {
        session_id: String,
        usage: MissionTokenUsage,
    },
}

impl MissionSnapshot {
    /// Fold one update in, as Droid's `MissionStore` does.
    pub fn apply(&mut self, update: MissionUpdate) {
        match update {
            MissionUpdate::Snapshot { snapshot } => {
                let mut snapshot = *snapshot;
                // Droid's snapshot has no Zeron-only maps: keep ours.
                if snapshot.worker_models.is_empty() {
                    snapshot.worker_models = std::mem::take(&mut self.worker_models);
                }
                if snapshot.worker_activity.is_empty() {
                    snapshot.worker_activity = std::mem::take(&mut self.worker_activity);
                }
                if snapshot.worker_step.is_empty() {
                    snapshot.worker_step = std::mem::take(&mut self.worker_step);
                }
                if snapshot.agent_attention.is_empty() {
                    snapshot.agent_attention = std::mem::take(&mut self.agent_attention);
                    snapshot.agent_attention_summary = std::mem::take(&mut self.agent_attention_summary);
                    snapshot.agent_attention_since = std::mem::take(&mut self.agent_attention_since);
                }
                if snapshot.mission_settings.is_none() {
                    snapshot.mission_settings = self.mission_settings.take();
                }
                // `addWorkerWithState` / `addWorker`: every listed worker has a state.
                for id in snapshot.worker_session_ids.clone() {
                    snapshot.worker_states.entry(id).or_default();
                }
                *self = snapshot;
                self.collect_feature_workers();
            }
            MissionUpdate::State { state, updated_at } => {
                self.state = state;
                if updated_at.is_some() {
                    self.updated_at = updated_at;
                }
            }
            MissionUpdate::Features { features } => {
                self.features = features;
                self.collect_feature_workers();
            }
            MissionUpdate::ProgressLog { progress_log } => {
                if let Some(title) = progress_log.iter().find_map(|entry| match entry {
                    ProgressLogEntry::MissionAccepted { title, .. } => Some(title.clone()),
                    _ => None,
                }) {
                    self.title = Some(title);
                }
                self.progress_log = progress_log;
                self.derive_worker_states();
            }
            MissionUpdate::WorkerStarted {
                worker_session_id,
                at,
            } => {
                self.add_worker_id(&worker_session_id);
                self.worker_states
                    .entry(worker_session_id)
                    .or_insert(WorkerStateInfo {
                        started_at: at,
                        ..Default::default()
                    });
            }
            MissionUpdate::WorkerCompleted {
                worker_session_id,
                exit_code,
                at,
            } => {
                self.add_worker_id(&worker_session_id);
                let started_at = self
                    .worker_states
                    .get(&worker_session_id)
                    .map(|s| s.started_at.clone())
                    .unwrap_or_else(|| at.clone());
                self.worker_states.insert(
                    worker_session_id,
                    WorkerStateInfo {
                        started_at,
                        completed_at: Some(at),
                        exit_code: Some(exit_code),
                    },
                );
            }
            MissionUpdate::TokenUsage { session_id, usage } => {
                self.token_usage_by_session_id.insert(session_id, usage);
            }
            MissionUpdate::Settings { settings } => {
                self.mission_settings = Some(settings);
            }
            MissionUpdate::WorkerModel {
                worker_session_id,
                model,
            } => {
                self.worker_models.insert(worker_session_id, model);
            }
            MissionUpdate::WorkerActivity {
                worker_session_id,
                activity,
            } => {
                self.worker_activity.insert(worker_session_id, activity);
            }
            MissionUpdate::WorkerStep { worker_session_id, step } => match step {
                Some(step) => {
                    self.worker_step.insert(worker_session_id, step);
                }
                None => {
                    self.worker_step.remove(&worker_session_id);
                }
            },
            MissionUpdate::SessionModel { .. } | MissionUpdate::SessionMode { .. } => {}
            MissionUpdate::AgentAttention {
                session_id,
                attention,
                summary,
                since_ms,
            } => match attention {
                Some(attention) => {
                    match summary {
                        Some(summary) => self.agent_attention_summary.insert(session_id.clone(), summary),
                        None => self.agent_attention_summary.remove(&session_id),
                    };
                    match since_ms {
                        Some(since) => self.agent_attention_since.insert(session_id.clone(), since),
                        None => self.agent_attention_since.remove(&session_id),
                    };
                    self.agent_attention.insert(session_id, attention);
                }
                None => {
                    self.agent_attention_summary.remove(&session_id);
                    self.agent_attention_since.remove(&session_id);
                    self.agent_attention.remove(&session_id);
                }
            },
        }
    }

    /// Whether a token usage report for `session_id` belongs here: the
    /// orchestrator's own (`orchestrator`) or a worker's the mission knows.
    pub fn counts_usage_of(&self, session_id: &str, orchestrator: &str) -> bool {
        session_id == orchestrator || self.worker_session_ids.iter().any(|id| id == session_id)
    }

    /// The mission's total usage (`sumTokenUsage` of every session).
    pub fn token_usage(&self) -> Option<MissionTokenUsage> {
        let mut usages = self.token_usage_by_session_id.values();
        let mut total = usages.next()?.clone();
        for usage in usages {
            total.add(usage);
        }
        Some(total)
    }

    fn add_worker_id(&mut self, id: &str) {
        if !self.worker_session_ids.iter().any(|known| known == id) {
            self.worker_session_ids.push(id.to_owned());
        }
    }

    fn collect_feature_workers(&mut self) {
        let ids: Vec<String> = self
            .features
            .iter()
            .flat_map(|f| f.worker_session_ids.iter().flatten().cloned())
            .collect();
        for id in ids {
            self.add_worker_id(&id);
        }
    }

    /// `deriveWorkerStateInfo`.
    fn derive_worker_states(&mut self) {
        for entry in &self.progress_log {
            let Some(id) = entry.worker_session_id() else {
                continue;
            };
            let timestamp = entry.timestamp().unwrap_or_default().to_owned();
            let state =
                self.worker_states
                    .entry(id.to_owned())
                    .or_insert_with(|| WorkerStateInfo {
                        started_at: timestamp.clone(),
                        ..Default::default()
                    });
            match entry {
                ProgressLogEntry::WorkerCompleted { exit_code, .. } => {
                    state.completed_at = Some(timestamp);
                    state.exit_code = Some(*exit_code);
                }
                ProgressLogEntry::WorkerFailed { exit_code, .. } => {
                    state.completed_at = Some(timestamp);
                    if exit_code.is_some() {
                        state.exit_code = *exit_code;
                    }
                }
                _ => {}
            }
        }
        let ids: Vec<String> = self.worker_states.keys().cloned().collect();
        for id in ids {
            self.add_worker_id(&id);
        }
    }

    /// The handoff of `worker`'s latest completion (Handoff viewer).
    pub fn handoff(&self, worker: &str) -> Option<&Handoff> {
        self.progress_log
            .iter()
            .rev()
            .find_map(|entry| match entry {
                ProgressLogEntry::WorkerCompleted {
                    worker_session_id,
                    handoff,
                    ..
                } if worker_session_id == worker => Some(handoff.as_deref()),
                _ => None,
            })?
    }

    /// A worker's model and effort: as its session reported them, else the
    /// model its `worker_started` entry names with the effort the mission's
    /// settings give its role (validator or implementation), as the runner
    /// spawned it.
    pub fn worker_model(&self, worker: &str) -> Option<WorkerModel> {
        if let Some(model) = self.worker_models.get(worker) {
            return Some(model.clone());
        }
        let (model_id, feature) = self
            .progress_log
            .iter()
            .rev()
            .find_map(|entry| match entry {
                ProgressLogEntry::WorkerStarted {
                    worker_session_id,
                    model_id: Some(model),
                    feature_id,
                    ..
                } if worker_session_id == worker => Some((model.clone(), feature_id.clone())),
                _ => None,
            })?;
        let validator = feature
            .and_then(|id| self.features.iter().find(|f| f.id == id))
            .is_some_and(|f| is_validation_feature(&f.skill_name));
        let settings = self.mission_settings.as_ref();
        let reasoning_effort = settings.and_then(|s| {
            if validator {
                s.validation_worker_reasoning_effort.clone()
            } else {
                s.worker_reasoning_effort.clone()
            }
        });
        Some(WorkerModel {
            model_id,
            reasoning_effort,
        })
    }

    /// The feature being worked on (Main view's Active Feature).
    pub fn active_feature(&self) -> Option<&MissionFeature> {
        self.features
            .iter()
            .find(|f| f.status == FeatureStatus::InProgress)
    }

    /// The newest pause, if any (for Mission Control's auto-exit).
    pub fn latest_pause(&self) -> Option<(&str, Option<MissionPauseReason>)> {
        self.progress_log
            .iter()
            .rev()
            .find_map(|entry| match entry {
                ProgressLogEntry::MissionPaused {
                    timestamp,
                    pause_reason,
                } => Some((timestamp.as_str(), *pause_reason)),
                _ => None,
            })
    }

    /// `getMissionActiveElapsedMs`: active time from run starts, resumes and
    /// pauses; `None` before the run ever started.
    pub fn active_elapsed_ms(&self, now_ms: i64) -> Option<i64> {
        let mut total = 0i64;
        let mut interval_start: Option<i64> = None;
        let mut last_valid: Option<i64> = None;
        let mut saw_start = false;
        for entry in &self.progress_log {
            let Some(ts) = entry.timestamp_ms() else {
                continue;
            };
            last_valid = Some(ts);
            match entry {
                ProgressLogEntry::MissionRunStarted { .. }
                | ProgressLogEntry::MissionResumed { .. } => {
                    saw_start = true;
                    interval_start.get_or_insert(ts);
                }
                ProgressLogEntry::MissionPaused { .. } => {
                    if let Some(start) = interval_start.take() {
                        total += (ts - start).max(0);
                    }
                }
                _ => {}
            }
        }
        if let Some(start) = interval_start {
            let end = if self.state.timing_active() {
                Some(now_ms)
            } else {
                last_valid
            };
            if let Some(end) = end {
                total += (end - start).max(0);
            }
        }
        saw_start.then_some(total.max(0))
    }
}

// ── features ────────────────────────────────────────────────────────────

/// Droid's validator skills (`VALIDATION_SKILL_NAMES`).
pub const VALIDATION_SKILL_NAMES: [&str; 2] = ["scrutiny-validator", "user-testing-validator"];

pub fn is_validation_feature(skill_name: &str) -> bool {
    VALIDATION_SKILL_NAMES.contains(&skill_name)
}

/// `getMissionProgressCounts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ProgressCounts {
    pub total: usize,
    pub completed: usize,
    pub cancelled: usize,
    /// Validators still to be injected for milestones that have none yet.
    pub estimated_validation: usize,
}

pub fn progress_counts(
    features: &[MissionFeature],
    settings: Option<&MissionModelSettings>,
) -> ProgressCounts {
    let skip = |flag: Option<bool>| flag.unwrap_or(false);
    let validators_per_milestone = usize::from(!skip(settings.and_then(|s| s.skip_scrutiny)))
        + usize::from(!skip(settings.and_then(|s| s.skip_user_testing)));
    let estimate = validators_per_milestone > 0;
    let mut milestones = HashSet::new();
    let mut validated = HashSet::new();
    let mut counts = ProgressCounts {
        total: features.len(),
        ..Default::default()
    };
    for feature in features {
        match feature.status {
            FeatureStatus::Completed => counts.completed += 1,
            FeatureStatus::Cancelled => counts.cancelled += 1,
            _ => {}
        }
        let Some(milestone) = feature.milestone.as_deref().filter(|_| estimate) else {
            continue;
        };
        milestones.insert(milestone);
        if is_validation_feature(&feature.skill_name) {
            validated.insert(milestone);
        }
    }
    if estimate {
        counts.estimated_validation =
            (milestones.len() - validated.len()) * validators_per_milestone;
    }
    counts
}

/// `buildFeatureDisplayList`: the Main view's feature box — completed and
/// cancelled first (the most recent), then in progress, then pending, with
/// the slots shared; returns the shown features and how many pending ones
/// are hidden.
pub fn feature_display_list(
    features: &[MissionFeature],
    max_visible: usize,
) -> (Vec<&MissionFeature>, usize) {
    let done: Vec<_> = features
        .iter()
        .filter(|f| {
            matches!(
                f.status,
                FeatureStatus::Completed | FeatureStatus::Cancelled
            )
        })
        .collect();
    let active: Vec<_> = features
        .iter()
        .filter(|f| f.status == FeatureStatus::InProgress)
        .collect();
    let pending: Vec<_> = features
        .iter()
        .filter(|f| f.status == FeatureStatus::Pending)
        .collect();
    if features.len() <= max_visible {
        return ([done, active, pending].concat(), 0);
    }
    let shared = max_visible.saturating_sub(active.len());
    let mut p = pending.len().min(shared.div_ceil(2));
    let mut c = done.len().min(shared - p);
    let unused = shared - p - c;
    c += (done.len() - c).min(unused);
    p += (pending.len() - p).min(shared - c - p);
    let mut hidden = pending.len() - p;
    if hidden > 0 && p >= 2 {
        p -= 1;
        hidden = pending.len() - p;
    }
    let shown_done = if c > 0 {
        &done[done.len() - c..]
    } else {
        &[][..]
    };
    let shown = [shown_done, &active[..], &pending[..p]].concat();
    (shown, hidden)
}

/// `allocateProgressBarSegments`: how a bar of `width` cells splits into
/// filled (completed), pending and estimate (still-to-come validators).
pub fn progress_bar_segments(
    completed: usize,
    pending: usize,
    estimated: usize,
    width: usize,
) -> (usize, usize, usize) {
    let counts = [completed, pending, estimated];
    let total: usize = counts.iter().sum();
    if width == 0 {
        return (0, 0, 0);
    }
    if total == 0 {
        return (0, 0, width);
    }
    let nonzero = counts.iter().filter(|c| **c > 0).count();
    let base: Vec<usize> = counts
        .iter()
        .map(|c| usize::from(width >= nonzero && *c > 0))
        .collect();
    let distributable = width.saturating_sub(base.iter().sum());
    let raw: Vec<f64> = counts
        .iter()
        .map(|c| {
            if *c > 0 {
                *c as f64 / total as f64 * distributable as f64
            } else {
                0.0
            }
        })
        .collect();
    let mut extra: Vec<usize> = raw.iter().map(|w| w.floor() as usize).collect();
    let leftover = distributable - extra.iter().sum::<usize>();
    let mut ranked: Vec<(usize, f64, usize)> = raw
        .iter()
        .enumerate()
        .filter(|(i, _)| counts[*i] > 0)
        .map(|(i, w)| (i, w - w.floor(), counts[i]))
        .collect();
    ranked.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(b.2.cmp(&a.2))
            .then(a.0.cmp(&b.0))
    });
    for i in 0..leftover {
        if ranked.is_empty() {
            break;
        }
        extra[ranked[i % ranked.len()].0] += 1;
    }
    (base[0] + extra[0], base[1] + extra[1], base[2] + extra[2])
}

// ── workers ─────────────────────────────────────────────────────────────

/// A worker's status as Mission Control shows it (`WorkerDisplayStatus`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WorkerStatus {
    Running,
    Paused,
    Success,
    Partial,
    Failed,
}

impl WorkerStatus {
    pub fn is_active(self) -> bool {
        matches!(self, Self::Running | Self::Paused)
    }
}

/// One worker row (`WorkerSessionDisplay`).
#[derive(Debug, Clone, PartialEq)]
pub struct WorkerSession {
    pub session_id: String,
    pub short_id: String,
    pub feature_id: Option<String>,
    pub feature_description: Option<String>,
    pub worker_number: usize,
    /// `HH:MM` today, else `MM/DD`; `-` unknown.
    pub start_time: String,
    pub duration: String,
    pub status: WorkerStatus,
    pub credits: String,
    pub started_at_ms: Option<i64>,
    pub ended_at_ms: Option<i64>,
    /// Start plus total paused time: a live worker's duration is now minus this.
    pub active_duration_anchor_ms: Option<i64>,
}

#[derive(Default)]
struct WorkerTiming {
    started_at_ms: Option<i64>,
    total_paused_ms: i64,
    active_pause_started_at_ms: Option<i64>,
    terminal_at_ms: Option<i64>,
    lifecycle: Option<WorkerLifecycle>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WorkerLifecycle {
    Running,
    Paused,
    Terminal,
}

/// `buildWorkerSessions` (over `deriveMissionWorkerSessionReferences` with
/// only the store's own worker ids): every worker in start order, numbered.
pub fn worker_sessions(snapshot: &MissionSnapshot, now_ms: i64) -> Vec<WorkerSession> {
    let states = &snapshot.worker_states;
    // Session ids: listed workers and every worker with a state.
    let mut ids: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for id in snapshot.worker_session_ids.iter().chain(states.keys()) {
        if seen.insert(id.clone()) {
            ids.push(id.clone());
        }
    }
    // Feature index.
    let feature_by_id: HashMap<&str, &MissionFeature> = snapshot
        .features
        .iter()
        .map(|f| (f.id.as_str(), f))
        .collect();
    let mut feature_by_worker: HashMap<&str, &MissionFeature> = HashMap::new();
    for feature in &snapshot.features {
        for id in feature.worker_session_ids.iter().flatten() {
            feature_by_worker.insert(id, feature);
        }
    }
    // Progress index.
    let mut order: HashMap<String, usize> = HashMap::new();
    let mut ordered_progress: Vec<String> = Vec::new();
    let mut feature_of: HashMap<String, String> = HashMap::new();
    let mut progress_started: HashMap<String, String> = HashMap::new();
    for entry in &snapshot.progress_log {
        let Some(id) = entry.worker_session_id() else {
            continue;
        };
        if !order.contains_key(id) {
            order.insert(id.to_owned(), order.len());
            ordered_progress.push(id.to_owned());
        }
        if let Some(feature) = entry.feature_id() {
            feature_of.insert(id.to_owned(), feature.to_owned());
        }
        if let Some(ts) = entry.timestamp() {
            progress_started
                .entry(id.to_owned())
                .or_insert_with(|| ts.to_owned());
        }
    }
    let id_set: HashSet<&String> = ids.iter().collect();
    let mut ordered: Vec<String> = ordered_progress
        .iter()
        .filter(|id| id_set.contains(id))
        .cloned()
        .collect();
    if ordered.len() != ids.len() {
        let discovery: HashMap<&String, usize> =
            ids.iter().enumerate().map(|(i, id)| (id, i)).collect();
        let started = |id: &String| {
            states
                .get(id)
                .map(|s| s.started_at.as_str())
                .or_else(|| progress_started.get(id).map(String::as_str))
                .and_then(parse_ms)
        };
        ordered = ids.clone();
        ordered.sort_by(|l, r| {
            use std::cmp::Ordering;
            match (started(l), started(r)) {
                (Some(a), Some(b)) if a != b => return a.cmp(&b),
                (Some(_), None) => return Ordering::Less,
                (None, Some(_)) => return Ordering::Greater,
                _ => {}
            }
            match (order.get(l), order.get(r)) {
                (Some(_), None) => return Ordering::Less,
                (None, Some(_)) => return Ordering::Greater,
                (Some(a), Some(b)) if a != b => return a.cmp(b),
                _ => {}
            }
            discovery[l].cmp(&discovery[r])
        });
    }
    let (timing, terminal) = worker_timing(snapshot);
    ordered
        .iter()
        .enumerate()
        .map(|(index, id)| {
            let feature = feature_by_worker.get(id.as_str()).copied().or_else(|| {
                feature_of
                    .get(id)
                    .and_then(|f| feature_by_id.get(f.as_str()).copied())
            });
            let feature_id = feature
                .map(|f| f.id.clone())
                .or_else(|| feature_of.get(id).cloned());
            let state = states.get(id);
            let timing = timing.get(id);
            let status = if let Some(status) = terminal.get(id) {
                *status
            } else if timing.and_then(|t| t.lifecycle) == Some(WorkerLifecycle::Paused) {
                WorkerStatus::Paused
            } else if state.is_some_and(|s| s.completed_at.is_some()) {
                match state.and_then(|s| s.exit_code) {
                    Some(0) => WorkerStatus::Success,
                    None => WorkerStatus::Partial,
                    Some(_) => WorkerStatus::Failed,
                }
            } else {
                WorkerStatus::Running
            };
            let paused_at = (status == WorkerStatus::Paused)
                .then(|| timing.and_then(|t| t.active_pause_started_at_ms))
                .flatten();
            let started_at_ms = state
                .map(|s| s.started_at.as_str())
                .and_then(parse_ms)
                .or_else(|| timing.and_then(|t| t.started_at_ms));
            let completed_at_ms = state
                .and_then(|s| s.completed_at.as_deref())
                .and_then(parse_ms)
                .or_else(|| timing.and_then(|t| t.terminal_at_ms));
            let ended_at_ms = completed_at_ms.or_else(|| {
                (status == WorkerStatus::Paused).then_some(paused_at.unwrap_or(now_ms))
            });
            let total_paused = timing.map_or(0, |t| t.total_paused_ms);
            let duration = started_at_ms.map_or_else(
                || "-".to_owned(),
                |start| {
                    format_duration_compact(
                        (ended_at_ms.unwrap_or(now_ms) - start - total_paused).max(0),
                    )
                },
            );
            let credits = snapshot
                .token_usage_by_session_id
                .get(id)
                .filter(|u| u.factory_credits.unwrap_or(0.0) > 0.0)
                .map_or_else(|| "-".to_owned(), MissionTokenUsage::credits_display);
            WorkerSession {
                session_id: id.clone(),
                short_id: id.chars().take(8).collect(),
                feature_id,
                feature_description: feature.map(|f| f.description.clone()),
                worker_number: index + 1,
                start_time: format_start_time(state.map(|s| s.started_at.as_str()), Local::now()),
                duration,
                status,
                credits,
                started_at_ms,
                ended_at_ms,
                active_duration_anchor_ms: started_at_ms.map(|s| s + total_paused),
            }
        })
        .collect()
}

/// A worker's timing, seeded from its stored state the first time it is seen.
fn timing_of<'a>(
    timing: &'a mut HashMap<String, WorkerTiming>,
    states: &BTreeMap<String, WorkerStateInfo>,
    id: &str,
) -> &'a mut WorkerTiming {
    timing.entry(id.to_owned()).or_insert_with(|| WorkerTiming {
        started_at_ms: states.get(id).and_then(|s| parse_ms(&s.started_at)),
        terminal_at_ms: states
            .get(id)
            .and_then(|s| s.completed_at.as_deref())
            .and_then(parse_ms),
        ..Default::default()
    })
}

/// `buildWorkerTimingInfo`: per-worker start, pauses and end from the log,
/// and the terminal status of each finished worker.
fn worker_timing(
    snapshot: &MissionSnapshot,
) -> (HashMap<String, WorkerTiming>, HashMap<String, WorkerStatus>) {
    let states = &snapshot.worker_states;
    let mut timing: HashMap<String, WorkerTiming> = HashMap::new();
    let mut terminal: HashMap<String, WorkerStatus> = HashMap::new();
    let mut current: Option<String> = None;
    for entry in &snapshot.progress_log {
        let ts = entry.timestamp_ms();
        match entry {
            ProgressLogEntry::WorkerStarted {
                worker_session_id, ..
            } => {
                let t = timing_of(&mut timing, states, worker_session_id);
                if t.started_at_ms.is_none() {
                    t.started_at_ms = ts;
                }
                t.lifecycle = Some(WorkerLifecycle::Running);
                current = Some(worker_session_id.clone());
            }
            ProgressLogEntry::WorkerPaused {
                worker_session_id, ..
            } => {
                let is_terminal = states
                    .get(worker_session_id)
                    .is_some_and(|s| s.completed_at.is_some())
                    || terminal.contains_key(worker_session_id);
                if is_terminal {
                    continue;
                }
                let t = timing_of(&mut timing, states, worker_session_id);
                current = None;
                if t.active_pause_started_at_ms.is_none() {
                    t.active_pause_started_at_ms = ts;
                }
                t.lifecycle = Some(WorkerLifecycle::Paused);
            }
            ProgressLogEntry::MissionPaused { .. } => {
                let Some(id) = current.take() else {
                    continue;
                };
                let t = timing_of(&mut timing, states, &id);
                if t.active_pause_started_at_ms.is_none() {
                    t.active_pause_started_at_ms = ts;
                }
                t.lifecycle = Some(WorkerLifecycle::Paused);
            }
            ProgressLogEntry::MissionResumed {
                resume_worker_session_id,
                ..
            } => {
                let Some(id) = resume_worker_session_id.clone() else {
                    current = None;
                    continue;
                };
                let t = timing_of(&mut timing, states, &id);
                if let (Some(paused), Some(resumed)) = (t.active_pause_started_at_ms, ts) {
                    t.total_paused_ms += (resumed - paused).max(0);
                }
                t.active_pause_started_at_ms = None;
                t.lifecycle = Some(WorkerLifecycle::Running);
                current = Some(id);
            }
            ProgressLogEntry::WorkerCompleted {
                worker_session_id,
                success_state,
                ..
            } => {
                terminal.insert(
                    worker_session_id.clone(),
                    match success_state {
                        FeatureSuccessState::Success => WorkerStatus::Success,
                        FeatureSuccessState::Partial => WorkerStatus::Partial,
                        FeatureSuccessState::Failure => WorkerStatus::Failed,
                    },
                );
                if current.as_deref() == Some(worker_session_id) {
                    current = None;
                }
                let t = timing_of(&mut timing, states, worker_session_id);
                t.active_pause_started_at_ms = None;
                if t.terminal_at_ms.is_none() {
                    t.terminal_at_ms = ts;
                }
                t.lifecycle = Some(WorkerLifecycle::Terminal);
            }
            ProgressLogEntry::WorkerFailed {
                worker_session_id: Some(id),
                ..
            } => {
                terminal.insert(id.clone(), WorkerStatus::Failed);
                if current.as_deref() == Some(id) {
                    current = None;
                }
                let t = timing_of(&mut timing, states, id);
                t.active_pause_started_at_ms = None;
                if t.terminal_at_ms.is_none() {
                    t.terminal_at_ms = ts;
                }
                t.lifecycle = Some(WorkerLifecycle::Terminal);
            }
            _ => {}
        }
    }
    (timing, terminal)
}

/// `orderWorkerSessionsForDisplay`: active workers first, then newest start.
pub fn order_workers_for_display(sessions: &mut [WorkerSession]) {
    sessions.sort_by(|l, r| {
        r.status
            .is_active()
            .cmp(&l.status.is_active())
            .then_with(|| {
                r.started_at_ms
                    .unwrap_or(i64::MIN)
                    .cmp(&l.started_at_ms.unwrap_or(i64::MIN))
            })
            .then_with(|| r.worker_number.cmp(&l.worker_number))
    });
}

/// `findLatestActiveWorkerSession`: the first running or paused worker.
pub fn latest_active_worker(sessions: &[WorkerSession]) -> Option<&WorkerSession> {
    sessions.iter().find(|s| s.status.is_active())
}

// ── formatting ──────────────────────────────────────────────────────────

/// After this long without model output a worker reads as delayed.
pub const WORKER_DELAYED_RESPONSE_MS: i64 = 90_000;

fn parse_ms(timestamp: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(timestamp)
        .ok()
        .map(|t| t.timestamp_millis())
}

/// `formatMissionElapsedTime`: `1h 5m`, `3m 2s`, `0s`.
pub fn format_elapsed(ms: i64) -> String {
    if ms <= 0 {
        return "0s".into();
    }
    let total = ms / 1000;
    let (h, m, s) = (total / 3600, (total % 3600) / 60, total % 60);
    match (h, m, s) {
        (h, 0, _) if h > 0 => format!("{h}h"),
        (h, m, _) if h > 0 => format!("{h}h {m}m"),
        (_, m, 0) if m > 0 => format!("{m}m"),
        (_, m, s) if m > 0 => format!("{m}m {s}s"),
        (_, _, s) => format!("{s}s"),
    }
}

/// `formatDurationCompact` (English): the same shape as [`format_elapsed`].
pub fn format_duration_compact(ms: i64) -> String {
    format_elapsed(ms)
}

/// `formatMissionLogAge(…, {withAgoSuffix: true})`: `5m ago`, `<1m ago`.
pub fn format_log_age(timestamp: &str, now_ms: i64) -> String {
    let Some(ts) = parse_ms(timestamp) else {
        return String::new();
    };
    let secs = (now_ms - ts) as f64 / 1000.0;
    const UNITS: [(&str, f64); 6] = [
        ("y", 365.0 * 86400.0),
        (" mths", 30.0 * 86400.0),
        ("w", 7.0 * 86400.0),
        ("d", 86400.0),
        ("h", 3600.0),
        ("m", 60.0),
    ];
    for (unit, per) in UNITS {
        if secs >= per {
            let n = (secs / per).trunc() as i64;
            // Intl's short English month: "1 mth", "2 mths".
            let unit = if unit == " mths" && n == 1 {
                " mth"
            } else {
                unit
            };
            return format!("{n}{unit} ago");
        }
    }
    "<1m ago".into()
}

/// `formatStartTime`: `HH:MM` for today, `MM/DD` otherwise, `-` unknown.
pub fn format_start_time<Tz: TimeZone>(timestamp: Option<&str>, now: DateTime<Tz>) -> String {
    let Some(ts) = timestamp.and_then(|t| DateTime::parse_from_rfc3339(t).ok()) else {
        return "-".into();
    };
    let local = ts.with_timezone(&now.timezone());
    if local.date_naive() == now.date_naive() {
        format!("{:02}:{:02}", local.hour(), local.minute())
    } else {
        format!("{:02}/{:02}", local.month(), local.day())
    }
}

/// `formatTokenCount`: `1.2K`, `3.4M`.
pub fn format_token_count(value: f64) -> String {
    let value = if value.is_finite() { value } else { 0.0 };
    // `toFixed(1)` takes the larger of two equally near tenths.
    let tenths = |v: f64| format!("{:.1}", (v * 10.0).round() / 10.0);
    if value >= 1e9 {
        format!("{}B", tenths(value / 1e9))
    } else if value >= 1e6 {
        format!("{}M", tenths(value / 1e6))
    } else if value >= 1e3 {
        format!("{}K", tenths(value / 1e3))
    } else if value.fract() == 0.0 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

/// Now, in epoch milliseconds.
pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

#[cfg(test)]
mod tests;
