//! The Droid driver, each scenario run two ways:
//!
//! - REPLAY (default): against a fake daemon ([`droid_fake_daemon`]) hosting
//!   fixtures/droid/fake-droid.py replaying the scenario
//!   `fixtures/droid/<scenario>.ndjson`, recorded from a real Droid. No Droid,
//!   no tokens, any platform.
//! - LIVE (`--ignored`, the `live_` tests): against a real `droid`, spending
//!   model tokens.
//!
//!   DROID_EXECUTABLE=<droid> DROID_LIVE_HOME=<a home whose .factory/settings.json
//!   has customModels> DROID_LIVE_MODEL=<model id>
//!   cargo test -p zeron-harness --test droid -- --ignored --test-threads 1
//!
//!   With DROID_RECORD_DIR set, a live run also records each scenario
//!   (fixtures/droid/record.py) into `<DROID_RECORD_DIR>/<scenario>`. A
//!   scenario that runs through its own daemon needs `--features
//!   native-fixture` to record (the daemon's sessions start through the
//!   `harness-record-launcher` fixture), and a Droid built without the
//!   `shared_process_agents` pin (`AIRGAP_PINNED_FLAGS`): with it, the daemon
//!   hosts sessions in its own process and never launches `--droid-path`, and
//!   under Airgap Mode Droid reads no flag snapshot that could turn it off.
//!   Off, every session is a `droid exec` child speaking the same frames. Turn a recording into its fixture with
//!   `python fixtures/droid/fake-droid.py convert <that dir> fixtures/droid/<scenario>.ndjson`.
//!
//! Each run gets its own Droid home and work directory.
#[path = "droid_fake_daemon/mod.rs"]
mod droid_fake_daemon;

use futures::StreamExt;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use zeron_harness::{
    CancellationToken, DroidHarness, Harness, RunControls, SteerMessage, TurnControl,
};
use zeron_harness::droid::store;
use zeron_proto::{
    AccessMode, AgentEvent, DoneStatus, HarnessId, RunRequest, SandboxLevel, ToolCall,
    UserInputAnswer, UserInputQuestion,
    mission::{MissionCommand, MissionModelSettings, MissionSnapshot},
};

const TURN: Duration = Duration::from_secs(180);
/// A mission's turn waits on its workers: allow a quiet stretch.
const MISSION_TURN: Duration = Duration::from_secs(600);
/// Approving a mission proposal: Droid's own "Yes, allow" (proceed_once),
/// which its review answers (the Plan tab, kind Mission).
const PROCEED: &str = "yes";
/// The model the fixtures were recorded with.
const RECORDED_MODEL: &str = "custom:GPT-6-Luna-0";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Backend {
    Replay,
    Live,
}

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/droid")
}

struct Setup {
    backend: Backend,
    _dir: tempfile::TempDir,
    home: PathBuf,
    work: PathBuf,
    /// First on the live daemon's PATH: a command a scenario puts here is the
    /// one Droid's tools run (a `gh` that answers without GitHub).
    tools: PathBuf,
    harness: DroidHarness,
    /// Variables every Droid this scenario launches gets.
    env: Vec<(String, String)>,
    record: Option<PathBuf>,
    /// The live scenario's own `droid daemon`, serving its home: the runs go
    /// through it, as Daemon's and the Factory desktop app's do.
    daemon: Option<std::process::Child>,
}

/// Start a `droid daemon` for `home` on a free port; its port once it
/// answers its health probe.
/// `record`: the daemon starts every session through record.py (the
/// `harness-record-launcher` fixture, as `--droid-path`), so a recording sees
/// the traffic each one sends; `env` carries record.py's variables.
fn start_daemon(home: &Path, tools: &Path, env: &mut Vec<(String, String)>, record: bool) -> std::process::Child {
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let exe = DroidHarness::new().resolve_executable().unwrap();
    let mut args = vec!["daemon".to_owned(), "--port".to_owned(), port.to_string()];
    let mut command = std::process::Command::new(exe);
    if record {
        let launcher = option_env!("CARGO_BIN_EXE_harness-record-launcher")
            .expect("recording through the daemon needs --features native-fixture");
        args.extend(["--droid-path".to_owned(), launcher.to_owned()]);
        command
            .env("DROID_RECORD_SCRIPT", fixtures().join("record.py"))
            .envs(env.iter().filter(|(k, _)| k.starts_with("DROID_RECORD_")).cloned());
    }
    let child = command
        .args(&args)
        .env("FACTORY_HOME_OVERRIDE", home)
        .env("FACTORY_DROID_AUTO_UPDATE_ENABLED", "false")
        .env(
            "PATH",
            std::env::join_paths(std::iter::once(tools.to_path_buf()).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())))
                .unwrap(),
        )
        .current_dir(home)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(45);
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    while std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_err() {
        assert!(std::time::Instant::now() < deadline, "droid daemon never listened on {port}");
        std::thread::sleep(Duration::from_millis(300));
    }
    env.push(("ZERON_DROID_DAEMON_PORT".into(), port.to_string()));
    child
}

/// A launcher running `script` with Python as `droid` (`.cmd` on Windows).
fn launcher(dir: &Path, script: &str) -> PathBuf {
    let script = fixtures().join(script);
    if cfg!(windows) {
        let path = dir.join("droid.cmd");
        std::fs::write(&path, format!("@python \"{}\" %*\r\n", script.display())).unwrap();
        path
    } else {
        let path = dir.join("droid");
        std::fs::write(
            &path,
            format!("#!/bin/sh\nexec python3 '{}' \"$@\"\n", script.display()),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        path
    }
}

fn setup(backend: Backend, scenario: &str) -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let work = dir.path().join("work");
    let bin = dir.path().join("bin");
    let tools = dir.path().join("tools");
    for d in [home.join(".factory"), work.join("src"), bin.clone(), tools.clone()] {
        std::fs::create_dir_all(d).unwrap();
    }
    std::fs::write(work.join("README.md"), "# live\nA tiny project.\n").unwrap();
    std::fs::write(
        work.join("src").join("main.ts"),
        "export const add = (a: number, b: number) => a + b;\nconsole.log(add(2, 3));\n",
    )
    .unwrap();
    let mut env = vec![(
        "FACTORY_HOME_OVERRIDE".to_owned(),
        home.display().to_string(),
    )];
    let mut record = None;
    let harness = match backend {
        Backend::Replay => {
            let scenario = fixtures().join(format!("{scenario}.ndjson"));
            env.push(("DROID_FAKE_SCENARIO".into(), scenario.display().to_string()));
            env.push((
                "DROID_FAKE_STATE".into(),
                dir.path().join("state").display().to_string(),
            ));
            let launcher = launcher(&bin, "fake-droid.py");
            let port = droid_fake_daemon::start(droid_fake_daemon::Replay {
                launcher: launcher.clone(),
                work: work.clone(),
                home: home.clone(),
                env: env.clone(),
            });
            env.push(("ZERON_DROID_DAEMON_PORT".into(), port.to_string()));
            DroidHarness::new().with_executable(launcher)
        }
        Backend::Live => {
            let source = PathBuf::from(std::env::var("DROID_LIVE_HOME").expect("DROID_LIVE_HOME"));
            std::fs::copy(
                source.join(".factory").join("settings.json"),
                home.join(".factory").join("settings.json"),
            )
            .unwrap();
            match std::env::var_os("DROID_RECORD_DIR") {
                Some(root) => {
                    let into = PathBuf::from(root).join(scenario);
                    let _ = std::fs::remove_dir_all(&into);
                    let real = DroidHarness::new().resolve_executable().unwrap();
                    env.push(("DROID_RECORD_REAL".into(), real.display().to_string()));
                    env.push(("DROID_RECORD_INTO".into(), into.display().to_string()));
                    record = Some(into);
                    DroidHarness::new().with_executable(launcher(&bin, "record.py"))
                }
                None => DroidHarness::new(),
            }
        }
    };
    // A real Droid runs as Daemon runs it: on a daemon of its own.
    let daemon = (backend == Backend::Live).then(|| start_daemon(&home, &tools, &mut env, record.is_some()));
    Setup {
        daemon,
        backend,
        _dir: dir,
        home,
        work,
        tools,
        harness: harness.with_interrupt_grace(Duration::from_secs(5)),
        env,
        record,
    }
}

impl Drop for Setup {
    /// A recording keeps the sessions Droid wrote: subagent transcripts
    /// replay from them.
    fn drop(&mut self) {
        if let Some(daemon) = &mut self.daemon {
            let _ = daemon.kill();
            let _ = daemon.wait();
            // `DROID_KEEP_LOGS=<dir>`: the daemon's logs and sessions outlive
            // the scenario's home, to read after a failure.
            if let Some(keep) = std::env::var_os("DROID_KEEP_LOGS") {
                let into = PathBuf::from(keep).join(self.home.parent().unwrap().file_name().unwrap());
                let factory = self.home.join(".factory");
                for (from, to) in [("logs", "logs"), ("sessions", "sessions")] {
                    let _ = copy_all(&factory.join(from), &into.join(to));
                }
            }
        }
        if let Some(record) = &self.record {
            copy_tree(&self.home.join(".factory").join("sessions"), &record.join("sessions"));
        }
    }
}

/// Every file under `from`, kept under `to`.
fn copy_all(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)?.flatten() {
        let path = entry.path();
        if path.is_dir() {
            copy_all(&path, &to.join(entry.file_name()))?;
        } else {
            std::fs::copy(&path, to.join(entry.file_name()))?;
        }
    }
    Ok(())
}

fn copy_tree(from: &Path, to: &Path) {
    let Ok(entries) = std::fs::read_dir(from) else {
        return;
    };
    std::fs::create_dir_all(to).unwrap();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            copy_tree(&path, &to.join(entry.file_name()));
        } else if path.extension().is_some_and(|e| e == "jsonl") {
            std::fs::copy(&path, to.join(entry.file_name())).unwrap();
        }
    }
}

impl Setup {
    fn live(&self) -> bool {
        self.backend == Backend::Live
    }

    fn request(&self, prompt: &str, access: AccessMode) -> RunRequest {
        RunRequest {
            code_mode: false,
            zeron_mcp_only: false,
            system_instructions: None,
            disable_native_subagents: false,
            prompt: prompt.into(),
            harness: Some(HarnessId::Droid),
            model: Some(
                std::env::var("DROID_LIVE_MODEL").unwrap_or_else(|_| RECORDED_MODEL.into()),
            ),
            reasoning: None,
            model_options: Default::default(),
            cwd: self.work.display().to_string(),
            sandbox: SandboxLevel::WorkspaceWrite,
            auto_approve: false,
            access,
            plan: false,
            resume: None,
            attachments: vec![],
            worktree: None,
            mcp: None,
            extra_mcp: Vec::new(),
            env: self.env.iter().cloned().collect(),
        }
    }

    /// A file the agent should have written: checked against a real Droid
    /// only (a replay changes nothing on disk).
    fn assert_file(&self, name: &str, check: impl FnOnce(Option<String>) -> bool) {
        if self.live() {
            let content = std::fs::read_to_string(self.work.join(name)).ok();
            assert!(check(content.clone()), "{name}: {content:?}");
        }
    }
}

struct Controls {
    steer: mpsc::Sender<SteerMessage>,
    _interrupt: CancellationToken,
    turn: TurnControl,
    asked: mpsc::UnboundedReceiver<Vec<UserInputQuestion>>,
}

