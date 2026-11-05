//! Droid automations: prompts Droid's daemon runs on a cron schedule, each in
//! its own folder under `<factory home>/automations/<id>`. Zeron reads and
//! drives them through that daemon, as the Factory desktop app does.
use serde::{Deserialize, Serialize};

/// An automation on a device's disk, read from its `HEARTBEAT.md` front
/// matter and its `memory/state.json` (the run state Droid's daemon keeps).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationListing {
    /// The folder name, Droid's automation id.
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// A cron expression.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<String>,
    #[serde(default)]
    pub paused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<String>,
    /// Droid's `lastRunStatus` (`success`, `failed`, ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_status: Option<String>,
    /// The newest run (the first page of its history), for the list's
    /// Running and Failed dots (`Xbr` reads `history[0]`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_run: Option<AutomationRun>,
    /// The automation's folder.
    pub path: String,
    /// Droid's stable id for it (`HEARTBEAT.md`'s `id`), when it has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uuid: Option<String>,
    /// What each run is asked to do.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    /// When Droid's daemon will run it next (RFC 3339).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<String>,
    /// The project folder its runs start in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_directory: Option<String>,
    /// Droid's own status word for it (`active`, `paused`, ...), as its
    /// daemon reports it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// The session its runs are delivered to; a workstream's Automations tab
    /// lists the ones aimed at its lead or agents (`iiu`, R:883084).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_session_id: Option<String>,
    /// The workstream it belongs to (a workstream's Automations tab).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workstream_id: Option<String>,
    /// Its setup session's state while Droid scaffolds it (`creating`,
    /// `needs_input`, `complete`, `failed`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_state: Option<String>,
    /// The template it was made from (`code-health`, ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template_id: Option<String>,
    /// `false` when Droid can't run it (its files don't parse).
    #[serde(default = "valid", skip_serializing_if = "is_valid")]
    pub valid: bool,
}

fn valid() -> bool {
    true
}

fn is_valid(valid: &bool) -> bool {
    *valid
}

/// One run of an automation, as Droid's daemon records it
/// (`daemon.get_automation_history`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRun {
    pub run_id: String,
    /// `scheduled`, `manual`, ... (Droid's run type).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Droid's status word (`running`, `success`, `failed`, ...).
    pub status: String,
    pub started_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    /// The Droid session that ran it, to open as a chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// What Run now opens: a Droid chat in `cwd` on `model`, titled `title`, that
/// is sent `prompt`, as the desktop app's `useRunAutomationV2` opens it.
/// `session` carries the session's launch fields (the `automation` tag, the
/// session source, `blockOnMcpLoad`), for the chat's `droidSession` option.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunSpec {
    pub title: String,
    pub prompt: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub session: serde_json::Value,
}

/// A page of an automation's runs, newest first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationHistory {
    pub runs: Vec<AutomationRun>,
    pub total_count: u64,
}

/// What `daemon.list_automations` answers: the automations, and the setups
/// Droid is still scaffolding.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationsListing {
    pub automations: Vec<AutomationListing>,
    #[serde(default)]
    pub pending_setups: Vec<AutomationPendingSetup>,
}

/// A setup session Droid's daemon is tracking (`pendingSetups`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationPendingSetup {
    pub automation_uuid: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// `creating`, `needs_input`, `complete` or `failed`.
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
}

/// The page a run drew (`VISUAL.html`, `daemon.get_automation_visual`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationVisual {
    pub exists: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default)]
    pub is_stale: bool,
}

/// What Save writes (`daemon.update_automation`): the whole editable
/// configuration, as the desktop app's edit form sends it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationUpdate {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub schedule: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_directory: Option<String>,
}
