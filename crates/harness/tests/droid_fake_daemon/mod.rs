//! A stand-in `droid daemon` for the replay tests: the daemon's wire on a
//! WebSocket, with each session served by `fake-droid.py` replaying a scenario
//! recorded from a real Droid.
//!
//! The recordings hold one Droid's own stream (`droid.*`, one session to a
//! process), so this does what the real daemon does around one: it hosts
//! sessions by id, tags every frame with its session, and answers for the
//! sessions a run only listens to (a subagent's, read from the transcript the
//! scenario writes; a worker's, whose traffic the recording relays).
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    process::Stdio,
};

use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::mpsc,
};
use tokio_tungstenite::tungstenite::Message;

/// What serves the sessions: the launcher, and what each process gets.
#[derive(Clone)]
pub struct Replay {
    pub launcher: PathBuf,
    pub work: PathBuf,
    pub home: PathBuf,
    pub env: Vec<(String, String)>,
}

/// Start a fake daemon on a free port; it serves until the test ends.
pub fn start(replay: Replay) -> u16 {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let listener = tokio::net::TcpListener::from_std(listener).unwrap();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let replay = replay.clone();
            tokio::spawn(async move {
                if let Ok(socket) = tokio_tungstenite::accept_async(stream).await {
                    serve(socket, replay).await;
                }
            });
        }
    });
    port
}

/// One process replaying one session.
struct Process {
    child: Child,
    stdin: ChildStdin,
    /// The session its frames belong to.
    session: String,
    /// A session opened on it: a load that failed leaves it for the fresh
    /// session the run starts instead, as the recording goes on.
    opened: bool,
    /// The id of the request that would open it, while that's unanswered.
    opening: Option<String>,
    /// Sessions its frames named, which a run listens to beside it.
    others: HashSet<String>,
    /// Loads its recording takes after the first: the real daemon gives a
    /// session it still has open to the process already serving it.
    reloads: usize,
}

impl Process {
    async fn send(&mut self, frame: &Value) {
        let mut line = frame.to_string();
        line.push('\n');
        let _ = self.stdin.write_all(line.as_bytes()).await;
        let _ = self.stdin.flush().await;
    }
}

fn spawn(replay: &Replay, session: &str, frames: mpsc::UnboundedSender<Value>) -> Process {
    let mut command = if cfg!(windows) {
        let mut command = Command::new("cmd");
        command.arg("/c").arg(&replay.launcher);
        command
    } else {
        Command::new(&replay.launcher)
    };
    command
        .args(["exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc"])
        .current_dir(&replay.work)
        .envs(replay.env.iter().cloned())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = command.spawn().expect("the fake Droid starts");
    let stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(frame) = serde_json::from_str::<Value>(&line)
                && frames.send(frame).is_err()
            {
                break;
            }
        }
    });
    Process {
        child,
        stdin,
        session: session.to_owned(),
        opened: false,
        opening: None,
        others: HashSet::new(),
        reloads: 0,
    }
}

/// For each process of the scenario (`DROID_FAKE_SCENARIO`), in launch
/// order, how many `load_session`s it takes after its first request.
fn reload_plan(replay: &Replay) -> Vec<usize> {
    let Some((_, scenario)) = replay.env.iter().find(|(k, _)| k == "DROID_FAKE_SCENARIO") else {
        return Vec::new();
    };
    let mut plan: Vec<usize> = Vec::new();
    let mut first = true;
    for step in std::fs::read_to_string(scenario).unwrap_or_default().lines() {
        let Ok(step) = serde_json::from_str::<Value>(step) else {
            continue;
        };
        if step.get("process").is_some() {
            plan.push(0);
            first = true;
        } else if let Some(expected) = step["expect"].as_str() {
            if expected == "droid.load_session" && !first {
                *plan.last_mut().unwrap() += 1;
            }
            first = false;
        }
    }
    plan
}

/// The scenario's next process, for `session`.
fn launch(
    replay: &Replay,
    session: &str,
    frames: mpsc::UnboundedSender<Value>,
    plan: &[usize],
    launched: &mut usize,
) -> Process {
    let mut process = spawn(replay, session, frames);
    process.reloads = plan.get(*launched).copied().unwrap_or(0);
    *launched += 1;
    process
}

