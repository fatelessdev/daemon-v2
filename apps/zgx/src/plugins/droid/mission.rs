//! A mission's (Droid 1.0) rules, decided as the Factory desktop app decides
//! them, for the Mission tab, the Sessions tab, the header, a worker's chat
//! and the message box's lock (findings 5.27, 5.28; decisions.md session 35).
//! Pure: mission_watch.rs keeps the watch, mission_bridge.rs spawns and
//! publishes. Renderer lines are `references/re/factory-re/extracted/pretty/
//! renderer-index.js` (R:), words `i18n-en.js` (I:).
//!
//! - the mission's sessions (`Edt` R:718131 over `xvd`/`wvd`/`_vd`/`kvd`/
//!   `Tvd`), grouped by milestone as the mission sidebar groups them (`FZu`
//!   R:1053770, `VZu`), each row's role, name and line (`QHo`, `UHo`, `Xdn`
//!   compact, `Ydn`);
//! - the milestones and their features (`eLo` R:862053, `Nri`, `bKd`), titles
//!   (`cft`, `dft` R:860520-860526);
//! - the progress log, newest first (`kKd` R:862762), each entry worded as
//!   `wKd`/`tLo` (words `L5u` I:1866), its role as `IVd` and `wVd`;
//! - the message box's lock (`dYd` R:864261 over `cYd`, `lYd`): the
//!   orchestrator's while the mission runs or it is the orchestrator's turn
//!   (`gre` R:878472), a worker's or validator's once it is done;
//! - the header (`oLo`/`GKd`/`zKd`, words `x5u`), carried from the GPUI
//!   app's crates/ui/src/mission_control/panel.rs;
//! - Daemon's extras (decisions.md, session 35's layout choices; deviation
//!   rows 184-187): run times on log entries and session rows (the TUI's
//!   worker Duration, `buildWorkerSessions`; row 184), a finished worker's
//!   handoff (`HandoffSchema` R:79217, read by the TUI's Handoff viewer; row
//!   185), the per-mission skip switches (mission_bridge.rs; row 186).

use std::collections::{HashMap, HashSet};

use serde_json::{Value as Json, json};
use zeron_proto::mission::{
    self, FeatureStatus, Handoff, IssueSeverity, MissionFeature, MissionSnapshot, MissionState, ProgressLogEntry,
    WorkerActivity, WorkerPhase, WorkerStatus,
};

/// A feature with no milestone (`ZPo`).
pub const UNASSIGNED: &str = "Unassigned";

/// `KPo`: the first letter upper-cased.
fn capital(word: &str) -> String {
    let mut chars = word.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

/// `cft`: a feature's title, dashes as spaces and the first letter up
/// (`calculator-css-theme` -> `Calculator css theme`).
pub fn feature_title(id: &str) -> String {
    capital(&id.replace('-', " "))
}

/// `dft`: a milestone's name, dashes as spaces and every word's first
/// letter up (`ui-and-theme` -> `Ui And Theme`).
pub fn milestone_name(milestone: &str) -> String {
    milestone.replace('-', " ").split(' ').map(capital).collect::<Vec<_>>().join(" ")
}

/// `ZPo`: a feature's milestone, "Unassigned" without one.
pub fn milestone_of(feature: Option<&MissionFeature>) -> &str {
    feature.and_then(|f| f.milestone.as_deref()).filter(|m| !m.is_empty()).unwrap_or(UNASSIGNED)
}

/// `J8e`: a feature one of Droid's validator skills runs.
pub fn is_validator(feature: Option<&MissionFeature>) -> bool {
    feature.is_some_and(|f| mission::is_validation_feature(&f.skill_name))
}

/// One milestone of the plan, numbered in `eLo`'s order.
#[derive(Debug, Clone, PartialEq)]
pub struct Milestone<'a> {
    pub name: String,
    /// 1-based, after sorting.
    pub index: usize,
    /// In the plan's order.
    pub features: Vec<&'a MissionFeature>,
}

/// `Nri`: finished milestones, then those under way, then those not
/// started, then the rest (only cancelled features).
fn rank(features: &[&MissionFeature]) -> u8 {
    let has = |s: FeatureStatus| features.iter().any(|f| f.status == s);
    let (done, doing, todo) = (has(FeatureStatus::Completed), has(FeatureStatus::InProgress), has(FeatureStatus::Pending));
    if done && !doing && !todo {
        0
    } else if done || doing {
        1
    } else if todo {
        2
    } else {
        3
    }
}

/// `eLo`: the features by milestone, milestones by `Nri`, then by their
/// first implementation feature's place in the plan (else their first
/// feature's).
pub fn milestones(features: &[MissionFeature]) -> Vec<Milestone<'_>> {
    let mut groups: Vec<(Milestone, usize, Option<usize>)> = Vec::new();
    for (ix, f) in features.iter().enumerate() {
        let name = milestone_of(Some(f));
        let work = !is_validator(Some(f));
        match groups.iter_mut().find(|(m, ..)| m.name == name) {
            Some((m, _, first_work)) => {
                m.features.push(f);
                if work && first_work.is_none() {
                    *first_work = Some(ix);
                }
            }
            None => groups.push((Milestone { name: name.to_string(), index: 0, features: vec![f] }, ix, work.then_some(ix))),
        }
    }
    // (A stable sort, as `Array.prototype.sort`.)
    groups.sort_by_key(|(m, first, first_work)| (rank(&m.features), first_work.unwrap_or(*first)));
    groups
        .into_iter()
        .enumerate()
        .map(|(i, (mut m, ..))| {
            m.index = i + 1;
            m
        })
        .collect()
}

