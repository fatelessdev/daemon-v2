//! What Droid shows before a chat becomes a mission (`handleNewMission`):
//! its first-time onboarding (`general.hasSeenMissionOnboarding` in Droid's
//! settings) and the repository readiness warning. The warning comes from
//! Droid's daemon, as the desktop app asks for it (`inspectMissionReadiness`
//! / `acknowledgeMissionReadinessWarning`, `renderer-index.js` `WHd`), in the
//! app's words (`_4c`). The onboarding flag has no daemon method: it is read
//! and set in Droid's settings, as the TUI does.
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
    /// The onboarding has never been seen on this device.
    pub first_time: bool,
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

/// Whether the onboarding was seen, from Droid's settings in `factory`.
fn onboarding_seen(factory: &Path) -> bool {
    std::fs::read_to_string(factory.join("settings.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .is_some_and(|settings| settings["general"]["hasSeenMissionOnboarding"] == true)
}

/// What entering Mission mode in `cwd` shows first: the onboarding against
/// Droid's home `factory`, the warning from Droid's daemon on `port`.
pub async fn mission_entry_at(factory: &Path, cwd: &Path, port: u16) -> Result<MissionEntry, crate::HarnessError> {
    let inspected = call(port, "daemon.inspect_mission_readiness", cwd).await?;
    Ok(MissionEntry {
        first_time: !onboarding_seen(factory),
        gate: gate(&inspected),
    })
}

/// The person proceeded: onboarding seen (`setHasSeenMissionOnboarding`),
/// and this folder's warning acknowledged on Droid's daemon.
pub async fn acknowledge_mission_entry_at(factory: &Path, cwd: &Path, port: u16) -> Result<(), crate::HarnessError> {
    call(port, "daemon.acknowledge_mission_readiness_warning", cwd).await?;
    if onboarding_seen(factory) {
        return Ok(());
    }
    let settings_path = factory.join("settings.json");
    let mut settings: Value = std::fs::read_to_string(&settings_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));
    if !settings["general"].is_object() {
        settings["general"] = json!({});
    }
    settings["general"]["hasSeenMissionOnboarding"] = json!(true);
    std::fs::create_dir_all(factory)?;
    let text = serde_json::to_string_pretty(&settings).map_err(std::io::Error::other)?;
    std::fs::write(&settings_path, text)?;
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