/// Every question is answered with `label` (to every question in it).
fn answering(label: &'static str) -> (RunControls, Controls) {
    let (steer, steering) = mpsc::channel(8);
    let (asked_tx, asked) = mpsc::unbounded_channel();
    let interrupt = CancellationToken::new();
    let turn = TurnControl::default();
    (
        RunControls {
            realtime: None,
            execution_lease: None,
            steering,
            interrupt: interrupt.clone(),
            request_input: Box::new(move |questions: Vec<UserInputQuestion>| {
                let answers = questions
                    .iter()
                    .map(|q| UserInputAnswer {
                        question_id: q.id.clone(),
                        // Droid's own options for its permission prompts: a
                        // "Yes" takes the first that agrees ("Yes, allow…",
                        // "Proceed…"), a "No" its cancel.
                        labels: vec![
                            q.options
                                .iter()
                                .find(|o| o.eq_ignore_ascii_case(label))
                                .or_else(|| {
                                    let yes = label.eq_ignore_ascii_case("yes");
                                    q.options.iter().find(|o| {
                                        let o = o.to_lowercase();
                                        if yes {
                                            o.starts_with("yes") || o.starts_with("proceed") || o.starts_with("allow")
                                        } else {
                                            o.starts_with("no") || o.contains("cancel")
                                        }
                                    })
                                })
                                .cloned()
                                .unwrap_or_else(|| label.into()),
                        ],
                    })
                    .collect();
                let _ = asked_tx.send(questions);
                let (tx, rx) = oneshot::channel();
                let _ = tx.send(answers);
                rx
            }),
            turn: turn.clone(),
        },
        Controls {
            steer,
            _interrupt: interrupt,
            turn,
            asked,
        },
    )
}

type Events = futures::stream::BoxStream<'static, Result<AgentEvent, zeron_harness::HarnessError>>;

async fn next(stream: &mut Events) -> AgentEvent {
    tokio::time::timeout(TURN, stream.next())
        .await
        .expect("timed out")
        .expect("stream ended early")
        .unwrap()
}

/// Events up to and including the next untagged `Done`.
async fn turn(stream: &mut Events) -> Vec<AgentEvent> {
    let mut events = Vec::new();
    loop {
        let event = next(stream).await;
        let done = matches!(event, AgentEvent::Done { .. });
        events.push(event);
        if done {
            return events;
        }
    }
}

fn done(events: &[AgentEvent]) -> (DoneStatus, Option<String>, Option<String>) {
    match events.last() {
        Some(AgentEvent::Done {
            status,
            error,
            session_id,
            ..
        }) => (*status, error.clone(), session_id.clone()),
        other => panic!("turn did not end with Done: {other:?}"),
    }
}

