//! The mission listings a device reports: Missions 2.0 missions read from
//! Droid's session files, and the rows Zeron lists for both kinds.
use super::*;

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
