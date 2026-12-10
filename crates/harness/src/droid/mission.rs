//! Droid missions: a chat in Mission mode is a mission orchestrator session.
//!
//! - ENTRY. Mission mode ([`zeron_proto::mission::mission_mode`]) opens a new
//!   session as an orchestrator, or turns the live one into one the way
//!   Droid's TUI does (the `mission-session` tag naming the session as its
//!   own mission, plus `interactionMode: "mission"`). Leaving it removes the
//!   tag and returns to `auto`. The chat keeps its model (the user's choice;
//!   Droid would switch to `missionOrchestratorModel`).
//! - STATE. `mission_*` notifications and `load_session`'s mission become
//!   [`AgentEvent::Mission`] updates, folded like Droid's mission store.
//! - WORKERS. The run listens to each worker's own session on Droid's daemon;
//!   the session driver hands its notifications here wrapped as
//!   `mission_worker_notification`, and they normalize into
//!   [`AgentEvent::MissionWorker`] for the worker's doc, plus its model,
//!   activity and usage for Mission Control.
use std::collections::HashMap;

use serde_json::{Value, json};
use zeron_proto::{
    AgentEvent, DoneStatus,
    mission::{MissionState, MissionUpdate, ProgressLogEntry, WorkerActivity, WorkerModel},
};

use super::normalize::{Normalizer, string};

/// Droid's session tag for mission roles (`MISSION_SESSION_TAG`).
pub(super) const TAG: &str = "mission-session";

/// The session's tags with `session` made its own mission's orchestrator
/// (`upsertMissionSessionTag`).
pub(super) fn orchestrator_tags(tags: &Value, session: &str) -> Value {
    let mut tags = without_tag(tags);
    if let Value::Array(list) = &mut tags {
        list.push(json!({
            "name": TAG,
            "metadata": {"role": "orchestrator", "missionId": session},
        }));
    }
    tags
}

/// The session's tags without its mission role (`removeMissionSessionTag`).
pub(super) fn without_tag(tags: &Value) -> Value {
    Value::Array(
        tags.as_array()
            .into_iter()
            .flatten()
            .filter(|tag| string(tag, "name") != TAG)
            .cloned()
            .collect(),
    )
}

