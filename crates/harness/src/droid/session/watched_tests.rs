use super::*;
use super::super::daemon_client::tests::fake_daemon;
use std::sync::Mutex;

fn request() -> RunRequest {
    RunRequest {
        code_mode: false,
        zeron_mcp_only: false,
        system_instructions: None,
        disable_native_subagents: false,
        mcp: None,
        prompt: "hi".into(),
        harness: None,
        model: None,
        reasoning: None,
        model_options: serde_json::Map::new(),
        cwd: ".".into(),
        sandbox: zeron_proto::SandboxLevel::WorkspaceWrite,
        auto_approve: false,
        access: zeron_proto::AccessMode::Supervised,
        plan: false,
        attachments: Vec::new(),
        worktree: None,
        resume: None,
        env: Default::default(),
        extra_mcp: Vec::new(),
    }
}

async fn drain_mission_updates(
    rx: &mut mpsc::Receiver<Result<AgentEvent, HarnessError>>,
    wait: Duration,
) -> Vec<MissionUpdate> {
    let mut updates = Vec::new();
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, rx.recv()).await {
            Ok(Some(Ok(AgentEvent::Mission { update }))) => updates.push(update),
            Ok(Some(Ok(_))) => {}
            _ => break,
        }
    }
    updates
}

/// Resuming a workstream lead whose `daemon.load_session` for a watched agent
/// returns pending permissions, pending questions, `workingState`,
/// `settings.modelId`, `inclusiveTokenUsage`, and an active subagent invocation
/// emits `AgentAttention`, `WorkerActivity`, `WorkerModel`, `TokenUsage`, and
/// follows the active child subagent (restoring its pending permission too).
/// For a mission worker (`agent == false`), pending prompts route through
/// `Runner::request` so Mission Control can answer them.
#[tokio::test]
async fn watched_load_restores_pending_state() {
    let loaded_sessions = Arc::new(Mutex::new(Vec::<String>::new()));
    let loaded_log = loaded_sessions.clone();
    let port = fake_daemon(move |frame| {
        if frame["method"] == "daemon.load_session" {
            let sid = frame["params"]["sessionId"].as_str().unwrap_or_default().to_owned();
            loaded_log.lock().unwrap().push(sid.clone());
            let result = match sid.as_str() {
                "agent-1" => json!({
                    "session": {"id": "agent-1", "messages": []},
                    "workingState": "waiting_for_tool_confirmation",
                    "settings": {"modelId": "custom:agent-model", "reasoningEffort": "high"},
                    "inclusiveTokenUsage": {
                        "inputTokens": 120,
                        "outputTokens": 45,
                        "cacheCreationTokens": 0,
                        "cacheReadTokens": 30,
                        "thinkingTokens": 0
                    },
                    "pendingPermissions": [{
                        "requestId": "perm-agent-1",
                        "sessionId": "agent-1",
                        "toolUses": [{"toolUse": {"name": "Execute", "input": {"command": "cargo test"}}}],
                        "options": ["proceed_once", "cancel"]
                    }],
                    "pendingAskUserRequests": [{
                        "requestId": "ask-agent-1",
                        "sessionId": "agent-1",
                        "questions": [{"question": "Ship it?"}]
                    }],
                    "subagentInvocations": [
                        {
                            "childSessionId": "child-active",
                            "status": "running",
                            "subagentType": "explore",
                            "description": "Scan repo"
                        },
                        {
                            "childSessionId": "child-done",
                            "status": "completed",
                            "subagentType": "explore",
                            "description": "Done scan"
                        }
                    ]
                }),
                "child-active" => json!({
                    "session": {"id": "child-active", "messages": []},
                    "pendingPermissions": [{
                        "requestId": "perm-child-1",
                        "sessionId": "child-active",
                        "toolUses": [{"toolUse": {"name": "Execute", "input": {"command": "ls"}}}],
                        "options": ["proceed_once", "cancel"]
                    }]
                }),
                "worker-1" => json!({
                    "session": {"id": "worker-1", "messages": []},
                    "workingState": "waiting_for_tool_confirmation",
                    "settings": {"modelId": "custom:worker-model"},
                    "tokenUsage": {
                        "inputTokens": 50,
                        "outputTokens": 10,
                        "cacheCreationTokens": 0,
                        "cacheReadTokens": 0,
                        "thinkingTokens": 0
                    },
                    "pendingAskUserRequests": [{
                        "requestId": "ask-worker-1",
                        "sessionId": "worker-1",
                        "questions": [{"question": "Proceed with migration?", "options": [{"label": "Yes"}, {"label": "No"}]}]
                    }]
                }),
                _ => json!({"session": {"id": sid, "messages": []}}),
            };
            return vec![json!({"type": "response", "id": frame["id"], "result": result})];
        }
        vec![json!({"type": "response", "id": frame["id"], "result": {}})]
    })
    .await;

    let host = DaemonHost::open(port).await.unwrap();
    let (tx, mut rx) = mpsc::channel(256);
    let mut runner = Runner::new(host, tx, request());
    runner.session = "lead-1".into();

    let asked_worker = Arc::new(Mutex::new(Vec::<Vec<UserInputQuestion>>::new()));
    let asked_log = asked_worker.clone();
    runner.input = Some(Arc::new(move |questions| {
        asked_log.lock().unwrap().push(questions);
        let (_tx, rx) = oneshot::channel();
        rx
    }));

    runner.watch("agent-1", "Builder", true).unwrap();
    runner.watch("worker-1", "Worker", false).unwrap();

    // Drive the three expected load_session responses (agent-1, worker-1, child-active).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !runner.pending.is_empty() {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let frame = tokio::time::timeout(remaining, runner.host.next())
            .await
            .expect("load_session responses arrive")
            .unwrap();
        runner.frame(frame).await.unwrap();
    }

    let updates = drain_mission_updates(&mut rx, Duration::from_millis(150)).await;

    assert!(
        updates.iter().any(|u| matches!(
            u,
            MissionUpdate::WorkerActivity { worker_session_id, activity }
                if worker_session_id == "agent-1" && activity.state == "waiting_for_tool_confirmation"
        )),
        "expected WorkerActivity for agent-1, got {updates:?}"
    );
    assert!(
        updates.iter().any(|u| matches!(
            u,
            MissionUpdate::WorkerModel { worker_session_id, model }
                if worker_session_id == "agent-1"
                    && model.model_id == "custom:agent-model"
                    && model.reasoning_effort.as_deref() == Some("high")
        )),
        "expected WorkerModel for agent-1, got {updates:?}"
    );
    assert!(
        updates.iter().any(|u| matches!(
            u,
            MissionUpdate::TokenUsage { session_id, usage }
                if session_id == "agent-1" && usage.input_tokens == 120.0 && usage.output_tokens == 45.0
        )),
        "expected TokenUsage for agent-1, got {updates:?}"
    );
    assert!(
        updates.iter().any(|u| matches!(
            u,
            MissionUpdate::AgentAttention { session_id, attention: Some(AgentAttention::Permission), .. }
                if session_id == "agent-1"
        )),
        "expected Permission AgentAttention for agent-1, got {updates:?}"
    );
    assert!(
        updates.iter().any(|u| matches!(
            u,
            MissionUpdate::AgentAttention { session_id, attention: Some(AgentAttention::Question), .. }
                if session_id == "agent-1"
        )),
        "expected Question AgentAttention for agent-1, got {updates:?}"
    );

    // Active subagent was followed, completed subagent was not.
    let loaded = loaded_sessions.lock().unwrap().clone();
    assert!(loaded.iter().any(|s| s == "child-active"), "active subagent should be followed: {loaded:?}");
    assert!(!loaded.iter().any(|s| s == "child-done"), "completed subagent should not be followed: {loaded:?}");
    assert!(runner.marks.contains("perm-child-1"), "child pending permission should be tracked in marks");

    // Mission worker pending ask_user was routed to input dialog (and tracked in asking).
    assert!(runner.asking.contains("ask-worker-1"), "worker pending question should be tracked in asking");
    assert_eq!(asked_worker.lock().unwrap().len(), 1, "worker pending question should prompt Mission Control");
}