fn text(events: &[AgentEvent]) -> String {
    events
        .iter()
        .filter_map(|e| match e {
            AgentEvent::TextDelta { text } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

fn calls(events: &[AgentEvent]) -> Vec<&ToolCall> {
    events
        .iter()
        .filter_map(|e| match e {
            AgentEvent::ToolCall { call, .. } => Some(call),
            _ => None,
        })
        .collect()
}

/// The stream ends once steering closes and the runtime is idle.
async fn ends(mut stream: Events, controls: Controls) {
    drop(controls.steer);
    tokio::time::timeout(Duration::from_secs(30), async {
        while let Some(event) = stream.next().await {
            event.unwrap();
        }
    })
    .await
    .expect("runtime did not shut down");
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

async fn models_include_the_configured_model(backend: Backend) {
    let s = setup(backend, "models");
    // Model discovery launches Droid with this process's environment.
    // SAFETY: the variables are read only by the processes the tests spawn,
    // and every session run sets its own.
    unsafe {
        for (key, value) in &s.env {
            std::env::set_var(key, value);
        }
    }
    let models = s.harness.models().await.unwrap();
    let wanted = std::env::var("DROID_LIVE_MODEL").unwrap_or_else(|_| RECORDED_MODEL.into());
    assert!(models.iter().any(|m| m.id == wanted), "{wanted} not in {models:?}");
}

async fn tools_run_and_the_session_resumes(backend: Backend) {
    let s = setup(backend, "tools");
    let (run, controls) = answering("Yes");
    let mut stream = s
        .harness
        .run(
            s.request(
                "Read README.md, create notes.txt containing exactly `hello`, then run \
                 `git --version`. Use your todo list for the three steps. Finish with one line \
                 that includes the word marmalade.",
                AccessMode::FullAccess,
            ),
            run,
        )
        .await
        .unwrap();
    let events = turn(&mut stream).await;
    let (status, error, session) = done(&events);
    assert_eq!(status, DoneStatus::Completed, "{error:?}");
    assert!(matches!(&events[0], AgentEvent::SessionStarted { harness: HarnessId::Droid, .. }));
    let calls = calls(&events);
    assert!(
        calls.iter().any(|c| matches!(c, ToolCall::ReadFile { path } if path.ends_with("README.md"))),
        "{calls:?}"
    );
    assert!(
        calls.iter().any(|c| matches!(c, ToolCall::Exec { command } if command.contains("git"))),
        "{calls:?}"
    );
    assert!(
        calls.iter().any(|c| matches!(c, ToolCall::Todo { items } if !items.is_empty())),
        "{calls:?}"
    );
    assert!(events.iter().any(|e| matches!(e, AgentEvent::ToolResult { is_error: false, .. })));
    assert!(text(&events).to_lowercase().contains("marmalade"));
    s.assert_file("notes.txt", |t| t.is_some_and(|t| t.trim() == "hello"));
    ends(stream, controls).await;

    // A new runtime resumes the session with its context.
    let (run, controls) = answering("Yes");
    let mut request = s.request(
        "Which unusual word did your last reply include? Reply with just that word.",
        AccessMode::FullAccess,
    );
    request.resume = session.clone();
    let mut stream = s.harness.run(request, run).await.unwrap();
    let events = turn(&mut stream).await;
    assert_eq!(done(&events).0, DoneStatus::Completed);
    assert_eq!(done(&events).2, session);
    assert!(text(&events).to_lowercase().contains("marmalade"), "{}", text(&events));
    ends(stream, controls).await;

    // A session Droid does not have starts fresh, with a notice.
    let (run, controls) = answering("Yes");
    let mut request = s.request("Reply with exactly: fresh", AccessMode::FullAccess);
    request.resume = Some("00000000-0000-0000-0000-000000000000".into());
    let mut stream = s.harness.run(request, run).await.unwrap();
    let events = turn(&mut stream).await;
    assert_eq!(done(&events).0, DoneStatus::Completed);
    assert!(events.iter().any(
        |e| matches!(e, AgentEvent::Error { message } if message.contains("could not restore"))
    ));
    ends(stream, controls).await;
}

async fn supervised_runs_ask_and_honor_the_answer(backend: Backend) {
    let s = setup(backend, "supervised");
    let prompt = "Create a file named {} containing the word ok, then run the command \
                  `echo done`. Do not ask me anything first.";
    for (answer, name, created) in [("Yes", "allowed.txt", true), ("No", "refused.txt", false)] {
        let (run, mut controls) = answering(answer);
        let mut stream = s
            .harness
            .run(s.request(&prompt.replace("{}", name), AccessMode::Supervised), run)
            .await
            .unwrap();
        let events = turn(&mut stream).await;
        let asked = controls.asked.try_recv().expect("the run asked");
        assert!(asked[0].header.starts_with("Approve"), "{asked:?}");
        s.assert_file(name, |t| t.is_some() == created);
        let status = done(&events).0;
        assert!(
            matches!(status, DoneStatus::Completed | DoneStatus::Interrupted),
            "{status:?}"
        );
        ends(stream, controls).await;
    }
}

async fn steers_join_the_turn_and_a_stop_keeps_the_runtime(backend: Backend) {
    let s = setup(backend, "steer");
    let (run, controls) = answering("Yes");
    let mut stream = s
        .harness
        .run(
            s.request(
                "Run a command that waits about 8 seconds (on Windows `Start-Sleep -Seconds 8`), \
                 then say done.",
                AccessMode::FullAccess,
            ),
            run,
        )
        .await
        .unwrap();
    // Steer once the command runs.
    let mut seen = Vec::new();
    loop {
        let event = next(&mut stream).await;
        let running = matches!(event, AgentEvent::ToolCall { call: ToolCall::Exec { .. }, .. });
        seen.push(event);
        if running {
            break;
        }
    }
    controls
        .steer
        .send(SteerMessage::text(
            "Also tell me the name of the file in src, in the same reply.",
        ))
        .await
        .unwrap();
    seen.extend(turn(&mut stream).await);
    assert_eq!(done(&seen).0, DoneStatus::Completed);
    assert!(seen.iter().any(|e| matches!(e, AgentEvent::Steered { .. })), "steer confirmed");
    assert!(text(&seen).contains("main.ts"), "{}", text(&seen));

    // A stop ends the turn in place; the runtime takes the next prompt.
    controls
        .steer
        .send(SteerMessage::text(
            "Run `Start-Sleep -Seconds 60` (or `sleep 60`) and report when it finishes.",
        ))
        .await
        .unwrap();
    while !matches!(
        next(&mut stream).await,
        AgentEvent::ToolCall { call: ToolCall::Exec { .. }, .. }
    ) {}
    controls.turn.stop_turn();
    let stopped = turn(&mut stream).await;
    assert_eq!(done(&stopped).0, DoneStatus::Interrupted);
    controls
        .steer
        .send(SteerMessage::text("Reply with exactly: still here"))
        .await
        .unwrap();
    let after = turn(&mut stream).await;
    assert_eq!(done(&after).0, DoneStatus::Completed);
    assert!(text(&after).to_lowercase().contains("still here"));
    ends(stream, controls).await;
}

async fn subagents_stream_into_their_chip(backend: Backend) {
    let s = setup(backend, "subagent");
    let (run, controls) = answering("Yes");
    let mut stream = s
        .harness
        .run(
            s.request(
                "Use the Task tool to spawn one subagent that reads README.md and reports its \
                 first line. Wait for its result, then reply with what it said.",
                AccessMode::FullAccess,
            ),
            run,
        )
        .await
        .unwrap();
    let mut events = turn(&mut stream).await;
    let spawn = events
        .iter()
        .find_map(|e| match e {
            AgentEvent::ToolCall { id, call } if call.is_subagent_spawn() => Some(id.clone()),
            _ => None,
        })
        .expect("a spawn chip");
    // The child's transcript may still be settling after the parent's Done.
    let settled = |events: &[AgentEvent]| {
        events.iter().any(|e| matches!(e, AgentEvent::Subagent { parent_tool_use_id, event }
            if *parent_tool_use_id == spawn && matches!(**event, AgentEvent::Done { .. })))
    };
    while !settled(&events) {
        events.push(next(&mut stream).await);
    }
    let child: Vec<&AgentEvent> = events
        .iter()
        .filter_map(|e| match e {
            AgentEvent::Subagent {
                parent_tool_use_id,
                event,
            } if *parent_tool_use_id == spawn => Some(&**event),
            _ => None,
        })
        .collect();
    assert!(child.iter().any(|e| matches!(e, AgentEvent::UserMessage { .. })), "{child:?}");
    assert!(child.iter().any(|e| matches!(e, AgentEvent::ToolCall { .. })), "{child:?}");
    assert!(matches!(child.last(), Some(AgentEvent::Done { status: DoneStatus::Completed, .. })));
    ends(stream, controls).await;
}

async fn plan_mode_asks_before_implementing(backend: Backend) {
    let s = setup(backend, "plan");
    let (run, mut controls) = answering("Yes");
    let mut request = s.request(
        "Add an exported subtract function to src/main.ts next to add. Plan it in at most three \
         bullets first.",
        AccessMode::AutoAcceptEdits,
    );
    request.plan = true;
    let mut stream = s.harness.run(request, run).await.unwrap();
    let events = turn(&mut stream).await;
    assert_eq!(done(&events).0, DoneStatus::Completed, "{:?}", done(&events).1);
    let mut asked = Vec::new();
    while let Ok(questions) = controls.asked.try_recv() {
        asked.extend(questions);
    }
    assert!(asked.iter().any(|q| q.header == "Approve spec"), "{asked:?}");
    s.assert_file("src/main.ts", |t| t.is_some_and(|t| t.contains("subtract")));
    ends(stream, controls).await;
}
/// A chat in Mission mode: Droid proposes, the person approves, the
/// runner spawns a worker whose own transcript streams to its doc, and
/// Mission Control's commands reach the session (settings at the start, an
/// interrupt and a message to the first worker mid-feature).
async fn missions_run_with_live_workers(backend: Backend) {
    let s = setup(backend, "mission");
    if s.live() {
        // Workers commit their work: the repository needs an identity.
        for args in [
            &["init", "-q"][..],
            &["config", "user.email", "mission@example.com"],
            &["config", "user.name", "Mission"],
            &["add", "."],
            &["commit", "-qm", "init"],
        ] {
            let status = std::process::Command::new("git")
                .args(args)
                .current_dir(&s.work)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?}");
        }
    }
    let (run, mut controls) = answering(PROCEED);
    let mut request = s.request(
        "Mission: in this repo add `src/sub.ts` exporting `sub(a: number, b: number)` that          returns a - b. Keep the plan to exactly one feature in one milestone, with no          validation. Do not ask me questions; propose the mission right away.",
        AccessMode::FullAccess,
    );
    request.model_options.insert(
        zeron_proto::mission::MISSION_MODE_OPTION.into(),
        "on".into(),
    );
    let model = request.model.clone().unwrap();
    let mut stream = s.harness.run(request, run).await.unwrap();
    let mut events = Vec::new();
    let mut poked = false;
    loop {
        let event = tokio::time::timeout(MISSION_TURN, stream.next())
            .await
            .expect("timed out")
            .expect("stream ended early")
            .unwrap();
        match &event {
            AgentEvent::SessionStarted { .. } => {
                assert!(controls.turn.send_mission_command(MissionCommand::Settings {
                    settings: MissionModelSettings {
                        worker_model: Some(model.clone()),
                        validation_worker_model: Some(model.clone()),
                        skip_scrutiny: Some(true),
                        skip_user_testing: Some(true),
                        ..Default::default()
                    },
                }));
            }
            // Mid-feature: what Mission Control's `s` does.
            AgentEvent::MissionWorker {
                worker_session_id,
                event: inner,
            } if !poked && matches!(inner.as_ref(), AgentEvent::ToolCall { .. }) => {
                poked = true;
                for command in [
                    MissionCommand::InterruptWorker {
                        worker_session_id: worker_session_id.clone(),
                    },
                    MissionCommand::MessageWorker {
                        worker_session_id: worker_session_id.clone(),
                        text: "Also add a one-line doc comment above sub.".into(),
                    },
                ] {
                    assert!(controls.turn.send_mission_command(command));
                }
            }
            _ => {}
        }
        let done = matches!(event, AgentEvent::Done { .. });
        events.push(event);
        if done {
            break;
        }
    }
    let (status, error, _) = done(&events);
    assert_eq!(status, DoneStatus::Completed, "{error:?}");

    // The proposal was the person's to approve, with Droid's menu.
    let asked: Vec<_> = std::iter::from_fn(|| controls.asked.try_recv().ok())
        .flatten()
        .collect();
    let proposal = asked
        .iter()
        .find(|q| q.header == "Mission proposal")
        .expect("proposal asked");
    // A review (the Plan tab's, kind Mission) over Droid's own options.
    assert!(proposal.prefill.as_deref().is_some_and(|p| p.contains("\"kind\":\"mission\"")), "{proposal:?}");
    assert!(proposal.options.iter().any(|o| o == "Yes, allow"), "{proposal:?}");

    // The mission's state folds like Droid's store.
    let mut mission = MissionSnapshot::default();
    for event in &events {
        if let AgentEvent::Mission { update } = event {
            mission.apply(update.clone());
        }
    }
    assert!(mission.title.is_some(), "{mission:?}");
    assert!(!mission.features.is_empty());
    let workers = zeron_proto::mission::worker_sessions(&mission, zeron_proto::mission::now_ms());
    let first = workers.first().expect("a worker ran");
    assert!(!first.status.is_active(), "{:?}", first.status);
    let worker_model = mission.worker_model(&first.session_id).expect("worker model");
    if s.live() {
        assert_eq!(worker_model.model_id, model);
    }
    assert!(mission.handoff(&first.session_id).is_some());
    let settings = mission.mission_settings.as_ref().expect("mission settings reported");
    assert_eq!(settings.skip_scrutiny, Some(true));

    // The worker's own transcript: its work, the person's message, its end.
    let worker: Vec<&AgentEvent> = events
        .iter()
        .filter_map(|e| match e {
            AgentEvent::MissionWorker {
                worker_session_id,
                event,
            } if *worker_session_id == first.session_id => Some(event.as_ref()),
            _ => None,
        })
        .collect();
    assert!(worker.iter().any(|e| matches!(e, AgentEvent::ToolCall { .. })));
    assert!(worker.iter().any(|e| matches!(e, AgentEvent::UserMessage { text } if text.contains("doc comment"))));
    assert!(matches!(worker.last(), Some(AgentEvent::Done { .. })));
    // None of it reaches the chat's own transcript.
    assert!(!events.iter().any(|e| matches!(e, AgentEvent::UserMessage { .. })));
    s.assert_file("src/sub.ts", |c| c.is_some_and(|c| c.contains("sub")));
    ends(stream, controls).await;
}

/// Missions 2.0 through the driver: a lead whose agents talk only to it.
/// Its first turn spawns them and ends; each agent's message wakes it into a
/// turn of its own, which streams like any other (our Droid delivers it to
/// the exec-hosted lead, not to a copy). Live only: the agents run beside
/// the lead in Droid's daemon core, which no recording replays.
async fn missions_v2_lead_relays_between_agents(backend: Backend) {
    let s = setup(backend, "mission_v2");
    let (run, controls) = answering(PROCEED);
    let mut request = s.request(
        "Test of mission messaging through you, the lead. Keep everything minimal and fast.          1. Spawn agent Keeper with this prompt: You know the secret word PERIWINKLE. Use no          tools except SendMessage. Wait for the lead to ask you for the word, then reply to the          lead with SendMessage giving the word spelled backwards. Then stop.          2. Spawn agent Asker with this prompt: Use no tools except SendMessage and Create. Use          SendMessage to ask the lead for the secret word. When the answer arrives, use Create to          write result.txt in the current folder containing exactly the answer, then tell the          lead with SendMessage that you are done. Then stop.          3. When Asker asks you, ask Keeper. When Keeper answers, forward the answer to Asker.          When Asker says it is done, tell me in one line what happened.",
        AccessMode::FullAccess,
    );
    request.model_options.insert(
        zeron_proto::mission::MISSION_MODE_OPTION.into(),
        zeron_proto::mission::MISSION_V2.into(),
    );
    let mut stream = s.harness.run(request, run).await.unwrap();
    let deadline = tokio::time::Instant::now() + MISSION_TURN;
    let (mut said, mut words) = (String::new(), String::new());
    loop {
        let event = tokio::time::timeout_at(deadline, stream.next())
            .await
            .expect("timed out")
            .expect("stream ended early")
            .unwrap();
        match event {
            // A new lead reaches the person only through MessageUser
            // (`MissionsV2MessageUser`, pinned): its own words never reach
            // the run (session.rs `shows`), its posts do.
            AgentEvent::TextDelta { text } => words.push_str(&text),
            AgentEvent::ToolCall { call: zeron_proto::ToolCall::Unknown { name, input }, .. } if name == "MessageUser" => {
                said.push_str(input.as_ref().and_then(|i| i["text"].as_str()).unwrap_or_default());
            }
            AgentEvent::Done { .. } => {
                if s.work.join("result.txt").exists() && said.contains("ELKNIWIREP") {
                    break;
                }
            }
            _ => {}
        }
    }
    s.assert_file("result.txt", |c| c.is_some_and(|c| c.contains("ELKNIWIREP")));
    // The daemon lists the workstream with both agents, as its roster does.
    let port: u16 = s
        .env
        .iter()
        .find(|(k, _)| k == "ZERON_DROID_DAEMON_PORT")
        .map(|(_, v)| v.parse().unwrap())
        .unwrap();
    let workstreams = zeron_harness::droid::workstreams_on(port).await.unwrap();
    let lead = workstreams
        .iter()
        .find(|w| w.agents.len() >= 2)
        .unwrap_or_else(|| panic!("the lead and its agents: {workstreams:?}"));
    assert!(lead.agents.iter().all(|a| a.title.is_some()), "{lead:?}");
    // Relayed through the lead: its session sent each agent a message.
    // (Not how many turns it took: Droid delivers an agent's message into a
    // lead turn still running, "it steers a running recipient or starts its
    // next turn", send-message.ts:176, drained at each response boundary,
    // AgentLoop.ts:9253; two turns can carry the whole relay.)
    let loaded = zeron_harness::droid::store::call(
        port,
        "daemon.load_session",
        serde_json::json!({ "sessionId": lead.session_id, "token": "airgapped-token" }),
    )
    .await
    .unwrap();
    let sent_to: Vec<String> = loaded["session"]["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|m| m["content"].as_array().cloned().unwrap_or_default())
        .filter(|b| b["type"] == "tool_use" && b["name"] == "SendMessage")
        .filter_map(|b| b["input"]["sessionId"].as_str().map(str::to_lowercase))
        .collect();
    for agent in &lead.agents {
        assert!(sent_to.contains(&agent.session_id.to_lowercase()), "the lead messaged {agent:?}: it sent to {sent_to:?}");
    }
    // A MessageUser lead: told the person with a post, never in its own
    // words (Factory's `bye`), and a reply in the post's thread reaches it
    // with `replyTo` (`SN`).
    let messages = loaded["session"]["messages"].as_array().cloned().unwrap_or_default();
    let post = messages
        .iter()
        .flat_map(|m| m["content"].as_array().cloned().unwrap_or_default())
        .find(|b| b["type"] == "tool_use" && b["name"] == "MessageUser")
        .unwrap_or_else(|| panic!("the lead posted: {messages:?}"));
    assert!(said.contains("ELKNIWIREP"), "the post reached the run: {said:?}");
    assert!(words.is_empty(), "the lead's own words reached the run: {words:?}");
    let post_id = post["id"].as_str().unwrap().to_owned();
    // (Daemon's driver finds its daemon from the process's environment, as
    // `models_include_the_configured_model` lends it.)
    unsafe {
        std::env::set_var("ZERON_DROID_DAEMON_PORT", port.to_string());
    }
    zeron_harness::droid::reply_in_thread(&lead.session_id, "Thanks", &post_id).await.unwrap();
    // (Kept once the lead takes it in: at once when idle, else when its turn
    // drains its queue, `userMessageInjection.ts`.)
    let deadline = tokio::time::Instant::now() + MISSION_TURN;
    loop {
        let reloaded = zeron_harness::droid::store::call(
            port,
            "daemon.load_session",
            serde_json::json!({ "sessionId": lead.session_id, "token": "airgapped-token" }),
        )
        .await
        .unwrap();
        let replied = reloaded["session"]["messages"].as_array().into_iter().flatten().any(|m| {
            m["role"] == "user" && m["replyTo"].as_array().is_some_and(|r| r.iter().any(|id| id == post_id.as_str()))
        });
        if replied {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "the reply in the thread: {}", reloaded["session"]["messages"]);
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
    ends(stream, controls).await;
}

/// A workstream agent that asks the person something: our Droid relays the
/// question through its lead, and the card names the agent. Before the
/// relay the agent waited forever. Live only, as above.
async fn workstream_agent_questions_reach_the_person(backend: Backend) {
    let s = setup(backend, "mission_v2_ask");
    let (run, mut controls) = answering("Blue");
    let mut request = s.request(
        "Test. Spawn exactly one agent named Picker with this prompt: Use the AskUser tool          to ask the user one question: which colour do they prefer, red or blue (options Red          and Blue). After the answer, use Create to write colour.txt in the current folder          containing the answer, then tell the lead with SendMessage. Use no other tools.          Then wait, and when Picker reports, tell me in one line.",
        AccessMode::FullAccess,
    );
    request.model_options.insert(
        zeron_proto::mission::MISSION_MODE_OPTION.into(),
        zeron_proto::mission::MISSION_V2.into(),
    );
    let port: u16 = s
        .env
        .iter()
        .find(|(k, _)| k == "ZERON_DROID_DAEMON_PORT")
        .map(|(_, v)| v.parse().unwrap())
        .expect("a live scenario has its own daemon");
    let mut stream = s.harness.run(request, run).await.unwrap();
    let deadline = tokio::time::Instant::now() + MISSION_TURN;
    // The agent's view: its own session, where its question waits (Factory's
    // agent view, R:864345-864377), answered from there.
    let mut agent: Option<(String, store::ThreadWatch)> = None;
    let mut answered = false;
    loop {
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out; agent {:?}, its questions {:?}, the lead's {:?}",
            agent.as_ref().map(|(s, _)| s),
            agent.as_ref().and_then(|(s, _)| store::thread_view(port, s)).map(|v| v.asked),
            controls.asked.try_recv().ok(),
        );
        // While the agent waits on the person nothing streams: look again
        // every second.
        let event = match tokio::time::timeout(Duration::from_secs(1), stream.next()).await {
            Ok(event) => Some(event.expect("stream ended early").unwrap()),
            Err(_) => None,
        };
        if agent.is_none()
            && let Some(AgentEvent::MissionWorker { worker_session_id, .. }) = &event
            && let Ok(watch) = store::watch_thread(port, worker_session_id).await
        {
            agent = Some((worker_session_id.clone(), watch));
        }
        if !answered
            && let Some((session, _)) = &agent
            && let Some((request, questions)) = store::thread_view(port, session).and_then(|v| v.asked.first().cloned())
        {
            assert!(questions[0].question.to_lowercase().contains("colo"), "{questions:?}");
            let answer = zeron_proto::UserInputAnswer { question_id: questions[0].id.clone(), labels: vec!["Blue".into()] };
            assert!(store::answer(port, session, &request, &[answer]).await.unwrap());
            answered = true;
        }
        if matches!(event, Some(AgentEvent::Done { .. })) && s.work.join("colour.txt").exists() {
            break;
        }
    }
    assert!(answered, "the agent's question waited in its own session");
    assert!(controls.asked.try_recv().is_err(), "the lead's chat didn't ask it");
    // The driver declares `nonBlockingAskUser` and Droid has QueuedAskUser
    // pinned, so the question was queued: the agent kept its turn, and the
    // answer came back as Droid's record (`ask-user-answer:<call>`), drawn as
    // the answered card, not as the person's text.
    let (agent, _watch) = agent.expect("the agent's session");
    let view = store::thread_view(port, &agent).expect("watched");
    let record = view.pieces.iter().find(|p| p.id.starts_with("ask-user-answer:"));
    let card = record.and_then(|p| p.parts.first());
    assert!(
        matches!(card, Some(zeron_doc::MessagePart::Input { resolved: true, answers: Some(a), .. })
            if a.iter().any(|a| a.labels.iter().any(|l| l.contains("Blue")))),
        "{:#?}",
        view.pieces
    );
    assert!(record.is_some_and(|p| !p.user), "the record is Droid's, not the person's");
    // (The prompt asks for "the answer", not its label's capitals: an agent
    // writing "blue" did as asked; "red" or nothing still fails.)
    s.assert_file("colour.txt", |c| c.is_some_and(|c| c.to_lowercase().contains("blue")));
    ends(stream, controls).await;
}

/// `/readiness-report` goes to Droid as typed; in a repository with no
/// remote, Droid saves its "No git remote found" notice (`persistNotices`,
/// `resolveGitRepoUrl.ts`), which the session's transcript shows. Live only.
async fn readiness_report_says_when_there_is_no_remote(backend: Backend) {
    let s = setup(backend, "readiness");
    let git = |args: &[&str]| {
        std::process::Command::new("git").args(args).current_dir(&s.work).output().expect("git runs")
    };
    git(&["init", "-q"]);
    let port: u16 = s
        .env
        .iter()
        .find(|(k, _)| k == "ZERON_DROID_DAEMON_PORT")
        .map(|(_, v)| v.parse().unwrap())
        .expect("a live scenario has its own daemon");
    let (run, controls) = answering(PROCEED);
    let mut stream = s.harness.run(s.request("/readiness-report", AccessMode::FullAccess), run).await.unwrap();
    let mut session = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
    loop {
        let event = tokio::time::timeout_at(deadline, stream.next())
            .await
            .expect("timed out")
            .expect("stream ended early")
            .unwrap();
        match event {
            AgentEvent::SessionStarted { session_id, .. } => session = Some(session_id),
            AgentEvent::Done { .. } => break,
            _ => {}
        }
    }
    let session = session.expect("the session started");
    let _watch = store::watch_thread(port, &session).await.unwrap();
    let view = store::thread_view(port, &session).expect("watched");
    let said = view.pieces.iter().flat_map(|p| &p.parts).any(|part| {
        matches!(part, zeron_doc::MessagePart::Text { text, .. } if text.contains("No git remote found"))
    });
    assert!(said, "{:#?}", view.pieces);
    ends(stream, controls).await;
}

/// The first line of a session's transcript (Droid's session summary),
/// found under the test's Factory home.
fn session_summary(home: &Path, session: &str) -> serde_json::Value {
    let sessions = home.join(".factory").join("sessions");
    for dir in std::fs::read_dir(&sessions).into_iter().flatten().flatten() {
        let path = dir.path().join(format!("{session}.jsonl"));
        if let Ok(text) = std::fs::read_to_string(&path) {
            return text
                .lines()
                .next()
                .and_then(|line| serde_json::from_str(line).ok())
                .unwrap_or_default();
        }
    }
    serde_json::Value::Null
}

/// One workstream agent's events, as the driver hands them to its worker doc.
fn agent_events<'a>(events: &'a [AgentEvent], agent: &str) -> Vec<&'a AgentEvent> {
    events
        .iter()
        .filter_map(|e| match e {
            AgentEvent::MissionWorker {
                worker_session_id,
                event,
            } if worker_session_id == agent => Some(event.as_ref()),
            _ => None,
        })
        .collect()
}

/// A workstream agent's own transcript streams through its lead into the
/// driver's worker events, and a message from the person (the composer on
/// the agent's view) reaches that agent, which acts on it. Live only.
async fn workstream_agents_stream_and_take_steering(backend: Backend) {
    let s = setup(backend, "mission_v2_steer");
    let (run, controls) = answering(PROCEED);
    let mut request = s.request(
        "Test. Spawn exactly one agent named Echo with this prompt: Use no tools. Reply with \
         the single word READY and stop. Do not message the lead. After spawning it, end your \
         turn without waiting.",
        AccessMode::FullAccess,
    );
    request.model_options.insert(
        zeron_proto::mission::MISSION_MODE_OPTION.into(),
        zeron_proto::mission::MISSION_V2.into(),
    );
    let mut stream = s.harness.run(request, run).await.unwrap();
    let deadline = tokio::time::Instant::now() + MISSION_TURN;
    let mut events = Vec::new();
    let mut agent: Option<String> = None;
    let mut steered = false;
    loop {
        let event = tokio::time::timeout_at(deadline, stream.next())
            .await
            .expect("timed out")
            .expect("stream ended early")
            .unwrap();
        if let AgentEvent::MissionWorker {
            worker_session_id,
            event: inner,
        } = &event
        {
            agent.get_or_insert_with(|| worker_session_id.clone());
            // Its first turn is over: the person writes to it.
            if !steered && matches!(inner.as_ref(), AgentEvent::Done { .. }) {
                steered = true;
                assert!(controls.turn.send_mission_command(MissionCommand::MessageWorker {
                    worker_session_id: worker_session_id.clone(),
                    text: "Use the Create tool to write steer.txt in the current folder \
                           containing exactly STEERED. Then stop."
                        .into(),
                }));
            }
        }
        let worker_done = matches!(&event, AgentEvent::MissionWorker { event, .. }
            if matches!(event.as_ref(), AgentEvent::Done { .. }));
        events.push(event);
        if steered && worker_done && s.work.join("steer.txt").exists() {
            break;
        }
    }
    let agent = agent.expect("the agent streamed");
    let own = agent_events(&events, &agent);
    // The agent's words as streamed: a word can arrive split across deltas.
    let said: String = own
        .iter()
        .filter_map(|e| match e {
            AgentEvent::TextDelta { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(said.contains("READY"), "{own:?}");
    assert!(own.iter().any(|e| matches!(e, AgentEvent::UserMessage { text } if text.contains("steer.txt"))));
    assert!(own.iter().any(|e| matches!(e, AgentEvent::ToolCall { .. })));
    // The agent's words stay out of the lead's own transcript.
    assert!(!events.iter().any(|e| matches!(e, AgentEvent::UserMessage { .. })));
    s.assert_file("steer.txt", |c| c.is_some_and(|c| c.contains("STEERED")));
    ends(stream, controls).await;
}

/// A workstream agent opened as a chat of its own (docs/adr/0004): its own
/// run resumes the agent's session, out of mission mode, so the person's
/// message goes straight to the agent, its question asks in that run, and
/// its report reaches the lead tagged with the agent as sender (Factory's
/// `sender`, which the lead's transcript shows as the agent's). Live only.
async fn workstream_agents_run_as_their_own_chats(backend: Backend) {
    let s = setup(backend, "mission_v2_child_chat");
    let port: u16 = s
        .env
        .iter()
        .find(|(k, _)| k == "ZERON_DROID_DAEMON_PORT")
        .map(|(_, v)| v.parse().unwrap())
        .expect("a live scenario has its own daemon");
    // The lead spawns one idle agent and ends its turn.
    let (run, controls) = answering(PROCEED);
    let mut lead_request = s.request(
        "Test. Spawn exactly one agent named Echo with this prompt: Use no tools. Reply with \
         the single word READY and stop. Do not message the lead. After spawning it, end your \
         turn without waiting.",
        AccessMode::FullAccess,
    );
    lead_request.model_options.insert(
        zeron_proto::mission::MISSION_MODE_OPTION.into(),
        zeron_proto::mission::MISSION_V2.into(),
    );
    let mut stream = s.harness.run(lead_request, run).await.unwrap();
    let deadline = tokio::time::Instant::now() + MISSION_TURN;
    let mut lead: Option<String> = None;
    let mut agent: Option<String> = None;
    loop {
        let event = tokio::time::timeout_at(deadline, stream.next())
            .await
            .expect("timed out")
            .expect("stream ended early")
            .unwrap();
        match &event {
            AgentEvent::SessionStarted { session_id, .. } => {
                lead.get_or_insert_with(|| session_id.clone());
            }
            AgentEvent::MissionWorker { worker_session_id, event: inner } => {
                agent.get_or_insert_with(|| worker_session_id.clone());
                if matches!(inner.as_ref(), AgentEvent::Done { .. }) {
                    break;
                }
            }
            _ => {}
        }
    }
    let (lead, agent) = (lead.expect("the lead's session"), agent.expect("the agent streamed"));
    ends(stream, controls).await;

    // The agent's own chat: a run on its session, as the child chat sends.
    let (run, mut controls) = answering("Blue");
    let mut own = s.request(
        "Use the AskUser tool to ask me one question: red or blue (options Red and Blue). \
         Then use Create to write own.txt in the current folder containing my answer. Then \
         use SendMessage to tell the lead: DONE-OWN. Then stop.",
        AccessMode::FullAccess,
    );
    own.resume = Some(agent.clone());
    let mut stream = s.harness.run(own, run).await.unwrap();
    let events = tokio::time::timeout(MISSION_TURN, turn(&mut stream)).await.expect("the agent's turn");
    assert_eq!(done(&events).0, DoneStatus::Completed, "{:?}", done(&events).1);
    // It ran on the agent's session, not a new one.
    assert!(
        events.iter().all(|e| !matches!(e, AgentEvent::SessionStarted { session_id, .. } if *session_id != agent)),
        "the agent's chat resumed its session"
    );
    // Its question asked in its own run.
    let asked = controls.asked.try_recv().expect("the agent asked in its own chat");
    assert!(asked[0].question.to_lowercase().contains("red") || asked[0].question.to_lowercase().contains("blue"), "{asked:?}");
    s.assert_file("own.txt", |c| c.is_some_and(|c| c.contains("Blue")));
    ends(stream, controls).await;

    // Its report reached the lead under the agent's name.
    let _watch = store::watch_thread(port, &lead).await.unwrap();
    let reported = tokio::time::timeout(Duration::from_secs(120), async {
        loop {
            let sent = store::thread_view(port, &lead).into_iter().flat_map(|v| v.pieces).any(|piece| {
                piece.parts.iter().any(|part| match part {
                    zeron_doc::MessagePart::Text { text, .. } => {
                        zeron_proto::agent_messages::agent_message_sender(text).is_some_and(|(sender, body)| {
                            body.contains("DONE-OWN")
                                && zeron_proto::droid_session::DroidSender::from_chat_key(&sender.chat_id, &sender.title)
                                    .is_some_and(|d| d.session_id() == agent)
                        })
                    }
                    _ => false,
                })
            });
            if sent {
                return;
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    })
    .await;
    assert!(reported.is_ok(), "the lead's thread shows DONE-OWN from the agent");
}

/// The person's Stop and rename on a workstream agent (Factory's roster
/// actions, through the lead's run): the busy agent's turn ends cancelled,
/// and its session carries the person's title. Live only.
/// A session's conversation, followed as a run drives it and read again as a
/// chat opening it later reads it: Droid files the message under the chat's id,
/// and hidden context stays hidden. Live only (the store reads the daemon).
async fn the_conversation_reads_from_the_daemon(backend: Backend) {
    use zeron_doc::MessagePart;
    use zeron_harness::droid::{MESSAGE_ID_ENV, store, thread::Piece};
    let s = setup(backend, "thread");
    let port: u16 = s
        .env
        .iter()
        .find(|(k, _)| k == "ZERON_DROID_DAEMON_PORT")
        .map(|(_, v)| v.parse().unwrap())
        .expect("a live scenario has its own daemon");
    let message_id = "11111111-2222-4333-8444-555555555555";
    let mut request = s.request(
        "Run `git --version` with the Execute tool, then reply with exactly the word PICKLE.",
        AccessMode::FullAccess,
    );
    request.env.insert(MESSAGE_ID_ENV.into(), message_id.into());
    let (run, controls) = answering("Yes");
    let mut stream = s.harness.run(request, run).await.unwrap();
    let session = loop {
        if let AgentEvent::SessionStarted { session_id, .. } = next(&mut stream).await {
            break session_id;
        }
    };
    let watched = store::watch_thread(port, &session).await.unwrap();
    let events = turn(&mut stream).await;
    assert_eq!(done(&events).0, DoneStatus::Completed, "{:?}", done(&events).1);
    let _ = &watched;
    let check = |pieces: &[Piece]| {
        let user = pieces.iter().find(|p| p.user).expect("the person's message");
        assert_eq!(user.id, message_id, "Droid files it under the chat's id");
        assert!(pieces.iter().filter(|p| p.user).count() == 1, "hidden context stays hidden: {pieces:#?}");
        let parts: Vec<&MessagePart> = pieces.iter().filter(|p| !p.user).flat_map(|p| &p.parts).collect();
        assert!(
            parts.iter().any(|p| matches!(p,
                MessagePart::Tool { call: ToolCall::Exec { .. }, resolved: true, exit_code: Some(0), .. })),
            "{parts:#?}"
        );
        assert!(
            parts.iter().any(|p| matches!(p, MessagePart::Text { text, .. } if text.contains("PICKLE"))),
            "{parts:#?}"
        );
    };
    let live = store::thread_view(port, &session).expect("watched");
    assert!(!live.working || live.pieces.iter().any(|p| !p.user), "{live:?}");
    check(&live.pieces);
    // As a chat opening the session later reads it.
    let loaded = store::call(
        port,
        "daemon.load_session",
        serde_json::json!({"sessionId": session, "token": "airgapped-token"}),
    )
    .await
    .unwrap();
    let mut reopened = store::Store::new(&session);
    reopened.loaded(&loaded);
    check(&reopened.view().pieces);
    let ids = |pieces: &[Piece]| pieces.iter().map(|p| p.id.clone()).collect::<Vec<_>>();
    assert_eq!(ids(&live.pieces), ids(&reopened.view().pieces), "streamed and reopened read the same");
    ends(stream, controls).await;
}

/// Messages sent while a session works wait in Droid's own queue, and leave it
/// as they enter the conversation or are taken back, as the Factory desktop
/// app's panel shows them. Live only.
async fn droid_holds_the_queue(backend: Backend) {
    use zeron_harness::droid::store;
    let s = setup(backend, "queue");
    let port: u16 = s
        .env
        .iter()
        .find(|(k, _)| k == "ZERON_DROID_DAEMON_PORT")
        .map(|(_, v)| v.parse().unwrap())
        .expect("a live scenario has its own daemon");
    let (run, controls) = answering("Yes");
    let mut stream = s
        .harness
        .run(
            s.request(
                "Run `ping -n 8 127.0.0.1` with the Execute tool and wait for it, then reply with one word.",
                AccessMode::FullAccess,
            ),
            run,
        )
        .await
        .unwrap();
    let mut session = None;
    loop {
        match next(&mut stream).await {
            AgentEvent::SessionStarted { session_id, .. } => session = Some(session_id),
            AgentEvent::ToolCall { call: ToolCall::Exec { .. }, .. } => break,
            _ => {}
        }
    }
    let session = session.expect("the session started");
    let state = store::watch(port, &session).await.unwrap();
    let _thread = store::watch_thread(port, &session).await.unwrap();
    let steer = store::queue_message(port, &session, "Also say STEERED.", &[], false).await.unwrap();
    let wait = store::queue_message(port, &session, "Afterwards say QUEUED.", &[], true).await.unwrap();
    let drop = store::queue_message(port, &session, "Say REMOVED.", &[], true).await.unwrap();
    let queued = state.borrow().queued_messages.clone();
    let placement = |id: &str| queued.iter().find(|m| m.request_id == id).map(|m| m.placement.clone());
    assert_eq!(placement(&steer).as_deref(), Some("end_of_turn"), "{queued:?}");
    assert_eq!(placement(&wait).as_deref(), Some("end_of_loop"), "{queued:?}");
    store::remove_queued(port, &session, &drop).await.unwrap();
    assert!(state.borrow().queued_messages.iter().all(|m| m.request_id != drop));
    store::send_queued_now(port, &session, &wait).await.unwrap();
    assert!(
        state.borrow().queued_messages.iter().all(|m| m.placement == "end_of_turn"),
        "Send now makes it steer"
    );
    // Both enter the conversation; the one taken back never does.
    let conversation = tokio::time::timeout(TURN, async {
        loop {
            let _ = tokio::time::timeout(Duration::from_secs(1), stream.next()).await;
            let view = store::thread_view(port, &session).expect("watched");
            let empty = state.borrow().queued_messages.is_empty();
            if empty && !view.working && view.pieces.iter().filter(|p| p.user).count() == 3 {
                return view;
            }
        }
    })
    .await
    .expect("the queue drained");
    let said: String = format!("{:?}", conversation.pieces);
    assert!(said.contains("Also say STEERED."), "{said}");
    assert!(said.contains("Afterwards say QUEUED."), "{said}");
    assert!(!said.contains("Say REMOVED."), "{said}");
    ends(stream, controls).await;
}

/// A stop hands steering text back and keeps what waited for the turn's end,
/// paused, as the Factory desktop app's panel does. Live only.
async fn a_stop_pauses_the_queue(backend: Backend) {
    use zeron_harness::droid::store;
    let s = setup(backend, "queue_stop");
    let port: u16 = s
        .env
        .iter()
        .find(|(k, _)| k == "ZERON_DROID_DAEMON_PORT")
        .map(|(_, v)| v.parse().unwrap())
        .expect("a live scenario has its own daemon");
    let (run, controls) = answering("Yes");
    let mut stream = s
        .harness
        .run(
            s.request(
                "Run `ping -n 30 127.0.0.1` with the Execute tool and wait for it, then reply with one word.",
                AccessMode::FullAccess,
            ),
            run,
        )
        .await
        .unwrap();
    let mut session = None;
    loop {
        match next(&mut stream).await {
            AgentEvent::SessionStarted { session_id, .. } => session = Some(session_id),
            AgentEvent::ToolCall { call: ToolCall::Exec { .. }, .. } => break,
            _ => {}
        }
    }
    let session = session.expect("the session started");
    let state = store::watch(port, &session).await.unwrap();
    let steer = store::queue_message(port, &session, "Steer this.", &[], false).await.unwrap();
    let wait = store::queue_message(port, &session, "Wait for this.", &[], true).await.unwrap();
    controls.turn.stop_turn();
    let events = turn(&mut stream).await;
    assert_eq!(done(&events).0, DoneStatus::Interrupted, "{:?}", done(&events).1);
    let settled = tokio::time::timeout(Duration::from_secs(20), async {
        let mut state = state.clone();
        loop {
            {
                let now = state.borrow_and_update();
                if now.returned_draft.is_some() {
                    return now.clone();
                }
            }
            state.changed().await.unwrap();
        }
    })
    .await
    .expect("the stop handed the steering text back");
    assert!(settled.returned_draft.as_ref().unwrap().text.contains("Steer this."), "{settled:?}");
    assert!(settled.queued_messages.iter().all(|m| m.request_id != steer), "{settled:?}");
    let paused = settled.queued_messages.iter().find(|m| m.request_id == wait).expect("still in the panel");
    assert!(paused.paused, "{paused:?}");
    store::remove_queued(port, &session, &wait).await.unwrap();
    assert!(state.borrow().queued_messages.is_empty());
    ends(stream, controls).await;
}

/// A stop reaches Droid's daemon directly when no Zeron run holds the turn
/// (`interrupt_session_on`) and ends the queued turn cancelled. Live only.
async fn a_stop_reaches_the_daemon_without_a_run(backend: Backend) {
    use zeron_harness::droid::{interrupt_session_on, store};
    let s = setup(backend, "daemon_interrupt");
    let port = daemon_port(&s);
    let (run, controls) = answering("Yes");
    let mut stream = s
        .harness
        .run(
            s.request("Reply with exactly: READY. Use no tools.", AccessMode::FullAccess),
            run,
        )
        .await
        .unwrap();
    let events = turn(&mut stream).await;
    let (status, error, session) = done(&events);
    assert_eq!(status, DoneStatus::Completed, "{error:?}");
    let session = session.expect("the session started");
    ends(stream, controls).await;

    let mut state = store::watch(port, &session).await.unwrap();
    let mut watched = store::watch_thread(port, &session).await.unwrap();
    let count = if cfg!(windows) { "-n" } else { "-c" };
    store::queue_message(
        port,
        &session,
        &format!(
            "Run `ping {count} 30 127.0.0.1` with the Execute tool and wait for it, then reply with one word."
        ),
        &[],
        false,
    )
    .await
    .unwrap();
    tokio::time::timeout(TURN, async {
        loop {
            if !state.borrow_and_update().tools.is_empty() {
                return;
            }
            state.changed().await.unwrap();
        }
    })
    .await
    .expect("Droid started the queued turn's tool");

    interrupt_session_on(port, &session).await.unwrap();
    let view = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let view = store::thread_view(port, &session).expect("watched");
            if !view.working && view.stopped_at.is_some() {
                return view;
            }
            watched.revisions.changed().await.unwrap();
        }
    })
    .await
    .expect("the daemon interrupt ended the turn cancelled");
    assert!(view.stopped_at.is_some(), "{view:?}");
}

/// The session store follows a session on Droid's daemon while a run drives
/// it, as the Factory desktop app's store follows the session it shows: the
/// session works, an Execute's output streams into its tool, a background
/// process is listed and killed. Live only (the store reads the daemon).
async fn session_store_follows_the_daemon(backend: Backend) {
    use zeron_harness::droid::store;
    let s = setup(backend, "session_store");
    let port: u16 = s
        .env
        .iter()
        .find(|(k, _)| k == "ZERON_DROID_DAEMON_PORT")
        .map(|(_, v)| v.parse().unwrap())
        .expect("a live scenario has its own daemon");
    let (run, controls) = answering("Yes");
    // (The count flag is Windows' `-n`, elsewhere `-c`: on Linux `ping -n 300
    // 127.0.0.1` exits at once, so nothing stays in the background.)
    let count = if cfg!(windows) { "-n" } else { "-c" };
    let mut stream = s
        .harness
        .run(
            s.request(
                &format!(
                    "Test. First run `ping {count} 4 127.0.0.1` with the Execute tool and wait for it. \
                     Then start `ping {count} 300 127.0.0.1` with the Execute tool as a background \
                     process (do not wait for it). Then reply with the single word READY."
                ),
                AccessMode::FullAccess,
            ),
            run,
        )
        .await
        .unwrap();
    let session = loop {
        if let AgentEvent::SessionStarted { session_id, .. } = next(&mut stream).await {
            break session_id;
        }
    };
    let mut watch = store::watch(port, &session).await.unwrap();
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let collector = tokio::spawn({
        let seen = seen.clone();
        let mut watch = watch.clone();
        async move {
            seen.lock().unwrap().push(watch.borrow_and_update().clone());
            while watch.changed().await.is_ok() {
                seen.lock().unwrap().push(watch.borrow_and_update().clone());
            }
        }
    });
    let events = turn(&mut stream).await;
    assert_eq!(done(&events).0, DoneStatus::Completed, "{:?}", done(&events).1);
    // The background process outlives the turn: wait for the daemon's list.
    let process = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let Some(p) = watch.borrow_and_update().background_processes.first().cloned() {
                return p;
            }
            watch.changed().await.unwrap();
        }
    })
    .await
    .expect("the background ping is listed");
    assert!(process.command.contains("ping"), "{process:?}");
    store::kill(port, &session, &process.id).await.unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        while !watch.borrow_and_update().background_processes.is_empty() {
            watch.changed().await.unwrap();
        }
    })
    .await
    .expect("the killed process leaves the list");
    collector.abort();
    let seen = seen.lock().unwrap();
    assert!(seen.iter().any(|state| state.loaded), "the watch loaded the session");
    assert!(seen.iter().any(|state| state.working()), "the session was seen working");
    assert!(
        seen.iter().flat_map(|state| &state.tools).any(|tool| tool.name == "Execute"
            && tool.output.as_deref().is_some_and(|o| o.contains("127.0.0.1"))),
        "an Execute's output streamed into the store"
    );
    assert!(seen.last().is_some_and(|state| state.settings.model_id.is_some()));
    ends(stream, controls).await;
}

