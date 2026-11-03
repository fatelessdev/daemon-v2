//! A workstream lead's agent tool calls folded into one line in its
//! transcript, as the Factory desktop app folds them (`renderer-index.js`
//! R:389152-389196, R:441656-441672, R:441891-441896, R:445200-445225):
//!
//! - The lead's five agent tools (`Goo`: SpawnAgent, SendMessage,
//!   InterruptAgent, RenameAgent, ArchiveAgent) gather while the same tool
//!   repeats; any other tool, or a different one of the five, ends the run.
//! - A run folds (`Rz`) when it holds more than one call, or any SpawnAgent;
//!   one lone call of the other four stays an ordinary row.
//! - The fold's line (`p$a`) counts its calls in Factory's words: pending
//!   while the lead works and a call has no result, else done, failed, or
//!   "{succeeded} of {count}". It starts open (`defaultOpen`).
use zeron_proto::ToolCall;

/// One of the lead's agent tools (`Goo`'s keys).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentTool {
    Spawn,
    SendMessage,
    Interrupt,
    Rename,
    Archive,
}

/// The lead's agent tool `call` is, if any. Droid's calls name their agent
/// by `sessionId` (SpawnAgent by `title`), which keeps other harnesses' tools
/// of the same name (Claude Code's `SendMessage {to, …}`) out.
pub fn tool(call: &ToolCall) -> Option<AgentTool> {
    let ToolCall::Unknown { name, input } = call else {
        return None;
    };
    let tool = match name.as_str() {
        "SpawnAgent" => return Some(AgentTool::Spawn),
        "SendMessage" => AgentTool::SendMessage,
        "InterruptAgent" => AgentTool::Interrupt,
        "RenameAgent" => AgentTool::Rename,
        "ArchiveAgent" => AgentTool::Archive,
        _ => return None,
    };
    input
        .as_ref()
        .is_some_and(|input| input["sessionId"].is_string())
        .then_some(tool)
}

/// One call in a run: its tool, whether it failed, whether it has a result.
#[derive(Debug, Clone, Copy)]
pub struct Call {
    pub tool: Option<AgentTool>,
    pub is_error: bool,
    pub resolved: bool,
}

/// Whether a run of calls folds into one line (`Rz`).
pub fn folds(calls: &[Call]) -> bool {
    match calls.first().and_then(|c| c.tool) {
        Some(tool) => {
            calls.iter().all(|c| c.tool == Some(tool)) && (calls.len() > 1 || tool == AgentTool::Spawn)
        }
        None => false,
    }
}

/// The folded run's line (`p$a`), when the run folds; `lead_working` is the
/// lead's turn still running.
pub fn summary(calls: &[Call], lead_working: bool) -> Option<String> {
    if !folds(calls) {
        return None;
    }
    let tool = calls[0].tool?;
    let count = calls.len();
    let failed = calls.iter().filter(|c| c.is_error).count();
    let pending = lead_working && calls.iter().any(|c| !c.resolved);
    let noun = if count == 1 { "agent" } else { "agents" };
    let (pending_verb, done_verb, failed_verb) = match tool {
        AgentTool::Spawn => ("Starting", "Started", "Failed to start"),
        AgentTool::SendMessage => ("Sending message to", "Sent message to", "Failed to send message to"),
        AgentTool::Interrupt => ("Interrupting", "Interrupted", "Failed to interrupt"),
        AgentTool::Rename => ("Renaming", "Renamed", "Failed to rename"),
        AgentTool::Archive => ("Archiving", "Archived", "Failed to archive"),
    };
    Some(if pending {
        format!("{pending_verb} {count} {noun}")
    } else if failed == 0 {
        format!("{done_verb} {count} {noun}")
    } else if failed == count {
        format!("{failed_verb} {count} {noun}")
    } else {
        format!("{done_verb} {} of {count} {noun}", count - failed)
    })
}

