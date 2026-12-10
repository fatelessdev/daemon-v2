//! Mission Control's worker rows (`buildWorkerSessions` and friends).
use super::*;

/// A worker's status as Mission Control shows it (`WorkerDisplayStatus`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WorkerStatus {
    Running,
    Paused,
    Success,
    Partial,
    Failed,
}

impl WorkerStatus {
    pub fn is_active(self) -> bool {
        matches!(self, Self::Running | Self::Paused)
    }
}

/// One worker row (`WorkerSessionDisplay`).
#[derive(Debug, Clone, PartialEq)]
pub struct WorkerSession {
    pub session_id: String,
    pub short_id: String,
    pub feature_id: Option<String>,
    pub feature_description: Option<String>,
    pub worker_number: usize,
    /// `HH:MM` today, else `MM/DD`; `-` unknown.
    pub start_time: String,
    pub duration: String,
    pub status: WorkerStatus,
    pub credits: String,
    pub started_at_ms: Option<i64>,
    pub ended_at_ms: Option<i64>,
    /// Start plus total paused time: a live worker's duration is now minus this.
    pub active_duration_anchor_ms: Option<i64>,
}

#[derive(Default)]
struct WorkerTiming {
    started_at_ms: Option<i64>,
    total_paused_ms: i64,
    active_pause_started_at_ms: Option<i64>,
    terminal_at_ms: Option<i64>,
    lifecycle: Option<WorkerLifecycle>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WorkerLifecycle {
    Running,
    Paused,
    Terminal,
}

/// `buildWorkerSessions` (over `deriveMissionWorkerSessionReferences` with
/// only the store's own worker ids): every worker in start order, numbered.
pub fn worker_sessions(snapshot: &MissionSnapshot, now_ms: i64) -> Vec<WorkerSession> {
    let states = &snapshot.worker_states;
    // Session ids: listed workers and every worker with a state.
    let mut ids: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for id in snapshot.worker_session_ids.iter().chain(states.keys()) {
        if seen.insert(id.clone()) {
            ids.push(id.clone());
        }
    }
    // Feature index.
    let feature_by_id: HashMap<&str, &MissionFeature> = snapshot
        .features
        .iter()
        .map(|f| (f.id.as_str(), f))
        .collect();
    let mut feature_by_worker: HashMap<&str, &MissionFeature> = HashMap::new();
    for feature in &snapshot.features {
        for id in feature.worker_session_ids.iter().flatten() {
            feature_by_worker.insert(id, feature);
        }
    }
    // Progress index.
    let mut order: HashMap<String, usize> = HashMap::new();
    let mut ordered_progress: Vec<String> = Vec::new();
    let mut feature_of: HashMap<String, String> = HashMap::new();
    let mut progress_started: HashMap<String, String> = HashMap::new();
    for entry in &snapshot.progress_log {
        let Some(id) = entry.worker_session_id() else {
            continue;
        };
        if !order.contains_key(id) {
            order.insert(id.to_owned(), order.len());
            ordered_progress.push(id.to_owned());
        }
        if let Some(feature) = entry.feature_id() {
            feature_of.insert(id.to_owned(), feature.to_owned());
        }
        if let Some(ts) = entry.timestamp() {
            progress_started
                .entry(id.to_owned())
                .or_insert_with(|| ts.to_owned());
        }
    }
    let id_set: HashSet<&String> = ids.iter().collect();
    let mut ordered: Vec<String> = ordered_progress
        .iter()
        .filter(|id| id_set.contains(id))
        .cloned()
        .collect();
    if ordered.len() != ids.len() {
        let discovery: HashMap<&String, usize> =
            ids.iter().enumerate().map(|(i, id)| (id, i)).collect();
        let started = |id: &String| {
            states
                .get(id)
                .map(|s| s.started_at.as_str())
                .or_else(|| progress_started.get(id).map(String::as_str))
                .and_then(parse_ms)
        };
        ordered = ids.clone();
        ordered.sort_by(|l, r| {
            use std::cmp::Ordering;
            match (started(l), started(r)) {
                (Some(a), Some(b)) if a != b => return a.cmp(&b),
                (Some(_), None) => return Ordering::Less,
                (None, Some(_)) => return Ordering::Greater,
                _ => {}
            }
            match (order.get(l), order.get(r)) {
                (Some(_), None) => return Ordering::Less,
                (None, Some(_)) => return Ordering::Greater,
                (Some(a), Some(b)) if a != b => return a.cmp(b),
                _ => {}
            }
            discovery[l].cmp(&discovery[r])
        });
    }
    let (timing, terminal) = worker_timing(snapshot);
    ordered
        .iter()
        .enumerate()
        .map(|(index, id)| {
            let feature = feature_by_worker.get(id.as_str()).copied().or_else(|| {
                feature_of
                    .get(id)
                    .and_then(|f| feature_by_id.get(f.as_str()).copied())
            });
            let feature_id = feature
                .map(|f| f.id.clone())
                .or_else(|| feature_of.get(id).cloned());
            let state = states.get(id);
            let timing = timing.get(id);
            let status = if let Some(status) = terminal.get(id) {
                *status
            } else if timing.and_then(|t| t.lifecycle) == Some(WorkerLifecycle::Paused) {
                WorkerStatus::Paused
            } else if state.is_some_and(|s| s.completed_at.is_some()) {
                match state.and_then(|s| s.exit_code) {
                    Some(0) => WorkerStatus::Success,
                    None => WorkerStatus::Partial,
                    Some(_) => WorkerStatus::Failed,
                }
            } else {
                WorkerStatus::Running
            };
            let paused_at = (status == WorkerStatus::Paused)
                .then(|| timing.and_then(|t| t.active_pause_started_at_ms))
                .flatten();
            let started_at_ms = state
                .map(|s| s.started_at.as_str())
                .and_then(parse_ms)
                .or_else(|| timing.and_then(|t| t.started_at_ms));
            let completed_at_ms = state
                .and_then(|s| s.completed_at.as_deref())
                .and_then(parse_ms)
                .or_else(|| timing.and_then(|t| t.terminal_at_ms));
            let ended_at_ms = completed_at_ms.or_else(|| {
                (status == WorkerStatus::Paused).then_some(paused_at.unwrap_or(now_ms))
            });
            let total_paused = timing.map_or(0, |t| t.total_paused_ms);
            let duration = started_at_ms.map_or_else(
                || "-".to_owned(),
                |start| {
                    format_duration_compact(
                        (ended_at_ms.unwrap_or(now_ms) - start - total_paused).max(0),
                    )
                },
            );
            let credits = snapshot
                .token_usage_by_session_id
                .get(id)
                .filter(|u| u.factory_credits.unwrap_or(0.0) > 0.0)
                .map_or_else(|| "-".to_owned(), MissionTokenUsage::credits_display);
            WorkerSession {
                session_id: id.clone(),
                short_id: id.chars().take(8).collect(),
                feature_id,
                feature_description: feature.map(|f| f.description.clone()),
                worker_number: index + 1,
                start_time: format_start_time(state.map(|s| s.started_at.as_str()), Local::now()),
                duration,
                status,
                credits,
                started_at_ms,
                ended_at_ms,
                active_duration_anchor_ms: started_at_ms.map(|s| s + total_paused),
            }
        })
        .collect()
}

/// A worker's timing, seeded from its stored state the first time it is seen.
fn timing_of<'a>(
    timing: &'a mut HashMap<String, WorkerTiming>,
    states: &BTreeMap<String, WorkerStateInfo>,
    id: &str,
) -> &'a mut WorkerTiming {
    timing.entry(id.to_owned()).or_insert_with(|| WorkerTiming {
        started_at_ms: states.get(id).and_then(|s| parse_ms(&s.started_at)),
        terminal_at_ms: states
            .get(id)
            .and_then(|s| s.completed_at.as_deref())
            .and_then(parse_ms),
        ..Default::default()
    })
}

