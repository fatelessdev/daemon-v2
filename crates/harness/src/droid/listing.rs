//! The missions on this device's disk (`<factory home>/missions/<session>`),
//! read the way Droid's `/missions` reads them
//! (`readMissionArtifactMetadataForSession`, `mergeLocalMissionEntries`):
//! newest first.
use std::path::Path;

use serde_json::Value;
use zeron_proto::mission::{
    FeatureStatus, MissionListing, MissionSnapshot, MissionState, ProgressLogEntry,
};

/// Every mission under `missions_dir`, newest first.
pub fn list_missions(missions_dir: &Path) -> Vec<MissionListing> {
    let Ok(entries) = std::fs::read_dir(missions_dir) else {
        return Vec::new();
    };
    let mut listings: Vec<(i64, MissionListing)> = entries
        .flatten()
        .filter(|entry| entry.path().is_dir())
        .filter_map(|entry| {
            let session = entry.file_name().to_string_lossy().into_owned();
            let listing = read_mission(&entry.path(), &session)?;
            let updated = listing
                .updated_at
                .as_deref()
                .or(listing.created_at.as_deref())
                .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
                .map_or(0, |t| t.timestamp_millis());
            Some((updated, listing))
        })
        .collect();
    listings.sort_by(|a, b| b.0.cmp(&a.0));
    listings.into_iter().map(|(_, listing)| listing).collect()
}

fn read_mission(dir: &Path, session: &str) -> Option<MissionListing> {
    let state_file = dir.join("state.json");
    let state_json: Option<Value> = std::fs::read_to_string(&state_file)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let state = match &state_json {
        // No state file yet: a mission still being planned.
        None if !state_file.exists() => MissionState::Planning,
        None => return None,
        Some(json) => serde_json::from_value(json["state"].clone()).ok()?,
    };
    let string = |key: &str| {
        state_json
            .as_ref()
            .and_then(|j| j[key].as_str())
            .map(str::to_owned)
    };
    let working_directory = string("workingDirectory").or_else(|| {
        std::fs::read_to_string(dir.join("working_directory.txt"))
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
    });
    let title = std::fs::read_to_string(dir.join("mission.md"))
        .ok()
        .and_then(|md| {
            md.lines()
                .find_map(|line| {
                    line.strip_prefix('#')
                        .filter(|rest| rest.starts_with(char::is_whitespace))
                })
                .map(|t| t.trim().to_owned())
                .filter(|t| !t.is_empty())
        });
    let count = |key: &str| {
        state_json
            .as_ref()
            .and_then(|j| j[key].as_u64())
            .map(|n| n as usize)
    };
    let (completed_features, total_features) =
        match (count("completedFeatures"), count("totalFeatures")) {
            (Some(done), Some(total)) => (Some(done), Some(total)),
            _ => feature_counts(dir),
        };
    let progress_log: Vec<ProgressLogEntry> =
        std::fs::read_to_string(dir.join("progress_log.jsonl"))
            .map(|log| {
                log.lines()
                    .filter_map(|line| serde_json::from_str(line.trim()).ok())
                    .collect()
            })
            .unwrap_or_default();
    let elapsed_ms = MissionSnapshot {
        state,
        progress_log,
        ..Default::default()
    }
    .active_elapsed_ms(chrono::Utc::now().timestamp_millis());
    Some(MissionListing {
        session_id: session.to_owned(),
        state,
        title,
        working_directory,
        created_at: string("createdAt"),
        updated_at: string("updatedAt"),
        elapsed_ms,
        completed_features,
        total_features,
        v2_agents: None,
    })
}

/// A mission's state from its directory alone, for a chat that takes it over
/// before any Droid runs it (resuming a mission started elsewhere): what
/// `load_session` would report, short of live usage and worker activity.
pub fn read_snapshot(dir: &Path, session: &str) -> Option<MissionSnapshot> {
    let listing = read_mission(dir, session)?;
    let read_json = |file: &str| -> Option<Value> {
        serde_json::from_str(&std::fs::read_to_string(dir.join(file)).ok()?).ok()
    };
    let features = read_json("features.json")
        .map(|json| match json {
            Value::Object(mut map) => map.remove("features").unwrap_or_default(),
            other => other,
        })
        .and_then(|list| match list {
            Value::Array(list) => Some(list),
            _ => None,
        })
        .unwrap_or_default()
        .into_iter()
        .filter_map(|feature| serde_json::from_value(feature).ok())
        .collect();
    let progress_log: Vec<ProgressLogEntry> =
        std::fs::read_to_string(dir.join("progress_log.jsonl"))
            .map(|log| {
                log.lines()
                    .filter_map(|line| serde_json::from_str(line.trim()).ok())
                    .collect()
            })
            .unwrap_or_default();
    // Workers in the order they started (`worker-transcripts.jsonl`).
    let mut worker_session_ids: Vec<String> = Vec::new();
    for line in std::fs::read_to_string(dir.join("worker-transcripts.jsonl"))
        .unwrap_or_default()
        .lines()
    {
        if let Some(id) = serde_json::from_str::<Value>(line.trim())
            .ok()
            .and_then(|v| v["workerSessionId"].as_str().map(str::to_owned))
            && !worker_session_ids.contains(&id)
        {
            worker_session_ids.push(id);
        }
    }
    Some(MissionSnapshot {
        state: listing.state,
        updated_at: listing.updated_at,
        title: listing.title,
        working_directory: listing.working_directory,
        features,
        progress_log,
        worker_session_ids,
        mission_settings: read_json("model-settings.json")
            .and_then(|json| serde_json::from_value(json).ok()),
        ..Default::default()
    })
}