/// The envelope a real daemon answers in.
fn response(id: &Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "factoryApiVersion": "1.0.0",
        "factoryProtocolVersion": "1.286.0",
        "type": "response",
        "id": id,
        "result": result,
    })
}

/// A listened-to session's state: a subagent's history comes from the
/// transcript its scenario wrote.
fn listened_session(home: &Path, session: &str) -> (Value, bool) {
    let path = home.join(".factory").join("sessions").join("replay").join(format!("{session}.jsonl"));
    let Ok(text) = std::fs::read_to_string(path) else {
        return (json!({"session": {"messages": []}, "settings": {}}), false);
    };
    let messages: Vec<Value> = text
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|record| record["type"] == "message")
        .map(|record| {
            let mut message = record["message"].clone();
            message["id"] = record["id"].clone();
            // The file's form of a tool's result, as the daemon gives it.
            if let Some(blocks) = message["content"].as_array_mut() {
                for block in blocks.iter_mut().filter(|b| b["type"] == "tool_result") {
                    block["toolUseId"] = block["tool_use_id"].clone();
                    block["isError"] = block["is_error"].clone();
                }
            }
            message
        })
        .collect();
    (json!({"session": {"messages": messages}, "settings": {}}), true)
}

/// The records of `session`'s replayed transcript (`sessions/replay`, as the
/// scenario writes it).
fn transcript(home: &Path, session: &str) -> Vec<Value> {
    let path = home.join(".factory").join("sessions").join("replay").join(format!("{session}.jsonl"));
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

/// `daemon.get_session_messages` as the daemon pages a session's file
/// (`readSessionMessagesPage`): its messages in file order, a later record of
/// an id replacing the earlier one in its place; by `role`; newest first;
/// `limit` of them after the `cursor` message.
fn session_messages(home: &Path, params: &Value) -> Value {
    let mut messages: Vec<Value> = Vec::new();
    for record in transcript(home, params["sessionId"].as_str().unwrap_or_default()) {
        if record["type"] != "message" {
            continue;
        }
        let mut message = record["message"].clone();
        for key in ["id", "parentId", "seq", "timestamp"] {
            message[key] = record[key].clone();
        }
        match messages.iter_mut().find(|m| m["id"] == message["id"]) {
            Some(earlier) => *earlier = message,
            None => messages.push(message),
        }
    }
    if let Some(role) = params["role"].as_str() {
        messages.retain(|m| m["role"] == role);
    }
    messages.reverse();
    let start = match params["cursor"].as_str() {
        Some(cursor) => match messages.iter().position(|m| m["id"] == cursor) {
            Some(at) => at + 1,
            None => return json!({"messages": [], "hasMore": false}),
        },
        None => 0,
    };
    let limit = params["limit"].as_u64().unwrap_or(100) as usize;
    let page: Vec<Value> = messages.iter().skip(start).take(limit).cloned().collect();
    let has_more = start + limit < messages.len();
    let next = page.last().filter(|_| has_more).map(|m| m["id"].clone());
    json!({"messages": page, "hasMore": has_more, "nextCursor": next})
}

/// The replayed sessions, as `daemon.list_available_sessions` lists them:
/// id and title from each file's `session_start`.
fn replayed_sessions(home: &Path) -> Vec<Value> {
    let dir = home.join(".factory").join("sessions").join("replay");
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().strip_suffix(".jsonl")?.to_owned();
            let start = transcript(home, &name).into_iter().find(|r| r["type"] == "session_start")?;
            Some(json!({"sessionId": name, "title": start["title"]}))
        })
        .collect()
}

/// Note the sessions a frame of the recording names.
fn note_sessions(process: &mut Process, frame: &Value) {
    let notification = &frame["params"]["notification"];
    for key in ["childSessionId", "workerSessionId"] {
        if let Some(session) = notification[key].as_str() {
            process.others.insert(session.to_owned());
        }
    }
    if notification["type"] == "tool_result"
        && let Some(text) = notification["content"].as_str().or(notification["content"][0]["text"].as_str())
        && let Ok(result) = serde_json::from_str::<Value>(text.trim())
        && let Some(session) = result["sessionId"].as_str()
    {
        process.others.insert(session.to_owned());
    }
}

