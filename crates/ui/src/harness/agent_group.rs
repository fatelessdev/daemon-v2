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

/// Who the workstream's agents are, as Factory's chat names them
/// (`missionPeerNames`, R:875031): the roster's titles by session, plus the
/// lead under its own title or "orchestrator". The lead is also who a
/// message is "sent back to" (`orchestratorSessionId`, R:390518).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Peers {
    names: std::collections::HashMap<String, String>,
    lead: Option<String>,
}

impl gpui::Global for Peers {}

impl Peers {
    /// `agents` are (session, title); `lead` is the lead's session and title.
    pub fn new(
        agents: impl IntoIterator<Item = (String, String)>,
        lead: Option<(String, Option<String>)>,
    ) -> Self {
        let mut names: std::collections::HashMap<String, String> = agents.into_iter().collect();
        let lead = lead.map(|(session, title)| {
            names.insert(session.clone(), title.unwrap_or_else(|| "orchestrator".to_owned()));
            session
        });
        Self { names, lead }
    }

    /// `LFe`: the roster's name, else `Agent {id}` (`f$a`).
    fn name(&self, session: &str) -> String {
        self.names
            .get(session)
            .cloned()
            .unwrap_or_else(|| format!("Agent {}", session.chars().take(8).collect::<String>()))
    }
}

/// One call's row (`missionToolRowV2`): what it does, the agent it names, and
/// the quiet words after the name (`preview`).
#[derive(Debug, Clone, PartialEq)]
pub struct RowLabel {
    pub verb: &'static str,
    pub name: String,
    pub preview: Option<&'static str>,
}

/// One call's own line in a workstream transcript (`oHa`/`sHa`, R:390465):
/// pending, done or failed in Factory's words. `result` is the call's result
/// text, which tells an agent that was already idle (`g$a`).
pub fn row_label(call: &ToolCall, resolved: bool, is_error: bool, result: Option<&str>, peers: &Peers) -> Option<RowLabel> {
    let ToolCall::Unknown { name, input } = call else {
        return None;
    };
    let pick = |pending, done, failed| if is_error { failed } else if resolved { done } else { pending };
    let row = |verb, name: String| Some(RowLabel { verb, name, preview: None });
    // `sHa`: ListAgents names nobody and never joins a run.
    if name == "ListAgents" {
        return row(
            pick("Listing available agents", "Listed available agents", "Failed to list available agents"),
            String::new(),
        );
    }
    let kind = tool(call)?;
    let input = input.as_ref();
    let field = |key: &str| input.and_then(|i| i[key].as_str()).unwrap_or_default().trim().to_owned();
    let agent = || peers.name(&field("sessionId"));
    match kind {
        AgentTool::Spawn => row(pick("Starting up", "New agent", "Failed to start"), field("title")),
        AgentTool::SendMessage if peers.lead.as_deref() == Some(field("sessionId").as_str()) => row(
            pick("Sending message back to", "Sent message back to", "Failed to send message back to"),
            agent(),
        ),
        AgentTool::SendMessage => row(pick("Messaging", "Messaged", "Failed to message"), agent()),
        // Done, and the result carries a message: the agent was idle.
        AgentTool::Interrupt if resolved && !is_error && was_idle(result) => {
            Some(RowLabel { verb: "Didn't interrupt", name: agent(), preview: Some("already idle") })
        }
        AgentTool::Interrupt => row(pick("Interrupting", "Interrupted", "Failed to interrupt"), agent()),
        // A failed rename names the agent; otherwise the new title.
        AgentTool::Rename => row(
            pick("Renaming to", "Renamed to", "Failed to rename"),
            if is_error { agent() } else { field("title") },
        ),
        AgentTool::Archive => row(pick("Archiving", "Archived", "Failed to archive"), agent()),
    }
}

