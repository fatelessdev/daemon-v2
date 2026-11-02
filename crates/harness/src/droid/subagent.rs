//! Droid subagents (the `Task` tool) on Zeron's subagent docs.
//!
//! A `Task` runs as a child session whose own stream never reaches the
//! parent's wire: the parent reports `child_session_available` (the child's
//! id and the spawning tool call), the spawn's result ("launched in
//! background") and, later, a completion message. The child's transcript is
//! its Droid session file, `<factory home>/sessions/<cwd slug>/<child>.jsonl`,
//! appended as the child works. Each bound child is tailed into tagged
//! [`AgentEvent::Subagent`] events (the engine routes them to the child's
//! doc and keeps the parent's spawn chip), and the child's own
//! `agent_turn_outcome` record settles the chip with a tagged `Done`. The
//! file format is Droid's private one: every parse fails soft.
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use zeron_proto::{AgentEvent, DoneStatus};

use super::normalize::{OUTPUT_CAP, cap, content_text, string, terminal, tool_call};
use crate::HarnessError;
use crate::jsonl_tail::TailReader;

/// Droid appends at message granularity: sub-second polling reads live.
const TAIL_POLL: Duration = Duration::from_millis(250);

type Events = mpsc::Sender<Result<AgentEvent, HarnessError>>;

pub(super) struct Subagents {
    event_tx: Events,
    sessions: PathBuf,
    bound: HashSet<String>,
    /// Cancelled when the runtime ends: a child cannot outlive its Droid.
    stop: CancellationToken,
}

impl Subagents {
    pub fn new(event_tx: Events, run_env: &BTreeMap<String, String>) -> Self {
        Self {
            event_tx,
            sessions: super::factory_home(run_env).join("sessions"),
            bound: HashSet::new(),
            stop: CancellationToken::new(),
        }
    }

    /// `child_session_available`: tail `child` into the doc of the chip
    /// `tool_use` announced. The wire's id becomes a file name, so only a
    /// session id (a UUID) is taken (zeronsh/zeron#1131).
    pub fn bind(&mut self, child: &str, tool_use: &str) {
        if uuid::Uuid::parse_str(child).is_err()
            || tool_use.is_empty()
            || !self.bound.insert(child.into())
        {
            return;
        }
        tokio::spawn(tail(
            self.event_tx.clone(),
            self.sessions.clone(),
            child.into(),
            tool_use.into(),
            self.stop.child_token(),
        ));
    }

    /// Settle every live tail: the runtime (and the children in it) ended.
    pub fn stop(&self) {
        self.stop.cancel();
    }
}

/// The child's transcript, found by id one level under the sessions root —
/// scanning avoids re-deriving Droid's cwd slug, and the child's cwd can
/// differ from the parent's.
fn locate(sessions: &Path, child: &str) -> Option<PathBuf> {
    let name = format!("{child}.jsonl");
    std::fs::read_dir(sessions)
        .ok()?
        .flatten()
        .map(|dir| dir.path().join(&name))
        .find(|candidate| candidate.is_file())
}

async fn tail(
    event_tx: Events,
    sessions: PathBuf,
    child: String,
    parent: String,
    stop: CancellationToken,
) {
    let send = |event: AgentEvent| {
        let event_tx = event_tx.clone();
        let parent = parent.clone();
        async move {
            event_tx
                .send(Ok(AgentEvent::Subagent {
                    parent_tool_use_id: parent,
                    event: Box::new(event),
                }))
                .await
                .is_ok()
        }
    };
    let mut reader: Option<TailReader> = None;
    let mut transcript = Transcript;
    // The transcript is rendered only once its header names this child
    // (and, when it records one, this spawning call), as zeronsh/zeron#1131
    // checks; older headers name no call.
    let mut verified: Option<bool> = None;
    loop {
        let stopping = stop.is_cancelled();
        if reader.is_none() {
            reader = locate(&sessions, &child).map(TailReader::new);
        }
        for entry in reader.as_mut().map(TailReader::read_new).unwrap_or_default() {
            if verified.is_none() && entry["type"] == "session_start" {
                let call = entry["callingToolUseId"].as_str();
                verified = Some(entry["id"] == child.as_str() && call.is_none_or(|c| c == parent));
            }
            if verified == Some(false) {
                return;
            }
            let (events, outcome) = transcript.entry(&entry);
            for event in events {
                if !send(event).await {
                    return;
                }
            }
            if let Some((status, error)) = outcome {
                send(done(status, error, &child)).await;
                return;
            }
        }
        if stopping {
            send(done(DoneStatus::Interrupted, None, &child)).await;
            return;
        }
        tokio::select! {
            _ = tokio::time::sleep(TAIL_POLL) => {}
            // One more read after the stop: the last flush may be pending.
            _ = stop.cancelled() => {}
        }
    }
}

