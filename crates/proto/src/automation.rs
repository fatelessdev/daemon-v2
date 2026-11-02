//! Droid automations: prompts Droid's daemon runs on a cron schedule, each in
//! its own folder under `<factory home>/automations/<id>`.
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_count: Option<u64>,
    /// The automation's folder.
    pub path: String,
}
