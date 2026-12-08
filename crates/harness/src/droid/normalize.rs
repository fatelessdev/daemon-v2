//! Droid session notifications → [`AgentEvent`]s.
//!
//! An assistant message streams per content block (`assistant_text_delta`,
//! `thinking_text_delta`), then arrives whole in a `create_message`. Text is
//! emitted as the suffix past what already went out, so the whole message
//! never repeats its deltas. A tool call's input streams in `tool_call`
//! notifications and is final in that same message, which is where its chip
//! is announced; its result is a `tool_result`.
//!
//! Not shown: user and system messages (the prompt itself, Droid's context
//! injections) and `AskUser`, whose questions reach the person directly.
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use zeron_proto::{AgentEvent, DoneStatus, TodoItem, TodoStatus, ToolCall, ToolDiff};

/// Tools whose own exchange carries the work: their chip would duplicate it.
const SHADOWED_TOOLS: &[&str] = &["AskUser"];
pub(super) const OUTPUT_CAP: usize = 16384;
const DIFF_CAP: usize = 65536;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Kind {
    Text,
    Thinking,
}

/// What went out of one message's text or thinking.
#[derive(Default)]
struct Emitted {
    text: String,
    last_block: Option<u64>,
}

#[derive(Default)]
pub(super) struct Normalizer {
    emitted: HashMap<(String, Kind), Emitted>,
    /// Each tool call's name and latest input, by id.
    inputs: HashMap<String, (String, Value)>,
    announced: HashSet<String>,
    finished: HashSet<String>,
}

impl Normalizer {
    pub fn reset(&mut self) {
        *self = Self::default();
    }

    /// An `assistant_text_delta` or `thinking_text_delta`.
    pub fn delta(&mut self, notification: &Value, thinking: bool) -> Vec<AgentEvent> {
        let message = string(notification, "messageId");
        let delta = string(notification, "textDelta");
        if message.is_empty() || delta.is_empty() {
            return vec![];
        }
        let kind = if thinking { Kind::Thinking } else { Kind::Text };
        let block = notification["blockIndex"].as_u64().unwrap_or(0);
        let entry = self.emitted.entry((message.into(), kind)).or_default();
        // Only the new text is touched: a long reply is thousands of deltas,
        // and copying all of it for each made the work grow with its square.
        let mut suffix = String::with_capacity(delta.len() + 2);
        // Blocks of one message are paragraphs, as the whole message joins them.
        if entry.last_block.is_some_and(|last| last != block) && !entry.text.is_empty() {
            suffix.push_str("\n\n");
        }
        entry.last_block = Some(block);
        suffix.push_str(delta);
        entry.text.push_str(&suffix);
        vec![
            AgentEvent::AssistantMessageStreaming {
                assistant_message_id: message.into(),
                reasoning: thinking,
            },
            if thinking {
                AgentEvent::ReasoningDelta { text: suffix }
            } else {
                AgentEvent::TextDelta { text: suffix }
            },
        ]
    }

    /// A `create_message`: an assistant message, whole.
    pub fn message(&mut self, message: &Value) -> Vec<AgentEvent> {
        if string(message, "role") != "assistant" {
            return vec![];
        }
        let id = string(message, "id");
        let blocks = message["content"].as_array().map(Vec::as_slice).unwrap_or_default();
        let joined = |kind: &str, field: &str| {
            blocks
                .iter()
                .filter(|b| string(b, "type") == kind)
                .map(|b| string(b, field))
                .filter(|t| !t.is_empty())
                .collect::<Vec<_>>()
                .join("\n\n")
        };
        let (thinking, text) = (joined("thinking", "thinking"), joined("text", "text"));
        let mut events = Vec::new();
        // The saved message is the record, which the Factory desktop app puts
        // in place of what streamed (`CREATE_MESSAGE` → `upsertMessage`):
        // when what streamed is not the start of it, what streamed comes off
        // and the saved message shows whole.
        let rewritten = [(Kind::Thinking, &thinking), (Kind::Text, &text)]
            .into_iter()
            .any(|(kind, saved)| {
                self.emitted
                    .get(&(id.to_owned(), kind))
                    .is_some_and(|went| !saved.starts_with(went.text.as_str()))
            });
        if rewritten {
            events.extend(self.retract(id));
        }
        events.extend(self.text(id, Kind::Thinking, &thinking));
        events.extend(self.text(id, Kind::Text, &text));
        for block in blocks.iter().filter(|b| string(b, "type") == "tool_use") {
            events.extend(self.tool_use(block));
        }
        events
    }

