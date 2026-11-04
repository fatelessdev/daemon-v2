//! What a Droid chat's transcript draws from its session store beside the
//! chat doc, as the Factory desktop app draws its store:
//!
//! - the compaction cutoff ([`super::cutoff`]);
//! - a tool call's card while the call still streams, before its message
//!   is saved (`TOOL_CALL` → the pending assistant message, renderer
//!   `renderer-index.js:100377-100420`);
//! - a running tool's live output in its card: an Execute's output so far,
//!   a subagent's steps (`TOOL_PROGRESS_UPDATE` → `addUpdate`);
//! - hook runs, as Droid's TUI draws them (`components/HookDisplay.tsx`; the
//!   desktop app keeps them, `addHookExecution`, but draws none): a "Hooks"
//!   row after the call it ran around, "PreToolUse → Execute · 1 hook · 1
//!   completed", with what its commands printed.
//!
//! The doc is never written: these are drawn over it, and they go when the
//! store lets them go (the saved message, the result, a retraction).
use std::collections::HashMap;

use zeron_doc::{MessagePart, MessageRole, MessageStatus, SessionMessageEntry};
use zeron_proto::{
    ToolCall,
    droid_session::{CutoffAnchor, DroidSessionState, HookExecution, ToolActivity},
};

const HOOK_PREFIX: &str = "hook-";

/// The store's part of one chat's transcript.
#[derive(Debug, Clone, PartialEq)]
pub struct DroidLive {
    pub chat_id: String,
    pub cutoff: Option<CutoffAnchor>,
    /// Cards for calls whose message isn't saved yet, in order.
    pub pending: Vec<MessagePart>,
    /// Live output by tool call id.
    pub outputs: HashMap<String, LiveOutput>,
    /// Hook rows, each after the call it ran around (if any).
    pub hooks: Vec<(Option<String>, MessagePart)>,
    /// Droid is compacting the conversation mid-turn (automatic compaction,
    /// `compacting_conversation`).
    pub compacting: bool,
}

impl DroidLive {
    pub fn of(chat_id: &str, state: &DroidSessionState) -> Option<Self> {
        let pending: Vec<MessagePart> = state
            .tools
            .iter()
            .filter(|tool| tool.unsaved)
            .filter_map(|tool| Some(tool_part(&tool.tool_use_id, tool.call.clone()?, output(tool))))
            .collect();
        let outputs: HashMap<String, LiveOutput> = state
            .tools
            .iter()
            .filter_map(|tool| Some((tool.tool_use_id.clone(), output(tool)?)))
            .collect();
        let hooks = state
            .hooks
            .iter()
            .map(|hook| (hook.tool_call_id.clone(), hook_part(hook)))
            .collect();
        let live = Self {
            chat_id: chat_id.to_owned(),
            cutoff: state.cutoff_anchor.clone(),
            pending,
            outputs,
            hooks,
            compacting: state.working_state == "compacting_conversation",
        };
        (live.cutoff.is_some()
            || live.compacting
            || !live.pending.is_empty()
            || !live.outputs.is_empty()
            || !live.hooks.is_empty())
        .then_some(live)
    }