/// `readMissionFeatureCounts`: completed and total from `features.json`.
fn feature_counts(dir: &Path) -> (Option<usize>, Option<usize>) {
    let Some(json) = std::fs::read_to_string(dir.join("features.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
    else {
        return (None, None);
    };
    let features = match &json {
        Value::Array(list) => list,
        Value::Object(_) => match json["features"].as_array() {
            Some(list) => list,
            None => return (None, None),
        },
        _ => return (None, None),
    };
    let completed = features
        .iter()
        .filter(|f| {
            serde_json::from_value::<FeatureStatus>(f["status"].clone()).ok()
                == Some(FeatureStatus::Completed)
        })
        .count();
    (Some(completed), Some(features.len()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_missions_newest_first_like_droid() {
        let dir = tempfile::tempdir().unwrap();
        let write = |session: &str, file: &str, body: &str| {
            let path = dir.path().join(session);
            std::fs::create_dir_all(&path).unwrap();
            std::fs::write(path.join(file), body).unwrap();
        };
        write(
            "old",
            "state.json",
            r#"{"state":"completed","updatedAt":"2026-10-30T00:00:00Z","workingDirectory":"C:\\work"}"#,
        );
        write("old", "mission.md", "intro\n# Tally CLI\nbody");
        write(
            "old",
            "features.json",
            r#"{"features":[{"status":"completed"},{"status":"pending"}]}"#,
        );
        write(
            "new",
            "state.json",
            r#"{"state":"running","updatedAt":"2026-10-31T00:00:00Z"}"#,
        );
        write("new", "working_directory.txt", "C:\\repo\n");
        write(
            "new",
            "progress_log.jsonl",
            "{\"type\":\"mission_run_started\",\"timestamp\":\"2026-10-31T00:00:00Z\"}\n",
        );
        // A directory with no state yet is planning.
        std::fs::create_dir_all(dir.path().join("planning")).unwrap();
        let listed = list_missions(dir.path());
        let ids: Vec<_> = listed.iter().map(|m| m.session_id.as_str()).collect();
        assert_eq!(ids, ["new", "old", "planning"]);
        assert_eq!(listed[0].working_directory.as_deref(), Some("C:\\repo"));
        assert!(listed[0].elapsed_ms.is_some());
        assert_eq!(listed[1].title.as_deref(), Some("Tally CLI"));
        assert_eq!(
            (listed[1].completed_features, listed[1].total_features),
            (Some(1), Some(2))
        );
        assert_eq!(listed[2].state, MissionState::Planning);
        assert!(list_missions(&dir.path().join("absent")).is_empty());
    }

    /// A mission resumed into a new chat reads its state from its directory:
    /// features, log, workers in start order and the mission's models.
    #[test]
    fn a_mission_directory_reads_as_a_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let write = |file: &str, body: &str| std::fs::write(dir.path().join(file), body).unwrap();
        write(
            "state.json",
            r#"{"state":"paused","workingDirectory":"C:\\calc","updatedAt":"2026-10-31T23:49:59Z"}"#,
        );
        write("mission.md", "# Calculator\n");
        write(
            "features.json",
            r#"{"features":[{"id":"core","description":"Core","status":"completed","skillName":"worker","milestone":"m1"},{"broken":true}]}"#,
        );
        write(
            "worker-transcripts.jsonl",
            "{\"workerSessionId\":\"w1\"}\n{\"workerSessionId\":\"w2\"}\n{\"workerSessionId\":\"w1\"}\n",
        );
        write(
            "model-settings.json",
            r#"{"workerModel":"custom:Gemini","skipScrutiny":false}"#,
        );
        let snapshot = read_snapshot(dir.path(), "s").unwrap();
        assert_eq!(snapshot.state, MissionState::Paused);
        assert_eq!(snapshot.title.as_deref(), Some("Calculator"));
        assert_eq!(
            snapshot.features.len(),
            1,
            "unreadable features are skipped"
        );
        assert_eq!(snapshot.worker_session_ids, ["w1", "w2"]);
        assert_eq!(
            snapshot
                .mission_settings
                .and_then(|m| m.worker_model)
                .as_deref(),
            Some("custom:Gemini")
        );
    }
}