    /// Text past what already went out of `message`, named for the message
    /// as each of Droid's deltas carries its `messageId`, so its part is the
    /// message's own.
    fn text(&mut self, message: &str, kind: Kind, text: &str) -> Vec<AgentEvent> {
        if message.is_empty() || text.is_empty() {
            return vec![];
        }
        let entry = self.emitted.entry((message.into(), kind)).or_default();
        let Some(suffix) = text.strip_prefix(entry.text.as_str()) else {
            // Not a growth: `message` takes back what went out before this.
            return vec![];
        };
        if suffix.is_empty() {
            return vec![];
        }
        let suffix = suffix.to_owned();
        entry.text = text.into();
        vec![
            AgentEvent::AssistantMessageStreaming {
                assistant_message_id: message.into(),
                reasoning: kind == Kind::Thinking,
            },
            match kind {
                Kind::Text => AgentEvent::TextDelta { text: suffix },
                Kind::Thinking => AgentEvent::ReasoningDelta { text: suffix },
            },
        ]
    }

    /// `assistant_message_retracted`: the message comes off the transcript
    /// whole, as the Factory desktop app removes it from its store
    /// (`ASSISTANT_MESSAGE_RETRACTED` → `store.removeMessage`), and only when
    /// something of it was shown, as Factory redraws only then.
    pub fn retract(&mut self, message: &str) -> Option<AgentEvent> {
        let text = self.emitted.remove(&(message.to_owned(), Kind::Text));
        let thinking = self.emitted.remove(&(message.to_owned(), Kind::Thinking));
        (text.is_some() || thinking.is_some()).then(|| AgentEvent::AssistantMessageRetracted {
            assistant_message_id: message.into(),
        })
    }

    fn tool_use(&mut self, block: &Value) -> Vec<AgentEvent> {
        let id = string(block, "id");
        let name = string(block, "name");
        if id.is_empty() || self.announced.contains(id) {
            return vec![];
        }
        self.inputs
            .insert(id.into(), (name.into(), block["input"].clone()));
        if SHADOWED_TOOLS.contains(&name) {
            return vec![];
        }
        self.announced.insert(id.into());
        vec![AgentEvent::ToolCall {
            id: id.into(),
            call: tool_call(name, &block["input"]),
        }]
    }

    /// A `tool_call` notification: the input as streamed so far.
    pub fn tool_streaming(&mut self, notification: &Value) {
        let tool = &notification["toolUse"];
        let id = string(tool, "id");
        if !id.is_empty() && !self.announced.contains(id) {
            self.inputs
                .insert(id.into(), (string(tool, "name").into(), tool["input"].clone()));
        }
    }

    /// A `tool_result`. A call whose message never arrived is announced from
    /// its streamed input first, so no result is orphaned.
    /// A streamed tool call's name and input, by its tool use id.
    pub fn tool(&self, id: &str) -> Option<&(String, Value)> {
        self.inputs.get(id)
    }

    pub fn tool_result(&mut self, notification: &Value) -> Vec<AgentEvent> {
        let id = string(notification, "toolUseId");
        if id.is_empty() || !self.finished.insert(id.into()) {
            return vec![];
        }
        let (name, input) = self.inputs.get(id).cloned().unwrap_or_default();
        if SHADOWED_TOOLS.contains(&name.as_str()) {
            return vec![];
        }
        let mut events = Vec::new();
        if self.announced.insert(id.into()) {
            events.push(AgentEvent::ToolCall {
                id: id.into(),
                call: tool_call(&name, &input),
            });
        }
        events.push(result_event(
            id,
            &name,
            &input,
            notification["isError"] == true,
            &notification["content"],
        ));
        events
    }
}