/// A finished session's transcript as untagged events, read once from its
/// file (`None` when there is none): user prompts, then each reply's
/// reasoning, text and tool calls.
pub(super) fn history(sessions: &Path, session: &str) -> Option<Vec<AgentEvent>> {
    let mut reader = TailReader::new(locate(sessions, session)?);
    let mut transcript = Transcript;
    let mut events = Vec::new();
    for entry in reader.read_new() {
        events.extend(transcript.entry(&entry).0);
    }
    Some(events)
}

/// A Task child on Droid's daemon, which the parent's run listens to as the
/// desktop app's Subagents panel does: its history comes with the load
/// (`load_session`'s `session.messages`), then its own notifications stream
/// live, both into the doc of the chip that spawned it.
pub(super) struct DaemonChild {
    session: String,
    pub tool_use: String,
    norm: super::normalize::Normalizer,
    history: Transcript,
    /// Messages already shown, by id: the history and the live stream meet.
    seen: HashSet<String>,
}

impl DaemonChild {
    pub fn new(session: &str, tool_use: &str) -> Self {
        Self {
            session: session.into(),
            tool_use: tool_use.into(),
            norm: Default::default(),
            history: Transcript,
            seen: HashSet::new(),
        }
    }

    /// The child's messages so far, from its `load_session` answer.
    pub fn loaded(&mut self, loaded: &Value) -> Vec<AgentEvent> {
        let mut events = Vec::new();
        for message in loaded["session"]["messages"].as_array().into_iter().flatten() {
            let id = string(message, "id");
            if !id.is_empty() && !self.seen.insert(id.into()) {
                continue;
            }
            events.extend(self.history.message(message, id));
        }
        self.tag(events)
    }

    /// One of the child's notifications; `true` once its turn has ended.
    pub fn notification(&mut self, n: &Value) -> (Vec<AgentEvent>, bool) {
        if string(n, "type") == "create_message" {
            let id = string(&n["message"], "id");
            if !id.is_empty() && !self.seen.insert(id.into()) {
                return (vec![], false);
            }
        }
        match super::normalize::child_events(&mut self.norm, n) {
            Some((mut events, ended)) => {
                // Its end names the child, as a tailed child's does.
                for event in &mut events {
                    if let AgentEvent::Done { session_id, .. } = event {
                        *session_id = Some(self.session.clone());
                    }
                }
                (self.tag(events), ended)
            }
            None => (vec![], false),
        }
    }

    fn tag(&self, events: Vec<AgentEvent>) -> Vec<AgentEvent> {
        events
            .into_iter()
            .map(|event| AgentEvent::Subagent {
                parent_tool_use_id: self.tool_use.clone(),
                event: Box::new(event),
            })
            .collect()
    }
}

fn done(status: DoneStatus, error: Option<String>, child: &str) -> AgentEvent {
    AgentEvent::Done {
        status,
        result: None,
        error,
        session_id: Some(child.into()),
    }
}

/// One child transcript's entries as (untagged) transcript events.
#[derive(Default)]
struct Transcript;

impl Transcript {
    /// The events for `entry`, and the child's outcome once it ends.
    fn entry(&mut self, entry: &Value) -> (Vec<AgentEvent>, Option<(DoneStatus, Option<String>)>) {
        match string(entry, "type") {
            "agent_turn_outcome" => (vec![], Some(terminal(string(entry, "reason"), None, false))),
            "message" => (self.message(&entry["message"], string(entry, "id")), None),
            _ => (vec![], None),
        }
    }

