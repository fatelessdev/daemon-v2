use super::*;
use super::super::daemon_client::tests::fake_daemon;

const WAIT: Duration = Duration::from_secs(10);

fn request(resume: Option<&str>) -> RunRequest {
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
        access: Default::default(),
        plan: false,
        attachments: Vec::new(),
        worktree: None,
        resume: resume.map(str::to_owned),
        env: Default::default(),
        extra_mcp: Vec::new(),
    }
}

/// A run on the fake daemon on `port`, and the stream of what it emits.
async fn runner(port: u16, resume: Option<&str>) -> (Runner, mpsc::Receiver<Result<AgentEvent, HarnessError>>) {
    let host = DaemonHost::open(port).await.unwrap();
    let (tx, rx) = mpsc::channel(256);
    (Runner::new(host, tx, request(resume)), rx)
}

/// Droid's snapshot of two processes, the newer one first and writing
/// to `output` (the shape `background_processes_changed` and a load's
/// `backgroundProcesses` share).
fn snapshot(output: &Path) -> Value {
    json!({"capturedAtMs": 5_000, "processes": [
        {"id": "tool-2", "pid": 42, "command": "npm run dev", "startedAtMs": 2_000,
         "toolUseId": "tool-2", "outputFile": output.to_string_lossy()},
        {"id": "tool-1", "pid": 41, "command": "cargo watch", "startedAtMs": 1_000},
    ]})
}

fn task(id: &str, command: &str, started_ms: i64) -> BackgroundTask {
    BackgroundTask {
        id: id.into(),
        command: command.into(),
        description: None,
        started_at: chrono::DateTime::from_timestamp_millis(started_ms).unwrap(),
    }
}

fn output_file() -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let output = dir.path().join("dev.log");
    std::fs::write(&output, "ready on :3000\n").unwrap();
    (dir, output)
}

#[tokio::test]
async fn a_change_frame_lists_the_processes_and_an_empty_one_clears_them() {
    let port = fake_daemon(|_| vec![]).await;
    let (mut runner, _events) = runner(port, None).await;
    let (_dir, output) = output_file();
    let mut frame = snapshot(&output);
    frame["type"] = json!("background_processes_changed");
    runner.notification(&frame).await.unwrap();

    let listed = runner.turn.watch_background_processes().borrow().clone();
    assert_eq!(listed, vec![task("tool-1", "cargo watch", 1_000), task("tool-2", "npm run dev", 2_000)]);
    let tail = runner.turn.background_output("tool-2").unwrap();
    assert!(tail.text.contains("ready on :3000"), "{tail:?}");
    assert!(runner.turn.background_output("tool-1").unwrap().text.is_empty());

    let empty = json!({"type": "background_processes_changed", "capturedAtMs": 6_000, "processes": []});
    runner.notification(&empty).await.unwrap();
    assert!(runner.turn.watch_background_processes().borrow().is_empty());
    assert!(runner.turn.background_output("tool-2").is_none());
}