/// A tool's result, as Zeron's parts take it.
pub(super) fn result_event(id: &str, name: &str, input: &Value, is_error: bool, content: &Value) -> AgentEvent {
    let text = content_text(content);
    let (output, exit_code) = match (name, text) {
        ("Execute", Some(text)) => command_result(&text),
        (_, text) => (text.map(|text| cap(&text, OUTPUT_CAP)), None),
    };
    AgentEvent::ToolResult {
        id: id.into(),
        is_error,
        output,
        diff: (!is_error).then(|| diff(name, input)).flatten(),
        exit_code,
        preview_paths: Vec::new(),
        image_payloads: Vec::new(),
    }
}

/// An Execute result as Zeron keeps a command's (`command_output_cap`: its
/// last bytes) with its exit code, which Droid's own text ends on
/// (`[Process exited with code N]`, execute-cli.ts). A command sent to the
/// background, or stopped before it exited, has none.
fn command_result(text: &str) -> (Option<String>, Option<i32>) {
    const MARK: &str = "[Process exited with code ";
    let trimmed = text.trim_end();
    let parsed = trimmed.rfind(MARK).and_then(|at| {
        let code = trimmed[at + MARK.len()..].strip_suffix(']')?.trim().parse::<i32>().ok()?;
        Some((code, trimmed[..at].trim_end()))
    });
    match parsed {
        Some((code, rest)) => (zeron_proto::command_output_cap(rest), Some(code)),
        None => (zeron_proto::command_output_cap(text), None),
    }
}

/// The card a streamed call shows, as its saved message will announce it
/// (none for tools whose own exchange carries the work).
pub(super) fn card(name: &str, input: &Value) -> Option<zeron_proto::ToolCall> {
    (!name.is_empty() && !SHADOWED_TOOLS.contains(&name)).then(|| tool_call(name, input))
}

/// How an `agent_turn_completed` reason reads: `(status, error)`. `error` is
/// what Droid reported while the turn ran; `stopping` means Zeron asked for
/// the stop.
pub(super) fn terminal(
    reason: &str,
    error: Option<String>,
    stopping: bool,
) -> (DoneStatus, Option<String>) {
    match reason {
        "completed" | "spec_handoff" => (DoneStatus::Completed, None),
        "cancelled" if stopping => (DoneStatus::Interrupted, None),
        "cancelled" => (DoneStatus::Interrupted, error),
        // The person refused an approval and Droid ended the turn there.
        "permission_rejected" => (DoneStatus::Interrupted, None),
        other => (
            DoneStatus::Errored,
            Some(error.unwrap_or_else(|| describe(other).into())),
        ),
    }
}

fn describe(reason: &str) -> &'static str {
    match reason {
        "model_usage_exhausted" => "The model's usage limit is exhausted.",
        "model_authentication_failed" => "The model provider rejected the credentials.",
        "model_request_rejected" => "The model provider rejected the request.",
        "model_provider_unreachable" => "The model provider is unreachable.",
        "model_provider_unavailable" => "The model provider is unavailable.",
        "model_rate_limited" => "The model provider is rate limiting requests.",
        "prompt_rejected" => "The prompt was rejected.",
        "process_exit" => "Droid exited during the turn.",
        "no_approver_available" => "Droid needed an approval that nobody could give.",
        "completion_persistence_failed" => "Droid could not save the turn.",
        "structured_output_missing"
        | "structured_output_invalid"
        | "structured_output_schema_invalid" => "Droid did not produce the requested output.",
        _ => "Droid ended the turn with an error.",
    }
}

fn arg<'a>(input: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|key| input[*key].as_str())
}

