use super::*;
use serde_json::json;

const RECORDED: &str = include_str!("recorded_snapshot.json");
const WORKER: &str = "5eadc63c-6295-4121-923a-f02b571154f4";

fn ms(ts: &str) -> i64 {
    parse_ms(ts).unwrap()
}

fn feature(
    id: &str,
    status: FeatureStatus,
    skill: &str,
    milestone: Option<&str>,
) -> MissionFeature {
    MissionFeature {
        id: id.into(),
        description: format!("{id} description"),
        status,
        skill_name: skill.into(),
        preconditions: vec![],
        expected_behavior: vec![],
        fulfills: None,
        milestone: milestone.map(Into::into),
        worker_session_ids: None,
        current_worker_session_id: None,
        completed_worker_session_id: None,
    }
}

fn entries(value: serde_json::Value) -> Vec<ProgressLogEntry> {
    serde_json::from_value(value).unwrap()
}

/// A real orchestrator's `load_session` mission (Gemini 3.8 Flash, one
/// worker that handed back partial) parses and folds like Droid's store.
#[test]
fn recorded_snapshot_parses_and_derives() {
    let parsed: MissionSnapshot = serde_json::from_str(RECORDED).unwrap();
    let mut snapshot = MissionSnapshot::default();
    snapshot.apply(MissionUpdate::Snapshot {
        snapshot: Box::new(parsed.clone()),
    });
    assert_eq!(snapshot.state, MissionState::OrchestratorTurn);
    assert_eq!(
        snapshot.title.as_deref(),
        Some("Build tally Python CLI and unittest test suite")
    );
    assert_eq!(snapshot.features.len(), 2);
    assert!(
        snapshot
            .progress_log
            .iter()
            .all(|e| *e != ProgressLogEntry::Unknown)
    );
    let handoff = snapshot.handoff(WORKER).expect("handoff");
    assert!(handoff.salient_summary.is_some());
    assert!(!handoff.discovered_issues.is_empty());

    let now = ms("2026-10-31T06:00:00Z");
    let workers = worker_sessions(&snapshot, now);
    assert_eq!(workers.len(), 1);
    let w = &workers[0];
    assert_eq!(w.worker_number, 1);
    assert_eq!(w.short_id, "5eadc63c");
    assert_eq!(w.status, WorkerStatus::Partial);
    assert_eq!(w.feature_id.as_deref(), Some("tally-cli-implementation"));
    // 05:18:04.052 → 05:24:13.182
    assert_eq!(w.duration, "6m 9s");
    assert!(latest_active_worker(&workers).is_none());
    // Run started 05:18:03.863, still timing (orchestrator turn): to "now".
    assert_eq!(
        snapshot.active_elapsed_ms(now),
        Some(now - ms("2026-10-31T05:18:03.863Z"))
    );
    // Round-trips through the wire shape.
    let again: MissionSnapshot =
        serde_json::from_value(serde_json::to_value(&parsed).unwrap()).unwrap();
    assert_eq!(again, parsed);
}

/// The store's fold: title from the accepted entry, worker states derived
/// from the log, workers from features, and start/complete notifications.
#[test]
fn updates_fold_like_the_mission_store() {
    let mut s = MissionSnapshot::default();
    s.apply(MissionUpdate::State {
        state: MissionState::Running,
        updated_at: Some("2026-10-31T05:00:00Z".into()),
    });
    let mut f = feature("a", FeatureStatus::InProgress, "w", None);
    f.worker_session_ids = Some(vec!["w1".into()]);
    s.apply(MissionUpdate::Features { features: vec![f] });
    assert_eq!(s.worker_session_ids, ["w1"]);
    s.apply(MissionUpdate::ProgressLog {
        progress_log: entries(json!([
            {"type": "mission_accepted", "timestamp": "2026-10-31T05:00:00Z", "title": "T"},
            {"type": "worker_started", "timestamp": "2026-10-31T05:01:00Z",
             "workerSessionId": "w2", "spawnId": "s"},
            {"type": "worker_failed", "timestamp": "2026-10-31T05:02:00Z",
             "workerSessionId": "w2", "spawnId": "s", "reason": "boom", "exitCode": 3},
            {"type": "some_future_entry", "timestamp": "2026-10-31T05:03:00Z"}
        ])),
    });
    assert_eq!(s.title.as_deref(), Some("T"));
    assert_eq!(s.progress_log[3], ProgressLogEntry::Unknown);
    let w2 = &s.worker_states["w2"];
    assert_eq!(w2.started_at, "2026-10-31T05:01:00Z");
    assert_eq!(w2.completed_at.as_deref(), Some("2026-10-31T05:02:00Z"));
    assert_eq!(w2.exit_code, Some(3));
    assert_eq!(s.worker_session_ids, ["w1", "w2"]);

    s.apply(MissionUpdate::WorkerStarted {
        worker_session_id: "w3".into(),
        at: "2026-10-31T05:04:00Z".into(),
    });
    s.apply(MissionUpdate::WorkerCompleted {
        worker_session_id: "w3".into(),
        exit_code: 0,
        at: "2026-10-31T05:05:00Z".into(),
    });
    assert_eq!(s.worker_states["w3"].started_at, "2026-10-31T05:04:00Z");
    assert_eq!(s.worker_states["w3"].exit_code, Some(0));

    for (id, credits) in [("orch", 1.0), ("w3", 2.5)] {
        s.apply(MissionUpdate::TokenUsage {
            session_id: id.into(),
            usage: MissionTokenUsage {
                input_tokens: 10.0,
                factory_credits: Some(credits),
                ..Default::default()
            },
        });
    }
    let total = s.token_usage().unwrap();
    assert_eq!(total.input_tokens, 20.0);
    assert_eq!(total.factory_credits, Some(3.5));
    assert!(s.counts_usage_of("w3", "orch") && s.counts_usage_of("orch", "orch"));
    assert!(!s.counts_usage_of("stranger", "orch"));
}