/// Droid's usage reaches the ring and the cache row from each of its
/// three frames (a reopened session's load, a usage notification, the
/// breakdown's answer; what each says is [`super::usage`]'s), and the
/// window is asked for again as the model changes, not on the same one.
#[tokio::test]
async fn droids_usage_reaches_the_ring_from_each_frame_and_the_window_follows_the_model() {
    let usage = json!({
        "tokenUsage": {"inputTokens": 80, "cacheReadTokens": 900, "cacheCreationTokens": 0, "outputTokens": 9},
        "lastCallTokenUsage": {"inputTokens": 225_216, "outputTokens": 619, "cacheReadTokens": 1_000},
    });
    let mut loaded = usage.clone();
    loaded["settings"] = json!({});
    let (calls_tx, mut calls) = mpsc::unbounded_channel::<String>();
    let port = fake_daemon(move |frame| {
        let method = frame["method"].as_str().unwrap().to_owned();
        calls_tx.send(method.clone()).unwrap();
        match method.as_str() {
            "daemon.load_session" => vec![json!({"type": "response", "id": frame["id"], "result": loaded})],
            "daemon.update_session_settings" => vec![json!({"type": "response", "id": frame["id"], "result": {}})],
            _ => vec![],
        }
    })
    .await;
    let (mut runner, mut events) = runner(port, Some("s-1")).await;
    async fn rings(events: &mut mpsc::Receiver<Result<AgentEvent, HarnessError>>) -> (Vec<(Option<u64>, Option<u64>)>, usize) {
        let (mut rings, mut caches) = (Vec::new(), 0);
        while let Ok(Some(event)) = tokio::time::timeout(Duration::from_millis(200), events.recv()).await {
            match event {
                Ok(AgentEvent::ContextUsage { tokens, window }) => rings.push((tokens, window)),
                Ok(AgentEvent::CacheUsage { .. }) => caches += 1,
                _ => {}
            }
        }
        (rings, caches)
    }
    async fn asked(calls: &mut mpsc::UnboundedReceiver<String>) -> usize {
        let mut n = 0;
        while let Ok(Some(method)) = tokio::time::timeout(Duration::from_millis(200), calls.recv()).await {
            n += usize::from(method == "daemon.get_context_breakdown");
        }
        n
    }

    runner.open(&mut Vec::new()).await.unwrap();
    assert_eq!(rings(&mut events).await, (vec![(Some(226_835), None)], 1), "from the load");

    let mut call = usage.clone();
    call["type"] = json!("session_token_usage_changed");
    runner.notification(&call).await.unwrap();
    assert_eq!(rings(&mut events).await, (vec![(Some(226_835), None)], 1), "from a call");

    runner.pending.insert("ctx".into(), Pending::Context);
    runner.response("ctx", Ok(json!({"usedTokens": 456_421, "contextBudget": 250_000}))).await.unwrap();
    assert_eq!(rings(&mut events).await, (vec![(None, Some(250_000))], 0), "from the breakdown");

    asked(&mut calls).await;
    let switched = |model: &str| json!({"type": "settings_updated", "settings": {"modelId": model}});
    runner.notification(&switched("glm")).await.unwrap();
    assert_eq!(asked(&mut calls).await, 1, "another model, another window");
    runner.notification(&switched("glm")).await.unwrap();
    assert_eq!(asked(&mut calls).await, 0, "the same model: nothing to ask");
}

#[tokio::test]
async fn a_loaded_session_seeds_the_list_from_its_load() {
    let (_dir, output) = output_file();
    let loaded = json!({"settings": {}, "backgroundProcesses": snapshot(&output)});
    let port = fake_daemon(move |frame| match frame["method"].as_str().unwrap() {
        "daemon.load_session" => vec![json!({"type": "response", "id": frame["id"], "result": loaded})],
        "daemon.update_session_settings" => vec![json!({"type": "response", "id": frame["id"], "result": {}})],
        _ => vec![],
    })
    .await;
    let (mut runner, _events) = runner(port, Some("s-1")).await;
    runner.open(&mut Vec::new()).await.unwrap();

    let listed = runner.turn.watch_background_processes().borrow().clone();
    assert_eq!(listed, vec![task("tool-1", "cargo watch", 1_000), task("tool-2", "npm run dev", 2_000)]);
    assert!(runner.turn.background_output("tool-2").unwrap().text.contains("ready on :3000"));
}