/// `bKd`: completed, in progress, pending, then cancelled, each in the
/// plan's order.
pub fn feature_order<'a>(features: &[&'a MissionFeature]) -> Vec<&'a MissionFeature> {
    let mut out = features.to_vec();
    out.sort_by_key(|f| match f.status {
        FeatureStatus::Completed => 0,
        FeatureStatus::InProgress => 1,
        FeatureStatus::Pending => 2,
        FeatureStatus::Cancelled => 3,
    });
    out
}

/// Who a mission session is (`fQ`, `cYd`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Orchestrator,
    Worker,
    Validator,
}

impl Role {
    /// As published.
    pub fn key(self) -> &'static str {
        match self {
            Role::Orchestrator => "orchestrator",
            Role::Worker => "worker",
            Role::Validator => "validator",
        }
    }

    /// `progressLog.role.*`.
    fn word(self) -> &'static str {
        match self {
            Role::Orchestrator => "Orchestrator",
            Role::Worker => "Worker",
            Role::Validator => "Validator",
        }
    }
}

/// One of the mission's worker or validator sessions.
#[derive(Debug, Clone, PartialEq)]
pub struct Session {
    pub session: String,
    /// `workerNumber`: its place in start order, from 1.
    pub number: usize,
    /// Its feature, when the plan has it.
    pub feature: Option<String>,
    /// The feature id it names, found in the plan or not.
    pub feature_id: Option<String>,
    pub milestone: String,
    pub role: Role,
    pub status: WorkerStatus,
    /// Paused by the log (`Svd`).
    pub paused: bool,
    /// Its newest log entry, else when it ended or started (`FZu`'s `u`).
    pub updated_ms: Option<i64>,
    /// Daemon: its run time so far, paused time left out (the TUI's
    /// Duration); `None` before it started.
    pub run_ms: Option<i64>,
    /// Daemon: while it runs, the Unix ms its run time counts from (now
    /// minus this is the run time), so a page ticks it without a publish.
    pub run_from_ms: Option<i64>,
    /// `lYd`: it or its feature is done.
    pub done: bool,
}

/// The mission's sessions (`Edt` with `FZu`'s inputs), the orchestrator's
/// own (`root`) left out, numbered and ordered as Factory numbers them.
pub fn sessions(snapshot: &MissionSnapshot, root: Option<&str>, now_ms: i64) -> Vec<Session> {
    // Every id Factory discovers, in its order: the listed workers, those
    // with a state, each feature's workers, then the log's (a failed
    // entry's not: `Evd`). The proto's `worker_sessions` numbers and times
    // the ids it is given as the TUI's `buildWorkerSessions`, whose order
    // is `kvd`'s.
    let mut ids: Vec<String> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    let failed = |e: &ProgressLogEntry| matches!(e, ProgressLogEntry::WorkerFailed { .. });
    let found = snapshot
        .worker_session_ids
        .iter()
        .map(String::as_str)
        .chain(snapshot.worker_states.keys().map(String::as_str))
        .chain(snapshot.features.iter().flat_map(|f| f.worker_session_ids.iter().flatten().map(String::as_str)))
        .chain(snapshot.progress_log.iter().filter(|e| !failed(e)).filter_map(ProgressLogEntry::worker_session_id));
    for id in found {
        if id.is_empty() || Some(id) == root {
            continue;
        }
        if seen.insert(id) {
            ids.push(id.to_string());
        }
    }
    // (The proto also takes every `worker_states` key: the orchestrator's
    // own state left out there too.)
    let mut wide = MissionSnapshot { worker_session_ids: ids, ..snapshot.clone() };
    wide.worker_states.retain(|id, _| Some(id.as_str()) != root);
    let paused = paused(&snapshot.progress_log);
    let updated = updated(&snapshot.progress_log);
    let mut out: Vec<Session> = mission::worker_sessions(&wide, now_ms)
        .into_iter()
        .map(|w| {
            let feature = w.feature_id.as_deref().and_then(|id| snapshot.features.iter().find(|f| f.id == id));
            let completed = snapshot.worker_states.get(&w.session_id).is_some_and(|s| s.completed_at.is_some());
            let done = completed || feature.is_some_and(|f| matches!(f.status, FeatureStatus::Completed | FeatureStatus::Cancelled));
            let anchor = w.active_duration_anchor_ms;
            let live = w.status == WorkerStatus::Running && w.ended_at_ms.is_none();
            Session {
                feature: feature.map(|f| f.id.clone()),
                feature_id: w.feature_id.clone(),
                milestone: milestone_of(feature).to_string(),
                role: if is_validator(feature) { Role::Validator } else { Role::Worker },
                status: w.status,
                paused: paused.contains(&w.session_id),
                updated_ms: updated.get(&w.session_id).copied().or(w.ended_at_ms).or(w.started_at_ms),
                run_ms: anchor.map(|a| (w.ended_at_ms.unwrap_or(now_ms) - a).max(0)),
                run_from_ms: anchor.filter(|_| live),
                done,
                number: w.worker_number,
                session: w.session_id,
            }
        })
        .collect();
    out.sort_by(|a, b| a.number.cmp(&b.number).then_with(|| a.session.cmp(&b.session)));
    out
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
            ProgressLogEntry::WorkerFailed { worker_session_id: Some(id), .. } | ProgressLogEntry::MissionResumed { resume_worker_session_id: Some(id), .. } => {
                paused.remove(id);
            }
            _ => {}
        }
    }
    paused
}