/// Whether loaded session `settings` name the session a mission orchestrator.
pub(super) fn is_orchestrator(settings: &Value) -> bool {
    settings["tags"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|tag| string(tag, "name") == TAG && tag["metadata"]["role"] == "orchestrator")
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn update(update: MissionUpdate) -> AgentEvent {
    AgentEvent::Mission { update }
}

/// The mission a `load_session` answer carries.
pub(super) fn snapshot(loaded: &Value) -> Option<zeron_proto::mission::MissionSnapshot> {
    parse(loaded.get("mission").filter(|m| m.is_object())?)
}

fn parse<T: serde::de::DeserializeOwned>(value: &Value) -> Option<T> {
    match serde_json::from_value(value.clone()) {
        Ok(parsed) => Some(parsed),
        Err(err) => {
            tracing::warn!(target: "zeron_harness::droid", error = %err, "unreadable mission payload");
            None
        }
    }
}

/// A mission's notifications for one orchestrator session.
#[derive(Default)]
pub(super) struct Mission {
    /// The session has (or had) a mission: its token usage counts.
    known: bool,
    workers: HashMap<String, Normalizer>,
    /// Each workstream agent's latest messages, and the step last named
    /// from them ([`super::activity`]).
    recent: HashMap<String, (super::activity::Recent, Option<String>)>,
    /// The mission's state as Droid last said it, and whether its progress
    /// log says it was accepted or its run started: what the desktop app
    /// reads for `tA` (R:875570-875578, `Wtu`/`Ktu` R:874378-874385).
    state: Option<MissionState>,
    begun: bool,
}

/// A progress log naming the mission accepted or its run started (`Cnu`,
/// R:881560, over `Ktu`).
fn begun(log: &[ProgressLogEntry]) -> bool {
    log.iter().any(|entry| {
        matches!(entry, ProgressLogEntry::MissionAccepted { .. } | ProgressLogEntry::MissionRunStarted { .. })
    })
}

impl Mission {
    /// `load_session`'s mission snapshot, when the session has one.
    pub fn loaded(&mut self, loaded: &Value) -> Option<AgentEvent> {
        let snapshot: zeron_proto::mission::MissionSnapshot =
            parse(loaded.get("mission").filter(|m| m.is_object())?)?;
        self.known = true;
        self.state = Some(snapshot.state);
        self.begun = begun(&snapshot.progress_log);
        Some(update(MissionUpdate::Snapshot {
            snapshot: Box::new(snapshot),
        }))
    }

    /// Whether the session's mission holds `/create-skill` back: begun
    /// (`tA`: its state in `Wtu` {Initializing, Running, Paused,
    /// OrchestratorTurn, Completed}, or its log says so) and not paused
    /// (`Am = tA && !C0`, R:875576-875578), as the desktop app's `J1`
    /// unmounts the command then (R:876335-876342).
    pub fn holds_skill_creation(&self) -> bool {
        use MissionState::*;
        let begun = self.begun
            || self
                .state
                .is_some_and(|s| matches!(s, Initializing | Running | Paused | OrchestratorTurn | Completed));
        begun && self.state != Some(Paused)
    }

    /// The session is a mission orchestrator from now on.
    pub fn enter(&mut self) {
        self.known = true;
    }

    /// Runtime metadata from a watched agent's or worker's `load_session`
    /// result: working state, model settings, and token usage.
    pub fn worker_loaded(worker: &str, loaded: &Value) -> Vec<AgentEvent> {
        let mut events = Vec::new();
        let state = match loaded["workingState"].as_str().filter(|s| !s.is_empty()) {
            Some(working) => Some(working.to_owned()),
            None if loaded["isAgentLoopInProgress"] == true => {
                Some("streaming_assistant_message".into())
            }
            None => None,
        };
        if let Some(state) = state {
            events.push(update(MissionUpdate::WorkerActivity {
                worker_session_id: worker.to_owned(),
                activity: WorkerActivity {
                    state,
                    changed_at_ms: chrono::Utc::now().timestamp_millis(),
                },
            }));
        }
        let settings = &loaded["settings"];
        if let Some(model) = settings["modelId"].as_str().filter(|m| !m.is_empty()) {
            events.push(update(MissionUpdate::WorkerModel {
                worker_session_id: worker.to_owned(),
                model: WorkerModel {
                    model_id: model.to_owned(),
                    reasoning_effort: settings["reasoningEffort"].as_str().map(str::to_owned),
                },
            }));
        }
        if let Some(usage_event) = usage(worker, loaded) {
            events.push(usage_event);
        }
        events
    }

    /// The events one notification of the orchestrator session means for
    /// its mission; `None` when it is not a mission's.
    pub fn notification(&mut self, session: &str, n: &Value) -> Option<Vec<AgentEvent>> {
        let events = match string(n, "type") {
            "mission_state_changed" => {
                self.known = true;
                let state = parse(&n["state"])?;
                self.state = Some(state);
                vec![update(MissionUpdate::State {
                    state,
                    updated_at: n["updatedAt"].as_str().map(str::to_owned),
                })]
            }
            "mission_features_changed" => {
                self.known = true;
                vec![update(MissionUpdate::Features {
                    features: parse(&n["features"])?,
                })]
            }
            "mission_progress_entry" => {
                self.known = true;
                let progress_log: Vec<ProgressLogEntry> = parse(&n["progressLog"])?;
                self.begun = begun(&progress_log);
                vec![update(MissionUpdate::ProgressLog { progress_log })]
            }
            "mission_heartbeat" => vec![],
            "mission_worker_started" => {
                self.known = true;
                let worker = string(n, "workerSessionId").to_owned();
                self.workers.entry(worker.clone()).or_default();
                vec![update(MissionUpdate::WorkerStarted {
                    worker_session_id: worker,
                    at: now(),
                })]
            }
            "mission_worker_completed" => {
                let worker = string(n, "workerSessionId").to_owned();
                self.workers.remove(&worker);
                // A finished worker names no further step.
                self.recent.remove(&worker);
                let exit_code = n["exitCode"].as_i64().unwrap_or_default();
                vec![
                    update(MissionUpdate::WorkerCompleted {
                        worker_session_id: worker.clone(),
                        exit_code,
                        at: now(),
                    }),
                    AgentEvent::MissionWorker {
                        worker_session_id: worker.clone(),
                        event: Box::new(AgentEvent::Done {
                            status: if exit_code == 0 {
                                DoneStatus::Completed
                            } else {
                                DoneStatus::Errored
                            },
                            result: None,
                            error: None,
                            session_id: None,
                        }),
                    },
                    update(MissionUpdate::WorkerStep {
                        worker_session_id: worker,
                        step: None,
                    }),
                ]
            }
            "mission_worker_notification" => {
                let worker = string(n, "workerSessionId");
                if worker.is_empty() {
                    return Some(vec![]);
                }
                self.worker(worker, &n["notification"])
            }
            // The store counts the orchestrator's own usage once it has a mission.
            "session_token_usage_changed" if self.known => usage(session, n).into_iter().collect(),
            _ => return None,
        };
        Some(events)
    }

    /// The agent's latest step after `n`, when it changed
    /// (`MissionUpdate::WorkerStep`).
    fn step(&mut self, worker: &str, n: &Value) -> Option<AgentEvent> {
        let (recent, shown) = self.recent.entry(worker.to_owned()).or_default();
        match string(n, "type") {
            "create_message" => recent.upsert(&n["message"]),
            kind @ ("assistant_text_delta" | "thinking_text_delta") => {
                recent.delta(string(n, "messageId"), kind == "thinking_text_delta")
            }
            "tool_call" => recent.tool_call(&n["toolUse"]),
            _ => return None,
        }
        let latest = recent.latest();
        if latest == *shown {
            return None;
        }
        *shown = latest.clone();
        Some(update(MissionUpdate::WorkerStep {
            worker_session_id: worker.to_owned(),
            step: latest,
        }))
    }

    /// One of a worker's own notifications.
    fn worker(&mut self, worker: &str, n: &Value) -> Vec<AgentEvent> {
        let wrap = |events: Vec<AgentEvent>| {
            events
                .into_iter()
                .map(|event| AgentEvent::MissionWorker {
                    worker_session_id: worker.to_owned(),
                    event: Box::new(event),
                })
                .collect::<Vec<_>>()
        };
        let step = self.step(worker, n);
        let norm = self.workers.entry(worker.to_owned()).or_default();
        // A workstream agent's turn ends on its own word (a mission worker's
        // also ends with `mission_worker_completed`; its doc ignores the
        // second end).
        if let Some((events, ended)) = super::normalize::child_events(norm, n) {
            let cleared = if ended {
                self.workers.remove(worker);
                self.recent.remove(worker).and_then(|(_, shown)| shown).is_some()
            } else {
                false
            };
            let mut events = wrap(events);
            events.extend(step);
            if cleared {
                events.push(update(MissionUpdate::WorkerStep {
                    worker_session_id: worker.to_owned(),
                    step: None,
                }));
            }
            return events;
        }
        match string(n, "type") {
            "droid_working_state_changed" => vec![update(MissionUpdate::WorkerActivity {
                worker_session_id: worker.to_owned(),
                activity: WorkerActivity {
                    state: string(n, "newState").to_owned(),
                    changed_at_ms: chrono::Utc::now().timestamp_millis(),
                },
            })],
            "settings_updated" => {
                let settings = &n["settings"];
                match settings["modelId"].as_str() {
                    Some(model) => vec![update(MissionUpdate::WorkerModel {
                        worker_session_id: worker.to_owned(),
                        model: WorkerModel {
                            model_id: model.to_owned(),
                            reasoning_effort: settings["reasoningEffort"]
                                .as_str()
                                .map(str::to_owned),
                        },
                    })],
                    None => vec![],
                }
            }
            "session_token_usage_changed" => usage(worker, n).into_iter().collect(),
            _ => vec![],
        }
    }
}

/// The orchestrator's reported `missionSettings`, when it has any.
pub(super) fn settings(value: &Value) -> Option<AgentEvent> {
    if !value.is_object() {
        return None;
    }
    Some(update(MissionUpdate::Settings {
        settings: parse(value)?,
    }))
}

/// A session's usage report as the mission store keeps it (inclusive of its
/// children when Droid says so).
fn usage(session: &str, n: &Value) -> Option<AgentEvent> {
    let usage = n
        .get("inclusiveTokenUsage")
        .filter(|u| u.is_object())
        .or_else(|| n.get("tokenUsage").filter(|u| u.is_object()))?;
    let session = n["sessionId"].as_str().unwrap_or(session).to_owned();
    Some(update(MissionUpdate::TokenUsage {
        session_id: session,
        usage: parse(usage)?,
    }))
}

/// A user message's visible text: its text blocks.
pub(super) fn user_text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|b| string(b, "type") == "text")
            .map(|b| string(b, "text"))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::strategy::Strategy;

    #[test]
    fn tags_gain_and_lose_the_orchestrator_role() {
        let tags = json!([{"name": "exec"}, {"name": TAG, "metadata": {"role": "worker", "missionId": "m"}}]);
        let entered = orchestrator_tags(&tags, "s1");
        assert_eq!(
            entered,
            json!([{"name": "exec"}, {"name": TAG, "metadata": {"role": "orchestrator", "missionId": "s1"}}])
        );
        assert!(is_orchestrator(&json!({"tags": entered})));
        assert_eq!(without_tag(&entered), json!([{"name": "exec"}]));
        assert_eq!(
            orchestrator_tags(&Value::Null, "s"),
            json!([{"name": TAG, "metadata": {"role": "orchestrator", "missionId": "s"}}])
        );
    }

    #[test]
    fn a_workstream_agents_turn_ends_on_its_own_word() {
        let mut mission = Mission::default();
        let relayed = |inner: Value| json!({"type": "mission_worker_notification", "workerSessionId": "agent", "notification": inner});
        let done = mission
            .notification("lead", &relayed(json!({"type": "agent_turn_completed", "reason": "completed"})))
            .unwrap();
        assert!(matches!(&done[..], [AgentEvent::MissionWorker { worker_session_id, event }]
            if worker_session_id == "agent"
                && matches!(event.as_ref(), AgentEvent::Done { status: DoneStatus::Completed, .. })));
        let failed = mission
            .notification("lead", &relayed(json!({"type": "agent_turn_completed", "reason": "model_authentication_failed"})))
            .unwrap();
        assert!(matches!(&failed[..], [AgentEvent::MissionWorker { event, .. }]
            if matches!(event.as_ref(), AgentEvent::Done { status: DoneStatus::Errored, .. })));
    }

    #[test]
    fn worker_notifications_route_to_the_worker() {
        let mut mission = Mission::default();
        mission.notification(
            "o",
            &json!({"type": "mission_worker_started", "workerSessionId": "w"}),
        );
        let relayed = |inner: Value| json!({"type": "mission_worker_notification", "workerSessionId": "w", "notification": inner});
        let events = mission
            .notification("o", &relayed(json!({"type": "assistant_text_delta", "messageId": "m", "blockIndex": 0, "textDelta": "hi"})))
            .unwrap();
        // The agent's words, then its step as the roster names it.
        assert!(
            matches!(&events[..], [
                AgentEvent::MissionWorker { worker_session_id: named, event: opened },
                AgentEvent::MissionWorker { worker_session_id, event },
                AgentEvent::Mission { update: MissionUpdate::WorkerStep { step: Some(step), .. } },
            ]
            if named == "w" && worker_session_id == "w"
                && matches!(opened.as_ref(), AgentEvent::AssistantMessageStreaming { assistant_message_id, .. } if assistant_message_id == "m")
                && matches!(event.as_ref(), AgentEvent::TextDelta { text } if text == "hi")
                && step == "Writing response"),
            "{events:?}"
        );
        // The same step again says nothing new.
        let events = mission
            .notification("o", &relayed(json!({"type": "assistant_text_delta", "messageId": "m", "blockIndex": 0, "textDelta": " there"})))
            .unwrap();
        assert!(!events.iter().any(|e| matches!(e, AgentEvent::Mission { .. })), "{events:?}");
        let events = mission
            .notification(
                "o",
                &relayed(
                    json!({"type": "droid_working_state_changed", "newState": "executing_tool"}),
                ),
            )
            .unwrap();
        assert!(
            matches!(&events[..], [AgentEvent::Mission { update: MissionUpdate::WorkerActivity { activity, .. } }]
            if activity.state == "executing_tool")
        );
        // The worker's echo of project notifications is not the mission's.
        let events = mission
            .notification(
                "o",
                &relayed(json!({"type": "mission_state_changed", "state": "running"})),
            )
            .unwrap();
        assert!(events.is_empty());
        let events = mission
            .notification(
                "o",
                &json!({"type": "mission_worker_completed", "workerSessionId": "w", "exitCode": 0}),
            )
            .unwrap();
        assert!(matches!(&events[1], AgentEvent::MissionWorker { event, .. }
            if matches!(event.as_ref(), AgentEvent::Done { status: DoneStatus::Completed, .. })));
    }

    #[test]
    fn usage_counts_only_once_there_is_a_mission() {
        let mut mission = Mission::default();
        let n = json!({"type": "session_token_usage_changed", "sessionId": "o",
            "tokenUsage": {"inputTokens": 1, "outputTokens": 2, "cacheCreationTokens": 0, "cacheReadTokens": 0, "thinkingTokens": 0}});
        assert!(mission.notification("o", &n).is_none());
        mission.enter();
        let events = mission.notification("o", &n).unwrap();
        assert!(
            matches!(&events[..], [AgentEvent::Mission { update: MissionUpdate::TokenUsage { session_id, usage } }]
            if session_id == "o" && usage.output_tokens == 2.0)
        );
    }

    #[test]
    fn a_begun_mission_holds_skill_creation_back_unless_paused() {
        let state = |mission: &mut Mission, state: &str| {
            mission.notification("o", &json!({"type": "mission_state_changed", "state": state}));
        };
        let mut mission = Mission::default();
        assert!(!mission.holds_skill_creation(), "no mission");
        state(&mut mission, "planning");
        assert!(!mission.holds_skill_creation(), "planning is not in Wtu");
        state(&mut mission, "running");
        assert!(mission.holds_skill_creation());
        state(&mut mission, "paused");
        assert!(!mission.holds_skill_creation(), "Am = tA && !C0");
        state(&mut mission, "completed");
        assert!(mission.holds_skill_creation(), "Completed is in Wtu");

        // The log alone begins it (`Cnu`), while the state says nothing of it.
        let mut mission = Mission::default();
        state(&mut mission, "awaiting_input");
        let log = json!({"type": "mission_progress_entry", "progressLog": [
            {"type": "mission_accepted", "timestamp": "t", "title": "Ship"}]});
        mission.notification("o", &log);
        assert!(mission.holds_skill_creation());

        // As a load's snapshot says.
        let mut mission = Mission::default();
        mission.loaded(&json!({"mission": {"state": "paused", "progressLog": []}}));
        assert!(!mission.holds_skill_creation());
        mission.loaded(&json!({"mission": {"state": "orchestrator_turn", "progressLog": []}}));
        assert!(mission.holds_skill_creation());
    }

    #[derive(Debug, Clone)]
    enum WorkerOp {
        TextDelta(String),
        ThinkingDelta(String),
        ToolCall(String),
        WorkingState(String),
    }

    #[derive(Debug, Clone, Copy)]
    enum CompletionKind {
        WorkerCompleted(i64),
        AgentTurnCompleted,
    }

    proptest::proptest! {
        #[test]
        fn completed_worker_clears_step(
            ops in proptest::collection::vec(
                proptest::prop_oneof![
                    "[a-z ]{1,12}".prop_map(WorkerOp::TextDelta),
                    "[a-z ]{1,12}".prop_map(WorkerOp::ThinkingDelta),
                    proptest::sample::select(vec!["Read", "Edit", "Execute", "Grep"])
                        .prop_map(|s| WorkerOp::ToolCall(s.to_owned())),
                    proptest::sample::select(vec!["thinking", "executing_tool", "streaming_assistant_message"])
                        .prop_map(|s| WorkerOp::WorkingState(s.to_owned())),
                ],
                1..20,
            ),
            completion in proptest::prop_oneof![
                proptest::strategy::Just(CompletionKind::WorkerCompleted(0)),
                proptest::strategy::Just(CompletionKind::WorkerCompleted(1)),
                proptest::strategy::Just(CompletionKind::AgentTurnCompleted),
            ],
        ) {
            let mut mission = Mission::default();
            let mut snapshot = zeron_proto::mission::MissionSnapshot::default();
            let worker = "w-prop";
            let apply_events = |events: Option<Vec<AgentEvent>>, snap: &mut zeron_proto::mission::MissionSnapshot| {
                for event in events.into_iter().flatten() {
                    if let AgentEvent::Mission { update } = event {
                        snap.apply(update);
                    }
                }
            };
            apply_events(
                mission.notification("o", &json!({"type": "mission_worker_started", "workerSessionId": worker})),
                &mut snapshot,
            );
            for (i, op) in ops.into_iter().enumerate() {
                let inner = match op {
                    WorkerOp::TextDelta(text) => json!({
                        "type": "assistant_text_delta",
                        "messageId": format!("m-{i}"),
                        "blockIndex": 0,
                        "textDelta": text,
                    }),
                    WorkerOp::ThinkingDelta(text) => json!({
                        "type": "thinking_text_delta",
                        "messageId": format!("t-{i}"),
                        "blockIndex": 0,
                        "textDelta": text,
                    }),
                    WorkerOp::ToolCall(name) => json!({
                        "type": "tool_call",
                        "toolUse": {"id": format!("tu-{i}"), "name": name, "input": {"path": "src/lib.rs"}},
                    }),
                    WorkerOp::WorkingState(state) => json!({
                        "type": "droid_working_state_changed",
                        "newState": state,
                    }),
                };
                let relayed = json!({
                    "type": "mission_worker_notification",
                    "workerSessionId": worker,
                    "notification": inner,
                });
                apply_events(mission.notification("o", &relayed), &mut snapshot);
            }
            let end_frame = match completion {
                CompletionKind::WorkerCompleted(exit_code) => json!({
                    "type": "mission_worker_completed",
                    "workerSessionId": worker,
                    "exitCode": exit_code,
                }),
                CompletionKind::AgentTurnCompleted => json!({
                    "type": "mission_worker_notification",
                    "workerSessionId": worker,
                    "notification": {"type": "agent_turn_completed", "reason": "completed"},
                }),
            };
            apply_events(mission.notification("o", &end_frame), &mut snapshot);
            proptest::prop_assert_eq!(snapshot.worker_step.get(worker), None);
        }
    }
}