    /// The doc's entries the transcript draws: from the cutoff on.
    pub fn visible<'a>(&self, entries: &'a [SessionMessageEntry]) -> &'a [SessionMessageEntry] {
        match &self.cutoff {
            Some(anchor) => &entries[super::cutoff::first_shown(entries, anchor)..],
            None => entries,
        }
    }

    /// `entry` as drawn, when the store adds to it: running tools' live
    /// output, hook rows after their calls, and (on the streaming reply at
    /// the end) the calls still streaming. `None` draws the doc's entry as
    /// it is.
    pub fn patch(&self, entry: &SessionMessageEntry, last: bool) -> Option<SessionMessageEntry> {
        let takes_pending = last
            && !self.pending.is_empty()
            && entry.role == MessageRole::Assistant
            && entry.status == Some(MessageStatus::Streaming);
        let has_output = entry.parts.iter().any(|part| match part {
            MessagePart::Tool { id, resolved: false, .. } => self.outputs.contains_key(id),
            _ => false,
        });
        let has_hooks = self.hooks.iter().any(|(after, _)| match after {
            Some(tool) => entry.parts.iter().any(|p| p.id() == tool),
            None => last && entry.role == MessageRole::Assistant,
        });
        if !takes_pending && !has_output && !has_hooks {
            return None;
        }
        let mut entry = entry.clone();
        for part in &mut entry.parts {
            if let MessagePart::Tool {
                id,
                resolved: false,
                output,
                output_bytes,
                output_truncated,
                output_lines,
                ..
            } = part
                && let Some(live) = self.outputs.get(id)
            {
                *output = Some(live.text.clone());
                *output_truncated = live.truncated;
                *output_bytes = live.truncated.then_some(live.bytes);
                *output_lines = live.truncated.then_some(live.lines);
            }
        }
        if takes_pending {
            let known: Vec<String> = entry.parts.iter().map(|p| p.id().to_owned()).collect();
            entry
                .parts
                .extend(self.pending.iter().filter(|p| !known.iter().any(|k| k == p.id())).cloned());
        }
        for (after, hook) in &self.hooks {
            match after {
                Some(tool) => {
                    if let Some(at) = entry.parts.iter().position(|p| p.id() == tool) {
                        // After the call and the hooks already placed after it.
                        let mut at = at + 1;
                        while entry.parts.get(at).is_some_and(|p| p.id().starts_with(HOOK_PREFIX)) {
                            at += 1;
                        }
                        entry.parts.insert(at, hook.clone());
                    }
                }
                None if last && entry.role == MessageRole::Assistant => entry.parts.push(hook.clone()),
                None => {}
            }
        }
        Some(entry)
    }

    /// What the store adds when no reply is there to hold it (the turn's
    /// first call, a hook on the prompt): its own assistant row, as Factory
    /// opens a pending assistant message for a streamed call.
    pub fn pending_entry(&self, entries: &[SessionMessageEntry]) -> Option<SessionMessageEntry> {
        let last_reply = entries.last().is_some_and(|e| e.role == MessageRole::Assistant);
        let held = last_reply && entries.last().is_some_and(|e| e.status == Some(MessageStatus::Streaming));
        let known = |id: &str| {
            entries
                .iter()
                .rev()
                .take(4)
                .any(|e| e.parts.iter().any(|p| p.id() == id))
        };
        let mut parts: Vec<MessagePart> = if held {
            Vec::new()
        } else {
            self.pending.iter().filter(|p| !known(p.id())).cloned().collect()
        };
        if !last_reply {
            parts.extend(self.hooks.iter().filter(|(after, _)| after.is_none()).map(|(_, h)| h.clone()));
        }
        (!parts.is_empty()).then(|| SessionMessageEntry {
            id: format!("droid-pending-{}", parts[0].id()),
            role: MessageRole::Assistant,
            parts,
            created_at: chrono::Utc::now().timestamp_millis(),
            device_id: String::new(),
            status: Some(MessageStatus::Streaming),
            continuation_of: None,
            duration_ms: None,
        })
    }
}

fn tool_part(id: &str, call: ToolCall, output: Option<LiveOutput>) -> MessagePart {
    let truncated = output.as_ref().is_some_and(|o| o.truncated);
    MessagePart::Tool {
        id: id.to_owned(),
        call,
        is_error: false,
        resolved: false,
        output_bytes: output.as_ref().filter(|_| truncated).map(|o| o.bytes),
        output_lines: output.as_ref().filter(|_| truncated).map(|o| o.lines),
        output: output.map(|o| o.text),
        diff: None,
        output_ref: None,
        diff_ref: None,
        diff_stats: None,
        subagent_ref: None,
        subagent_status: None,
        subagent_tail: None,
        exit_code: None,
        output_truncated: truncated,
    }
}

/// A running tool's output as its card shows it. A command's is cut and
/// redacted as Zeron keeps a finished command's tail
/// ([`zeron_doc::command_output_tail`]), so the card reads the same while
/// it runs and once it ends; a subagent's steps show whole.
#[derive(Debug, Clone, PartialEq)]
pub struct LiveOutput {
    pub text: String,
    pub truncated: bool,
    pub bytes: u64,
    pub lines: u64,
}

