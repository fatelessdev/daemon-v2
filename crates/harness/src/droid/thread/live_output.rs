//! A running tool's output so far, shown on its call.
use super::*;

/// A running tool's card, with its output so far.
pub(super) fn live_output(part: &mut MessagePart, tools: &[ToolActivity]) {
    let MessagePart::Tool { id, resolved: false, output, output_bytes, output_truncated, output_lines, .. } = part else {
        return;
    };
    let Some(live) = tools.iter().find(|t| t.tool_use_id == *id).and_then(output_of) else {
        return;
    };
    *output = Some(live.text);
    *output_truncated = live.truncated;
    *output_bytes = live.truncated.then_some(live.bytes);
    *output_lines = live.truncated.then_some(live.lines);
}

/// A running tool's output as its card shows it. A command's is cut and
/// redacted as Zeron keeps a finished command's tail
/// ([`zeron_doc::command_output_tail`]), so the card reads the same while it
/// runs and once it ends; a subagent's steps show whole.
pub(super) struct LiveOutput {
    pub(super) text: String,
    pub(super) truncated: bool,
    pub(super) bytes: u64,
    pub(super) lines: u64,
}

/// What a running tool shows so far: an Execute's output, else its steps (a
/// subagent's), one per line as the TUI's panel lists them.
pub(super) fn output_of(tool: &ToolActivity) -> Option<LiveOutput> {
    if let Some(output) = tool.output.as_ref().filter(|o| !o.trim().is_empty()) {
        if let Some(ToolCall::Exec { command }) = &tool.call {
            let tail = zeron_doc::command_output_tail(command, output)?;
            return Some(LiveOutput { text: tail.text, truncated: tail.truncated, bytes: tail.bytes, lines: tail.lines });
        }
        return Some(whole(output.clone()));
    }
    (!tool.steps.is_empty()).then(|| {
        whole(
            tool.steps
                .iter()
                .map(|step| match &step.tool_name {
                    Some(name) if step.kind == "tool_call" => format!("[tool] {name} {}", step.text),
                    _ => step.text.clone(),
                })
                .collect::<Vec<_>>()
                .join("\n"),
        )
    })
}

pub(super) fn whole(text: String) -> LiveOutput {
    let lines = text.lines().count() as u64;
    LiveOutput { bytes: text.len() as u64, text, truncated: false, lines }
}