fn ms(stamp: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(stamp).ok().map(|t| t.timestamp_millis())
}

/// Each worker's newest log entry, Unix ms (`FZu`'s `s`).
fn updated(log: &[ProgressLogEntry]) -> HashMap<String, i64> {
    let mut latest: HashMap<String, i64> = HashMap::new();
    for e in log {
        if let (Some(id), Some(at)) = (e.worker_session_id(), e.timestamp().and_then(ms)) {
            let slot = latest.entry(id.to_string()).or_insert(at);
            *slot = (*slot).max(at);
        }
    }
    latest
}

/// One milestone of the Sessions list.
#[derive(Debug, Clone, PartialEq)]
pub struct Group {
    pub milestone: String,
    pub index: usize,
    pub sessions: Vec<Session>,
}

/// `FZu`: the sessions under their milestones, the plan's milestones in
/// `eLo`'s order first (empty ones too), a milestone only a session names
/// after them. The "Unassigned" group is drawn without a heading (`VZu`).
pub fn groups(snapshot: &MissionSnapshot, root: Option<&str>, now_ms: i64) -> Vec<Group> {
    let mut groups: Vec<Group> =
        milestones(&snapshot.features).into_iter().map(|m| Group { milestone: m.name, index: m.index, sessions: Vec::new() }).collect();
    for s in sessions(snapshot, root, now_ms) {
        match groups.iter_mut().find(|g| g.milestone == s.milestone) {
            Some(g) => g.sessions.push(s),
            None => {
                let index = groups.len() + 1;
                groups.push(Group { milestone: s.milestone.clone(), index, sessions: vec![s] });
            }
        }
    }
    groups.sort_by(|a, b| a.index.cmp(&b.index).then_with(|| a.milestone.cmp(&b.milestone)));
    groups
}

/// `missionChatComposer.*` (I:1918-1924).
pub const MISSION_RUNNING: &str = "Mission is running. Pause to send messages.";
pub const WORKER_COMPLETED: &str = "Worker has completed. Return to the orchestrator to continue.";
pub const VALIDATOR_COMPLETED: &str = "Validator has completed. Return to the orchestrator to continue.";

/// `dYd`: why a mission chat's message box holds its Send, or `None`.
/// `worker`: the worker session the chat shows, `None` on the
/// orchestrator's own chat. A worker's role and doneness come from the
/// mission's sessions (`cYd`, `lYd`); one the mission doesn't name reads as
/// a worker that isn't done.
pub fn lock(snapshot: &MissionSnapshot, root: Option<&str>, worker: Option<&str>, now_ms: i64) -> Option<&'static str> {
    let Some(worker) = worker else {
        let running = matches!(snapshot.state, MissionState::Running | MissionState::OrchestratorTurn);
        return running.then_some(MISSION_RUNNING);
    };
    let s = sessions(snapshot, root, now_ms).into_iter().find(|s| s.session == worker)?;
    match (s.done, s.role) {
        (true, Role::Validator) => Some(VALIDATOR_COMPLETED),
        (true, _) => Some(WORKER_COMPLETED),
        _ => None,
    }
}

/// `Xdn` compact, for a working session: what it is doing, or `None` while
/// its reply streams in (the row shows its age then).
pub fn compact_phase(activity: Option<&WorkerActivity>, now_ms: i64) -> Option<String> {
    let phase = activity.map_or(WorkerPhase::Starting, WorkerActivity::phase);
    let elapsed = activity.map_or(0, |a| (now_ms - a.changed_at_ms).max(0));
    Some(match phase {
        WorkerPhase::Starting => "Starting".into(),
        WorkerPhase::WaitingForModel if activity.is_some_and(|a| a.state == "streaming_assistant_message") => return None,
        WorkerPhase::WaitingForModel if elapsed >= mission::WORKER_DELAYED_RESPONSE_MS => format!("Delayed · {}", mission::format_elapsed(elapsed)),
        WorkerPhase::WaitingForModel => format!("Waiting · {}", mission::format_elapsed(elapsed)),
        WorkerPhase::RunningTool => "Running tool".into(),
        WorkerPhase::WaitingForApproval => "Needs approval".into(),
        WorkerPhase::Compacting => "Compressing".into(),
    })
}

/// `Ydn` without its suffix: "now" under a minute, else `5m`, `3h`, `2d`.
pub fn age(at_ms: i64, now_ms: i64) -> String {
    let secs = (now_ms - at_ms).max(0) / 1000;
    const UNITS: [(&str, i64); 6] = [("y", 365 * 86_400), (" mths", 30 * 86_400), ("w", 7 * 86_400), ("d", 86_400), ("h", 3_600), ("m", 60)];
    for (unit, per) in UNITS {
        if secs >= per {
            let n = secs / per;
            let unit = if unit == " mths" && n == 1 { " mth" } else { unit };
            return format!("{n}{unit}");
        }
    }
    "now".into()
}

/// `zZu`'s `isWorking` (`Svd`): the mission runs and the worker neither
/// finished nor is paused.
fn works(snapshot: &MissionSnapshot, s: &Session) -> bool {
    snapshot.state == MissionState::Running && s.status.is_active() && !snapshot.worker_states.get(&s.session).is_some_and(|w| w.completed_at.is_some()) && !s.paused
}

