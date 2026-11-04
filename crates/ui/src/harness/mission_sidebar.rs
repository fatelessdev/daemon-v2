//! The mission sidebar's rules, as the Factory desktop app's
//! (`renderer-index.js` R:1053730-1054520, words `missionSessionsSidebar`):
//! each row's role and name (`QHo`, `UHo`, `PZu`), the line at its end (a
//! live session's compact phase, `Xdn` with `variant: "compact"`, else how
//! long ago it last changed, `Ydn`), which workers work (`zZu`) and which
//! are paused (`Svd`), the orchestrator's "Awaiting your input" (`jZu`),
//! and the progress-log entries that leave a worker unread (`Gni`).
use std::collections::{HashMap, HashSet};

use zeron_proto::droid_session::Subagent;
use zeron_proto::mission::{
    self, MissionSnapshot, MissionState, ProgressLogEntry, WorkerActivity, WorkerPhase,
};

/// `missionSessionsSidebar.awaitingYourInput`.
pub const AWAITING_INPUT: &str = "Awaiting your input";

fn ms(timestamp: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(timestamp).ok().map(|t| t.timestamp_millis())
}

/// `Ydn` without its suffix: "now" under a minute, else `5m`, `3h`, `2d`.
pub fn age(at_ms: i64, now_ms: i64) -> String {
    let secs = (now_ms - at_ms).max(0) / 1000;
    const UNITS: [(&str, i64); 6] = [
        ("y", 365 * 86_400),
        (" mths", 30 * 86_400),
        ("w", 7 * 86_400),
        ("d", 86_400),
        ("h", 3_600),
        ("m", 60),
    ];
    for (unit, per) in UNITS {
        if secs >= per {
            let n = secs / per;
            let unit = if unit == " mths" && n == 1 { " mth" } else { unit };
            return format!("{n}{unit}");
        }
    }
    "now".into()
}

/// `Xdn` compact, for a live session: what it is doing, or `None` while its
/// reply streams in (the row then shows its age).
pub fn compact_phase(activity: Option<&WorkerActivity>, now_ms: i64) -> Option<String> {
    let phase = activity.map_or(WorkerPhase::Starting, WorkerActivity::phase);
    let elapsed = activity.map_or(0, |a| (now_ms - a.changed_at_ms).max(0));
    Some(match phase {
        WorkerPhase::Starting => "Starting".into(),
        // `uft`: a streaming reply is output arriving, not a wait.
        WorkerPhase::WaitingForModel
            if activity.is_some_and(|a| a.state == "streaming_assistant_message") =>
        {
            return None;
        }
        WorkerPhase::WaitingForModel if elapsed >= mission::WORKER_DELAYED_RESPONSE_MS => {
            format!("Delayed · {}", mission::format_elapsed(elapsed))
        }
        WorkerPhase::WaitingForModel => format!("Waiting · {}", mission::format_elapsed(elapsed)),
        WorkerPhase::RunningTool => "Running tool".into(),
        WorkerPhase::WaitingForApproval => "Needs approval".into(),
        WorkerPhase::Compacting => "Compressing".into(),
    })
}

/// `Svd`: the workers the log leaves paused.
pub fn paused(log: &[ProgressLogEntry]) -> HashSet<String> {
    let mut paused = HashSet::new();
    for entry in log {
        match entry {
            ProgressLogEntry::WorkerPaused { worker_session_id, .. } => {
                paused.insert(worker_session_id.clone());
            }
            ProgressLogEntry::WorkerStarted { worker_session_id, .. }
            | ProgressLogEntry::WorkerSelectedFeature { worker_session_id, .. }
            | ProgressLogEntry::WorkerCompleted { worker_session_id, .. } => {
                paused.remove(worker_session_id);
            }
            ProgressLogEntry::WorkerFailed { worker_session_id: Some(id), .. }
            | ProgressLogEntry::MissionResumed { resume_worker_session_id: Some(id), .. } => {
                paused.remove(id);
            }
            _ => {}
        }
    }
    paused
}

/// `zZu`'s `isWorking`: the mission runs and the worker neither finished
/// nor is paused.
pub fn worker_works(snapshot: &MissionSnapshot, worker: &mission::WorkerSession, paused: &HashSet<String>) -> bool {
    snapshot.state == MissionState::Running
        && worker.status.is_active()
        && worker.ended_at_ms.is_none()
        && !paused.contains(&worker.session_id)
}

/// Each worker's latest log entry, in Unix milliseconds (`FZu`'s `s`).
pub fn worker_updated(log: &[ProgressLogEntry]) -> HashMap<String, i64> {
    let mut latest = HashMap::new();
    for entry in log {
        let (Some(id), Some(at)) = (entry.worker_session_id(), entry.timestamp().and_then(ms)) else {
            continue;
        };
        let slot = latest.entry(id.to_owned()).or_insert(at);
        *slot = (*slot).max(at);
    }
    latest
}

/// `NZu`: the log's latest entry, the orchestrator's line.
pub fn orchestrator_updated(log: &[ProgressLogEntry]) -> Option<i64> {
    log.iter().filter_map(|e| e.timestamp().and_then(ms)).max()
}

