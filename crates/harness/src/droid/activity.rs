//! What a workstream agent is doing now, named from its latest messages as
//! the Factory desktop app names it on the roster (`Nkt`, `u7r`, `l7r`,
//! `$wn`, `c7r`; R:199640-199820): the last of its latest assistant message
//! (a tool, thinking, or text), counted over its last eight messages.
//!
//! - read or search: "Reading 3 files", "Exploring 2 searches", or both;
//! - write: "Making 2 file changes"; a command: "Running 1 command";
//! - `FetchUrl`: "Reading webpage"; `TodoWrite`: "Planning";
//! - thinking: "Thinking"; text: "Writing response"; else "Working".
//!
//! `Script` and `WaitForScript` calls don't count (`Okt`). A streamed call
//! waits in a pending assistant message until Droid saves the real one, as
//! the app's store keeps it (`pendingAssistantMessageId`).
use serde_json::{Value, json};

/// Messages the line reads (`Yje`).
const WINDOW: usize = 8;
const PENDING: &str = "\u{0}pending";

/// An agent's latest messages.
#[derive(Debug, Default, Clone)]
pub struct Recent {
    messages: Vec<(String, Value)>,
}

impl Recent {
    /// A saved message (`create_message`), in place of what streamed.
    pub fn upsert(&mut self, message: &Value) {
        let Some(id) = message["id"].as_str().filter(|id| !id.is_empty()) else {
            return;
        };
        if message["role"] == "assistant" {
            self.messages.retain(|(m, _)| m != PENDING);
        }
        match self.messages.iter_mut().find(|(m, _)| m == id) {
            Some((_, stored)) => *stored = message.clone(),
            None => self.messages.push((id.to_owned(), message.clone())),
        }
        self.trim();
    }

    /// Text or thinking streaming into `message_id`.
    pub fn delta(&mut self, message_id: &str, thinking: bool) {
        if message_id.is_empty() {
            return;
        }
        let block = if thinking { json!({"type": "thinking", "thinking": "…"}) } else { json!({"type": "text", "text": "…"}) };
        match self.messages.iter_mut().find(|(m, _)| m == message_id) {
            Some((_, stored)) => {
                let kind = block["type"].clone();
                if let Some(content) = stored["content"].as_array_mut()
                    && !content.last().is_some_and(|b| b["type"] == kind)
                {
                    content.push(block);
                }
            }
            None => {
                self.messages.push((message_id.to_owned(), json!({"id": message_id, "role": "assistant", "content": [block]})));
                self.trim();
            }
        }
    }

    /// A call streaming before its message is saved (`tool_call`).
    pub fn tool_call(&mut self, tool: &Value) {
        let block = json!({"type": "tool_use", "id": tool["id"], "name": tool["name"]});
        match self.messages.iter_mut().find(|(m, _)| m == PENDING) {
            Some((_, stored)) => {
                if let Some(content) = stored["content"].as_array_mut()
                    && !content.iter().any(|b| b["id"] == tool["id"])
                {
                    content.push(block);
                }
            }
            None => {
                self.messages.push((PENDING.to_owned(), json!({"role": "assistant", "content": [block]})));
                self.trim();
            }
        }
    }

    fn trim(&mut self) {
        let over = self.messages.len().saturating_sub(WINDOW);
        self.messages.drain(..over);
    }

    /// The line, or `None` before the agent has said anything (`Nkt`).
    pub fn latest(&self) -> Option<String> {
        let counts = Counts::of(&self.messages);
        for (_, message) in self.messages.iter().rev() {
            if message["role"] != "assistant" {
                continue;
            }
            let content = message["content"].as_array().map(Vec::as_slice).unwrap_or_default();
            if !content.is_empty() && content.iter().all(scripted) {
                continue;
            }
            return Some(match step(content) {
                Some(step) => step.words(&counts),
                None => "Working".to_owned(),
            });
        }
        None
    }
}

/// A `Script` call, which the line passes over (`oYt`).
fn scripted(block: &Value) -> bool {
    block["type"] == "tool_use" && matches!(block["name"].as_str(), Some("Script" | "WaitForScript"))
}

enum Step {
    Tool(String),
    Plan,
    Thinking,
    Responding,
}

/// The last thing in an assistant message (`u7r`).
fn step(content: &[Value]) -> Option<Step> {
    for block in content.iter().rev() {
        match block["type"].as_str() {
            Some("tool_use") if scripted(block) => continue,
            Some("tool_use") => {
                let name = block["name"].as_str().unwrap_or_default();
                return Some(if name == "TodoWrite" { Step::Plan } else { Step::Tool(name.to_owned()) });
            }
            Some("text") if block["text"].as_str().is_some_and(|t| !t.trim().is_empty()) => {
                return Some(Step::Responding);
            }
            Some("thinking") => return Some(Step::Thinking),
            _ => {}
        }
    }
    None
}

/// A tool's kind (`iYt`).
fn kind(name: &str) -> &'static str {
    match name {
        "Read" => "read",
        "FetchUrl" => "webpage",
        "Grep" | "Glob" | "LS" | "WebSearch" => "search",
        "Create" | "Edit" | "MultiEdit" | "ApplyPatch" => "write",
        "Execute" => "command",
        _ => "other",
    }
}