/// A hook run as a "Hooks" row: Droid's TUI header (`getHookContextLabel`,
/// `common:hooks.hookCount`, `common:parallelHooks.*Count`) and what its
/// commands printed (only the failures when any failed, `getCompactOutput`).
fn hook_part(hook: &HookExecution) -> MessagePart {
    let commands = hook.commands.len().max(1);
    let exit = |r: &serde_json::Value| r["exitCode"].as_i64().unwrap_or(0);
    let (executing, completed, failed) = if hook.status == "executing" {
        (commands, 0, 0)
    } else if !hook.results.is_empty() {
        let failed = hook.results.iter().filter(|r| exit(r) != 0).count();
        (0, hook.results.len() - failed, failed)
    } else if hook.status == "error" {
        (0, 0, commands)
    } else {
        (0, commands, 0)
    };
    let mut label = hook.event_name.clone();
    if let Some(matcher) = hook.matcher.as_deref().filter(|m| !m.is_empty() && *m != "*") {
        label.push_str(&format!(" → {matcher}"));
    }
    let noun = if commands == 1 { "hook" } else { "hooks" };
    label.push_str(&format!(" · {commands} {noun}"));
    let counts: Vec<String> = [(executing, "executing"), (completed, "completed"), (failed, "failed")]
        .into_iter()
        .filter(|(n, _)| *n > 0)
        .map(|(n, word)| format!("{n} {word}"))
        .collect();
    if !counts.is_empty() {
        label.push_str(&format!(" · {}", counts.join(", ")));
    }
    let shown: Vec<&serde_json::Value> = if failed > 0 {
        hook.results.iter().filter(|r| exit(r) != 0).collect()
    } else {
        hook.results.iter().collect()
    };
    let lines: Vec<String> = shown
        .iter()
        .filter_map(|r| {
            let out = r["stdout"].as_str().unwrap_or("");
            let err = r["stderr"].as_str().unwrap_or("");
            let (preferred, fallback) = if exit(r) == 0 { (out, err) } else { (err, out) };
            let text = if preferred.trim().is_empty() { fallback.trim() } else { preferred.trim() };
            (!text.is_empty()).then(|| text.to_owned())
        })
        .collect();
    let mut part = tool_part(
        &format!("{HOOK_PREFIX}{}", hook.hook_id),
        ToolCall::Unknown {
            name: "Hooks".into(),
            input: Some(serde_json::Value::String(label)),
        },
        (!lines.is_empty()).then(|| whole(lines.join("\n"))),
    );
    if let MessagePart::Tool { is_error, resolved, .. } = &mut part {
        *is_error = failed > 0 || hook.prevented_action;
        *resolved = executing == 0;
    }
    part
}

/// What a running tool shows so far: an Execute's output, else its steps
/// (a subagent's), one per line as the TUI's panel lists them.
fn output(tool: &ToolActivity) -> Option<LiveOutput> {
    if let Some(output) = tool.output.as_ref().filter(|o| !o.trim().is_empty()) {
        if let Some(ToolCall::Exec { command }) = &tool.call {
            let tail = zeron_doc::command_output_tail(command, output)?;
            return Some(LiveOutput { text: tail.text, truncated: tail.truncated, bytes: tail.bytes, lines: tail.lines });
        }
        return Some(whole(output.clone()));
    }
    (!tool.steps.is_empty()).then(|| {
        tool.steps
            .iter()
            .map(|step| match &step.tool_name {
                Some(name) if step.kind == "tool_call" => format!("[tool] {name} {}", step.text),
                _ => step.text.clone(),
            })
            .collect::<Vec<_>>()
            .join("\n")
    })
    .map(whole)
}