/// Automations through Droid's daemon, as the Factory desktop app drives
/// them: listed, paused and resumed, Run now's spec, history, deleted.
async fn automations_through_the_daemon(backend: Backend) {
    use zeron_harness::droid::automations::{self, AutomationAction};
    let s = setup(backend, "automations");
    let port: u16 = s
        .env
        .iter()
        .find(|(k, _)| k == "ZERON_DROID_DAEMON_PORT")
        .map(|(_, v)| v.parse().unwrap())
        .expect("a live scenario has its own daemon");
    let dir = s.home.join(".factory").join("automations");
    std::fs::create_dir_all(dir.join("nightly")).unwrap();
    std::fs::write(
        dir.join("nightly").join("HEARTBEAT.md"),
        "---
name: Nightly check
schedule: 0 2 * * *
---

Say hello.
",
    )
    .unwrap();
    let find = |listed: zeron_proto::automation::AutomationsListing| {
        listed.automations.into_iter().find(|a| a.id == "nightly").expect("listed")
    };
    let listed = find(automations::list(port).await.unwrap());
    assert_eq!(listed.name, "Nightly check");
    assert!(listed.status.is_some(), "the daemon's own entry: {listed:?}");
    assert!(!listed.paused);

    automations::act("nightly", AutomationAction::Pause, port).await.unwrap();
    assert!(find(automations::list(port).await.unwrap()).paused);
    automations::act("nightly", AutomationAction::Resume, port).await.unwrap();
    assert!(!find(automations::list(port).await.unwrap()).paused);

    // No run has drawn a page yet. Asked before the run is prepared: Droid's
    // `handleRunAutomation` writes the "No visual output yet" placeholder
    // (`ensureAutomationVisualFile`), so after it a page exists.
    assert!(!automations::visual("nightly", None, port).await.unwrap().exists);

    let spec = automations::prepare_run("nightly", port).await.unwrap();
    assert_eq!(spec.title, "[Automation] Nightly check");
    assert!(spec.prompt.trim_end().ends_with("Say hello."), "{}", spec.prompt);
    assert_eq!(spec.session["tags"][0]["metadata"]["type"], "run");

    let history = automations::history("nightly", 10, 0, port).await.unwrap();
    assert_eq!(history.total_count as usize, history.runs.len());

    // Save, as the edit form saves it: the schedule reads back as cron.
    let update = zeron_proto::automation::AutomationUpdate {
        name: "Nightly check".into(),
        description: Some("Says hello".into()),
        schedule: "0 3 * * 1-5".into(),
        model: None,
        reasoning_effort: None,
        prompt: "Say hello twice.".into(),
        working_directory: None,
    };
    automations::update("nightly", &update, port).await.unwrap();
    let saved = find(automations::list(port).await.unwrap());
    assert_eq!(saved.schedule.as_deref(), Some("0 3 * * 1-5"));
    assert_eq!(saved.description.as_deref(), Some("Says hello"));
    assert_eq!(saved.prompt.as_deref(), Some("Say hello twice."));

    automations::act("nightly", AutomationAction::Delete, port).await.unwrap();
    assert!(
        automations::list(port)
            .await
            .unwrap()
            .automations
            .iter()
            .all(|a| a.id != "nightly")
    );
}