/// `jZu`: the mission waits on the person once its run has started.
pub fn awaiting_input(snapshot: &MissionSnapshot) -> bool {
    snapshot.state == MissionState::AwaitingInput && snapshot.progress_log.iter().any(|e| matches!(e, ProgressLogEntry::MissionRunStarted { .. }))
}

/// `QHo`: "Worker #3", "Validator #4".
pub fn label(s: &Session) -> String {
    format!("{} #{}", s.role.word(), s.number)
}

/// `UHo`: the session's feature as a title, else "Session {id8}".
pub fn name(s: &Session) -> String {
    match s.feature.as_deref().or(s.feature_id.as_deref()) {
        Some(id) => feature_title(id),
        None => format!("Session {}", s.session.chars().take(8).collect::<String>()),
    }
}

/// A worker's chat title, as GPUI's (`show_mission_worker`) and the mockup's:
/// "Worker #3: Retry backoff".
pub fn chat_title(s: &Session) -> String {
    format!("{}: {}", label(s), name(s))
}

/// The run time as the TUI words a Duration (`formatDurationCompact`).
pub fn run_time(ms: i64) -> String {
    mission::format_duration_compact(ms)
}

/// One Sessions row, as published.
fn session_row(snapshot: &MissionSnapshot, s: &Session, unread: &HashSet<String>, now_ms: i64) -> Json {
    let working = works(snapshot, s);
    let line = working
        .then(|| compact_phase(snapshot.worker_activity.get(&s.session), now_ms))
        .flatten()
        .or_else(|| s.updated_ms.map(|at| age(at, now_ms)));
    json!({
        "session": s.session,
        "role": s.role.key(),
        "label": label(s),
        "name": name(s),
        "title": chat_title(s),
        "feature": s.feature,
        "line": line,
        "working": working,
        "unread": unread.contains(&s.session),
        "done": s.done,
        "run": s.run_ms.filter(|_| s.done).map(run_time),
    })
}

/// The progress log's role for an entry (`IVd`), and its number (`wVd`
/// over `Rpn`): a session the mission knows, else the last known worker of
/// the entry's feature.
fn entry_role(e: &ProgressLogEntry, snapshot: &MissionSnapshot, root: Option<&str>, known: &[Session]) -> Option<(Role, Option<usize>)> {
    let feature = |id: Option<&str>| id.and_then(|id| snapshot.features.iter().find(|f| f.id == id));
    let worker = e.worker_session_id();
    let entry_feature = feature(e.feature_id()).or_else(|| worker.and_then(|w| known.iter().find(|s| s.session == w)).and_then(|s| feature(s.feature.as_deref())));
    let role = match e {
        ProgressLogEntry::MilestoneValidationTriggered { .. } => Role::Validator,
        _ if worker.is_some() && worker == root => Role::Orchestrator,
        ProgressLogEntry::WorkerStarted { .. }
        | ProgressLogEntry::WorkerSelectedFeature { .. }
        | ProgressLogEntry::WorkerCompleted { .. }
        | ProgressLogEntry::WorkerFailed { .. }
        | ProgressLogEntry::WorkerPaused { .. } => {
            if is_validator(entry_feature) {
                Role::Validator
            } else {
                Role::Worker
            }
        }
        _ => return None,
    };
    let session = match worker {
        Some(w) => known.iter().find(|s| s.session == w),
        None => entry_feature
            .and_then(|f| f.worker_session_ids.as_ref())
            .and_then(|ids| ids.iter().rev().find_map(|id| known.iter().find(|s| &s.session == id))),
    };
    Some((role, session.map(|s| s.number)))
}