fn whole(text: String) -> LiveOutput {
    let lines = text.lines().count() as u64;
    LiveOutput { bytes: text.len() as u64, text, truncated: false, lines }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn activity(id: &str, unsaved: bool, output: Option<&str>) -> ToolActivity {
        ToolActivity {
            tool_use_id: id.into(),
            name: "Execute".into(),
            phase: "executing".into(),
            input: json!({"command": "cargo test"}),
            call: Some(ToolCall::Unknown { name: "Execute".into(), input: None }),
            unsaved,
            output: output.map(Into::into),
            exit_code: None,
            steps: vec![],
        }
    }

    fn reply(parts: Vec<MessagePart>, streaming: bool) -> SessionMessageEntry {
        SessionMessageEntry {
            id: "r".into(),
            role: MessageRole::Assistant,
            parts,
            created_at: 0,
            device_id: "d".into(),
            status: streaming.then_some(MessageStatus::Streaming),
            continuation_of: None,
            duration_ms: None,
        }
    }

    fn running(id: &str) -> MessagePart {
        tool_part(id, ToolCall::Unknown { name: "Execute".into(), input: None }, None)
    }

    #[test]
    fn a_running_tool_shows_its_output_and_a_streaming_call_its_card() {
        let mut state = DroidSessionState::new("s");
        state.tools = vec![activity("t1", false, Some("Compiling\n")), activity("t2", true, None)];
        let live = DroidLive::of("c", &state).unwrap();
        let entry = reply(vec![running("t1")], true);
        let drawn = live.patch(&entry, true).unwrap();
        assert_eq!(drawn.parts.len(), 2, "the streaming call joins the reply");
        match &drawn.parts[0] {
            MessagePart::Tool { output, .. } => assert_eq!(output.as_deref(), Some("Compiling\n")),
            other => panic!("{other:?}"),
        }
        assert!(live.patch(&reply(vec![], false), false).is_none(), "nothing to add elsewhere");
        // With no streaming reply, the call gets its own row.
        let pending = live.pending_entry(&[reply(vec![], false)]).unwrap();
        assert_eq!(pending.parts[0].id(), "t2");
        assert!(live.pending_entry(&[entry]).is_none());
    }

    #[test]
    fn a_hook_row_follows_its_call_worded_as_the_tui() {
        let mut state = DroidSessionState::new("s");
        state.hooks = vec![HookExecution {
            hook_id: "h1".into(),
            event_name: "PreToolUse".into(),
            matcher: Some("Execute".into()),
            commands: vec!["./a.sh".into(), "./b.sh".into()],
            tool_call_id: Some("t1".into()),
            parent_id: None,
            status: "completed".into(),
            prevented_action: false,
            results: vec![
                json!({"exitCode": 0, "stdout": "fine", "stderr": ""}),
                json!({"exitCode": 2, "stdout": "", "stderr": "blocked rm -rf"}),
            ],
        }];
        let live = DroidLive::of("c", &state).unwrap();
        let drawn = live.patch(&reply(vec![running("t1"), running("t2")], false), false).unwrap();
        let ids: Vec<&str> = drawn.parts.iter().map(|p| p.id()).collect();
        assert_eq!(ids, ["t1", "hook-h1", "t2"]);
        match &drawn.parts[1] {
            MessagePart::Tool { call: ToolCall::Unknown { name, input }, is_error, output, resolved, .. } => {
                assert_eq!(name, "Hooks");
                assert_eq!(
                    input.as_ref().and_then(|i| i.as_str()),
                    Some("PreToolUse → Execute · 2 hooks · 1 completed, 1 failed")
                );
                assert!(*is_error && *resolved);
                assert_eq!(output.as_deref(), Some("blocked rm -rf"), "only the failure's output");
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn nothing_from_the_store_draws_nothing() {
        assert_eq!(DroidLive::of("c", &DroidSessionState::new("s")), None);
    }

    #[test]
    fn a_running_command_shows_the_tail_a_finished_one_keeps() {
        let printed: String = (1..=80).map(|n| format!("line {n}\n")).collect();
        let mut tool = activity("t", false, Some(&printed));
        tool.call = Some(ToolCall::Exec { command: "cargo test".into() });
        let live = output(&tool).expect("output");
        let tail = zeron_doc::command_output_tail("cargo test", &printed).expect("tail");
        assert_eq!(live.text, tail.text);
        assert!(live.truncated && live.lines == 80 && live.bytes == printed.len() as u64);
        assert!(live.text.ends_with("line 80") && !live.text.contains("line 1\n"));
    }
}