async fn workstream_agent_actions(backend: Backend) {
    let s = setup(backend, "mission_v2_actions");
    let (run, controls) = answering(PROCEED);
    let mut request = s.request(
        "Test. Spawn exactly one agent named Sleeper with this prompt: Run the shell command \
         `ping -n 200 127.0.0.1` with the Execute tool and wait for it to finish, then reply \
         DONE. After spawning it, end your turn without waiting.",
        AccessMode::FullAccess,
    );
    request.model_options.insert(
        zeron_proto::mission::MISSION_MODE_OPTION.into(),
        zeron_proto::mission::MISSION_V2.into(),
    );
    let mut stream = s.harness.run(request, run).await.unwrap();
    let deadline = tokio::time::Instant::now() + MISSION_TURN;
    let mut events = Vec::new();
    let mut agent: Option<String> = None;
    loop {
        let event = tokio::time::timeout_at(deadline, stream.next())
            .await
            .expect("timed out")
            .expect("stream ended early")
            .unwrap();
        let mut stopped = false;
        if let AgentEvent::MissionWorker {
            worker_session_id,
            event: inner,
        } = &event
        {
            match inner.as_ref() {
                // Busy with its command: the person renames it and stops it.
                AgentEvent::ToolCall { .. } if agent.is_none() => {
                    agent = Some(worker_session_id.clone());
                    for command in [
                        MissionCommand::RenameAgent {
                            agent_session_id: worker_session_id.clone(),
                            title: "Renamed Sleeper".into(),
                        },
                        MissionCommand::InterruptWorker {
                            worker_session_id: worker_session_id.clone(),
                        },
                    ] {
                        assert!(controls.turn.send_mission_command(command));
                    }
                }
                AgentEvent::Done { .. } if agent.as_ref() == Some(worker_session_id) => stopped = true,
                _ => {}
            }
        }
        events.push(event);
        if stopped {
            break;
        }
    }
    let agent = agent.expect("the agent ran a tool");
    let own = agent_events(&events, &agent);
    assert!(
        matches!(own.last(), Some(AgentEvent::Done { status: DoneStatus::Interrupted, .. })),
        "{:?}",
        own.last()
    );
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, AgentEvent::Error { message } if message.starts_with("Workstream:"))),
        "{events:?}"
    );
    let summary = session_summary(&s.home, &agent);
    assert_eq!(summary["title"], "Renamed Sleeper", "{summary}");
    assert_eq!(summary["isSessionTitleManuallySet"], true);
    ends(stream, controls).await;
}