/// One progress log entry, worded as Factory's (`wKd`, `tLo`; `L5u`
/// I:1866-1890), with the worker it opens and, on a worker's completion or
/// failure, that worker's run time (Daemon's extra).
fn log_row(e: &ProgressLogEntry, snapshot: &MissionSnapshot, root: Option<&str>, known: &[Session]) -> Json {
    let text = match e {
        ProgressLogEntry::MissionAccepted { .. } => "Mission accepted".to_string(),
        ProgressLogEntry::MissionPaused { .. } => "Mission paused".to_string(),
        ProgressLogEntry::MissionResumed { .. } => "Mission resumed".to_string(),
        ProgressLogEntry::MissionRunStarted { message: Some(m), .. } if !m.is_empty() => format!("Run started: {m}"),
        ProgressLogEntry::MissionRunStarted { .. } => "Run started".to_string(),
        ProgressLogEntry::HandoffItemsDismissed { .. } => "Handoff items dismissed".to_string(),
        ProgressLogEntry::Unknown => String::new(),
        _ => {
            let (role, number) = entry_role(e, snapshot, root, known).unwrap_or((Role::Worker, None));
            let role_text = match number {
                Some(n) => format!("{} #{n}", role.word()),
                None => role.word().to_string(),
            };
            // `xVd`: no target for the orchestrator; else the feature, the
            // entry's feature id, or the milestone.
            let worker = e.worker_session_id();
            let feature = e.feature_id().map(str::to_string).or_else(|| worker.and_then(|w| known.iter().find(|s| s.session == w)).and_then(|s| s.feature.clone()));
            let target = match e {
                _ if role == Role::Orchestrator => None,
                ProgressLogEntry::MilestoneValidationTriggered { milestone, .. } => {
                    Some(e.feature_id().filter(|f| snapshot.features.iter().any(|x| x.id == *f)).map(feature_title).unwrap_or_else(|| milestone_name(milestone)))
                }
                _ => feature.as_deref().map(str::trim).filter(|f| !f.is_empty()).map(feature_title),
            };
            let with = |verb: &str| match &target {
                Some(t) => format!("{role_text} {verb} {t}"),
                None => format!("{role_text} {verb}"),
            };
            match e {
                ProgressLogEntry::WorkerStarted { substituted_from_model_id: Some(from), model_id, .. } => {
                    let to = model_id.clone().unwrap_or_else(|| "fallback model".into());
                    format!("{} ({from} blocked by org policy, using {to})", with("started"))
                }
                ProgressLogEntry::WorkerStarted { .. } => with("started"),
                ProgressLogEntry::WorkerSelectedFeature { .. } => with("selected"),
                ProgressLogEntry::WorkerCompleted { .. } => with("completed"),
                ProgressLogEntry::WorkerPaused { .. } => with("paused"),
                ProgressLogEntry::WorkerFailed { reason, .. } => {
                    let failed = if reason.trim().is_empty() { "failed".to_string() } else { format!("failed: {}", reason.trim()) };
                    with(&failed)
                }
                ProgressLogEntry::MilestoneValidationTriggered { .. } => with("started"),
                _ => String::new(),
            }
        }
    };
    let worker = e.worker_session_id().filter(|w| known.iter().any(|s| s.session == *w));
    let run = match e {
        ProgressLogEntry::WorkerCompleted { .. } | ProgressLogEntry::WorkerFailed { .. } => worker.and_then(|w| known.iter().find(|s| s.session == w)).and_then(|s| s.run_ms),
        _ => None,
    };
    let tone = match e {
        ProgressLogEntry::WorkerCompleted { success_state: mission::FeatureSuccessState::Success, .. } => "done",
        ProgressLogEntry::WorkerCompleted { success_state: mission::FeatureSuccessState::Partial, .. } => "partial",
        ProgressLogEntry::WorkerCompleted { .. } | ProgressLogEntry::WorkerFailed { .. } => "failed",
        ProgressLogEntry::WorkerStarted { .. } | ProgressLogEntry::WorkerSelectedFeature { .. } => "active",
        _ => "muted",
    };
    json!({
        "text": text,
        "worker": worker,
        "at": e.timestamp().and_then(ms),
        "run": run.map(run_time),
        "tone": tone,
    })
}

/// The handoff of `worker`'s latest completion, as the card at the top of
/// its chat shows it (Daemon's extra; the TUI's Handoff viewer's fields):
/// `{ summary?, left_undone?, issues = [{ blocking, text, fix? }] }`.
pub fn handoff_card(h: &Handoff) -> Json {
    let summary = h.salient_summary.as_deref().map(str::trim).filter(|s| !s.is_empty()).or_else(|| Some(h.what_was_implemented.trim()).filter(|s| !s.is_empty()));
    let issues: Vec<Json> = h
        .discovered_issues
        .iter()
        .map(|i| {
            json!({
                "blocking": i.severity == IssueSeverity::Blocking,
                "text": i.description,
                "fix": i.suggested_fix,
            })
        })
        .collect();
    json!({
        "summary": summary,
        "left_undone": Some(h.what_was_left_undone.trim()).filter(|s| !s.is_empty()),
        "issues": issues,
    })
}

/// The header's state word (`NKd`, upper-cased as `zKd` draws it),
/// "RESUMING" while a resume is under way.
pub fn state_word(state: MissionState, resuming: bool) -> &'static str {
    if resuming && state == MissionState::Paused {
        return "RESUMING";
    }
    match state {
        MissionState::Planning => "PLANNING",
        MissionState::AwaitingInput => "AWAITING INPUT",
        MissionState::Initializing => "INITIALIZING",
        MissionState::Running => "RUNNING",
        MissionState::Paused => "PAUSED",
        MissionState::OrchestratorTurn => "ORCHESTRATOR TURN",
        MissionState::Completed => "COMPLETED",
    }
}

/// `nLo`/`UKd`: the state's tone; a resume reads as running.
pub fn tone(state: MissionState, resuming: bool) -> &'static str {
    match state {
        _ if resuming && state == MissionState::Paused => "active",
        MissionState::Completed => "done",
        MissionState::Paused => "paused",
        MissionState::AwaitingInput => "waiting",
        _ => "active",
    }
}

/// `MissionState` as published.
fn state_key(state: MissionState) -> &'static str {
    match state {
        MissionState::Planning => "planning",
        MissionState::AwaitingInput => "awaiting_input",
        MissionState::Initializing => "initializing",
        MissionState::Running => "running",
        MissionState::Paused => "paused",
        MissionState::OrchestratorTurn => "orchestrator_turn",
        MissionState::Completed => "completed",
    }
}

/// A feature's status word (`WWd`, `missionFeatureStatus.*`).
pub fn status_word(status: FeatureStatus) -> &'static str {
    match status {
        FeatureStatus::Completed => "Completed",
        FeatureStatus::InProgress => "In progress",
        FeatureStatus::Pending => "Not started",
        FeatureStatus::Cancelled => "Cancelled",
    }
}

fn status_key(status: FeatureStatus) -> &'static str {
    match status {
        FeatureStatus::Completed => "completed",
        FeatureStatus::InProgress => "in_progress",
        FeatureStatus::Pending => "pending",
        FeatureStatus::Cancelled => "cancelled",
    }
}