    /// A saved message. A reply's reasoning and text are named for its
    /// `id`, as when it streamed, so each message keeps its own parts, as
    /// the Factory desktop app keeps each loaded message whole.
    fn message(&mut self, message: &Value, id: &str) -> Vec<AgentEvent> {
        let blocks = message["content"].as_array().map(Vec::as_slice).unwrap_or_default();
        let mut events = Vec::new();
        match string(message, "role") {
            "user" => {
                for block in blocks {
                    match string(block, "type") {
                        // The prompt into the child (and any later message
                        // to it). Droid's context injections are tagged
                        // blocks, not conversation.
                        "text" => {
                            let text = string(block, "text").trim();
                            if !text.is_empty() && !text.starts_with('<') {
                                events.push(AgentEvent::UserMessage { text: text.into() });
                            }
                        }
                        "tool_result" => {
                            let id = string(block, "tool_use_id");
                            if !id.is_empty() {
                                events.push(AgentEvent::ToolResult {
                                    id: id.into(),
                                    is_error: block["is_error"] == true,
                                    output: content_text(&block["content"])
                                        .map(|text| cap(&text, OUTPUT_CAP)),
                                    diff: None,
                                });
                            }
                        }
                        _ => {}
                    }
                }
            }
            "assistant" => {
                let mut wrote_text = false;
                let named = |reasoning: bool| {
                    (!id.is_empty()).then(|| AgentEvent::AssistantMessageStreaming {
                        assistant_message_id: id.into(),
                        reasoning,
                    })
                };
                for block in blocks {
                    match string(block, "type") {
                        "thinking" => {
                            let text = string(block, "thinking").trim();
                            if !text.is_empty() {
                                events.extend(named(true));
                                events.push(AgentEvent::ReasoningDelta {
                                    text: format!("{text}\n\n"),
                                });
                            }
                        }
                        "text" => {
                            let text = string(block, "text");
                            if !text.trim().is_empty() {
                                // Blocks of one message are its paragraphs.
                                let separator = if wrote_text { "\n\n" } else { "" };
                                wrote_text = true;
                                events.extend(named(false));
                                events.push(AgentEvent::TextDelta {
                                    text: format!("{separator}{text}"),
                                });
                            }
                        }
                        "tool_use" => {
                            let id = string(block, "id");
                            if !id.is_empty() {
                                events.push(AgentEvent::ToolCall {
                                    id: id.into(),
                                    call: tool_call(string(block, "name"), &block["input"]),
                                });
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
        events
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write as _;
    use zeron_proto::ToolCall;

    fn untag(event: AgentEvent) -> (String, AgentEvent) {
        match event {
            AgentEvent::Subagent {
                parent_tool_use_id,
                event,
            } => (parent_tool_use_id, *event),
            other => panic!("untagged {other:?}"),
        }
    }

    /// A whole session file reads as one history: prompts, replies, tools.
    #[test]
    fn a_session_file_reads_as_history() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("-C-work");
        std::fs::create_dir_all(&dir).unwrap();
        let lines = [
            json!({"type":"message","message":{"role":"user","content":[{"type":"text","text":"Build it"}]}}),
            json!({"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"text","text":"On it"},{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"a.rs"}}]}}),
            json!({"type":"message","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"fn main"}]}}),
            json!({"type":"message","id":"a2","message":{"role":"assistant","content":[{"type":"text","text":"Done"},{"type":"text","text":"Really."}]}}),
        ];
        let body: String = lines.iter().map(|l| format!("{l}\n")).collect();
        std::fs::write(dir.join("s1.jsonl"), body).unwrap();
        let events = history(home.path(), "s1").unwrap();
        let named = |event: &AgentEvent, id: &str| {
            matches!(event, AgentEvent::AssistantMessageStreaming { assistant_message_id, reasoning: false } if assistant_message_id == id)
        };
        assert!(matches!(&events[0], AgentEvent::UserMessage { text } if text == "Build it"));
        assert!(named(&events[1], "a1"));
        assert!(matches!(&events[2], AgentEvent::TextDelta { text } if text == "On it"));
        assert!(matches!(&events[3], AgentEvent::ToolCall { id, .. } if id == "t1"));
        assert!(matches!(&events[4], AgentEvent::ToolResult { id, .. } if id == "t1"));
        // The reply continues after its tool as its own message, whose
        // blocks are its paragraphs.
        assert!(named(&events[5], "a2"));
        assert!(matches!(&events[6], AgentEvent::TextDelta { text } if text == "Done"));
        assert!(named(&events[7], "a2"));
        assert!(matches!(&events[8], AgentEvent::TextDelta { text } if text == "\n\nReally."));
        assert!(history(home.path(), "absent").is_none());
    }

    #[tokio::test]
    async fn a_child_transcript_streams_to_its_chip_and_settles_on_its_outcome() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join(".factory").join("sessions").join("-C-work");
        std::fs::create_dir_all(&dir).unwrap();
        let (tx, mut rx) = mpsc::channel(64);
        let env = BTreeMap::from([(
            "FACTORY_HOME_OVERRIDE".to_owned(),
            home.path().to_string_lossy().into_owned(),
        )]);
        let mut subagents = Subagents::new(tx, &env);
        let child = "6f0c2a8e-4b1d-4c7a-9e35-1d2f3a4b5c6d";
        subagents.bind(child, "call_task");
        subagents.bind(child, "call_task");
        // The file appears after the bind, a record at a time.
        tokio::time::sleep(Duration::from_millis(50)).await;
        let mut file = std::fs::File::create(dir.join(format!("{child}.jsonl"))).unwrap();
        for line in [
            json!({"type":"session_start","id":child,"callingToolUseId":"call_task"}),
            json!({"type":"message","message":{"role":"user","content":[
                {"type":"text","text":"<system-reminder>skills</system-reminder>"}]}}),
            json!({"type":"message","message":{"role":"user","content":[
                {"type":"text","text":"Read README and report its first line."}]}}),
            json!({"type":"message","message":{"role":"assistant","content":[
                {"type":"tool_use","id":"r1","name":"Read","input":{"file_path":"README.md"}}]}}),
            json!({"type":"message","message":{"role":"user","content":[
                {"type":"tool_result","tool_use_id":"r1","is_error":false,"content":"# probe"}]}}),
            json!({"type":"message","message":{"role":"assistant","content":[
                {"type":"text","text":"# probe"}]}}),
            json!({"type":"agent_turn_outcome","turnId":"t","reason":"completed","resultKind":"text"}),
        ] {
            writeln!(file, "{line}").unwrap();
        }
        let mut events = Vec::new();
        while let Some(event) = rx.recv().await {
            let (parent, event) = untag(event.unwrap());
            assert_eq!(parent, "call_task");
            let done = matches!(event, AgentEvent::Done { .. });
            events.push(event);
            if done {
                break;
            }
        }
        assert!(matches!(&events[0], AgentEvent::UserMessage { text } if text.starts_with("Read README")));
        assert!(matches!(&events[1], AgentEvent::ToolCall { call: ToolCall::ReadFile { path }, .. } if path == "README.md"));
        assert!(matches!(&events[2], AgentEvent::ToolResult { output: Some(o), .. } if o == "# probe"));
        assert!(matches!(&events[3], AgentEvent::TextDelta { text } if text == "# probe"));
        assert!(matches!(&events[4], AgentEvent::Done { status: DoneStatus::Completed, session_id: Some(id), .. } if id == child));
        assert_eq!(events.len(), 5, "the second bind started no second tail");
    }

    #[tokio::test]
    async fn stopping_the_runtime_settles_unfinished_children() {
        let home = tempfile::tempdir().unwrap();
        let (tx, mut rx) = mpsc::channel(8);
        let env = BTreeMap::from([(
            "FACTORY_HOME_OVERRIDE".to_owned(),
            home.path().to_string_lossy().into_owned(),
        )]);
        let mut subagents = Subagents::new(tx, &env);
        subagents.bind("0d6c1e2f-3a4b-4c5d-8e9f-a0b1c2d3e4f5", "call_task");
        subagents.stop();
        let (_, event) = untag(rx.recv().await.unwrap().unwrap());
        assert!(matches!(event, AgentEvent::Done { status: DoneStatus::Interrupted, .. }));
    }

    #[test]
    fn a_daemon_child_shows_its_history_then_streams_without_repeats() {
        let mut child = DaemonChild::new("c-1", "spawn-1");
        let loaded = json!({"session": {"messages": [
            {"id": "m1", "role": "user", "content": [{"type": "text", "text": "Read README.md"}]},
        ]}});
        let history: Vec<_> = child.loaded(&loaded).into_iter().map(untag).collect();
        assert!(matches!(&history[..], [(tool, AgentEvent::UserMessage { text })] if tool == "spawn-1" && text == "Read README.md"));
        // The same message arriving live is not shown twice.
        let again = json!({"type": "create_message", "message": {"id": "m1", "role": "user",
            "content": [{"type": "text", "text": "Read README.md"}]}});
        assert!(child.notification(&again).0.is_empty());
        let (events, ended) = child.notification(&json!({"type": "agent_turn_completed", "reason": "completed"}));
        assert!(ended);
        assert!(matches!(&events.into_iter().map(untag).collect::<Vec<_>>()[..],
            [(_, AgentEvent::Done { status: DoneStatus::Completed, session_id: Some(s), .. })] if s == "c-1"));
    }
}
