//! What Droid shows before a chat becomes a mission (`handleNewMission`):
//! its first-time onboarding (`general.hasSeenMissionOnboarding` in Droid's
//! settings) and the repository readiness warning
//! (`evaluateMissionReadinessWarningForCwd`), once per folder
//! (`state/mission-readiness-warnings-shown.json`). Airgapped, Droid reads
//! only the repository's local readiness report, as here.
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const SHOWN_FILE: &str = "mission-readiness-warnings-shown.json";
/// `MISSION_READINESS_MIN_LEVEL`.
const MIN_LEVEL: u8 = 4;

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

fn git(args: &[&str], cwd: &Path) -> Option<String> {
    let mut command = Command::new("git");
    command.args(args).current_dir(cwd);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let output = command.output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

/// `fs.realpath`: the canonical folder without Windows' verbatim prefix.
fn canonical(cwd: &Path) -> String {
    let path = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let text = path.display().to_string();
    text.strip_prefix(r"\\?\")
        .map(str::to_owned)
        .unwrap_or(text)
}

fn shown_path(factory: &Path) -> PathBuf {
    factory.join("state").join(SHOWN_FILE)
}

fn shown_folders(factory: &Path) -> Vec<String> {
    std::fs::read_to_string(shown_path(factory))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v["folders"].as_array().cloned())
        .map(|folders| {
            folders
                .iter()
                .filter_map(|f| f.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

/// The achieved level of a repository's local readiness report
/// (`calculateRepoLevel`: the average signal ratio as a 1–5 level).
fn report_level(root: &Path) -> Option<u8> {
    let report: Value = serde_json::from_str(
        &std::fs::read_to_string(root.join(".factory").join("readiness-report.json")).ok()?,
    )
    .ok()?;
    let signals = report["report"].as_object().or(report.as_object())?;
    let ratios: Vec<f64> = signals
        .values()
        .filter_map(|s| {
            let numerator = s["numerator"].as_f64()?;
            let denominator = s["denominator"].as_f64().filter(|d| *d > 0.0)?;
            Some(numerator / denominator)
        })
        .collect();
    let percent = if ratios.is_empty() {
        0.0
    } else {
        ratios.iter().sum::<f64>() / ratios.len() as f64 * 100.0
    };
    Some(match percent {
        p if p >= 80.0 => 5,
        p if p >= 60.0 => 4,
        p if p >= 40.0 => 3,
        p if p >= 20.0 => 2,
        _ => 1,
    })
}

/// `inspectMissionRepo` + `evaluateMissionReadinessGate`.
fn gate(cwd: &Path) -> Option<Gate> {
    let is_git = git(&["rev-parse", "--is-inside-work-tree"], cwd).as_deref() == Some("true");
    let mut root = cwd.to_path_buf();
    let mut has_remote = false;
    if is_git {
        has_remote = git(&["remote", "get-url", "origin"], cwd).is_some_and(|r| !r.is_empty());
        if let Some(top) = git(&["rev-parse", "--show-toplevel"], cwd) {
            root = PathBuf::from(top);
        }
    }
    let empty = std::fs::read_dir(&root)
        .map(|entries| entries.flatten().all(|e| e.file_name() == ".git"))
        .unwrap_or(false);
    let (state, level) = if empty {
        return None;
    } else if !is_git {
        (GateState::NoGit, None)
    } else if !has_remote {
        (GateState::NoRemote, None)
    } else {
        match report_level(&root) {
            None => (GateState::NoReport, None),
            Some(level) if level >= MIN_LEVEL => return None,
            Some(level) => (GateState::LowScore, Some(level)),
        }
    };
    let tail = "Missions can only run effectively when there are strong validation capabilities \
                built into the project. By proceeding, you are claiming that these capabilities \
                exist or taking the risk that the Mission will incorrectly infer how to QA your \
                application.";
    let lead = match state {
        GateState::LowScore => format!(
            "You are about to run a Mission on a repository that is not yet agent-ready enough \
             for this. Your current score is a {}/5.",
            level.unwrap_or(0)
        ),
        GateState::NoReport => "You are about to run a Mission on a repository that has no \
                                agent readiness report yet, so we cannot confirm it is \
                                agent-ready enough for this."
            .into(),
        GateState::NoRemote => "You are about to run a Mission on a git repository that has no \
                                remote configured, so we cannot evaluate its agent readiness."
            .into(),
        GateState::NoGit => "You are about to run a Mission on a folder that is not a git \
                             repository, so we cannot evaluate its agent readiness."
            .into(),
    };
    Some(Gate {
        state,
        level,
        warning: format!("{lead} {tail}"),
    })
}

/// What entering Mission mode in `cwd` shows first, against Droid's home
/// `factory` (`~/.factory`).
pub fn mission_entry_at(factory: &Path, cwd: &Path) -> MissionEntry {
    let first_time = !std::fs::read_to_string(factory.join("settings.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .is_some_and(|settings| settings["general"]["hasSeenMissionOnboarding"] == true);
    let shown = shown_folders(factory).contains(&canonical(cwd));
    MissionEntry {
        first_time,
        gate: if shown { None } else { gate(cwd) },
    }
}

/// The person proceeded: onboarding seen, and this folder's warning too
/// (`setHasSeenMissionOnboarding`, `acknowledgeMissionReadinessWarningForCwd`).
pub fn acknowledge_mission_entry_at(factory: &Path, cwd: &Path) -> std::io::Result<()> {
    let settings_path = factory.join("settings.json");
    let mut settings: Value = std::fs::read_to_string(&settings_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));
    if settings["general"]["hasSeenMissionOnboarding"] != true {
        if !settings["general"].is_object() {
            settings["general"] = json!({});
        }
        settings["general"]["hasSeenMissionOnboarding"] = json!(true);
        std::fs::create_dir_all(factory)?;
        std::fs::write(&settings_path, serde_json::to_string_pretty(&settings)?)?;
    }
    let mut folders = shown_folders(factory);
    let folder = canonical(cwd);
    if !folders.contains(&folder) {
        folders.push(folder);
        folders.sort();
        let path = shown_path(factory);
        std::fs::create_dir_all(path.parent().expect("state dir"))?;
        std::fs::write(path, json!({"version": 1, "folders": folders}).to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_entry_then_acknowledged() {
        let home = tempfile::tempdir().unwrap();
        let factory = home.path().join(".factory");
        let repo = tempfile::tempdir().unwrap();
        std::fs::write(repo.path().join("README.md"), "x").unwrap();
        std::fs::create_dir_all(&factory).unwrap();
        std::fs::write(
            factory.join("settings.json"),
            r#"{"customModels":[{"id":"m"}]}"#,
        )
        .unwrap();
        let entry = mission_entry_at(&factory, repo.path());
        assert!(entry.first_time);
        let gate = entry.gate.expect("a plain folder is not a git repository");
        assert_eq!(gate.state, GateState::NoGit);
        assert!(gate.warning.contains("not a git repository"));
        acknowledge_mission_entry_at(&factory, repo.path()).unwrap();
        let after = mission_entry_at(&factory, repo.path());
        assert_eq!(
            after,
            MissionEntry {
                first_time: false,
                gate: None
            }
        );
        // The rest of Droid's settings survive.
        let settings: Value =
            serde_json::from_str(&std::fs::read_to_string(factory.join("settings.json")).unwrap())
                .unwrap();
        assert_eq!(settings["customModels"][0]["id"], "m");
        // An empty folder is never gated.
        let empty = tempfile::tempdir().unwrap();
        assert_eq!(mission_entry_at(&factory, empty.path()).gate, None);
    }
}