/// A Droid tool call as the chip Zeron renders. Droid's tools follow the
/// model family (`ApplyPatch` for OpenAI models, `Create`/`Edit` for the
/// rest); MCP tools are `<server>___<tool>`.
pub(super) fn tool_call(name: &str, input: &Value) -> ToolCall {
    let path = || arg(input, &["file_path", "path"]).unwrap_or("").to_owned();
    match name {
        "Execute" => ToolCall::Exec {
            command: arg(input, &["command"]).unwrap_or("").into(),
        },
        "Read" => ToolCall::ReadFile { path: path() },
        "Create" => ToolCall::WriteFile {
            path: path(),
            content: arg(input, &["content"]).map(str::to_owned),
        },
        "Edit" => ToolCall::EditFile {
            path: path(),
            old_string: arg(input, &["old_str", "old_string"]).map(str::to_owned),
            new_string: arg(input, &["new_str", "new_string"]).map(str::to_owned),
        },
        "MultiEdit" => ToolCall::EditFile {
            path: path(),
            old_string: None,
            new_string: None,
        },
        "ApplyPatch" => ToolCall::ApplyPatch {
            path: arg(input, &["input", "patch"])
                .and_then(|patch| patch_paths(patch).next())
                .map(str::to_owned),
        },
        "Grep" => ToolCall::Search {
            pattern: arg(input, &["pattern"]).unwrap_or("").into(),
            path: arg(input, &["path"]).map(str::to_owned),
        },
        "Glob" => ToolCall::Glob {
            pattern: match &input["patterns"] {
                Value::Array(patterns) => patterns
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", "),
                other => other.as_str().unwrap_or("").into(),
            },
        },
        "LS" => ToolCall::Glob {
            pattern: arg(input, &["directory_path", "path"]).unwrap_or("").into(),
        },
        "FetchUrl" => ToolCall::WebFetch {
            url: arg(input, &["url"]).unwrap_or("").into(),
            prompt: None,
        },
        "WebSearch" => ToolCall::WebSearch {
            query: arg(input, &["query"]).unwrap_or("").into(),
        },
        "TodoWrite" => ToolCall::Todo {
            items: todos(&input["todos"]),
        },
        // A subagent spawn: the `Agent: <description>` chip its transcript
        // binds to (see `subagent`).
        "Task" => ToolCall::Unknown {
            name: format!(
                "Agent: {}",
                [arg(input, &["description"]), arg(input, &["subagent_type"])]
                    .into_iter()
                    .flatten()
                    .map(str::trim)
                    .find(|label| !label.is_empty())
                    .unwrap_or("Droid subagent")
            ),
            input: Some(json!({"subagent_type": input["subagent_type"]})),
        },
        name => match name.split_once("___") {
            Some((server, tool)) if !server.is_empty() && !tool.is_empty() => ToolCall::Mcp {
                server: server.into(),
                tool: tool.into(),
                input: Some(input.clone()),
            },
            _ => ToolCall::Unknown {
                name: name.into(),
                input: (!input.is_null()).then(|| input.clone()),
            },
        },
    }
}

/// The files an `ApplyPatch` envelope touches.
fn patch_paths(patch: &str) -> impl Iterator<Item = &str> {
    patch.lines().filter_map(|line| {
        ["*** Update File: ", "*** Add File: ", "*** Delete File: "]
            .iter()
            .find_map(|prefix| line.strip_prefix(prefix))
            .map(str::trim)
    })
}

/// `TodoWrite` takes a list as numbered lines (`1. [in_progress] Read X`) or
/// as `{content, status}` items.
fn todos(raw: &Value) -> Vec<TodoItem> {
    let item = |text: &str, status: &str| {
        let text = text.trim();
        (!text.is_empty()).then(|| TodoItem::new(text, TodoStatus::parse(status)))
    };
    match raw {
        Value::String(lines) => lines
            .lines()
            .filter_map(|line| {
                let line = line.trim_start();
                let line = line
                    .trim_start_matches(|c: char| c.is_ascii_digit())
                    .trim_start_matches(['.', ')'])
                    .trim_start();
                match line.strip_prefix('[').and_then(|rest| rest.split_once(']')) {
                    Some((status, text)) => item(text, status.trim()),
                    None => item(line, ""),
                }
            })
            .collect(),
        Value::Array(items) => items
            .iter()
            .filter_map(|todo| {
                item(
                    arg(todo, &["content", "text", "description"])?,
                    string(todo, "status"),
                )
            })
            .collect(),
        _ => vec![],
    }
}

