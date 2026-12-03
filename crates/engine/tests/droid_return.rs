//! A chat that returns to Droid after another provider resumes Droid's own
//! session and is handed only what was said meanwhile. Droid's replies reach
//! the chat's doc as copies the mirror writes (`droid-msg:<id>`), and the copy
//! of a turn's last reply can land after the turn's end recorded what Droid's
//! session had seen: Droid is never handed its own reply back as history.

use async_trait::async_trait;
use futures::{StreamExt, stream::BoxStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use zeron_doc::{MessagePart, MessageRole, MessageStatus, SessionMessageEntry};
use zeron_engine::{EngineCore, HarnessRegistry};
use zeron_harness::{Harness, HarnessError, RunControls};
use zeron_proto::{
    AgentEvent, DoneStatus, HarnessId, Model, ReasoningLevel, RunRequest, SandboxLevel, SessionStatus, SteeringMode,
};

type Seen = Arc<Mutex<Vec<RunRequest>>>;

/// A provider that records each request and answers in one session of its own.
struct Fake {
    id: HarnessId,
    session: &'static str,
    seen: Seen,
}

#[async_trait]
impl Harness for Fake {
    fn id(&self) -> HarnessId {
        self.id
    }
    fn display_name(&self) -> &str {
        self.session
    }
    fn supports_steering(&self) -> bool {
        false
    }
    fn steering_mode(&self) -> SteeringMode {
        SteeringMode::TurnBoundary
    }
    fn reasoning_levels(&self) -> &[ReasoningLevel] {
        &[]
    }
    async fn models(&self) -> Result<Vec<Model>, HarnessError> {
        Ok(vec![])
    }
    async fn run(
        &self,
        request: RunRequest,
        _: RunControls,
    ) -> Result<BoxStream<'static, Result<AgentEvent, HarnessError>>, HarnessError> {
        self.seen.lock().unwrap().push(request);
        let session = self.session.to_owned();
        Ok(futures::stream::iter(vec![
            Ok(AgentEvent::SessionStarted {
                harness: self.id,
                model: "m".into(),
                tools: vec![],
                cwd: "/tmp".into(),
                session_id: session.clone(),
                assistant_message_id: format!("{session}-a"),
            }),
            Ok(AgentEvent::TextDelta { text: format!("{session} answer") }),
            Ok(AgentEvent::Done { status: DoneStatus::Completed, result: None, error: None, session_id: Some(session) }),
        ])
        .boxed())
    }
}

const DROID: HarnessId = HarnessId::Droid;
const CODEX: HarnessId = HarnessId::Codex;

fn request(prompt: &str) -> RunRequest {
    RunRequest {
        code_mode: false,
        zeron_mcp_only: false,
        system_instructions: None,
        disable_native_subagents: false,
        mcp: None,
        prompt: prompt.into(),
        harness: None,
        model: None,
        reasoning: None,
        model_options: Default::default(),
        cwd: "/tmp".into(),
        sandbox: SandboxLevel::WorkspaceWrite,
        auto_approve: true,
        access: Default::default(),
        plan: false,
        resume: None,
        attachments: vec![],
        worktree: None,
        env: Default::default(),
        extra_mcp: Vec::new(),
    }
}

/// One turn on `harness`; the request it received.
async fn turn(core: &EngineCore, seen: &Seen, harness: HarnessId, prompt: &str, message: &str) -> RunRequest {
    let before = seen.lock().unwrap().len();
    let mut sent = request(prompt);
    sent.harness = Some(harness);
    core.sessions.dispatch("main", harness, sent, Some(message.into())).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while seen.lock().unwrap().len() <= before
            || core
                .sessions
                .session_status("main")
                .is_some_and(|s| matches!(s.status, SessionStatus::Working | SessionStatus::AwaitingInput))
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("turn settles");
    // The row write rides the Done event; let it land.
    tokio::time::sleep(Duration::from_millis(20)).await;
    seen.lock().unwrap()[before].clone()
}

#[tokio::test]
async fn a_return_to_droid_is_not_handed_droids_own_reply() {
    let dir = tempfile::tempdir().unwrap();
    let seen: Seen = Arc::default();
    let registry = HarnessRegistry::new();
    for (id, session) in [(DROID, "droid-1"), (CODEX, "codex-1")] {
        registry.register(Arc::new(Fake { id, session, seen: seen.clone() }));
    }
    let core = EngineCore::assemble(dir.path(), Arc::new(registry), DROID, None).unwrap();
    core.workspace.create_chat("main", None, Some(&core.device_id), None, Some("/tmp".into())).unwrap();

    turn(&core, &seen, DROID, "Remember PINEAPPLE", "u1").await;
    turn(&core, &seen, CODEX, "Which fruit?", "u2").await;
    let back = turn(&core, &seen, DROID, "Back to you", "u3").await;
    assert_eq!(back.resume.as_deref(), Some("droid-1"), "Droid resumes its own session");

    // The mirror's copy of Droid's last reply lands after the turn ended.
    core.doc_host
        .open("main")
        .unwrap()
        .doc()
        .push_message(&SessionMessageEntry {
            id: "droid-msg:m9".into(),
            role: MessageRole::Assistant,
            parts: vec![MessagePart::Text { id: "t0@m9".into(), text: "DROID LATE REPLY".into() }],
            created_at: 0,
            device_id: "host".into(),
            status: Some(MessageStatus::Complete),
            continuation_of: None,
            duration_ms: None,
        })
        .unwrap();

    // Codex missed Droid's turn: it is handed the copy.
    let codex = turn(&core, &seen, CODEX, "Your turn", "u4").await;
    assert_eq!(codex.resume.as_deref(), Some("codex-1"));
    assert!(codex.prompt.contains("DROID LATE REPLY"), "{}", codex.prompt);

    // Droid's own session holds it already: only Codex's turn is new to it.
    let again = turn(&core, &seen, DROID, "And again", "u5").await;
    assert_eq!(again.resume.as_deref(), Some("droid-1"));
    assert!(again.prompt.contains("Your turn"), "{}", again.prompt);
    assert!(again.prompt.contains("codex-1 answer"), "{}", again.prompt);
    assert!(!again.prompt.contains("DROID LATE REPLY"), "Droid was handed its own reply: {}", again.prompt);
    assert!(again.prompt.ends_with("And again"), "{}", again.prompt);
}