/// `jZu`: the mission waits on the person once it has run.
pub fn awaiting_input(snapshot: &MissionSnapshot) -> bool {
    snapshot.state == MissionState::AwaitingInput
        && snapshot.progress_log.iter().any(|e| matches!(e, ProgressLogEntry::MissionRunStarted { .. }))
}

/// `Gni`: the entries that leave their worker unread when they arrive while
/// it isn't on show, keyed so each counts once.
pub fn unread_entries(log: &[ProgressLogEntry]) -> Vec<(String, String)> {
    log.iter()
        .filter_map(|entry| match entry {
            ProgressLogEntry::WorkerCompleted { timestamp, worker_session_id, feature_id, .. } => Some((
                format!("{timestamp}-worker_completed-{worker_session_id}-{feature_id}"),
                worker_session_id.clone(),
            )),
            ProgressLogEntry::WorkerFailed { timestamp, worker_session_id: Some(id), spawn_id, .. } => {
                Some((format!("{timestamp}-worker_failed-{spawn_id}-{id}"), id.clone()))
            }
            _ => None,
        })
        .collect()
}

/// `GZu`: an orchestrator subagent's role, `<Type> #<n>`.
pub fn subagent_role(subagent: &Subagent, number: usize) -> String {
    let kind = subagent.subagent_type.trim();
    let mut chars = kind.chars();
    let kind: String = match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    };
    format!("{kind} #{number}")
}

/// `PZu`: its session's title after the type ("Explorer: <task>"), else
/// its description, else `Session <id>`.
pub fn subagent_name(subagent: &Subagent, title: Option<&str>) -> String {
    if let Some(title) = title.filter(|t| !t.is_empty()) {
        return match title.find(": ") {
            Some(at) if at > 0 => title[at + 2..].to_owned(),
            _ => title.to_owned(),
        };
    }
    let description = subagent.description.trim();
    if description.is_empty() {
        format!("Session {}", subagent.session_id.chars().take(8).collect::<String>())
    } else {
        description.to_owned()
    }
}

/// `LZu`: a subagent works while its session isn't idle or its invocation
/// runs.
pub fn subagent_works(subagent: &Subagent) -> bool {
    subagent.working_state.as_deref().is_some_and(|w| w != "idle")
        || matches!(subagent.status.as_str(), "running" | "pending")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rows_end_with_factorys_line() {
        assert_eq!(age(0, 30_000), "now");
        assert_eq!(age(0, 5 * 60_000), "5m");
        assert_eq!(age(0, 3 * 86_400_000), "3d");
        let at = |state: &str| WorkerActivity { state: state.into(), changed_at_ms: 0 };
        assert_eq!(compact_phase(None, 0).as_deref(), Some("Starting"));
        assert_eq!(compact_phase(Some(&at("thinking")), 12_000).as_deref(), Some("Waiting · 12s"));
        assert_eq!(compact_phase(Some(&at("thinking")), 95_000).as_deref(), Some("Delayed · 1m 35s"));
        assert_eq!(compact_phase(Some(&at("streaming_assistant_message")), 1_000), None);
        assert_eq!(compact_phase(Some(&at("executing_tool")), 0).as_deref(), Some("Running tool"));
        assert_eq!(
            compact_phase(Some(&at("waiting_for_tool_confirmation")), 0).as_deref(),
            Some("Needs approval")
        );
    }

    #[test]
    fn the_log_says_who_is_paused_and_unread() {
        let log: Vec<ProgressLogEntry> = serde_json::from_value(serde_json::json!([
            {"type": "worker_started", "timestamp": "2026-11-04T10:00:00Z", "workerSessionId": "a"},
            {"type": "worker_paused", "timestamp": "2026-11-04T10:01:00Z", "workerSessionId": "a"},
            {"type": "worker_started", "timestamp": "2026-11-04T10:02:00Z", "workerSessionId": "b"},
            {"type": "worker_completed", "timestamp": "2026-11-04T10:03:00Z", "workerSessionId": "b",
             "featureId": "f", "successState": "success", "exitCode": 0}
        ]))
        .unwrap();
        assert_eq!(paused(&log), HashSet::from(["a".to_owned()]));
        assert_eq!(unread_entries(&log).len(), 1);
        assert_eq!(unread_entries(&log)[0].1, "b");
        assert_eq!(worker_updated(&log)["a"], ms("2026-11-04T10:01:00Z").unwrap());
        assert_eq!(orchestrator_updated(&log), ms("2026-11-04T10:03:00Z"));
    }

    #[test]
    fn subagents_read_as_factorys() {
        let subagent = Subagent {
            session_id: "1234567890".into(),
            subagent_type: "explorer".into(),
            ..Default::default()
        };
        assert_eq!(subagent_role(&subagent, 2), "Explorer #2");
        assert_eq!(subagent_name(&subagent, Some("Explorer: map the repo")), "map the repo");
        assert_eq!(subagent_name(&subagent, None), "Session 12345678");
    }
}