/// A frame of the recording as the daemon sends it.
fn from_recording(process: &mut Process, mut frame: Value) -> Value {
    match frame["type"].as_str() {
        Some("response") => {
            if process.opening.as_ref().is_some_and(|id| frame["id"] == id.as_str()) {
                process.opening = None;
                process.opened = frame.get("error").is_none_or(Value::is_null);
                if process.opened && frame["result"]["sessionId"].is_string() {
                    frame["result"]["sessionId"] = json!(process.session);
                }
            }
        }
        Some("request") | Some("notification") => {
            note_sessions(process, &frame);
            if let Some(method) = frame["method"].as_str() {
                frame["method"] = json!(method.replacen("droid.", "daemon.", 1));
            }
            if !frame["params"].is_object() {
                frame["params"] = json!({});
            }
            frame["params"]["sessionId"] = json!(process.session);
        }
        _ => {}
    }
    frame
}

/// A worker's or agent's call, as the recording's Droid took it.
fn to_recording(process: Option<&Process>, mut frame: Value) -> Value {
    let Some(method) = frame["method"].as_str().map(str::to_owned) else {
        return frame;
    };
    let target = frame["params"]["sessionId"].as_str().map(str::to_owned);
    let elsewhere = process.is_some_and(|p| target.as_deref().is_some_and(|t| t != p.session));
    let name = match method.as_str() {
        "daemon.get_context_breakdown" => "droid.get_context_stats".to_owned(),
        "daemon.add_user_message" if elsewhere => {
            frame["params"]["workerSessionId"] = json!(target);
            "droid.send_worker_message".to_owned()
        }
        "daemon.interrupt_session" if elsewhere => {
            frame["params"]["workerSessionId"] = json!(target);
            "droid.interrupt_worker_session".to_owned()
        }
        other => other.replacen("daemon.", "droid.", 1),
    };
    frame["method"] = json!(name);
    frame
}

/// The context window as the daemon reports it, from the recording's numbers.
fn context_answer(frame: &mut Value) {
    let result = &frame["result"];
    if result["used"].is_number() {
        frame["result"] = json!({"usedTokens": result["used"], "contextBudget": result["limit"]});
    }
}

