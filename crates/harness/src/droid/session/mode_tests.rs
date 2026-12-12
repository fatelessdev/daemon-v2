use super::*;
use super::super::daemon_client::tests::fake_daemon;
use std::sync::Mutex;
use zeron_proto::droid_session::AUTONOMY_OPTION;

/// A plan chat at Autonomy off.
fn planning() -> RunRequest {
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
        plan: true,
        attachments: Vec::new(),
        worktree: None,
        resume: None,
        env: Default::default(),
        extra_mcp: Vec::new(),
    }
}

/// A run on a fake daemon that records the methods and params it is asked for.
async fn runner() -> (Runner, mpsc::Receiver<Result<AgentEvent, HarnessError>>, Arc<Mutex<Vec<(String, Value)>>>) {
    let asked = Arc::new(Mutex::new(Vec::new()));
    let log = asked.clone();
    let port = fake_daemon(move |frame| {
        log.lock().unwrap().push((
            frame["method"].as_str().unwrap_or_default().to_owned(),
            frame["params"].clone(),
        ));
        vec![json!({"type": "response", "id": frame["id"], "result": {}})]
    })
    .await;
    let host = DaemonHost::open(port).await.unwrap();
    let (tx, rx) = mpsc::channel(256);
    (Runner::new(host, tx, planning()), rx, asked)
}

fn settings(mode: &str, level: &str) -> Value {
    json!({"type": "settings_updated", "settings": {"interactionMode": mode, "autonomyLevel": level}})
}

fn modes(events: &mut mpsc::Receiver<Result<AgentEvent, HarnessError>>) -> Vec<MissionUpdate> {
    let mut found = Vec::new();
    while let Ok(Ok(event)) = events.try_recv() {
        if let AgentEvent::Mission { update: update @ MissionUpdate::SessionMode { .. } } = event {
            found.push(update);
        }
    }
    found
}

/// An approval that keeps the work here takes Droid out of Spec at the
/// level picked (`tool-confirmation.ts:661-685`): the chat leaves plan
/// mode at that level, as the desktop app's composer does. A new-chat
/// approval leaves the planning session in Spec (:651-659): Droid's
/// echo of the chat's own settings moves nothing.
#[tokio::test]
async fn an_approval_out_of_spec_moves_the_chat_out_of_plan_mode_at_its_level() {
    let (mut runner, mut events, _) = runner().await;
    runner.notification(&settings("spec", "off")).await.unwrap();
    assert!(modes(&mut events).is_empty());
    assert!(runner.request.plan);
    runner.notification(&settings("auto", "high")).await.unwrap();
    assert_eq!(
        modes(&mut events),
        [MissionUpdate::SessionMode { plan: Some(false), autonomy: Some("high".into()) }]
    );
    assert!(!runner.request.plan);
    assert_eq!(runner.request.model_options.get(AUTONOMY_OPTION), Some(&json!("high")));
    assert_eq!(runner.request.access, zeron_proto::AccessMode::FullAccess);
    // Said once: the same settings again move nothing.
    runner.notification(&settings("auto", "high")).await.unwrap();
    assert!(modes(&mut events).is_empty());
}

/// The next message, sent with the chat's settings as they now are,
/// asks Droid for nothing: no return to Spec, no settings resent.
#[tokio::test]
async fn the_next_message_after_an_approval_does_not_plan_again() {
    let (mut runner, _events, asked) = runner().await;
    // The session open, as a load leaves it.
    runner.session = "s1".into();
    runner.client.request("daemon.load_session", json!({"sessionId": "s1"})).unwrap();
    runner.notification(&settings("auto", "low")).await.unwrap();
    let mut next = planning();
    next.plan = false;
    next.access = zeron_proto::AccessMode::AutoAcceptEdits;
    next.model_options.insert(AUTONOMY_OPTION.into(), json!("low"));
    let mut steer = SteerMessage::text("now build it");
    steer.config = Some(Box::new(next));
    runner.steer(steer).await.unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !asked.lock().unwrap().iter().any(|(m, _)| m == "daemon.add_user_message") {
        assert!(tokio::time::Instant::now() < deadline, "the message reached Droid");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let asked = asked.lock().unwrap().clone();
    assert!(!asked.iter().any(|(m, _)| m == "daemon.update_session_settings"), "{asked:?}");
}

/// Resuming a session with no Script pick leaves its own toolExecutionMode
/// alone, while a later live clear still sends null.
#[tokio::test]
async fn resuming_without_a_script_pick_keeps_the_sessions_own_mode() {
    let (mut runner, _events, asked) = runner().await;
    runner.request.resume = Some("s-child".into());
    let mut backlog = Vec::new();
    runner.open(&mut backlog).await.unwrap();
    {
        let asked = asked.lock().unwrap();
        let opened = asked
            .iter()
            .find(|(m, _)| m == "daemon.update_session_settings")
            .expect("open updates session settings");
        assert!(
            opened.1.get("toolExecutionMode").is_none(),
            "open should omit toolExecutionMode when unset: {}",
            opened.1
        );
    }
    runner.update_settings().unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while asked
        .lock()
        .unwrap()
        .iter()
        .filter(|(m, _)| m == "daemon.update_session_settings")
        .count()
        < 2
    {
        assert!(tokio::time::Instant::now() < deadline, "live update reached Droid");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let asked = asked.lock().unwrap();
    let cleared = asked
        .iter()
        .filter(|(m, _)| m == "daemon.update_session_settings")
        .nth(1)
        .expect("live clear updates session settings");
    assert_eq!(cleared.1.get("toolExecutionMode"), Some(&Value::Null));
}
