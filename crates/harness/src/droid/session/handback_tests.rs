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

async fn active_runner(deliveries: &[&str]) -> (Runner, mpsc::Receiver<Result<AgentEvent, HarnessError>>) {
    let port = fake_daemon(|frame| {
        vec![json!({"type": "response", "id": frame["id"], "result": {}})]
    })
    .await;
    let host = DaemonHost::open(port).await.unwrap();
    let (tx, rx) = mpsc::channel(256);
    let mut runner = Runner::new(host, tx, request());
    runner.session = "s1".into();
    runner.active = true;
    for id in deliveries {
        runner.deliveries.insert((*id).to_owned());
    }
    (runner, rx)
}

fn done_statuses(events: &mut mpsc::Receiver<Result<AgentEvent, HarnessError>>) -> Vec<DoneStatus> {
    let mut found = Vec::new();
    while let Ok(Ok(event)) = events.try_recv() {
        if let AgentEvent::Done { status, .. } = event {
            found.push(status);
        }
    }
    found
}

/// Replaying `agent_turn_completed` with 2+ pending steers followed by
/// `queued_messages_discarded` carrying `drainedRequestIds` and no `requestId`
/// must clear all drained deliveries, emit `AgentEvent::Done`, and set `active = false`.
#[tokio::test]
async fn multi_steer_drain_settles_runner() {
    let (mut runner, mut events) = active_runner(&["steer-1", "steer-2", "loop-1"]).await;
    runner
        .notification(&json!({"type": "agent_turn_completed", "reason": "completed"}))
        .await
        .unwrap();
    assert!(runner.active, "turn waits while deliveries are pending");
    assert!(done_statuses(&mut events).is_empty());

    // Droid 1.28.0 omits `requestId` when draining 2+ steers or end_of_loop prompts.
    runner
        .notification(&json!({
            "type": "queued_messages_discarded",
            "drainedRequestIds": ["steer-1", "steer-2", "loop-1"],
            "messages": [
                {"requestId": "steer-1", "text": "first"},
                {"requestId": "steer-2", "text": "second"},
            ],
            "text": "first\nsecond",
        }))
        .await
        .unwrap();

    assert!(runner.deliveries.is_empty());
    assert!(!runner.active);
    assert_eq!(done_statuses(&mut events), [DoneStatus::Completed]);
}

#[tokio::test]
async fn single_handback_and_edge_drains_settle_runner() {
    // 1. Single hand-back + legacy copy leaves unrelated deliveries intact,
    //    and unknown requestIds leave all deliveries intact.
    let (mut runner, mut events) = active_runner(&["steer-1", "steer-2"]).await;
    runner
        .notification(&json!({"type": "agent_turn_completed", "reason": "completed"}))
        .await
        .unwrap();

    runner
        .notification(&json!({
            "type": "queued_message_handed_back",
            "requestId": "unknown",
            "text": "replay",
        }))
        .await
        .unwrap();
    assert_eq!(runner.deliveries.len(), 2);
    assert!(runner.active);

    runner
        .notification(&json!({
            "type": "queued_message_handed_back",
            "requestId": "steer-1",
            "text": "first",
        }))
        .await
        .unwrap();
    runner
        .notification(&json!({
            "type": "queued_messages_discarded",
            "requestId": "steer-1",
            "text": "first",
            "drainedRequestIds": [],
            "messages": [],
        }))
        .await
        .unwrap();
    assert_eq!(runner.deliveries.len(), 1);
    assert!(runner.deliveries.contains("steer-2"));
    assert!(runner.active);
    assert!(done_statuses(&mut events).is_empty());

    // 2. End-of-loop-only drain (`messages: []`, no `requestId`) clears the remaining delivery.
    runner
        .notification(&json!({
            "type": "queued_messages_discarded",
            "drainedRequestIds": ["steer-2"],
            "messages": [],
            "text": "",
        }))
        .await
        .unwrap();
    assert!(runner.deliveries.is_empty());
    assert!(!runner.active);
    assert_eq!(done_statuses(&mut events), [DoneStatus::Completed]);

    // 3. Malformed `drainedRequestIds` falls back to `messages` and `requestId`.
    let (mut runner, mut events) = active_runner(&["m1", "m2"]).await;
    runner
        .notification(&json!({"type": "agent_turn_completed", "reason": "completed"}))
        .await
        .unwrap();
    runner
        .notification(&json!({
            "type": "queued_messages_discarded",
            "drainedRequestIds": [42],
            "messages": [{"requestId": "m1", "text": "one"}],
            "requestId": "m2",
            "text": "one\ntwo",
        }))
        .await
        .unwrap();
    assert!(runner.deliveries.is_empty());
    assert!(!runner.active);
    assert_eq!(done_statuses(&mut events), [DoneStatus::Completed]);
}