/// The daemon a scenario's sessions live on (replay's fake one, or the live
/// scenario's own).
fn daemon_port(s: &Setup) -> u16 {
    s.env
        .iter()
        .find(|(k, _)| k == "ZERON_DROID_DAEMON_PORT")
        .map(|(_, v)| v.parse().unwrap())
        .expect("a scenario has its daemon")
}

/// `daemon.get_session_messages` of `session`, newest first: (role, text).
async fn messages_of(port: u16, session: &str) -> Vec<(String, String)> {
    let page = zeron_harness::droid::store::call(
        port,
        "daemon.get_session_messages",
        serde_json::json!({"sessionId": session, "limit": 100}),
    )
    .await
    .unwrap();
    page["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|m| {
            let text = match &m["content"] {
                serde_json::Value::String(t) => t.clone(),
                serde_json::Value::Array(parts) => parts
                    .iter()
                    .filter_map(|p| p["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n"),
                _ => String::new(),
            };
            (m["role"].as_str().unwrap_or_default().to_owned(), text)
        })
        .collect()
}

/// One turn of `prompt`, in `session` (a new session when None), in Spec mode
/// when `plan`. Answers (session id, the reply's text).
async fn say(s: &Setup, session: Option<&str>, prompt: &str, plan: bool) -> (String, String) {
    let (run, controls) = answering("Yes");
    let mut request = s.request(prompt, AccessMode::FullAccess);
    request.resume = session.map(str::to_owned);
    request.plan = plan;
    let mut stream = s.harness.run(request, run).await.unwrap();
    let events = turn(&mut stream).await;
    let (status, error, id) = done(&events);
    assert_eq!(status, DoneStatus::Completed, "{error:?}");
    let id = id.expect("the turn names its session");
    if let Some(expected) = session {
        assert_eq!(id, expected, "the turn continued the session it resumed");
    }
    ends(stream, controls).await;
    (id, text(&events))
}