/// What the window holds of one mission beside its snapshot.
pub struct Seen<'a> {
    /// The orchestrator's session.
    pub root: Option<&'a str>,
    /// Workers marked unread.
    pub unread: &'a HashSet<String>,
    /// A resume is under way (`_Vd`).
    pub resuming: bool,
    pub now_ms: i64,
}

/// A mission as a plugin draws it (`mission[chat]`): the header, the Mission
/// tab's models, features and log, the Sessions tab's groups, and per worker
/// its handoff. Times are Unix ms (`*_from` anchors tick on the page).
pub fn published(snapshot: &MissionSnapshot, seen: &Seen) -> Json {
    let (root, now) = (seen.root, seen.now_ms);
    let known = sessions(snapshot, root, now);
    let state = snapshot.state;
    let resuming = seen.resuming && state == MissionState::Paused;
    let done = snapshot.features.iter().filter(|f| f.status == FeatureStatus::Completed).count();
    let plan = milestones(&snapshot.features);
    let active = snapshot.active_elapsed_ms(now);
    let header = json!({
        "state": state_key(state),
        "word": state_word(state, resuming),
        "tone": tone(state, resuming),
        "title": snapshot.title,
        "folder": snapshot.working_directory,
        "done": done,
        "total": snapshot.features.len(),
        "milestones": plan.len(),
        "active_ms": active,
        // (Ticking while the clock runs: now minus this.)
        "active_from": active.filter(|_| state.timing_active()).map(|a| now - a),
        "resuming": resuming,
        // `HKd`: Pause while it runs or it's the orchestrator's turn,
        // Resume while paused.
        "can_pause": matches!(state, MissionState::Running | MissionState::OrchestratorTurn),
        "can_resume": state == MissionState::Paused && !resuming,
        "tokens": tokens(snapshot),
    });
    let features: Vec<Json> = plan
        .iter()
        .map(|m| {
            let rows: Vec<Json> = feature_order(&m.features)
                .into_iter()
                .map(|f| json!({ "id": f.id, "title": feature_title(&f.id), "status": status_key(f.status), "word": status_word(f.status) }))
                .collect();
            json!({
                "milestone": m.name,
                "heading": format!("Milestone {}: {}", m.index, milestone_name(&m.name)),
                "done": m.features.iter().filter(|f| f.status == FeatureStatus::Completed).count(),
                "total": m.features.len(),
                "features": rows,
            })
        })
        .collect();
    let feature_pages: serde_json::Map<String, Json> = snapshot
        .features
        .iter()
        .map(|f| {
            let workers: Vec<Json> = known
                .iter()
                .filter(|s| s.feature.as_deref() == Some(f.id.as_str()))
                .map(|s| json!({ "session": s.session, "label": label(s), "title": chat_title(s), "done": s.done, "run": s.run_ms.filter(|_| s.done).map(run_time) }))
                .collect();
            let page = json!({
                "id": f.id,
                "title": feature_title(&f.id),
                "milestone": f.milestone.as_deref().filter(|m| !m.is_empty()),
                "status": status_key(f.status),
                "word": status_word(f.status),
                "description": f.description,
                "preconditions": f.preconditions,
                "expected": f.expected_behavior,
                "fulfills": f.fulfills.clone().unwrap_or_default(),
                "workers": workers,
            });
            (f.id.clone(), page)
        })
        .collect();
    let log: Vec<Json> = snapshot.progress_log.iter().rev().map(|e| log_row(e, snapshot, root, &known)).collect();
    let groups: Vec<Json> = groups(snapshot, root, now)
        .iter()
        .map(|g| {
            json!({
                "milestone": g.milestone,
                "heading": (g.milestone != UNASSIGNED).then(|| format!("Milestone {}: {}", g.index, milestone_name(&g.milestone))),
                "sessions": g.sessions.iter().map(|s| session_row(snapshot, s, seen.unread, now)).collect::<Vec<_>>(),
            })
        })
        .collect();
    let orchestrator_line = if awaiting_input(snapshot) {
        Some("Awaiting your input".to_string())
    } else {
        snapshot.progress_log.iter().filter_map(|e| e.timestamp().and_then(ms)).max().map(|at| age(at, now))
    };
    let workers: serde_json::Map<String, Json> = known
        .iter()
        .map(|s| {
            let card = snapshot.handoff(&s.session).map(handoff_card).map(|mut c| {
                c["label"] = json!(label(s));
                c["name"] = json!(name(s));
                c["run"] = json!(s.run_ms.map(run_time));
                c
            });
            (s.session.clone(), json!({ "title": chat_title(s), "label": label(s), "handoff": card }))
        })
        .collect();
    let settings = snapshot.mission_settings.clone().unwrap_or_default();
    json!({
        "header": header,
        "models": {
            "worker": { "model": settings.worker_model, "effort": settings.worker_reasoning_effort },
            "validator": { "model": settings.validation_worker_model, "effort": settings.validation_worker_reasoning_effort },
            "skip_scrutiny": settings.skip_scrutiny.unwrap_or(false),
            "skip_user_testing": settings.skip_user_testing.unwrap_or(false),
        },
        "features": features,
        "feature": feature_pages,
        "log": log,
        "sessions": { "orchestrator": { "line": orchestrator_line }, "groups": groups },
        "workers": workers,
    })
}