fn diff(name: &str, input: &Value) -> Option<ToolDiff> {
    let path = arg(input, &["file_path", "path"])?.to_owned();
    match name {
        "Edit" => Some(ToolDiff {
            path,
            old_text: arg(input, &["old_str", "old_string"]).map(|s| cap(s, DIFF_CAP)),
            new_text: cap(arg(input, &["new_str", "new_string"])?, DIFF_CAP),
            start_line: None,
            truncated: false,
            total_additions: None,
            total_deletions: None,
        }),
        "Create" => Some(ToolDiff {
            path,
            old_text: None,
            new_text: cap(arg(input, &["content"])?, DIFF_CAP),
            start_line: None,
            truncated: false,
            total_additions: None,
            total_deletions: None,
        }),
        _ => None,
    }
}

/// A tool result's text: a string, or the text blocks of a content list.
/// One of a child session's own notifications (a mission worker, a
/// workstream agent, a Task subagent on Droid's daemon) as transcript events
/// for the child's doc, and whether its turn ended. `None`: not transcript.
pub(super) fn child_events(norm: &mut Normalizer, n: &Value) -> Option<(Vec<AgentEvent>, bool)> {
    let events = match string(n, "type") {
        "create_message" => {
            let message = &n["message"];
            match string(message, "role") {
                "assistant" => norm.message(message),
                "user" if message["visibility"] != "llm_only" => {
                    let text = super::mission::user_text(&message["content"]);
                    if text.trim().is_empty() {
                        vec![]
                    } else {
                        let text = super::system_blocks::shown_user_text(&text).into_owned();
                        vec![AgentEvent::UserMessage { text }]
                    }
                }
                _ => vec![],
            }
        }
        kind @ ("assistant_text_delta" | "thinking_text_delta") => {
            norm.delta(n, kind == "thinking_text_delta")
        }
        "tool_call" => {
            norm.tool_streaming(n);
            vec![]
        }
        "tool_result" => norm.tool_result(n),
        "assistant_message_retracted" => norm.retract(string(n, "messageId")).into_iter().collect(),
        "agent_turn_completed" => {
            let (status, _) = terminal(string(n, "reason"), None, false);
            return Some((
                vec![AgentEvent::Done {
                    status,
                    result: None,
                    error: None,
                    session_id: None,
                }],
                true,
            ));
        }
        _ => return None,
    };
    Some((events, false))
}

pub(super) fn content_text(content: &Value) -> Option<String> {
    match content {
        Value::String(text) => Some(text.clone()),
        Value::Array(blocks) => {
            let text: Vec<&str> = blocks
                .iter()
                .filter(|b| string(b, "type") == "text")
                .map(|b| string(b, "text"))
                .collect();
            (!text.is_empty()).then(|| text.join("\n"))
        }
        _ => None,
    }
    .filter(|text| !text.is_empty())
}

pub(super) fn string<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("")
}

