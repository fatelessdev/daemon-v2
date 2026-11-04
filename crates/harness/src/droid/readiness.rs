//! The repository readiness warning shown before a chat becomes a mission. It
//! comes from Droid's daemon, as the desktop app asks for it
//! (`inspectMissionReadiness` / `acknowledgeMissionReadinessWarning`,
//! `renderer-index.js` `WHd`), in the app's words (`_4c`). Whether the
//! first-time onboarding was seen is the app's own to remember, as the desktop
//! app keeps it in its local storage (`Dyd`), so it isn't here.
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// `MissionReadinessGateState` (all but `ok`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GateState {
    LowScore,
    NoReport,
    NoRemote,
    NoGit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Gate {
    pub state: GateState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<u8>,
    /// `getMissionReadinessWarning`.
    pub warning: String,
}

/// What entering Mission mode in `cwd` shows first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionEntry {
    /// The readiness warning, when this folder still gets one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate: Option<Gate>,
}

/// The daemon's `inspect_mission_readiness` warning as the gate shown.
fn gate(inspected: &Value) -> Option<Gate> {
    let warning = &inspected["warning"];
    let state = match warning["state"].as_str()? {
        "low_score" => GateState::LowScore,
        "no_report" => GateState::NoReport,
        "no_remote" => GateState::NoRemote,
        "no_git" => GateState::NoGit,
        _ => return None,
    };
    let level = warning["level"].as_u64().map(|l| l as u8);
    // The desktop app's warning for each state (`_4c`), word for word.
    const TAIL: &str = "Missions can only run effectively when there are strong validation capabilities built into the project. By proceeding, you are claiming that these capabilities exist or taking the risk that the Mission will incorrectly infer how to QA your application.";
    let lead = match state {
        GateState::LowScore => format!(
            "You are about to run a Mission on a repository that is not yet agent-ready enough for this. Your current score is a {}/5.",
            level.unwrap_or(0)
        ),
        GateState::NoReport => "You are about to run a Mission on a repository that has no agent readiness report yet, so we cannot confirm it is agent-ready enough for this.".into(),
        GateState::NoRemote => "You are about to run a Mission on a git repository that has no remote configured, so we cannot evaluate its agent readiness.".into(),
        GateState::NoGit => "You are about to run a Mission on a folder that is not a git repository, so we cannot evaluate its agent readiness.".into(),
    };
    Some(Gate {
        state,
        level,
        warning: format!("{lead} {TAIL}"),
    })
}

/// What entering Mission mode in `cwd` shows from Droid's daemon on `port`.
pub async fn mission_entry_at(cwd: &Path, port: u16) -> Result<MissionEntry, crate::HarnessError> {
    let inspected = call(port, "daemon.inspect_mission_readiness", cwd).await?;
    Ok(MissionEntry {
        gate: gate(&inspected),
    })
}

/// The person proceeded: this folder's warning acknowledged on Droid's daemon.
pub async fn acknowledge_mission_entry_at(cwd: &Path, port: u16) -> Result<(), crate::HarnessError> {
    call(port, "daemon.acknowledge_mission_readiness_warning", cwd).await?;
    Ok(())
}

async fn call(port: u16, method: &str, cwd: &Path) -> Result<Value, crate::HarnessError> {
    super::daemon_client::Connection::shared(port)
        .await?
        .call(method, json!({"cwd": cwd.to_string_lossy()}))
        .await?
        .map_err(|f| crate::HarnessError::Protocol(format!("Factory daemon: {}", f.message)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_daemons_warning_reads_in_the_apps_words() {
        let low = gate(&json!({"warning": {"state": "low_score", "level": 2}})).unwrap();
        assert_eq!((low.state, low.level), (GateState::LowScore, Some(2)));
        assert!(low.warning.starts_with("You are about to run a Mission on a repository that is not yet agent-ready enough for this. Your current score is a 2/5. Missions can only"));
        let no_git = gate(&json!({"warning": {"state": "no_git"}})).unwrap();
        assert!(no_git.warning.contains("not a git repository"));
        assert_eq!(gate(&json!({"warning": {"state": "ok"}})), None);
        assert_eq!(gate(&json!({"isGitRepo": true})), None);
    }
}