/// Pauses come off a worker's duration; a paused worker reads paused, with
/// its duration frozen at the pause; ordering puts active workers first.
#[test]
fn worker_timing_follows_pauses_and_resumes() {
    let mut s = MissionSnapshot {
        state: MissionState::Running,
        ..Default::default()
    };
    s.apply(MissionUpdate::ProgressLog {
        progress_log: entries(json!([
            {"type": "mission_run_started", "timestamp": "2026-10-31T05:00:00Z"},
            {"type": "worker_started", "timestamp": "2026-10-31T05:00:00Z",
             "workerSessionId": "a", "spawnId": "s", "featureId": "fa"},
            {"type": "mission_paused", "timestamp": "2026-10-31T05:10:00Z"},
            {"type": "mission_resumed", "timestamp": "2026-10-31T05:20:00Z",
             "resumeWorkerSessionId": "a"},
            {"type": "worker_completed", "timestamp": "2026-10-31T05:25:00Z",
             "workerSessionId": "a", "featureId": "fa", "successState": "success",
             "returnToOrchestrator": false, "exitCode": 0},
            {"type": "worker_started", "timestamp": "2026-10-31T05:26:00Z",
             "workerSessionId": "b", "spawnId": "s2"},
            {"type": "worker_paused", "timestamp": "2026-10-31T05:27:00Z",
             "workerSessionId": "b"}
        ])),
    });
    let now = ms("2026-10-31T05:30:00Z");
    let mut workers = worker_sessions(&s, now);
    assert_eq!(workers[0].status, WorkerStatus::Success);
    assert_eq!(workers[0].duration, "15m"); // 25 minutes less the 10-minute pause
    assert_eq!(workers[1].status, WorkerStatus::Paused);
    assert_eq!(workers[1].duration, "1m");
    assert_eq!(workers[1].worker_number, 2);
    assert_eq!(latest_active_worker(&workers).unwrap().session_id, "b");
    order_workers_for_display(&mut workers);
    assert_eq!(workers[0].session_id, "b");
    // Mission clock: 10m, paused 10m, then running again until now (10m).
    assert_eq!(s.active_elapsed_ms(now), Some(20 * 60_000));
    s.state = MissionState::Paused;
    // Not timing: the open interval ends at the last entry (05:27).
    assert_eq!(s.active_elapsed_ms(now), Some(17 * 60_000));
    assert_eq!(MissionSnapshot::default().active_elapsed_ms(now), None);
}

#[test]
fn progress_counts_estimate_validators_per_milestone() {
    let features = vec![
        feature("a", FeatureStatus::Completed, "w", Some("m1")),
        feature("b", FeatureStatus::Cancelled, "w", Some("m1")),
        feature("c", FeatureStatus::Pending, "w", Some("m2")),
        feature(
            "v",
            FeatureStatus::Pending,
            "scrutiny-validator",
            Some("m2"),
        ),
    ];
    let counts = progress_counts(&features, None);
    assert_eq!(
        (counts.total, counts.completed, counts.cancelled),
        (4, 1, 1)
    );
    // m1 has no validator yet: scrutiny + user testing.
    assert_eq!(counts.estimated_validation, 2);
    let skip_one = MissionModelSettings {
        skip_user_testing: Some(true),
        ..Default::default()
    };
    assert_eq!(
        progress_counts(&features, Some(&skip_one)).estimated_validation,
        1
    );
    let skip_both = MissionModelSettings {
        skip_scrutiny: Some(true),
        ..skip_one
    };
    assert_eq!(
        progress_counts(&features, Some(&skip_both)).estimated_validation,
        0
    );
}