pub(super) fn cap(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.into();
    }
    let mut at = limit;
    while !text.is_char_boundary(at) {
        at -= 1;
    }
    format!("{}\n… [truncated]", &text[..at])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn delta(message: &str, block: u64, text: &str) -> Value {
        json!({"messageId": message, "blockIndex": block, "textDelta": text})
    }

    /// Each streamed piece as (its message, reasoning?, text), checking it
    /// went out named for its message.
    fn streamed(events: &[AgentEvent]) -> Vec<(String, bool, String)> {
        events
            .chunks(2)
            .map(|pair| match pair {
                [
                    AgentEvent::AssistantMessageStreaming {
                        assistant_message_id,
                        reasoning,
                    },
                    AgentEvent::TextDelta { text } | AgentEvent::ReasoningDelta { text },
                ] => (assistant_message_id.clone(), *reasoning, text.clone()),
                other => panic!("not a named delta: {other:?}"),
            })
            .collect()
    }

    fn piece(message: &str, reasoning: bool, text: &str) -> (String, bool, String) {
        (message.into(), reasoning, text.into())
    }

    #[test]
    fn text_streams_once_across_deltas_and_the_whole_message() {
        let mut n = Normalizer::default();
        let a = n.delta(&delta("m", 0, "Hel"), false);
        assert_eq!(streamed(&a), [piece("m", false, "Hel")]);
        n.delta(&delta("m", 0, "lo"), false);
        let whole = n.message(&json!({"id":"m","role":"assistant","content":[
            {"type":"text","text":"Hello!"}
        ]}));
        assert_eq!(streamed(&whole), [piece("m", false, "!")]);
        // A second message is its own, also when never streamed.
        let next = n.message(&json!({"id":"m2","role":"assistant","content":[
            {"type":"text","text":"Next"}
        ]}));
        assert_eq!(streamed(&next), [piece("m2", false, "Next")]);
        // User and system messages are not the reply.
        assert!(
            n.message(&json!({"id":"u","role":"user","content":[{"type":"text","text":"hi"}]}))
                .is_empty()
        );
    }

    #[test]
    fn a_saved_message_unlike_its_stream_replaces_it_whole() {
        let mut n = Normalizer::default();
        n.delta(&delta("m", 0, "Plan"), true);
        // A piece of the text never arrived.
        n.delta(&delta("m", 1, "Hello wld"), false);
        let saved = n.message(&json!({"id":"m","role":"assistant","content":[
            {"type":"thinking","thinking":"Plan"},
            {"type":"text","text":"Hello world"}
        ]}));
        assert!(matches!(
            &saved[0],
            AgentEvent::AssistantMessageRetracted { assistant_message_id } if assistant_message_id == "m"
        ));
        assert_eq!(
            streamed(&saved[1..]),
            [piece("m", true, "Plan"), piece("m", false, "Hello world")]
        );
        // What streamed matching the saved message takes nothing back.
        n.delta(&delta("k", 0, "Fine"), false);
        let saved = n.message(&json!({"id":"k","role":"assistant","content":[
            {"type":"text","text":"Fine."}
        ]}));
        assert_eq!(streamed(&saved), [piece("k", false, ".")]);
    }

    #[test]
    fn thinking_blocks_are_reasoning_paragraphs() {
        let mut n = Normalizer::default();
        let a = n.delta(&delta("m", 0, "Plan"), true);
        let b = n.delta(&delta("m", 1, "Then"), true);
        assert_eq!(streamed(&a), [piece("m", true, "Plan")]);
        assert_eq!(streamed(&b), [piece("m", true, "\n\nThen")]);
        // The whole message adds nothing new; an empty (encrypted-only)
        // block is not text.
        let whole = n.message(&json!({"id":"m","role":"assistant","content":[
            {"type":"thinking","thinking":"Plan"},
            {"type":"thinking","thinking":""},
            {"type":"thinking","thinking":"Then"},
        ]}));
        assert!(whole.is_empty());
    }

    #[test]
    fn tools_announce_from_the_message_and_end_with_their_result() {
        let mut n = Normalizer::default();
        let edit = json!({"file_path":"a.rs","old_str":"a","new_str":"b"});
        n.tool_streaming(&json!({"toolUse":{"id":"t","name":"Edit","input":{"file_path":"a.rs"}}}));
        let started = n.message(&json!({"id":"m","role":"assistant","content":[
            {"type":"tool_use","id":"t","name":"Edit","input":edit}
        ]}));
        assert!(matches!(&started[..], [AgentEvent::ToolCall { id, call: ToolCall::EditFile { path, .. } }]
            if id == "t" && path == "a.rs"));
        let done = n.tool_result(&json!({"toolUseId":"t","content":"ok","isError":false}));
        assert!(matches!(&done[..], [AgentEvent::ToolResult { output: Some(o), diff: Some(d), is_error: false, .. }]
            if o == "ok" && d.new_text == "b"));
        // A repeated result is not a second one.
        assert!(n.tool_result(&json!({"toolUseId":"t","content":"ok"})).is_empty());
        // A result whose message never came is announced from what streamed.
        n.tool_streaming(&json!({"toolUse":{"id":"x","name":"Execute","input":{"command":"ls"}}}));
        let orphan = n.tool_result(&json!({"toolUseId":"x","content":[{"type":"text","text":"a"}],"isError":true}));
        assert!(matches!(&orphan[..], [
            AgentEvent::ToolCall { call: ToolCall::Exec { command }, .. },
            AgentEvent::ToolResult { is_error: true, diff: None, .. },
        ] if command == "ls"));
        // An Execute keeps its output's tail and the exit code Droid states.
        n.tool_streaming(&json!({"toolUse":{"id":"e","name":"Execute","input":{"command":"make"}}}));
        let ran = n.tool_result(&json!({"toolUseId":"e","content":"built

[Process exited with code 2]","isError":true}));
        assert!(matches!(&ran[..], [_, AgentEvent::ToolResult { output: Some(o), exit_code: Some(2), .. }]
            if o == "built"));
        // AskUser's questions reach the person directly: no chip.
        let asked = n.message(&json!({"id":"m3","role":"assistant","content":[
            {"type":"tool_use","id":"q","name":"AskUser","input":{"questionnaire":"1. [question] ?"}}
        ]}));
        assert!(asked.is_empty());
        assert!(n.tool_result(&json!({"toolUseId":"q","content":"[answer] Red"})).is_empty());
    }

    #[test]
    fn droid_tools_map_to_typed_calls() {
        let todo = tool_call(
            "TodoWrite",
            &json!({"todos":"1. [completed] Read README\n2. [in_progress] Edit it\n3. [pending] Test"}),
        );
        let ToolCall::Todo { items } = todo else {
            panic!("todo")
        };
        assert_eq!(
            items.iter().map(|i| (i.text.as_str(), i.status())).collect::<Vec<_>>(),
            [
                ("Read README", TodoStatus::Completed),
                ("Edit it", TodoStatus::InProgress),
                ("Test", TodoStatus::Pending)
            ]
        );
        assert!(matches!(
            tool_call("ApplyPatch", &json!({"input":"*** Begin Patch\n*** Update File: C:\\a\\main.ts\n@@\n"})),
            ToolCall::ApplyPatch { path: Some(p) } if p == "C:\\a\\main.ts"
        ));
        assert!(matches!(tool_call("github___create_pr", &json!({})),
            ToolCall::Mcp { server, tool, .. } if server == "github" && tool == "create_pr"));
        let spawn = tool_call(
            "Task",
            &json!({"subagent_type":"explorer","description":"Read README","prompt":"long"}),
        );
        assert!(spawn.is_subagent_spawn());
        assert!(matches!(&spawn, ToolCall::Unknown { name, input: Some(input) }
            if name == "Agent: Read README" && input.get("prompt").is_none()));
        assert!(matches!(tool_call("Glob", &json!({"patterns":["*.rs","*.ts"]})),
            ToolCall::Glob { pattern } if pattern == "*.rs, *.ts"));
    }

    #[test]
    fn turn_reasons_map_to_done_statuses() {
        assert_eq!(
            terminal("completed", None, false),
            (DoneStatus::Completed, None)
        );
        assert_eq!(
            terminal("cancelled", Some("x".into()), true),
            (DoneStatus::Interrupted, None)
        );
        assert_eq!(
            terminal("permission_rejected", None, false),
            (DoneStatus::Interrupted, None)
        );
        assert_eq!(
            terminal("model_rate_limited", None, false).0,
            DoneStatus::Errored
        );
        assert_eq!(
            terminal("error", Some("429 Too Many Requests".into()), false),
            (DoneStatus::Errored, Some("429 Too Many Requests".into()))
        );
    }

    #[test]
    fn a_retraction_takes_back_the_message_by_its_id() {
        let mut norm = Normalizer::default();
        norm.delta(&json!({"messageId":"a","textDelta":"Hello"}), false);
        norm.delta(&json!({"messageId":"b","textDelta":"Half"}), false);
        assert!(matches!(
            norm.retract("b"),
            Some(AgentEvent::AssistantMessageRetracted { assistant_message_id }) if assistant_message_id == "b"
        ));
        // Gone, so a second retraction, or one of a message never shown, is nothing.
        assert!(norm.retract("b").is_none());
        assert!(norm.retract("c").is_none());
        // A retried attempt under the same id streams from the start again.
        let again = norm.delta(&json!({"messageId":"b","textDelta":"Whole"}), false);
        assert_eq!(streamed(&again), [piece("b", false, "Whole")]);
    }
}
