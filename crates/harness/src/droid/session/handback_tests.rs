use super::*;
use super::super::daemon_client::tests::fake_daemon;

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

/// Completed turn with two pending steers followed by `queued_messages_discarded`
/// carrying `drainedRequestIds` only (no `requestId`) clears both deliveries and
/// finishes the turn with `DoneStatus::Completed`.
#[tokio::test]
async fn multi_steer_drain_settles_runner() {
    let port = fake_daemon(|frame| {
        vec![json!({"type": "response", "id": frame["id"], "result": {}})]
    })
    .await;
    let host = DaemonHost::open(port).await.unwrap();
    let (tx, mut events) = mpsc::channel(256);
    let mut runner = Runner::new(host, tx, request());
    runner.session = "s1".into();
    runner.active = true;
    runner.deliveries.insert("steer-1".into());
    runner.deliveries.insert("steer-2".into());

    runner
        .notification(&json!({"type": "agent_turn_completed", "reason": "completed"}))
        .await
        .unwrap();
    assert!(runner.active);

    runner
        .notification(&json!({
            "type": "queued_messages_discarded",
            "drainedRequestIds": ["steer-1", "steer-2"],
            "text": "first\nsecond",
        }))
        .await
        .unwrap();

    assert!(runner.deliveries.is_empty());
    assert!(!runner.active);
    let mut done = Vec::new();
    while let Ok(Ok(event)) = events.try_recv() {
        if let AgentEvent::Done { status, .. } = event {
            done.push(status);
        }
    }
    assert_eq!(done, [DoneStatus::Completed]);
}