/// The mission's tokens across its sessions (deviation 58: tokens where
/// Factory shows credits), `None` until Droid reports any.
fn tokens(snapshot: &MissionSnapshot) -> Option<String> {
    let total: f64 = snapshot.token_usage_by_session_id.values().map(|u| u.input_tokens + u.output_tokens + u.cache_creation_tokens + u.cache_read_tokens).sum();
    (total > 0.0).then(|| format!("{} tok", mission::format_token_count(total)))
}

/// `Gni`: the log entries that leave their worker unread when they arrive
/// while it isn't on show, each keyed so it counts once.
pub fn unread_entries(log: &[ProgressLogEntry]) -> Vec<(String, String)> {
    log.iter()
        .filter_map(|e| match e {
            ProgressLogEntry::WorkerCompleted { timestamp, worker_session_id, feature_id, .. } => {
                Some((format!("{timestamp}-worker_completed-{worker_session_id}-{feature_id}"), worker_session_id.clone()))
            }
            ProgressLogEntry::WorkerFailed { timestamp, worker_session_id: Some(id), spawn_id, .. } => Some((format!("{timestamp}-worker_failed-{spawn_id}-{id}"), id.clone())),
            _ => None,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use zeron_proto::mission::{FeatureSuccessState, WorkerStateInfo};

    const ROOT: &str = "root";

    fn feature(id: usize, milestone: Option<u8>, status: FeatureStatus, validator: bool, workers: Vec<String>) -> MissionFeature {
        MissionFeature {
            id: format!("feature-{id}"),
            description: String::new(),
            status,
            skill_name: if validator { "scrutiny-validator".into() } else { "worker".into() },
            preconditions: Vec::new(),
            expected_behavior: Vec::new(),
            fulfills: None,
            milestone: milestone.map(|m| format!("milestone-{m}")),
            worker_session_ids: (!workers.is_empty()).then_some(workers),
            current_worker_session_id: None,
            completed_worker_session_id: None,
        }
    }

    fn status() -> impl Strategy<Value = FeatureStatus> {
        prop_oneof![Just(FeatureStatus::Pending), Just(FeatureStatus::InProgress), Just(FeatureStatus::Completed), Just(FeatureStatus::Cancelled)]
    }

    fn state() -> impl Strategy<Value = MissionState> {
        prop_oneof![
            Just(MissionState::Planning),
            Just(MissionState::AwaitingInput),
            Just(MissionState::Initializing),
            Just(MissionState::Running),
            Just(MissionState::Paused),
            Just(MissionState::OrchestratorTurn),
            Just(MissionState::Completed),
        ]
    }

    /// A mission: features over a few milestones (some none), workers named
    /// by features, by state, by the log (some failed, some the root's own)
    /// or by the list, some finished.
    fn snapshot() -> impl Strategy<Value = MissionSnapshot> {
        let features = prop::collection::vec((prop::option::of(0u8..4), status(), any::<bool>(), prop::collection::vec(0usize..8, 0..3)), 0..8);
        let log = prop::collection::vec((0usize..10, 0u8..5, prop::option::of(0usize..8), 0i64..50), 0..12);
        (state(), features, log, prop::collection::vec(0usize..10, 0..4), prop::collection::vec((0usize..10, any::<bool>()), 0..4)).prop_map(|(state, features, log, listed, states)| {
            let worker = |n: usize| if n == 9 { ROOT.to_string() } else { format!("w{n}") };
            let features: Vec<MissionFeature> =
                features.into_iter().enumerate().map(|(i, (m, s, v, ws))| feature(i, m, s, v, ws.into_iter().map(worker).collect())).collect();
            let fid = |i: Option<usize>| i.filter(|i| *i < features.len() + 2).map(|i| format!("feature-{i}"));
            let at = |t: i64| format!("2026-11-18T10:{:02}:00Z", t);
            let progress_log = log
                .into_iter()
                .map(|(w, kind, f, t)| match kind {
                    0 => ProgressLogEntry::WorkerStarted { timestamp: at(t), worker_session_id: worker(w), spawn_id: String::new(), feature_id: fid(f), model_id: None, substituted_from_model_id: None },
                    1 => ProgressLogEntry::WorkerCompleted {
                        timestamp: at(t),
                        worker_session_id: worker(w),
                        feature_id: fid(f).unwrap_or_default(),
                        success_state: FeatureSuccessState::Success,
                        return_to_orchestrator: false,
                        commit_id: None,
                        repo_path: None,
                        exit_code: 0,
                        validators_passed: None,
                        handoff: None,
                    },
                    2 => ProgressLogEntry::WorkerFailed { timestamp: at(t), worker_session_id: Some(worker(w)), spawn_id: String::new(), exit_code: None, reason: "x".into(), failure_reason: None },
                    3 => ProgressLogEntry::WorkerPaused { timestamp: at(t), worker_session_id: worker(w), feature_id: fid(f) },
                    _ => ProgressLogEntry::MissionRunStarted { timestamp: at(t), message: None },
                })
                .collect();
            let worker_states = states
                .into_iter()
                .map(|(w, done)| (worker(w), WorkerStateInfo { started_at: at(1), completed_at: done.then(|| at(2)), exit_code: done.then_some(0) }))
                .collect();
            MissionSnapshot { state, features, progress_log, worker_session_ids: listed.into_iter().map(worker).collect(), worker_states, ..Default::default() }
        })
    }

    /// Every session Factory's `Edt` finds for the sidebar (`FZu`'s inputs).
    fn discovered(s: &MissionSnapshot) -> HashSet<String> {
        s.worker_session_ids
            .iter()
            .chain(s.worker_states.keys())
            .chain(s.features.iter().flat_map(|f| f.worker_session_ids.iter().flatten()))
            .chain(s.progress_log.iter().filter(|e| !matches!(e, ProgressLogEntry::WorkerFailed { .. })).filter_map(|e| e.worker_session_id().map(|w| w.to_string())).collect::<Vec<_>>().iter())
            .filter(|w| w.as_str() != ROOT)
            .cloned()
            .collect()
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(400))]

        /// The Sessions list and the lock, as Factory's `FZu`/`eLo`/`dYd`:
        /// every session the mission names (the orchestrator's own not) is
        /// listed exactly once, under its feature's milestone (else
        /// Unassigned), numbered 1..n in order; the plan's milestones come
        /// in `eLo`'s order (`Nri` never falls back); and the orchestrator's
        /// Send is held exactly while the mission runs or it is its turn, a
        /// worker's exactly once it or its feature is done.
        #[test]
        fn sessions_sit_under_their_milestones_and_the_lock_is_factorys(s in snapshot()) {
            let now = 1_800_000_000_000;
            let groups = groups(&s, Some(ROOT), now);
            let listed: Vec<&Session> = groups.iter().flat_map(|g| &g.sessions).collect();
            let ids: Vec<&str> = listed.iter().map(|x| x.session.as_str()).collect();
            let unique: HashSet<&str> = ids.iter().copied().collect();
            prop_assert_eq!(unique.len(), ids.len(), "a session listed twice: {:?}", ids);
            prop_assert_eq!(unique.into_iter().map(str::to_string).collect::<HashSet<_>>(), discovered(&s));
            let mut numbers: Vec<usize> = listed.iter().map(|x| x.number).collect();
            numbers.sort();
            prop_assert_eq!(numbers, (1..=listed.len()).collect::<Vec<_>>());
            for g in &groups {
                for x in &g.sessions {
                    let f = x.feature.as_deref().and_then(|id| s.features.iter().find(|f| f.id == id));
                    prop_assert_eq!(&g.milestone, milestone_of(f));
                    prop_assert_eq!(x.role == Role::Validator, is_validator(f));
                }
            }
            // The plan's milestones lead, in rank order, each once.
            let plan = milestones(&s.features);
            let names: Vec<&str> = groups.iter().map(|g| g.milestone.as_str()).collect();
            prop_assert_eq!(&names[..plan.len()], &plan.iter().map(|m| m.name.as_str()).collect::<Vec<_>>()[..]);
            let ranks: Vec<u8> = plan.iter().map(|m| rank(&m.features)).collect();
            prop_assert!(ranks.windows(2).all(|w| w[0] <= w[1]), "milestones out of rank: {:?}", ranks);
            let names_set: HashSet<&str> = names.iter().copied().collect();
            prop_assert_eq!(names_set.len(), names.len());
            // The lock.
            let running = matches!(s.state, MissionState::Running | MissionState::OrchestratorTurn);
            prop_assert_eq!(lock(&s, Some(ROOT), None, now).is_some(), running);
            for x in &listed {
                let f = x.feature.as_deref().and_then(|id| s.features.iter().find(|f| f.id == id));
                let done = s.worker_states.get(&x.session).is_some_and(|w| w.completed_at.is_some())
                    || f.is_some_and(|f| matches!(f.status, FeatureStatus::Completed | FeatureStatus::Cancelled));
                prop_assert_eq!(lock(&s, Some(ROOT), Some(&x.session), now).is_some(), done);
            }
            // Published mission payload omits pruned keys.
            let p = published(&s, &Seen { root: Some(ROOT), unread: &HashSet::new(), resuming: false, now_ms: now });
            prop_assert!(p.get("lock").is_none());
            prop_assert!(p["sessions"]["orchestrator"].get("awaiting").is_none());
            for g in p["sessions"]["groups"].as_array().unwrap() {
                for row in g["sessions"].as_array().unwrap() {
                    prop_assert!(row.get("run_ms").is_none() && row.get("run_from").is_none());
                }
            }
            for row in p["log"].as_array().unwrap() {
                prop_assert!(row.get("run_ms").is_none());
            }
            for page in p["feature"].as_object().unwrap().values() {
                for w in page["workers"].as_array().unwrap() {
                    prop_assert!(w.get("run_ms").is_none() && w.get("run_from").is_none());
                }
            }
            for w in p["workers"].as_object().unwrap().values() {
                prop_assert!(w.get("lock").is_none());
                if let Some(h) = w["handoff"].as_object() {
                    prop_assert!(!h.contains_key("run_ms"));
                }
            }
        }
    }

    #[test]
    fn handoff_card_omits_pruned_severity_key() {
        let handoff: Handoff = serde_json::from_value(json!({
            "salientSummary": "Done",
            "whatWasImplemented": "",
            "whatWasLeftUndone": "",
            "discoveredIssues": [{
                "severity": "blocking",
                "description": "Fix it",
                "suggestedFix": "Patch",
            }],
        }))
        .unwrap();
        let card = handoff_card(&handoff);
        assert_eq!(card["issues"][0]["blocking"], true);
        assert!(card["issues"][0].get("severity").is_none(), "pruned handoff issue key: severity");
    }
}