#[test]
fn feature_display_list_shares_slots_and_counts_hidden() {
    let mut features: Vec<_> = (0..4)
        .map(|i| feature(&format!("d{i}"), FeatureStatus::Completed, "w", None))
        .collect();
    features.push(feature("now", FeatureStatus::InProgress, "w", None));
    features.extend((0..6).map(|i| feature(&format!("p{i}"), FeatureStatus::Pending, "w", None)));
    let (shown, hidden) = feature_display_list(&features, 7);
    let ids: Vec<&str> = shown.iter().map(|f| f.id.as_str()).collect();
    // 6 shared slots: 3 pending (one traded for "+N more"), 3 done.
    assert_eq!(ids, ["d1", "d2", "d3", "now", "p0", "p1"]);
    assert_eq!(hidden, 4);
    let (all, none) = feature_display_list(&features[..3], 7);
    assert_eq!((all.len(), none), (3, 0));
}

#[test]
fn progress_bar_segments_match_droid() {
    assert_eq!(progress_bar_segments(0, 0, 0, 10), (0, 0, 10));
    assert_eq!(progress_bar_segments(1, 1, 0, 10), (5, 5, 0));
    assert_eq!(progress_bar_segments(1, 3, 2, 20), (4, 9, 7));
    // Every non-empty count keeps a cell.
    let (f, p, e) = progress_bar_segments(1, 100, 1, 10);
    assert!(f >= 1 && e >= 1 && f + p + e == 10);
    assert_eq!(progress_bar_segments(5, 5, 5, 0), (0, 0, 0));
}

#[test]
fn formats_match_droid() {
    assert_eq!(format_elapsed(0), "0s");
    assert_eq!(format_elapsed(59_999), "59s");
    assert_eq!(format_elapsed(60_000), "1m");
    assert_eq!(format_elapsed(125_000), "2m 5s");
    assert_eq!(format_elapsed(3_600_000), "1h");
    assert_eq!(format_elapsed(3_660_000), "1h 1m");
    let now = ms("2026-10-31T12:00:00Z");
    assert_eq!(format_log_age("2026-10-31T11:59:30Z", now), "<1m ago");
    assert_eq!(format_log_age("2026-10-31T11:55:00Z", now), "5m ago");
    assert_eq!(format_log_age("2026-10-31T09:00:00Z", now), "3h ago");
    assert_eq!(format_log_age("2026-10-29T12:00:00Z", now), "2d ago");
    assert_eq!(format_log_age("2026-10-17T12:00:00Z", now), "2w ago");
    assert_eq!(format_log_age("2026-08-31T12:00:00Z", now), "2 mths ago");
    assert_eq!(format_log_age("not a time", now), "");
    let at = Utc.with_ymd_and_hms(2026, 10, 31, 12, 0, 0).unwrap();
    assert_eq!(format_start_time(Some("2026-10-31T09:05:00Z"), at), "09:05");
    assert_eq!(format_start_time(Some("2026-10-30T09:05:00Z"), at), "10/30");
    assert_eq!(format_start_time(None, at), "-");
    assert_eq!(format_token_count(999.0), "999");
    assert_eq!(format_token_count(1_250.0), "1.3K");
    assert_eq!(format_token_count(2_000_000.0), "2.0M");
}

#[test]
fn agent_attention_is_set_cleared_and_recovered_from() {
    let mut mission = MissionSnapshot::default();
    let attention = |session: &str, attention| MissionUpdate::AgentAttention {
        session_id: session.into(),
        attention,
    };
    let activity = |session: &str, state: &str| MissionUpdate::WorkerActivity {
        worker_session_id: session.into(),
        activity: WorkerActivity {
            state: state.into(),
            changed_at_ms: 1,
        },
    };
    mission.apply(attention("a", Some(AgentAttention::Question)));
    mission.apply(attention("b", Some(AgentAttention::Failed)));
    assert_eq!(mission.agent_attention.get("a"), Some(&AgentAttention::Question));
    // Working again clears a failure, never a pending question.
    mission.apply(activity("a", "executing_tool"));
    mission.apply(activity("b", "streaming_assistant_message"));
    assert_eq!(mission.agent_attention.get("a"), Some(&AgentAttention::Question));
    assert_eq!(mission.agent_attention.get("b"), None);
    // An idle report keeps a failure standing.
    mission.apply(attention("b", Some(AgentAttention::Failed)));
    mission.apply(activity("b", "idle"));
    assert_eq!(mission.agent_attention.get("b"), Some(&AgentAttention::Failed));
    mission.apply(attention("a", None));
    assert_eq!(mission.agent_attention.get("a"), None);
    // A snapshot from Droid carries no Zeron maps: ours are kept.
    mission.apply(MissionUpdate::Snapshot {
        snapshot: Box::new(MissionSnapshot::default()),
    });
    assert_eq!(mission.agent_attention.get("b"), Some(&AgentAttention::Failed));
}