/// One call's own line in a lead's transcript (`missionToolRowV2`): what
/// it does in Factory's words, pending, done or failed, and the agent it
/// names (`LFe`: a spawn's title, else `Agent {id}` as `f$a` falls back).
pub fn row_label(call: &ToolCall, resolved: bool, is_error: bool) -> Option<(&'static str, String)> {
    let kind = tool(call)?;
    let ToolCall::Unknown { input, .. } = call else {
        return None;
    };
    let input = input.as_ref();
    let field = |key: &str| input.and_then(|i| i[key].as_str()).unwrap_or_default().trim().to_owned();
    let agent = || {
        let id = field("sessionId");
        format!("Agent {}", id.chars().take(8).collect::<String>())
    };
    let pick = |pending, done, failed| if is_error { failed } else if resolved { done } else { pending };
    Some(match kind {
        AgentTool::Spawn => (pick("Starting up", "New agent", "Failed to start"), field("title")),
        AgentTool::SendMessage => (pick("Messaging", "Messaged", "Failed to message"), agent()),
        AgentTool::Interrupt => (pick("Interrupting", "Interrupted", "Failed to interrupt"), agent()),
        AgentTool::Rename => (pick("Renaming to", "Renamed to", "Failed to rename"), field("title")),
        AgentTool::Archive => (pick("Archiving", "Archived", "Failed to archive"), agent()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(name: &str, input: serde_json::Value) -> ToolCall {
        ToolCall::Unknown { name: name.into(), input: Some(input) }
    }

    fn run(tool: AgentTool, states: &[(bool, bool)]) -> Vec<Call> {
        states
            .iter()
            .map(|&(is_error, resolved)| Call { tool: Some(tool), is_error, resolved })
            .collect()
    }

    #[test]
    fn only_droids_agent_tools_count() {
        let id = serde_json::json!({"sessionId": "s1", "message": "go"});
        assert_eq!(tool(&call("SendMessage", id.clone())), Some(AgentTool::SendMessage));
        assert_eq!(tool(&call("ArchiveAgent", id)), Some(AgentTool::Archive));
        assert_eq!(tool(&call("SpawnAgent", serde_json::json!({"title": "Scout"}))), Some(AgentTool::Spawn));
        assert_eq!(
            tool(&call("SendMessage", serde_json::json!({"to": "a1", "message": "go"}))),
            None,
            "Claude Code's SendMessage is not a lead's"
        );
        assert_eq!(tool(&ToolCall::Exec { command: "ls".into() }), None);
    }

    #[test]
    fn a_run_folds_as_factory_folds_it() {
        assert!(folds(&run(AgentTool::Spawn, &[(false, true)])), "one spawn folds");
        assert!(!folds(&run(AgentTool::SendMessage, &[(false, true)])), "one message doesn't");
        assert!(folds(&run(AgentTool::SendMessage, &[(false, true), (false, true)])));
        assert!(!folds(&[Call { tool: None, is_error: false, resolved: true }]));
    }

    #[test]
    fn each_call_reads_as_factorys_row() {
        let message = call("SendMessage", serde_json::json!({"sessionId": "abcdef123456", "message": "go"}));
        assert_eq!(row_label(&message, false, false), Some(("Messaging", "Agent abcdef12".into())));
        assert_eq!(row_label(&message, true, false), Some(("Messaged", "Agent abcdef12".into())));
        assert_eq!(row_label(&message, true, true), Some(("Failed to message", "Agent abcdef12".into())));
        let spawn = call("SpawnAgent", serde_json::json!({"title": "Scout"}));
        assert_eq!(row_label(&spawn, true, false), Some(("New agent", "Scout".into())));
        assert_eq!(row_label(&ToolCall::Exec { command: "ls".into() }, true, false), None);
    }

    #[test]
    fn the_line_counts_in_factorys_words() {
        let spawn = run(AgentTool::Spawn, &[(false, true), (false, false), (false, true)]);
        assert_eq!(summary(&spawn, true).as_deref(), Some("Starting 3 agents"));
        assert_eq!(summary(&spawn, false).as_deref(), Some("Started 3 agents"), "the turn ended");
        let one = run(AgentTool::Spawn, &[(false, true)]);
        assert_eq!(summary(&one, false).as_deref(), Some("Started 1 agent"));
        let partial = run(AgentTool::Spawn, &[(false, true), (true, true), (false, true)]);
        assert_eq!(summary(&partial, false).as_deref(), Some("Started 2 of 3 agents"));
        let failed = run(AgentTool::SendMessage, &[(true, true), (true, true)]);
        assert_eq!(summary(&failed, false).as_deref(), Some("Failed to send message to 2 agents"));
        let interrupt = run(AgentTool::Interrupt, &[(false, true), (false, true)]);
        assert_eq!(summary(&interrupt, false).as_deref(), Some("Interrupted 2 agents"));
        assert_eq!(summary(&run(AgentTool::Rename, &[(false, true)]), false), None);
    }
}
