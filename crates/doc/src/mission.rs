//! A Droid mission's state in its orchestrator chat's session doc
//! ([`zeron_proto::mission`]), host-written like `meta`, synced with the
//! doc to every device that shows Mission Control.
//!
//! Container `mission` (LoroMap), split so each change rewrites only what
//! moved (a long mission's log is append-only and its handoffs are big):
//! - `core`:       json { state, updatedAt, title, workingDirectory,
//!   workerSessionIds, workerStates, workerModels, missionSettings }
//! - `tokens`:     json { sessionId: TokenUsage }
//! - `activity`:   json { workerSessionId: WorkerActivity }
//! - `features`:   LoroMap { featureId: json MissionFeature }
//! - `featureIds`: json [featureId] (the plan's order)
//! - `progress`:   LoroList of json ProgressLogEntry (appended)
use loro::{LoroList, LoroMap, LoroValue, ValueOrContainer};
use serde::{Deserialize, Serialize};
use zeron_proto::mission::{MissionFeature, MissionSnapshot, ProgressLogEntry};

use crate::schema::{DocError, SessionDoc};

const CONTAINER: &str = "mission";

#[derive(Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
struct Core {
    state: zeron_proto::mission::MissionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    working_directory: Option<String>,
    #[serde(default)]
    worker_session_ids: Vec<String>,
    #[serde(default)]
    worker_states: std::collections::BTreeMap<String, zeron_proto::mission::WorkerStateInfo>,
    #[serde(default)]
    worker_models: std::collections::BTreeMap<String, zeron_proto::mission::WorkerModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mission_settings: Option<zeron_proto::mission::MissionModelSettings>,
}

impl SessionDoc {
    fn mission_map(&self) -> LoroMap {
        self.doc().get_map(CONTAINER)
    }

    fn mission_string(&self, key: &str) -> Option<String> {
        match self.mission_map().get(key)? {
            ValueOrContainer::Value(LoroValue::String(s)) => Some(s.to_string()),
            _ => None,
        }
    }