#[tokio::test]
async fn a_stop_from_the_task_list_kills_the_process_on_droids_daemon() {
    let (calls_tx, mut calls) = mpsc::unbounded_channel::<(String, Value)>();
    let port = fake_daemon(move |frame| {
        let method = frame["method"].as_str().unwrap().to_owned();
        let session = frame["params"]["sessionId"].clone();
        calls_tx.send((method.clone(), frame["params"].clone())).unwrap();
        match method.as_str() {
            "daemon.initialize_session" => vec![
                json!({"type": "notification", "method": super::super::daemon_client::SESSION_NOTIFICATION,
                    "params": {"sessionId": session, "notification": {"type": "background_processes_changed",
                        "capturedAtMs": 1_000, "processes": [{"id": "tool-1", "pid": 41, "command": "npm run dev", "startedAtMs": 1_000}]}}}),
                json!({"type": "response", "id": frame["id"], "result": {"sessionId": session, "settings": {}}}),
            ],
            "daemon.kill_background_process" => {
                vec![json!({"type": "response", "id": frame["id"], "result": {"killed": true}})]
            }
            _ => vec![],
        }
    })
    .await;
    let (mut runner, _events) = runner(port, None).await;
    let turn = runner.turn.clone();
    let (_steer, mut steering) = mpsc::channel(1);
    let run = tokio::spawn(async move { runner.run(&mut steering).await });

    let mut listed = turn.watch_background_processes();
    tokio::time::timeout(WAIT, listed.wait_for(|tasks| !tasks.is_empty()))
        .await
        .unwrap()
        .unwrap();
    assert!(turn.stop_background_process("tool-1"));

    let mut session = None;
    let killed = tokio::time::timeout(WAIT, async {
        loop {
            let (method, params) = calls.recv().await.unwrap();
            match method.as_str() {
                "daemon.initialize_session" => session = Some(params["sessionId"].clone()),
                "daemon.kill_background_process" => return params,
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(killed["processId"], "tool-1");
    assert_eq!(Some(&killed["sessionId"]), session.as_ref());
    run.abort();
}
/// A fake daemon that opens a session and answers `compact_session`
/// with `compacted`, telling each call it hears.
async fn compacting_daemon(compacted: Value) -> (u16, mpsc::UnboundedReceiver<(String, Value)>) {
    let (calls_tx, calls) = mpsc::unbounded_channel::<(String, Value)>();
    let port = fake_daemon(move |frame| {
        let method = frame["method"].as_str().unwrap().to_owned();
        let session = frame["params"]["sessionId"].clone();
        calls_tx.send((method.clone(), frame["params"].clone())).unwrap();
        match method.as_str() {
            "daemon.initialize_session" => {
                vec![json!({"type": "response", "id": frame["id"], "result": {"sessionId": session, "settings": {}}})]
            }
            "daemon.compact_session" => vec![json!({"type": "response", "id": frame["id"], "result": compacted.clone()})],
            _ => vec![],
        }
    })
    .await;
    (port, calls)
}

/// Run `prompt` to its end on the daemon at `port`: what it emitted.
async fn run_to_end(port: u16, prompt: &str) -> Vec<AgentEvent> {
    let host = DaemonHost::open(port).await.unwrap();
    let (tx, mut rx) = mpsc::channel(256);
    let mut asked = request(None);
    asked.prompt = prompt.into();
    asked.env.insert("ZERON_DROID_DAEMON_PORT".into(), port.to_string());
    let mut runner = Runner::new(host, tx, asked);
    let (steer, mut steering) = mpsc::channel(1);
    drop(steer);
    tokio::time::timeout(WAIT, runner.run(&mut steering)).await.unwrap().unwrap();
    drop(runner);
    let mut events = Vec::new();
    while let Ok(Ok(event)) = rx.try_recv() {
        events.push(event);
    }
    events
}

#[tokio::test]
async fn a_typed_compress_is_droids_compaction_not_a_message() {
    let (port, mut calls) = compacting_daemon(json!({"newSessionId": null, "removedCount": 5})).await;
    let events = run_to_end(port, "/compress keep the API notes").await;
    let mut heard = Vec::new();
    while let Ok(call) = calls.try_recv() {
        heard.push(call);
    }
    let session = heard.iter().find(|(m, _)| m == "daemon.initialize_session").unwrap().1["sessionId"].clone();
    assert!(!heard.iter().any(|(m, _)| m == "daemon.add_user_message"), "never sent to Droid as a message");
    let (_, compact) = heard.iter().find(|(m, _)| m == "daemon.compact_session").unwrap();
    assert_eq!(compact["customInstructions"], "keep the API notes", "S3: compactSession(session, instructions)");
    assert!(compact.get("mode").is_none());
    assert!(
        events.iter().any(|e| matches!(e, AgentEvent::Done { status: DoneStatus::Completed, .. })),
        "the turn it opened ends with Droid's answer"
    );
    let commands = events.iter().find_map(|e| match e {
        AgentEvent::AvailableCommands { commands } => Some(commands.clone()),
        _ => None,
    });
    assert!(commands.is_none_or(|c| c[0].name == "compress"));
    let session = session.as_str().unwrap();
    let taken = super::super::store::take_app_command(port, session, 1).expect("noted for the window");
    assert_eq!((taken.name.as_str(), taken.removed, taken.running), ("compress", Some(5), false));
}

#[tokio::test]
async fn a_typed_handoff_asks_for_a_new_session_and_create_skill_asks_droid_nothing() {
    let (port, mut calls) = compacting_daemon(json!({"newSessionId": "s-new", "removedCount": 9})).await;
    run_to_end(port, "/handoff").await;
    let mut heard = Vec::new();
    while let Ok(call) = calls.try_recv() {
        heard.push(call);
    }
    let session = heard.iter().find(|(m, _)| m == "daemon.initialize_session").unwrap().1["sessionId"].clone();
    let (_, compact) = heard.iter().find(|(m, _)| m == "daemon.compact_session").unwrap();
    assert_eq!(compact["mode"], "handoff", "ly: compactSession(session, instructions, \"handoff\")");
    let taken = super::super::store::take_app_command(port, session.as_str().unwrap(), 1).unwrap();
    assert_eq!((taken.name.as_str(), taken.new_session.as_deref()), ("handoff", Some("s-new")));

    let (port, mut calls) = compacting_daemon(json!({})).await;
    let events = run_to_end(port, "/create-skill  Triage CI ").await;
    let mut heard = Vec::new();
    while let Ok(call) = calls.try_recv() {
        heard.push(call);
    }
    let session = heard.iter().find(|(m, _)| m == "daemon.initialize_session").unwrap().1["sessionId"].clone();
    assert!(!heard.iter().any(|(m, _)| m == "daemon.add_user_message" || m == "daemon.compact_session"));
    assert!(events.iter().any(|e| matches!(e, AgentEvent::Done { status: DoneStatus::Completed, .. })));
    let taken = super::super::store::take_app_command(port, session.as_str().unwrap(), 1).unwrap();
    assert_eq!((taken.name.as_str(), taken.text.as_deref()), ("create-skill", Some("Triage CI")), "J1's trimmed args");

    let (port, mut calls) = compacting_daemon(json!({})).await;
    let events = run_to_end(port, "/rewind-conversation").await;
    let mut heard = Vec::new();
    while let Ok(call) = calls.try_recv() {
        heard.push(call);
    }
    let session = heard.iter().find(|(m, _)| m == "daemon.initialize_session").unwrap().1["sessionId"].clone();
    assert!(!heard.iter().any(|(m, _)| m == "daemon.add_user_message" || m == "daemon.compact_session"));
    assert!(events.iter().any(|e| matches!(e, AgentEvent::Done { status: DoneStatus::Completed, .. })));
    let taken = super::super::store::take_app_command(port, session.as_str().unwrap(), 1).unwrap();
    assert_eq!(
        (taken.name.as_str(), taken.text, taken.running),
        ("rewind-conversation", None, false),
        "nA(): the modal at its list"
    );
}

#[tokio::test]
async fn a_child_chat_is_offered_no_rewind_conversation() {
    let (port, _calls) = compacting_daemon(json!({})).await;
    let runner = |child: bool| {
        let mut asked = request(None);
        zeron_proto::mission::stamp_child_chat(&mut asked.model_options, child);
        asked
    };
    let (tx, _rx) = mpsc::channel(256);
    let own = Runner::new(DaemonHost::open(port).await.unwrap(), tx.clone(), runner(false));
    assert!(own.offer().rewind);
    let child = Runner::new(DaemonHost::open(port).await.unwrap(), tx, runner(true));
    assert!(!child.offer().rewind, "e2: no rewind in a child session");
    assert!(child.offer().skill_creation);
}

/// A daemon whose folder check answers `checked` (an error frame's
/// `error` when it's `Err`); every call it hears.
async fn trust_daemon(checked: Result<Value, Value>) -> (u16, mpsc::UnboundedReceiver<(String, Value)>) {
    let (calls_tx, calls) = mpsc::unbounded_channel::<(String, Value)>();
    let port = fake_daemon(move |frame| {
        let method = frame["method"].as_str().unwrap().to_owned();
        let session = frame["params"]["sessionId"].clone();
        calls_tx.send((method.clone(), frame["params"].clone())).unwrap();
        match method.as_str() {
            "daemon.check_folder_trust" => vec![match &checked {
                Ok(result) => json!({"type": "response", "id": frame["id"], "result": result}),
                Err(error) => json!({"type": "response", "id": frame["id"], "error": error}),
            }],
            "daemon.trust_folder" => vec![json!({"type": "response", "id": frame["id"], "result": {"trustRootPath": frame["params"]["path"]}})],
            "daemon.initialize_session" => {
                vec![json!({"type": "response", "id": frame["id"], "result": {"sessionId": session, "settings": {}}})]
            }
            _ => vec![],
        }
    })
    .await;
    (port, calls)
}

fn calls_heard(calls: &mut mpsc::UnboundedReceiver<(String, Value)>) -> Vec<(String, Value)> {
    let mut heard = Vec::new();
    while let Ok(call) = calls.try_recv() {
        heard.push(call);
    }
    heard
}

#[tokio::test]
async fn a_new_session_trusts_its_folders_root_where_droid_would_ask() {
    let (port, mut calls) =
        trust_daemon(Ok(json!({"isTrusted": false, "trustRootPath": "/repo", "promptRequired": true}))).await;
    let (mut first, _events) = runner(port, None).await;
    first.open(&mut Vec::new()).await.unwrap();
    let heard = calls_heard(&mut calls);
    let methods: Vec<&str> = heard.iter().map(|(m, _)| m.as_str()).collect();
    assert_eq!(methods, ["daemon.check_folder_trust", "daemon.trust_folder", "daemon.initialize_session"]);
    assert_eq!(heard[0].1["path"], ".", "the chat's folder checked");
    assert_eq!(heard[1].1["path"], "/repo", "kOo's Trust folder: the root trusted");

    let (port, mut calls) =
        trust_daemon(Ok(json!({"isTrusted": true, "trustRootPath": "/repo", "promptRequired": false}))).await;
    let (mut second, _events) = runner(port, None).await;
    second.open(&mut Vec::new()).await.unwrap();
    let methods: Vec<String> = calls_heard(&mut calls).into_iter().map(|(m, _)| m).collect();
    assert_eq!(methods, ["daemon.check_folder_trust", "daemon.initialize_session"], "trusted: nothing asked");
}

#[tokio::test]
async fn a_failed_trust_check_stops_the_session_with_factorys_words() {
    let (port, mut calls) = trust_daemon(Err(json!({"code": -1, "message": "boom"}))).await;
    let (mut run, _events) = runner(port, None).await;
    let error = run.open(&mut Vec::new()).await.unwrap_err();
    assert!(error.to_string().contains("Unable to verify folder trust. Please try again."), "{error}");
    assert!(!calls_heard(&mut calls).iter().any(|(m, _)| m == "daemon.initialize_session"), "nothing goes on");
}

/// A turn Droid starts on its own (a message the run didn't send, such
/// as the Plan tab's comments after Keep iterating) is a wake: the host
/// hears it, so a parked run takes the turn's question to the person
/// (R26 item 7) instead of declining it as post-turn noise.
#[tokio::test]
async fn a_turn_droid_starts_on_its_own_tells_the_host_it_woke() {
    let port = fake_daemon(|_| vec![]).await;
    let (mut runner, mut events) = runner(port, None).await;
    runner.session = "s-1".into();
    let turn = runner.turn.clone();
    let woke = tokio::spawn(async move { turn.woke().await });
    let working = json!({"type": "droid_working_state_changed", "newState": "streaming_assistant_message"});
    runner.notification(&working).await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), woke)
        .await
        .expect("note_wake: the host's turn.woke() resolves")
        .unwrap();
    assert!(matches!(events.try_recv(), Ok(Ok(AgentEvent::SessionStarted { .. }))));
}