/// `g$a`: the result is a JSON object with a non-empty `message`.
fn was_idle(result: Option<&str>) -> bool {
    result
        .map(str::trim)
        .filter(|text| text.starts_with('{'))
        .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
        .is_some_and(|value| value["message"].as_str().is_some_and(|m| !m.is_empty()))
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
        let none = Peers::default();
        assert_eq!(row_label(&message, false, false, None, &none), label("Messaging", "Agent abcdef12", None));
        assert_eq!(row_label(&message, true, false, None, &none), label("Messaged", "Agent abcdef12", None));
        assert_eq!(row_label(&message, true, true, None, &none), label("Failed to message", "Agent abcdef12", None));
        let spawn = call("SpawnAgent", serde_json::json!({"title": "Scout"}));
        assert_eq!(row_label(&spawn, true, false, None, &none), label("New agent", "Scout", None));
        assert_eq!(row_label(&ToolCall::Exec { command: "ls".into() }, true, false, None, &none), None);
    }

    fn peers() -> Peers {
        Peers::new([("worker-1".to_owned(), "Scout".to_owned())], Some(("lead-1".to_owned(), None)))
    }

    fn label(verb: &'static str, name: &str, preview: Option<&'static str>) -> Option<RowLabel> {
        Some(RowLabel { verb, name: name.into(), preview })
    }

    #[test]
    fn listing_agents_reads_as_factorys_row() {
        let list = call("ListAgents", serde_json::json!({}));
        assert_eq!(row_label(&list, false, false, None, &peers()), label("Listing available agents", "", None));
        assert_eq!(row_label(&list, true, false, None, &peers()), label("Listed available agents", "", None));
        assert_eq!(row_label(&list, true, true, None, &peers()), label("Failed to list available agents", "", None));
        assert_eq!(tool(&list), None, "ListAgents never joins a run");
    }

    #[test]
    fn agents_go_by_their_roster_names() {
        let to_scout = call("SendMessage", serde_json::json!({"sessionId": "worker-1", "message": "go"}));
        assert_eq!(row_label(&to_scout, true, false, None, &peers()), label("Messaged", "Scout", None));
        let unknown = call("InterruptAgent", serde_json::json!({"sessionId": "abcdef123456"}));
        assert_eq!(row_label(&unknown, false, false, None, &peers()), label("Interrupting", "Agent abcdef12", None));
    }

    #[test]
    fn a_message_to_the_lead_is_sent_back() {
        let back = call("SendMessage", serde_json::json!({"sessionId": "lead-1", "message": "done"}));
        assert_eq!(row_label(&back, false, false, None, &peers()), label("Sending message back to", "orchestrator", None));
        assert_eq!(row_label(&back, true, false, None, &peers()), label("Sent message back to", "orchestrator", None));
        assert_eq!(row_label(&back, true, true, None, &peers()), label("Failed to send message back to", "orchestrator", None));
        let titled = Peers::new([], Some(("lead-1".to_owned(), Some("Ship v2".to_owned()))));
        assert_eq!(row_label(&back, true, false, None, &titled), label("Sent message back to", "Ship v2", None));
    }

    #[test]
    fn an_idle_agent_was_not_interrupted() {
        let stop = call("InterruptAgent", serde_json::json!({"sessionId": "worker-1"}));
        let idle = Some(r#"{"sessionId":"worker-1","message":"Agent worker-1 is already idle; there was nothing to interrupt."}"#);
        assert_eq!(row_label(&stop, true, false, idle, &peers()), label("Didn't interrupt", "Scout", Some("already idle")));
        assert_eq!(row_label(&stop, true, false, Some(r#"{"sessionId":"worker-1"}"#), &peers()), label("Interrupted", "Scout", None));
        assert_eq!(row_label(&stop, false, false, idle, &peers()), label("Interrupting", "Scout", None), "only once done");
    }

    #[test]
    fn a_failed_rename_names_the_agent_not_the_title() {
        let rename = call("RenameAgent", serde_json::json!({"sessionId": "worker-1", "title": "Builder"}));
        assert_eq!(row_label(&rename, true, false, None, &peers()), label("Renamed to", "Builder", None));
        assert_eq!(row_label(&rename, true, true, None, &peers()), label("Failed to rename", "Scout", None));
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