    fn mission_json<T: serde::de::DeserializeOwned + Default>(&self, key: &str) -> T {
        self.mission_string(key)
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    /// The chat's mission, if its agent ever reported one.
    pub fn mission(&self) -> Option<MissionSnapshot> {
        let core: Core = serde_json::from_str(&self.mission_string("core")?).ok()?;
        let features = self.mission_features(self.mission_json("featureIds"));
        let progress_log = self
            .mission_progress()
            .map(|list| {
                list.to_vec()
                    .into_iter()
                    .filter_map(|value| match value {
                        LoroValue::String(s) => serde_json::from_str::<ProgressLogEntry>(&s).ok(),
                        _ => None,
                    })
                    .collect()
            })
            .unwrap_or_default();
        Some(MissionSnapshot {
            state: core.state,
            updated_at: core.updated_at,
            title: core.title,
            working_directory: core.working_directory,
            features,
            progress_log,
            worker_session_ids: core.worker_session_ids,
            worker_states: core.worker_states,
            token_usage_by_session_id: self.mission_json("tokens"),
            worker_models: core.worker_models,
            mission_settings: core.mission_settings,
            worker_activity: self.mission_json("activity"),
            worker_step: self.mission_json("step"),
            agent_attention: self.mission_json("attention"),
            agent_attention_summary: self.mission_json("attentionSummary"),
            agent_attention_since: self.mission_json("attentionSince"),
        })
    }

    fn mission_features(&self, ids: Vec<String>) -> Vec<MissionFeature> {
        let Some(ValueOrContainer::Container(loro::Container::Map(map))) =
            self.mission_map().get("features")
        else {
            return Vec::new();
        };
        ids.iter()
            .filter_map(|id| match map.get(id)? {
                ValueOrContainer::Value(LoroValue::String(s)) => serde_json::from_str(&s).ok(),
                _ => None,
            })
            .collect()
    }

    fn mission_progress(&self) -> Option<LoroList> {
        match self.mission_map().get("progress")? {
            ValueOrContainer::Container(loro::Container::List(list)) => Some(list),
            _ => None,
        }
    }

    /// Write `snapshot` over the stored mission, touching only what changed:
    /// a log that extends the stored one is appended to; anything else is
    /// rewritten.
    pub fn write_mission(&self, snapshot: &MissionSnapshot) -> Result<(), DocError> {
        let map = self.mission_map();
        let put = |key: &str, json: String| -> Result<bool, DocError> {
            if self.mission_string(key).as_deref() == Some(json.as_str()) {
                return Ok(false);
            }
            map.insert(key, json)?;
            Ok(true)
        };
        let core = Core {
            state: snapshot.state,
            updated_at: snapshot.updated_at.clone(),
            title: snapshot.title.clone(),
            working_directory: snapshot.working_directory.clone(),
            worker_session_ids: snapshot.worker_session_ids.clone(),
            worker_states: snapshot.worker_states.clone(),
            worker_models: snapshot.worker_models.clone(),
            mission_settings: snapshot.mission_settings.clone(),
        };
        let mut changed = put("core", serde_json::to_string(&core)?)?;
        changed |= put(
            "tokens",
            serde_json::to_string(&snapshot.token_usage_by_session_id)?,
        )?;
        changed |= put(
            "activity",
            serde_json::to_string(&snapshot.worker_activity)?,
        )?;
        changed |= put("step", serde_json::to_string(&snapshot.worker_step)?)?;
        changed |= put(
            "attention",
            serde_json::to_string(&snapshot.agent_attention)?,
        )?;
        changed |= put(
            "attentionSummary",
            serde_json::to_string(&snapshot.agent_attention_summary)?,
        )?;
        changed |= put(
            "attentionSince",
            serde_json::to_string(&snapshot.agent_attention_since)?,
        )?;

        let features = map.ensure_mergeable_map("features")?;
        for feature in &snapshot.features {
            let json = serde_json::to_string(feature)?;
            let stored = match features.get(&feature.id) {
                Some(ValueOrContainer::Value(LoroValue::String(s))) => Some(s.to_string()),
                _ => None,
            };
            if stored.as_deref() != Some(json.as_str()) {
                features.insert(&feature.id, json)?;
                changed = true;
            }
        }
        let ids: Vec<&str> = snapshot.features.iter().map(|f| f.id.as_str()).collect();
        changed |= put("featureIds", serde_json::to_string(&ids)?)?;
        for key in features.keys().collect::<Vec<_>>() {
            if !ids.contains(&key.as_str()) {
                features.delete(&key)?;
                changed = true;
            }
        }

        let progress = map.ensure_mergeable_list("progress")?;
        let wanted: Vec<String> = snapshot
            .progress_log
            .iter()
            .map(serde_json::to_string)
            .collect::<Result<_, _>>()?;
        let stored: Vec<String> = progress
            .to_vec()
            .into_iter()
            .map(|v| match v {
                LoroValue::String(s) => s.to_string(),
                _ => String::new(),
            })
            .collect();
        if !wanted.starts_with(&stored) {
            progress.delete(0, progress.len())?;
            for entry in &wanted {
                progress.push(entry.as_str())?;
            }
            changed = true;
        } else if wanted.len() > stored.len() {
            for entry in &wanted[stored.len()..] {
                progress.push(entry.as_str())?;
            }
            changed = true;
        }
        if changed {
            self.doc().commit();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeron_proto::mission::{AgentAttention, MissionState, MissionUpdate, WorkerActivity};

    fn snapshot() -> MissionSnapshot {
        serde_json::from_str(include_str!(
            "../../proto/src/mission/recorded_snapshot.json"
        ))
        .unwrap()
    }

    #[test]
    fn mission_round_trips_and_syncs() {
        let host = SessionDoc::init("c1").unwrap();
        assert_eq!(host.mission(), None);
        let mut mission = snapshot();
        host.write_mission(&mission).unwrap();
        assert_eq!(host.mission().as_ref(), Some(&mission));

        let replica = SessionDoc::init("c1").unwrap();
        let sync = |from: &SessionDoc, to: &SessionDoc| {
            to.doc()
                .import(&from.doc().export(loro::ExportMode::all_updates()).unwrap())
                .unwrap();
        };
        sync(&host, &replica);
        assert_eq!(replica.mission(), Some(mission.clone()));

        // Appending to the log appends; a state change rewrites only core.
        let before = host.doc().oplog_vv();
        mission.apply(MissionUpdate::State {
            state: MissionState::Running,
            updated_at: None,
        });
        mission.apply(MissionUpdate::WorkerActivity {
            worker_session_id: "w".into(),
            activity: WorkerActivity {
                state: "executing_tool".into(),
                changed_at_ms: 5,
            },
        });
        // A workstream agent's attention is stored too.
        mission.apply(MissionUpdate::AgentAttention {
            session_id: "agent".into(),
            attention: Some(AgentAttention::Question),
            summary: None,
            since_ms: Some(7),
        });
        let mut log = mission.progress_log.clone();
        log.push(ProgressLogEntry::MissionPaused {
            timestamp: "2026-10-31T06:00:00Z".into(),
            pause_reason: None,
        });
        mission.apply(MissionUpdate::ProgressLog { progress_log: log });
        host.write_mission(&mission).unwrap();
        assert_ne!(host.doc().oplog_vv(), before);
        sync(&host, &replica);
        assert_eq!(replica.mission(), Some(mission.clone()));

        // Unchanged: no new ops.
        let settled = host.doc().oplog_vv();
        host.write_mission(&mission).unwrap();
        assert_eq!(host.doc().oplog_vv(), settled);

        // A shorter (rewritten) log and a dropped feature replace what was there.
        mission.progress_log.truncate(1);
        mission.features.truncate(1);
        host.write_mission(&mission).unwrap();
        assert_eq!(host.mission(), Some(mission));
    }
}