#[derive(Default)]
struct Counts {
    commands: usize,
    files_read: usize,
    file_writes: usize,
    searches: usize,
}

impl Counts {
    /// Every call in the window, once each (`l7r`).
    fn of(messages: &[(String, Value)]) -> Self {
        let mut counts = Counts::default();
        let mut seen = std::collections::HashSet::new();
        for (_, message) in messages.iter().filter(|(_, m)| m["role"] == "assistant") {
            for block in message["content"].as_array().map(Vec::as_slice).unwrap_or_default() {
                if block["type"] != "tool_use" || !seen.insert(block["id"].to_string()) {
                    continue;
                }
                match kind(block["name"].as_str().unwrap_or_default()) {
                    "command" => counts.commands += 1,
                    "read" => counts.files_read += 1,
                    "search" => counts.searches += 1,
                    "write" => counts.file_writes += 1,
                    _ => {}
                }
            }
        }
        counts
    }
}

/// `5 files`, `1 file` (`oGe`).
fn count(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

impl Step {
    /// The words (`$wn`, `c7r`).
    fn words(&self, counts: &Counts) -> String {
        match self {
            Step::Plan => "Planning".into(),
            Step::Thinking => "Thinking".into(),
            Step::Responding => "Writing response".into(),
            Step::Tool(name) => match kind(name) {
                "read" | "search" => {
                    let (searches, files) = (count(counts.searches, "search", "searches"), count(counts.files_read, "file", "files"));
                    if counts.searches > 0 && counts.files_read > 0 {
                        format!("Exploring {searches} and reading {files}")
                    } else if counts.searches > 0 {
                        format!("Exploring {searches}")
                    } else {
                        format!("Reading {files}")
                    }
                }
                "write" => format!("Making {}", count(counts.file_writes, "file change", "file changes")),
                "command" => format!("Running {}", count(counts.commands, "command", "commands")),
                "webpage" => "Reading webpage".into(),
                _ => "Working".into(),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assistant(id: &str, blocks: Value) -> Value {
        json!({"id": id, "role": "assistant", "content": blocks})
    }

    fn tool(id: &str, name: &str) -> Value {
        json!({"type": "tool_use", "id": id, "name": name, "input": {}})
    }

    #[test]
    fn the_line_names_the_last_step_counted_over_the_window() {
        let mut recent = Recent::default();
        assert_eq!(recent.latest(), None);
        recent.upsert(&json!({"id": "u", "role": "user", "content": [{"type": "text", "text": "go"}]}));
        assert_eq!(recent.latest(), None);
        recent.upsert(&assistant("a1", json!([tool("t1", "Grep"), tool("t2", "Read")])));
        assert_eq!(recent.latest().as_deref(), Some("Exploring 1 search and reading 1 file"));
        recent.upsert(&assistant("a2", json!([tool("t3", "Edit")])));
        assert_eq!(recent.latest().as_deref(), Some("Making 1 file change"));
        recent.upsert(&assistant("a3", json!([tool("t4", "Execute"), tool("t5", "Execute")])));
        assert_eq!(recent.latest().as_deref(), Some("Running 2 commands"));
        recent.upsert(&assistant("a4", json!([tool("t6", "TodoWrite")])));
        assert_eq!(recent.latest().as_deref(), Some("Planning"));
        recent.upsert(&assistant("a5", json!([{"type": "text", "text": "Done."}])));
        assert_eq!(recent.latest().as_deref(), Some("Writing response"));
        recent.upsert(&assistant("a6", json!([tool("t7", "FetchUrl")])));
        assert_eq!(recent.latest().as_deref(), Some("Reading webpage"));
        recent.upsert(&assistant("a7", json!([tool("t8", "Task")])));
        assert_eq!(recent.latest().as_deref(), Some("Working"));
    }

    #[test]
    fn script_calls_are_passed_over_and_streaming_counts() {
        let mut recent = Recent::default();
        recent.upsert(&assistant("a1", json!([tool("t1", "Read")])));
        recent.upsert(&assistant("a2", json!([tool("s1", "Script")])));
        assert_eq!(recent.latest().as_deref(), Some("Reading 1 file"));
        recent.delta("a3", true);
        assert_eq!(recent.latest().as_deref(), Some("Thinking"));
        recent.tool_call(&json!({"id": "t9", "name": "Execute"}));
        assert_eq!(recent.latest().as_deref(), Some("Running 1 command"));
        // The saved message takes the pending one's place.
        recent.upsert(&assistant("a4", json!([tool("t9", "Execute")])));
        assert_eq!(recent.latest().as_deref(), Some("Running 1 command"));
        assert!(recent.messages.iter().all(|(id, _)| id != PENDING));
    }

    #[test]
    fn only_the_last_eight_messages_count() {
        let mut recent = Recent::default();
        for n in 0..10 {
            recent.upsert(&assistant(&format!("a{n}"), json!([tool(&format!("t{n}"), "Execute")])));
        }
        assert_eq!(recent.latest().as_deref(), Some("Running 8 commands"));
    }
}