/// `buildWorkerTimingInfo`: per-worker start, pauses and end from the log,
/// and the terminal status of each finished worker.
fn worker_timing(
    snapshot: &MissionSnapshot,
) -> (HashMap<String, WorkerTiming>, HashMap<String, WorkerStatus>) {
    let states = &snapshot.worker_states;
    let mut timing: HashMap<String, WorkerTiming> = HashMap::new();
    let mut terminal: HashMap<String, WorkerStatus> = HashMap::new();
    let mut current: Option<String> = None;
    for entry in &snapshot.progress_log {
        let ts = entry.timestamp_ms();
        match entry {
            ProgressLogEntry::WorkerStarted {
                worker_session_id, ..
            } => {
                let t = timing_of(&mut timing, states, worker_session_id);
                if t.started_at_ms.is_none() {
                    t.started_at_ms = ts;
                }
                t.lifecycle = Some(WorkerLifecycle::Running);
                current = Some(worker_session_id.clone());
            }
            ProgressLogEntry::WorkerPaused {
                worker_session_id, ..
            } => {
                let is_terminal = states
                    .get(worker_session_id)
                    .is_some_and(|s| s.completed_at.is_some())
                    || terminal.contains_key(worker_session_id);
                if is_terminal {
                    continue;
                }
                let t = timing_of(&mut timing, states, worker_session_id);
                current = None;
                if t.active_pause_started_at_ms.is_none() {
                    t.active_pause_started_at_ms = ts;
                }
                t.lifecycle = Some(WorkerLifecycle::Paused);
            }
            ProgressLogEntry::MissionPaused { .. } => {
                let Some(id) = current.take() else {
                    continue;
                };
                let t = timing_of(&mut timing, states, &id);
                if t.active_pause_started_at_ms.is_none() {
                    t.active_pause_started_at_ms = ts;
                }
                t.lifecycle = Some(WorkerLifecycle::Paused);
            }
            ProgressLogEntry::MissionResumed {
                resume_worker_session_id,
                ..
            } => {
                let Some(id) = resume_worker_session_id.clone() else {
                    current = None;
                    continue;
                };
                let t = timing_of(&mut timing, states, &id);
                if let (Some(paused), Some(resumed)) = (t.active_pause_started_at_ms, ts) {
                    t.total_paused_ms += (resumed - paused).max(0);
                }
                t.active_pause_started_at_ms = None;
                t.lifecycle = Some(WorkerLifecycle::Running);
                current = Some(id);
            }
            ProgressLogEntry::WorkerCompleted {
                worker_session_id,
                success_state,
                ..
            } => {
                terminal.insert(
                    worker_session_id.clone(),
                    match success_state {
                        FeatureSuccessState::Success => WorkerStatus::Success,
                        FeatureSuccessState::Partial => WorkerStatus::Partial,
                        FeatureSuccessState::Failure => WorkerStatus::Failed,
                    },
                );
                if current.as_deref() == Some(worker_session_id) {
                    current = None;
                }
                let t = timing_of(&mut timing, states, worker_session_id);
                t.active_pause_started_at_ms = None;
                if t.terminal_at_ms.is_none() {
                    t.terminal_at_ms = ts;
                }
                t.lifecycle = Some(WorkerLifecycle::Terminal);
            }
            ProgressLogEntry::WorkerFailed {
                worker_session_id: Some(id),
                ..
            } => {
                terminal.insert(id.clone(), WorkerStatus::Failed);
                if current.as_deref() == Some(id) {
                    current = None;
                }
                let t = timing_of(&mut timing, states, id);
                t.active_pause_started_at_ms = None;
                if t.terminal_at_ms.is_none() {
                    t.terminal_at_ms = ts;
                }
                t.lifecycle = Some(WorkerLifecycle::Terminal);
            }
            _ => {}
        }
    }
    (timing, terminal)
}

/// `orderWorkerSessionsForDisplay`: active workers first, then newest start.
pub fn order_workers_for_display(sessions: &mut [WorkerSession]) {
    sessions.sort_by(|l, r| {
        r.status
            .is_active()
            .cmp(&l.status.is_active())
            .then_with(|| {
                r.started_at_ms
                    .unwrap_or(i64::MIN)
                    .cmp(&l.started_at_ms.unwrap_or(i64::MIN))
            })
            .then_with(|| r.worker_number.cmp(&l.worker_number))
    });
}

/// `findLatestActiveWorkerSession`: the first running or paused worker.
pub fn latest_active_worker(sessions: &[WorkerSession]) -> Option<&WorkerSession> {
    sessions.iter().find(|s| s.status.is_active())
}