/// The person's rewind: the messages it offers, then the fork Droid makes
/// before one of them. The fork holds the conversation before that message
/// and carries on from there; the source keeps all of it.
async fn rewind_forks_the_conversation_before_a_message(backend: Backend) {
    let s = setup(backend, "rewind");
    let port = daemon_port(&s);
    let (session, _) = say(&s, None, "Reply with exactly: ALPHA", false).await;
    say(&s, Some(&session), "Reply with exactly: BRAVO", false).await;
    let points = zeron_harness::droid::rewind_points_on(port, &session).await.unwrap();
    assert!(
        points.len() >= 2 && points.iter().any(|p| p.text.contains("ALPHA")),
        "the person's messages to rewind to: {points:?}"
    );
    let before = points.iter().find(|p| p.text.contains("BRAVO")).expect("BRAVO's message").message_id.clone();
    let forked = zeron_harness::droid::rewind_on(port, &session, &before, "Rewound").await.unwrap();
    assert_ne!(forked, session);
    let kept = messages_of(port, &forked).await;
    assert!(kept.iter().any(|(_, t)| t.contains("ALPHA")), "{kept:?}");
    assert!(!kept.iter().any(|(_, t)| t.contains("BRAVO")), "the rewound message is gone: {kept:?}");
    let (next, reply) = say(&s, Some(&forked), "Reply with the word you said last, and nothing else.", false).await;
    assert_eq!(next, forked);
    assert!(reply.contains("ALPHA") && !reply.contains("BRAVO"), "{reply}");
    assert!(messages_of(port, &session).await.iter().any(|(_, t)| t.contains("BRAVO")), "the source keeps its conversation");
}

