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

mod chat_options;
mod features;
mod format;
mod listing;
mod workers;

pub use chat_options::*;
pub use features::*;
pub use format::*;
pub use listing::*;
pub use workers::*;
use format::parse_ms;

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

#[cfg(test)]
mod tests;