/// If a live settlement notification and newer workingState arrive while
/// `Pending::Watched` is in flight, the delayed `load_session` response must
/// not resurrect the settled prompt or overwrite the newer workingState.
#[tokio::test]
async fn watched_load_respects_live_settlement() {
    let port = fake_daemon(move |frame| {
        if frame["method"] == "daemon.load_session" {
            return vec![json!({
                "type": "response",
                "id": frame["id"],
                "result": {
                    "session": {"id": "agent-1", "messages": []},
                    "workingState": "waiting_for_tool_confirmation",
                    "settings": {"modelId": "custom:agent-model"},
                    "pendingPermissions": [
                        {
                            "requestId": "perm-settled",
                            "sessionId": "agent-1",
                            "toolUses": [{"toolUse": {"name": "Execute", "input": {"command": "rm -rf /tmp/x"}}}],
                            "options": ["proceed_once", "cancel"]
                        },
                        {
                            "requestId": "perm-still-open",
                            "sessionId": "agent-1",
                            "toolUses": [{"toolUse": {"name": "Execute", "input": {"command": "cargo check"}}}],
                            "options": ["proceed_once", "cancel"]
                        }
                    ]
                }
            })];
        }
        vec![json!({"type": "response", "id": frame["id"], "result": {}})]
    })
    .await;

    let host = DaemonHost::open(port).await.unwrap();
    let (tx, mut rx) = mpsc::channel(256);
    let mut runner = Runner::new(host, tx, request());
    runner.session = "lead-1".into();

    runner.watch("agent-1", "Builder", true).unwrap();

    // Before the load_session response is processed, live frames arrive:
    // 1. perm-settled is resolved live.
    // 2. workingState moves to "executing_tool".
    runner
        .frame(Inbound::Notification {
            session: Some("agent-1".into()),
            notification: json!({"type": "permission_resolved", "requestId": "perm-settled"}),
        })
        .await
        .unwrap();
    runner
        .frame(Inbound::Notification {
            session: Some("agent-1".into()),
            notification: json!({"type": "droid_working_state_changed", "newState": "executing_tool"}),
        })
        .await
        .unwrap();

    // Now the delayed load_session response arrives.
    let frame = tokio::time::timeout(Duration::from_secs(5), runner.host.next())
        .await
        .expect("load_session response arrives")
        .unwrap();
    runner.frame(frame).await.unwrap();

    let updates = drain_mission_updates(&mut rx, Duration::from_millis(150)).await;

    // Settled permission must NOT be resurrected; still-open permission MUST be tracked.
    assert!(!runner.marks.contains("perm-settled"), "settled permission must not be resurrected");
    assert!(runner.marks.contains("perm-still-open"), "unsettled permission must be restored");

    // Newer live workingState ("executing_tool") must NOT be overwritten by stale "waiting_for_tool_confirmation".
    let activities: Vec<&str> = updates
        .iter()
        .filter_map(|u| match u {
            MissionUpdate::WorkerActivity { worker_session_id, activity } if worker_session_id == "agent-1" => {
                Some(activity.state.as_str())
            }
            _ => None,
        })
        .collect();
    assert_eq!(activities, ["executing_tool"], "stale workingState must not overwrite live state: {updates:?}");
}