/// `/create-skill`: Droid forks the session under Factory's skill-creation
/// title, the fork runs in Spec mode with the skill-creation message, and the
/// source keeps its conversation and skills.
async fn create_skill_forks_into_a_spec_session(backend: Backend) {
    let s = setup(backend, "create_skill");
    let port = daemon_port(&s);
    let (session, _) = say(&s, None, "Reply with exactly: READY", false).await;
    let skills = zeron_harness::droid::skill_files_on(port, &session).await.unwrap();
    let title = "[skill-creation] Skill Creation: Session";
    let fork = zeron_harness::droid::fork_session_on(port, &session, Some(title)).await.unwrap();
    assert_ne!(fork, session);
    let (answered, _) = say(
        &s,
        Some(&fork),
        "Create a reusable skill: Triage failing CI. Use when CI is red and the user asks for help.",
        true,
    )
    .await;
    assert_eq!(answered, fork);
    let forked = messages_of(port, &fork).await;
    assert!(forked.iter().any(|(_, t)| t.contains("READY")), "the fork has the conversation: {forked:?}");
    assert!(forked.iter().any(|(_, t)| t.contains("Triage failing CI")), "{forked:?}");
    let source = messages_of(port, &session).await;
    assert!(!source.iter().any(|(_, t)| t.contains("Triage failing CI")), "the source is untouched: {source:?}");
    // The fork keeps the session's skills, and may add the one it creates.
    let fork_skills = zeron_harness::droid::skill_files_on(port, &fork).await.unwrap();
    assert!(skills.iter().all(|skill| fork_skills.contains(skill)), "{skills:?} -> {fork_skills:?}");
    let listing = zeron_harness::droid::store::call(
        port,
        "daemon.list_available_sessions",
        serde_json::json!({"limit": 100, "includeArchived": true}),
    )
    .await
    .unwrap();
    let forked_title = listing["sessions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|s| s["sessionId"] == fork.as_str())
        .and_then(|s| s["title"].as_str().map(str::to_owned));
    assert_eq!(forked_title.as_deref(), Some(title), "{listing}");
}

/// `/handoff`: Droid summarizes the session into a new one. Its summary holds
/// what the conversation needs, and the source is left as it was.
async fn handoff_opens_a_summary_session(backend: Backend) {
    let s = setup(backend, "handoff");
    let port = daemon_port(&s);
    let (session, _) = say(&s, None, "Remember the codeword PLUM. Reply with exactly: NOTED", false).await;
    let handed = zeron_harness::droid::compact_session_on(port, &session, None, true).await.unwrap();
    let new = handed["newSessionId"].as_str().unwrap_or_default().to_owned();
    assert!(!new.is_empty() && new != session, "{handed}");
    let (answered, reply) = say(&s, Some(&new), "What codeword did I give you? Reply with just the codeword.", false).await;
    assert_eq!(answered, new);
    assert!(reply.contains("PLUM"), "the summary carries the codeword: {reply}");
    assert!(messages_of(port, &session).await.iter().any(|(_, t)| t.contains("NOTED")), "the source keeps its conversation");
}

/// Fork Session: a new, independent session holding the whole conversation so
/// far; what runs in one afterwards doesn't reach the other.
async fn fork_keeps_the_conversation_and_splits(backend: Backend) {
    let s = setup(backend, "fork");
    let port = daemon_port(&s);
    let (session, _) = say(&s, None, "Reply with exactly: FIRST", false).await;
    say(&s, Some(&session), "Reply with exactly: SECOND", false).await;
    let fork = zeron_harness::droid::fork_session_on(port, &session, Some("Fork of the conversation")).await.unwrap();
    assert_ne!(fork, session);
    let copied = messages_of(port, &fork).await;
    assert!(copied.iter().any(|(_, t)| t.contains("FIRST")) && copied.iter().any(|(_, t)| t.contains("SECOND")), "{copied:?}");
    say(&s, Some(&fork), "Reply with exactly: ONLY-FORK", false).await;
    assert!(messages_of(port, &fork).await.iter().any(|(_, t)| t.contains("ONLY-FORK")));
    assert!(!messages_of(port, &session).await.iter().any(|(_, t)| t.contains("ONLY-FORK")), "the source doesn't see the fork's turn");
}

/// Droid 1.27.0's default-off features this build turns on under Airgap Mode
/// (factory-deviations rows 250 and 251): on a daemon that serves its local
/// Context API, a workstream lead keeps shared context, its folder a space
/// that holds tasks, and its skills include those the pinned flags bring.
/// Droid 1.27.0 as Factory ships it offers none of these five under airgap.
/// Live only: the skills are the real daemon's.
async fn pinned_features_reach_a_workstream_lead(backend: Backend) {
    let s = setup(backend, "pins");
    let (run, controls) = answering(PROCEED);
    let mut request = s.request("Reply with exactly: READY. Use no tools.", AccessMode::FullAccess);
    request.model_options.insert(
        zeron_proto::mission::MISSION_MODE_OPTION.into(),
        zeron_proto::mission::MISSION_V2.into(),
    );
    let mut stream = s.harness.run(request, run).await.unwrap();
    let events = turn(&mut stream).await;
    let (status, error, lead) = done(&events);
    assert_eq!(status, DoneStatus::Completed, "{error:?}");
    let lead = lead.expect("the turn names the lead's session");
    let listed = zeron_harness::droid::store::call(daemon_port(&s), "daemon.list_skills", serde_json::json!({"sessionId": lead}))
        .await
        .unwrap();
    let names: Vec<&str> = listed["skills"].as_array().into_iter().flatten().filter_map(|skill| skill["name"].as_str()).collect();
    // shared-context: shared context on (mode.ts `usesLocalFolderOnly`);
    // cve-remediation and autoresearch: their pins, on shared context and
    // (autoresearch) the space's tasks; pr-risk-assessment: RiskAssessment's
    // pin; automation-memory: its pin and the lifted airgap veto.
    for skill in ["shared-context", "cve-remediation", "autoresearch", "pr-risk-assessment", "automation-memory"] {
        assert!(names.contains(&skill), "{skill} missing from the lead's skills: {names:?}");
    }
    ends(stream, controls).await;
}

/// A lead that asks the person to look at a doc in its shared folder
/// (`RequestAttention`, WorkstreamDocCollabM2): the session's state holds the
/// request as Droid keeps it (`setAttentionRequest`: path, the heading the
/// target named, the note), and clearing it empties the list. Live only.
async fn a_lead_asks_the_person_to_look_at_a_doc(backend: Backend) {
    let s = setup(backend, "attention");
    let port = daemon_port(&s);
    let (run, controls) = answering(PROCEED);
    let mut request = s.request("Reply with exactly: READY. Use no tools.", AccessMode::FullAccess);
    request.model_options.insert(
        zeron_proto::mission::MISSION_MODE_OPTION.into(),
        zeron_proto::mission::MISSION_V2.into(),
    );
    let mut stream = s.harness.run(request, run).await.unwrap();
    let events = turn(&mut stream).await;
    let (status, error, lead) = done(&events);
    assert_eq!(status, DoneStatus::Completed, "{error:?}");
    let lead = lead.expect("the turn names the lead's session");
    ends(stream, controls).await;
    let mut state = zeron_harness::droid::store::watch(port, &lead).await.unwrap();
    let space = zeron_harness::droid::workstreams_on(port)
        .await
        .unwrap()
        .into_iter()
        .find(|w| w.session_id == lead)
        .and_then(|w| w.space_id)
        .expect("the lead has a shared folder");
    zeron_harness::droid::SharedFolder::on(port)
        .add_text(&space, "plan.md", "# Plan\n\n## Steps\n\nShip the parser first.\n", None)
        .await
        .unwrap();
    say(
        &s,
        Some(&lead),
        "Call the RequestAttention tool exactly once, with target document:plan.md#steps and note \
         Please check the steps. Use no other tools, then reply with exactly: DONE.",
        false,
    )
    .await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    let request = loop {
        if let Some(request) = state.borrow().attention_requests.first().cloned() {
            break request;
        }
        tokio::time::timeout_at(deadline, state.changed()).await.expect("no doc request reached the session").unwrap();
    };
    assert_eq!(request.path, "plan.md", "{request:?}");
    assert_eq!(request.heading.as_ref().map(|h| h.slug.as_str()), Some("steps"), "{request:?}");
    assert!(request.note.contains("steps"), "{request:?}");
    zeron_harness::droid::store::clear_attention_request(port, &lead, &request.request_id).await.unwrap();
    while !state.borrow().attention_requests.is_empty() {
        tokio::time::timeout_at(deadline, state.changed()).await.expect("the request stayed after clearing").unwrap();
    }
}

/// A pull request the session opened is one of its artifacts: Droid's
/// Execute detector reads `gh pr create`'s printed URL (`detectCliCreations`,
/// session-artifacts/detectors.ts:1034), and the list reaches the session's
/// state both ways Droid sends it: a `settings_updated` to a window already
/// watching, and the `settings.artifacts` of a fresh load (the Artifacts
/// tab's data, apps/zgx/src/plugins/droid/artifacts.rs). The `gh` is the
/// scenario's own, answering as GitHub's CLI does without reaching it.
async fn a_pull_request_the_session_opened_is_its_artifact(backend: Backend) {
    let s = setup(backend, "artifacts");
    let port = daemon_port(&s);
    let gh = s.tools.join("gh");
    std::fs::write(
        &gh,
        "#!/bin/sh\nif [ \"$1 $2\" = \"pr create\" ]; then echo https://github.com/octo/demo/pull/12; exit 0; fi\nexit 1\n",
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let (run, controls) = answering(PROCEED);
    let mut stream = s.harness.run(s.request("Reply with exactly: READY. Use no tools.", AccessMode::FullAccess), run).await.unwrap();
    let events = turn(&mut stream).await;
    let (status, error, session) = done(&events);
    assert_eq!(status, DoneStatus::Completed, "{error:?}");
    let session = session.expect("the turn names its session");
    ends(stream, controls).await;
    let opened = |state: &zeron_proto::droid_session::DroidSessionState| {
        state.artifacts.iter().find(|a| a.kind == "pull_request" && a.url.ends_with("/octo/demo/pull/12")).cloned()
    };
    let mut watching = zeron_harness::droid::store::watch(port, &session).await.unwrap();
    assert!(watching.borrow().artifacts.is_empty(), "nothing yet: {:?}", watching.borrow().artifacts);
    say(
        &s,
        Some(&session),
        "Run exactly this command with the Execute tool: gh pr create --title Demo --body Demo \
         Then reply with exactly: DONE. Use no other tools.",
        false,
    )
    .await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    let pr = loop {
        if let Some(pr) = opened(&watching.borrow()) {
            break pr;
        }
        tokio::time::timeout_at(deadline, watching.changed()).await.expect("no artifact reached the watching window").unwrap();
    };
    assert_eq!((pr.provider.as_str(), pr.action.as_str(), pr.source.as_str()), ("github", "create", "tool"), "{pr:?}");
    // A window opening the session now loads it: Droid's answer carries the
    // list in its settings, which the store takes (store.rs's
    // `a_compaction_sets_the_cutoff_and_settings_keep_what_is_left_out`).
    // (Asked directly: this process's store already holds the session.)
    let loaded = zeron_harness::droid::store::call(port, "daemon.load_session", serde_json::json!({ "sessionId": session, "token": "airgapped-token" }))
        .await
        .unwrap();
    let listed = zeron_proto::droid_session::SessionArtifact::list(&loaded["settings"]["artifacts"]);
    assert!(listed.contains(&pr), "the load's settings carry it: {:?}", loaded["settings"]["artifacts"]);

    // An output: with `OutputsPanel` pinned, a document or image the agent
    // writes is the session's artifact too (`detectFileArtifacts`; a Markdown
    // file only when it is a spec, `isListedFile`), a local file by its
    // `file://` URL, which the desktop app 1.28.0 lists under its group.
    say(
        &s,
        Some(&session),
        "Use the Create tool to write a file named chart.svg in the current directory containing exactly: \
         <svg xmlns=\"http://www.w3.org/2000/svg\" width=\"1\" height=\"1\"/> Then reply with exactly: DONE.",
        false,
    )
    .await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    let file = loop {
        if let Some(f) = watching.borrow().artifacts.iter().find(|a| a.kind == "file").cloned() {
            break f;
        }
        tokio::time::timeout_at(deadline, watching.changed()).await.expect("no file reached the watching window").unwrap();
    };
    assert_eq!((file.provider.as_str(), file.action.as_str()), ("local", "create"), "{file:?}");
    assert!(file.url.starts_with("file://") && file.url.ends_with("/chart.svg"), "{file:?}");
}

macro_rules! both {
    ($($scenario:ident => $live:ident),+ $(,)?) => {$(
        #[tokio::test]
        async fn $scenario() {
            super::$scenario(super::Backend::Replay).await;
        }

        #[tokio::test]
        #[ignore = "real Droid: DROID_EXECUTABLE, DROID_LIVE_HOME, DROID_LIVE_MODEL; spends tokens"]
        async fn $live() {
            super::$scenario(super::Backend::Live).await;
        }
    )+};
}

mod run {
    both! {
        rewind_forks_the_conversation_before_a_message => live_rewind_forks_the_conversation_before_a_message,
        create_skill_forks_into_a_spec_session => live_create_skill_forks_into_a_spec_session,
        handoff_opens_a_summary_session => live_handoff_opens_a_summary_session,
        fork_keeps_the_conversation_and_splits => live_fork_keeps_the_conversation_and_splits,
    }

    both! {
        models_include_the_configured_model => live_models_include_the_configured_model,
        tools_run_and_the_session_resumes => live_tools_run_and_the_session_resumes,
        supervised_runs_ask_and_honor_the_answer => live_supervised_runs_ask_and_honor_the_answer,
        steers_join_the_turn_and_a_stop_keeps_the_runtime => live_steers_join_the_turn_and_a_stop_keeps_the_runtime,
        subagents_stream_into_their_chip => live_subagents_stream_into_their_chip,
        plan_mode_asks_before_implementing => live_plan_mode_asks_before_implementing,
        missions_run_with_live_workers => live_missions_run_with_live_workers,
    }

    #[tokio::test]
    #[ignore = "real Droid: DROID_EXECUTABLE, DROID_LIVE_HOME, DROID_LIVE_MODEL; spends tokens"]
    async fn live_pinned_features_reach_a_workstream_lead() {
        super::pinned_features_reach_a_workstream_lead(super::Backend::Live).await;
    }

    #[tokio::test]
    #[ignore = "real Droid: DROID_EXECUTABLE, DROID_LIVE_HOME, DROID_LIVE_MODEL; spends tokens"]
    async fn live_a_lead_asks_the_person_to_look_at_a_doc() {
        super::a_lead_asks_the_person_to_look_at_a_doc(super::Backend::Live).await;
    }

    #[tokio::test]
    #[ignore = "real Droid: DROID_EXECUTABLE, DROID_LIVE_HOME, DROID_LIVE_MODEL; spends tokens"]
    async fn live_a_pull_request_the_session_opened_is_its_artifact() {
        super::a_pull_request_the_session_opened_is_its_artifact(super::Backend::Live).await;
    }

    #[tokio::test]
    #[ignore = "real Droid: DROID_EXECUTABLE, DROID_LIVE_HOME, DROID_LIVE_MODEL; spends tokens"]
    async fn live_missions_v2_lead_relays_between_agents() {
        super::missions_v2_lead_relays_between_agents(super::Backend::Live).await;
    }

    #[tokio::test]
    #[ignore = "real Droid: DROID_EXECUTABLE, DROID_LIVE_HOME, DROID_LIVE_MODEL; spends tokens"]
    async fn live_workstream_agent_questions_reach_the_person() {
        super::workstream_agent_questions_reach_the_person(super::Backend::Live).await;
    }

    #[tokio::test]
    #[ignore = "real Droid: DROID_EXECUTABLE, DROID_LIVE_HOME, DROID_LIVE_MODEL; spends tokens"]
    async fn live_workstream_agents_stream_and_take_steering() {
        super::workstream_agents_stream_and_take_steering(super::Backend::Live).await;
    }

    #[tokio::test]
    #[ignore = "real Droid: DROID_EXECUTABLE, DROID_LIVE_HOME, DROID_LIVE_MODEL; spends tokens"]
    async fn live_session_store_follows_the_daemon() {
        super::session_store_follows_the_daemon(super::Backend::Live).await;
    }

    #[tokio::test]
    #[ignore = "real Droid: DROID_EXECUTABLE, DROID_LIVE_HOME, DROID_LIVE_MODEL; spends tokens"]
    async fn live_the_conversation_reads_from_the_daemon() {
        super::the_conversation_reads_from_the_daemon(super::Backend::Live).await;
    }

    #[tokio::test]
    #[ignore = "real Droid: DROID_EXECUTABLE, DROID_LIVE_HOME, DROID_LIVE_MODEL; spends tokens"]
    async fn live_droid_holds_the_queue() {
        super::droid_holds_the_queue(super::Backend::Live).await;
    }

    #[tokio::test]
    #[ignore = "real Droid: DROID_EXECUTABLE, DROID_LIVE_HOME, DROID_LIVE_MODEL; spends tokens"]
    async fn live_a_stop_pauses_the_queue() {
        super::a_stop_pauses_the_queue(super::Backend::Live).await;
    }

    #[tokio::test]
    #[ignore = "real Droid: DROID_EXECUTABLE, DROID_LIVE_HOME, DROID_LIVE_MODEL; spends tokens"]
    async fn live_a_stop_reaches_the_daemon_without_a_run() {
        super::a_stop_reaches_the_daemon_without_a_run(super::Backend::Live).await;
    }

    #[tokio::test]
    #[ignore = "real Droid: DROID_EXECUTABLE, DROID_LIVE_HOME"]
    async fn live_readiness_report_says_when_there_is_no_remote() {
        super::readiness_report_says_when_there_is_no_remote(super::Backend::Live).await;
    }

    #[tokio::test]
    #[ignore = "real Droid: DROID_EXECUTABLE, DROID_LIVE_HOME"]
    async fn live_automations_through_the_daemon() {
        super::automations_through_the_daemon(super::Backend::Live).await;
    }

    #[tokio::test]
    #[ignore = "real Droid: DROID_EXECUTABLE, DROID_LIVE_HOME, DROID_LIVE_MODEL; spends tokens"]
    async fn live_workstream_agents_run_as_their_own_chats() {
        super::workstream_agents_run_as_their_own_chats(super::Backend::Live).await;
    }

    #[tokio::test]
    #[ignore = "real Droid: DROID_EXECUTABLE, DROID_LIVE_HOME, DROID_LIVE_MODEL; spends tokens"]
    async fn live_workstream_agent_actions() {
        super::workstream_agent_actions(super::Backend::Live).await;
    }
}
