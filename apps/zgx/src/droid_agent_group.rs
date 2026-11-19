//! Daemon: a workstream lead's agent tool calls folded into one line in
//! zgx's transcript, as the Factory desktop app folds them (findings 5.11;
//! `renderer-index.js` R:389152-389196, R:441656-441672, R:441891-441896,
//! R:445200-445225; carried from the frozen GPUI app's
//! crates/ui/src/harness/agent_group.rs). The rules; chat.rs calls them from
//! four small hooks (`blocks_of`'s split, its line, its open state, and
//! `tool_row`'s words):
//!
//! - The lead's five agent tools (`Goo`: SpawnAgent, SendMessage,
//!   InterruptAgent, RenameAgent, ArchiveAgent) gather while the same tool
//!   repeats; any other tool, or a different one of the five, ends the run.
//! - A run folds (`Rz`) when it holds more than one call, or any SpawnAgent;
//!   one lone call of the other four stays an ordinary row.
//! - The fold's line (`p$a`) counts its calls in Factory's words: pending
//!   while the lead works and a call has no result, else done, failed, or
//!   "{succeeded} of {count}". It starts open (`defaultOpen`).
//! - Each call's own row (`missionToolRowV2`, `oHa`/`sHa` R:390465) names
//!   its agent by the roster's title (`missionPeerNames` R:875031), else
//!   "Agent {first 8 of the id}" (`f$a`); the lead by its title or
//!   "orchestrator".
//!
//! The names come from the Droid proxy (apps/zgx/src/plugins/droid
//! roster_proxy.rs `agent_names`), set here as it publishes: the host's
//! chat can't read a plugin's shared.

use std::cell::RefCell;
use std::collections::HashMap;

use serde_json::Value as Json;

/// One of the lead's agent tools (`Goo`'s keys).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentTool {
    Spawn,
    SendMessage,
    Interrupt,
    Rename,
    Archive,
}

/// Who the workstreams' agents are: the roster's titles by session, and
/// each lead (its title, or none: "orchestrator").
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Peers {
    pub names: HashMap<String, String>,
    pub leads: HashMap<String, Option<String>>,
}

thread_local! {
    static PEERS: RefCell<Peers> = RefCell::new(Peers::default());
}

/// The proxy's names, as it publishes them.
pub fn set_peers(peers: Peers) {
    PEERS.with_borrow_mut(|p| *p = peers);
}

fn name_of(session: &str) -> String {
    PEERS.with_borrow(|p| {
        if let Some(lead) = p.leads.get(session) {
            return lead.clone().unwrap_or_else(|| "orchestrator".to_owned());
        }
        p.names.get(session).cloned().unwrap_or_else(|| format!("Agent {}", session.chars().take(8).collect::<String>()))
    })
}

fn is_lead(session: &str) -> bool {
    PEERS.with_borrow(|p| p.leads.contains_key(session))
}

/// The call's name and input, for a tool zgx knows only by name.
fn named(part: &Json) -> Option<(&str, &Json)> {
    let call = &part["call"];
    (part["kind"].as_str() == Some("tool") && call["kind"].as_str() == Some("unknown")).then_some(())?;
    Some((call["name"].as_str()?, &call["input"]))
}

/// The lead's agent tool `part` calls, if any. Droid's calls name their
/// agent by `sessionId` (SpawnAgent by `title`), which keeps other
/// harnesses' tools of the same name (Claude Code's `SendMessage {to, …}`)
/// out.
pub fn tool(part: &Json) -> Option<AgentTool> {
    let (name, input) = named(part)?;
    let tool = match name {
        "SpawnAgent" => return Some(AgentTool::Spawn),
        "SendMessage" => AgentTool::SendMessage,
        "InterruptAgent" => AgentTool::Interrupt,
        "RenameAgent" => AgentTool::Rename,
        "ArchiveAgent" => AgentTool::Archive,
        _ => return None,
    };
    input["sessionId"].is_string().then_some(tool)
}

/// Whether `part` has its result.
fn resolved(part: &Json) -> bool {
    failed(part) || part["resolved"].as_bool() == Some(true)
}

fn failed(part: &Json) -> bool {
    part["isError"].as_bool() == Some(true)
}

/// Whether a run of calls folds into one line (`Rz`).
pub fn folds(group: &[&Json]) -> bool {
    match group.first().and_then(|p| tool(p)) {
        Some(first) => group.iter().all(|p| tool(p) == Some(first)) && (group.len() > 1 || first == AgentTool::Spawn),
        None => false,
    }
}

/// Where a run of tools parts (`blocks_of`'s split): the five each a class
/// of their own, any other tool the class `other`.
pub fn run_class(part: &Json) -> Option<AgentTool> {
    tool(part)
}

/// The folded run's line (`p$a`), when the run folds; `lead_working` is the
/// lead's turn still running.
pub fn summary(group: &[&Json], lead_working: bool) -> Option<String> {
    if !folds(group) {
        return None;
    }
    let first = tool(group[0])?;
    let count = group.len();
    let failed = group.iter().filter(|p| failed(p)).count();
    let pending = lead_working && group.iter().any(|p| !resolved(p));
    let noun = if count == 1 { "agent" } else { "agents" };
    let (pending_verb, done_verb, failed_verb) = match first {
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

/// One call's row (`missionToolRowV2`): what it does (`verb`), the agent it
/// names (`target`), and the quiet words after it (`preview`). None for a
/// call that isn't one of the lead's.
pub fn row(part: &Json) -> Option<(&'static str, String, Option<&'static str>)> {
    let (name, input) = named(part)?;
    let (resolved, is_error) = (resolved(part), failed(part));
    let pick = |pending, done, failed| if is_error { failed } else if resolved { done } else { pending };
    // `sHa`: ListAgents names nobody and never joins a run.
    if name == "ListAgents" {
        return Some((pick("Listing available agents", "Listed available agents", "Failed to list available agents"), String::new(), None));
    }
    let kind = tool(part)?;
    let field = |key: &str| input[key].as_str().unwrap_or_default().trim().to_owned();
    let agent = || name_of(&field("sessionId"));
    Some(match kind {
        AgentTool::Spawn => (pick("Starting up", "New agent", "Failed to start"), field("title"), None),
        AgentTool::SendMessage if is_lead(&field("sessionId")) => {
            (pick("Sending message back to", "Sent message back to", "Failed to send message back to"), agent(), None)
        }
        AgentTool::SendMessage => (pick("Messaging", "Messaged", "Failed to message"), agent(), None),
        // Done, and the result carries a message: the agent was idle (`g$a`).
        AgentTool::Interrupt if resolved && !is_error && was_idle(part["output"].as_str()) => ("Didn't interrupt", agent(), Some("already idle")),
        AgentTool::Interrupt => (pick("Interrupting", "Interrupted", "Failed to interrupt"), agent(), None),
        // A failed rename names the agent; otherwise the new title.
        AgentTool::Rename => (pick("Renaming to", "Renamed to", "Failed to rename"), if is_error { agent() } else { field("title") }, None),
        AgentTool::Archive => (pick("Archiving", "Archived", "Failed to archive"), agent(), None),
    })
}

/// `g$a`: the result is a JSON object with a non-empty `message`.
fn was_idle(result: Option<&str>) -> bool {
    result
        .map(str::trim)
        .filter(|text| text.starts_with('{'))
        .and_then(|text| serde_json::from_str::<Json>(text).ok())
        .is_some_and(|value| value["message"].as_str().is_some_and(|m| !m.is_empty()))
}
