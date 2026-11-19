//! Droid subagents (the `Task` tool) on Zeron's subagent docs.
//!
//! A `Task` runs as a child session whose own stream never reaches the
//! parent's: the parent reports `child_session_available` (the child's id and
//! the spawning tool call), the spawn's result ("launched in background") and,
//! later, a completion message. The run listens to the child's session on
//! Droid's daemon, as the desktop app's Subagents panel does ([`DaemonChild`]),
//! into tagged [`AgentEvent::Subagent`] events (the engine routes them to the
//! child's doc and keeps the parent's spawn chip); its turn's end settles the
//! chip with a tagged `Done`.
use std::collections::HashSet;

use serde_json::Value;
use zeron_proto::AgentEvent;

use super::normalize::{OUTPUT_CAP, cap, content_text, string, tool_call};

/// Saved messages (oldest first, as the daemon's `get_session_messages`
/// pages turn them) as transcript events.
pub(super) fn transcript_events(messages: &[Value]) -> Vec<AgentEvent> {
    let mut transcript = Transcript;
    messages
        .iter()
        .flat_map(|message| transcript.message(message, string(message, "id")))
        .collect()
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
                // Its end names the child.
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

/// One child transcript's entries as (untagged) transcript events.
#[derive(Default)]
struct Transcript;

impl Transcript {
    /// A saved message. A reply's reasoning and text are named for its
    /// `id`, as when it streamed, so each message keeps its own parts, as
    /// the Factory desktop app keeps each loaded message whole.
    fn message(&mut self, message: &Value, id: &str) -> Vec<AgentEvent> {
        let blocks = message["content"].as_array().map(Vec::as_slice).unwrap_or_default();
        let mut events = Vec::new();
        match string(message, "role") {
            "user" | "tool" => {
                for block in blocks {
                    match string(block, "type") {
                        // The prompt into the child (and any later message
                        // to it). Droid's context injections are tagged
                        // blocks, not conversation.
                        "text" => {
                            let text = string(block, "text").trim();
                            if !text.is_empty() && !text.starts_with('<') {
                                let text = super::system_blocks::shown_user_text(text).into_owned();
                                events.push(AgentEvent::UserMessage { text });
                            }
                        }
                        "tool_result" => {
                            let id = string(block, "toolUseId");
                            if !id.is_empty() {
                                events.push(AgentEvent::ToolResult {
                                    id: id.into(),
                                    is_error: block["isError"] == true,
                                    output: content_text(&block["content"])
                                        .map(|text| cap(&text, OUTPUT_CAP)),
                                    diff: None,
                                    // A subagent's transcript names no tool
                                    // here to read a command's code from.
                                    exit_code: None,
                                    preview_paths: Vec::new(),
                                    image_payloads: Vec::new(),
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
    use zeron_proto::DoneStatus;

    fn untag(event: AgentEvent) -> (String, AgentEvent) {
        match event {
            AgentEvent::Subagent {
                parent_tool_use_id,
                event,
            } => (parent_tool_use_id, *event),
            other => panic!("untagged {other:?}"),
        }
    }

    /// A session's messages read as one history: prompts, replies, tools.
    #[test]
    fn saved_messages_read_as_history() {
        let messages = [
            json!({"role":"user","content":[{"type":"text","text":"Build it"}]}),
            json!({"id":"a1","role":"assistant","content":[{"type":"text","text":"On it"},{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"a.rs"}}]}),
            json!({"role":"tool","content":[{"type":"tool_result","toolUseId":"t1","content":"fn main"}]}),
            json!({"id":"a2","role":"assistant","content":[{"type":"text","text":"Done"},{"type":"text","text":"Really."}]}),
        ];
        let events = transcript_events(&messages);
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