async fn serve(socket: tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>, replay: Replay) {
    let (mut sink, mut stream) = socket.split();
    let (frames_tx, mut frames) = mpsc::unbounded_channel::<Value>();
    let mut process: Option<Process> = None;
    let mut context_requests: HashSet<String> = HashSet::new();
    let plan = reload_plan(&replay);
    let mut launched = 0;
    let mut recorded_ids: HashMap<String, String> = HashMap::new();
    loop {
        tokio::select! {
            incoming = stream.next() => {
                let Some(Ok(message)) = incoming else {
                    break;
                };
                let Ok(text) = message.to_text() else {
                    continue;
                };
                let Ok(frame) = serde_json::from_str::<Value>(text) else {
                    continue;
                };
                let id = frame["id"].clone();
                let method = frame["method"].as_str().unwrap_or_default().to_owned();
                match method.as_str() {
                    "daemon.authenticate" => {
                        let answer = response(&id, json!({"userId": "fake", "orgId": "fake"}));
                        let _ = sink.send(Message::text(answer.to_string())).await;
                        continue;
                    }
                    // Read from the session's file, not its process, as the
                    // daemon answers them (`handleGetSessionMessages`).
                    "daemon.get_session_messages" => {
                        let mut params = frame["params"].clone();
                        if let Some(recorded) = params["sessionId"].as_str().and_then(|s| recorded_ids.get(s)) {
                            params["sessionId"] = json!(recorded);
                        }
                        let answer = response(&id, session_messages(&replay.home, &params));
                        let _ = sink.send(Message::text(answer.to_string())).await;
                        continue;
                    }
                    // Every folder trusted, as a trusted daemon answers.
                    "daemon.check_folder_trust" => {
                        let path = frame["params"]["path"].clone();
                        let answer = response(&id, json!({"isTrusted": true, "trustRootPath": path, "promptRequired": false}));
                        let _ = sink.send(Message::text(answer.to_string())).await;
                        continue;
                    }
                    "daemon.list_available_sessions" => {
                        let answer = response(&id, json!({"sessions": replayed_sessions(&replay.home)}));
                        let _ = sink.send(Message::text(answer.to_string())).await;
                        continue;
                    }
                    "daemon.load_session" => {
                        let session = frame["params"]["sessionId"].as_str().unwrap_or_default().to_owned();
                        if process.as_ref().is_some_and(|p| p.others.contains(&session)) {
                            // The scenario writes a subagent's transcript just
                            // after it names the subagent.
                            let (mut loaded, mut child) = listened_session(&replay.home, &session);
                            for _ in 0..40 {
                                if child {
                                    break;
                                }
                                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                                (loaded, child) = listened_session(&replay.home, &session);
                            }
                            let answer = response(&id, loaded);
                            let _ = sink.send(Message::text(answer.to_string())).await;
                            // A recorded subagent is done by the time it's read.
                            if child {
                                let done = json!({
                                    "jsonrpc": "2.0",
                                    "factoryApiVersion": "1.0.0",
                                    "factoryProtocolVersion": "1.286.0",
                                    "type": "notification",
                                    "method": "daemon.session_notification",
                                    "params": {
                                        "sessionId": session,
                                        "notification": {"type": "agent_turn_completed", "reason": "completed"},
                                    },
                                });
                                let _ = sink.send(Message::text(done.to_string())).await;
                            }
                            continue;
                        }
                        match process.as_mut().filter(|p| p.reloads > 0) {
                            Some(held) => {
                                held.reloads -= 1;
                                held.session = session;
                                held.opening = id.as_str().map(str::to_owned);
                            }
                            None => {
                                let mut opened = launch(&replay, &session, frames_tx.clone(), &plan, &mut launched);
                                opened.opening = id.as_str().map(str::to_owned);
                                process = Some(opened);
                            }
                        }
                    }
                    "daemon.initialize_session" => {
                        let session = frame["params"]["sessionId"].as_str().unwrap_or_default().to_owned();
                        match process.as_mut().filter(|p| !p.opened) {
                            Some(held) => held.session = session,
                            None => process = Some(launch(&replay, &session, frames_tx.clone(), &plan, &mut launched)),
                        }
                        if let Some(held) = process.as_mut() {
                            held.opening = id.as_str().map(str::to_owned);
                        }
                    }
                    "" => {}
                    _ if process.is_none() => {
                        // A call no session owns (the model list).
                        process = Some(launch(&replay, "", frames_tx.clone(), &plan, &mut launched));
                    }
                    _ => {}
                }
                if method == "daemon.get_context_breakdown"
                    && let Some(id) = id.as_str()
                {
                    context_requests.insert(id.to_owned());
                }
                let forwarded = to_recording(process.as_ref(), frame);
                if let Some(process) = process.as_mut() {
                    process.send(&forwarded).await;
                }
            }
            frame = frames.recv() => {
                let Some(mut frame) = frame else {
                    break;
                };
                if frame["id"].as_str().is_some_and(|id| context_requests.remove(id)) {
                    context_answer(&mut frame);
                }
                if let Some(process) = process.as_mut() {
                    // The run names the session it opens; its transcript
                    // keeps the id the recording's Droid gave it.
                    if process.opening.as_ref().is_some_and(|id| frame["id"] == id.as_str())
                        && let Some(recorded) = frame["result"]["sessionId"].as_str()
                    {
                        recorded_ids.insert(process.session.clone(), recorded.to_owned());
                    }
                    frame = from_recording(process, frame);
                }
                if sink.send(Message::text(frame.to_string())).await.is_err() {
                    break;
                }
            }
        }
    }
    if let Some(mut process) = process {
        let _ = process.child.kill().await;
    }
}
