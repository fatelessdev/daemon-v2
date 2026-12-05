//! What a workstream lead's chat shows above its composer about its agents,
//! decided as the Factory desktop app decides it (renderer-index.js
//! R:864502-864520, R:878280-878310, R:880100-880125), carried from the GPUI
//! app's crates/ui/src/harness/lead_cards.rs (findings 5.11):
//!
//! - The attention card (`Xjl`; 1.28.0's `GVd` R28:236829): the agent that
//!   has waited on you longest (`xYd`: by `attention.sinceMs`, then spawn
//!   order), its line, how many wait, and View Agent; or, when what it
//!   waits on is a doc it asked you to look at, that doc (`Gwh`: its path
//!   and heading, for Open file and Dismiss).
//! - The activity line (`OFl`): how many agents work (Working agents and the
//!   lead's spawns not yet listed), shown only while the lead itself isn't
//!   busy (`IYd`), and whether one of them is followed live (`VWd`; else
//!   "As of the last check of the agent list.").
//!
//! Published with the roster (droid.rs `roster_published`); the plugin
//! words them and hides the line while its Agents tab is the one on show
//! (`IYd`'s `agentsViewFocused`, R:908104), which only it knows.

use serde_json::{Value as Json, json};

use super::roster::{Agent, Status};

/// The attention card: the longest-waiting agent with a live request
/// (`xYd` keeps the agents whose `attention` is set; Q8's listing words are
/// the row's alone), and how many such wait.
pub fn card(agents: &[Agent]) -> Option<Json> {
    let mut waiting: Vec<&Agent> = agents.iter().filter(|a| a.attention.is_some()).collect();
    waiting.sort_by(|a, b| a.attention_since_ms.unwrap_or_default().cmp(&b.attention_since_ms.unwrap_or_default()).then(a.order.cmp(&b.order)));
    let first = waiting.first()?;
    let mut card = json!({
        "session": first.session,
        "name": first.name,
        "summary": first.attention,
        "waiting": waiting.len(),
    });
    if let Some(r) = &first.request {
        card["request"] = json!({ "requestId": r.request_id, "path": r.path, "heading": r.heading.as_ref().map(|h| &h.text) });
    }
    Some(card)
}

/// What decides whether the activity line shows (`IYd`), but for the
/// Agents tab being on show (the plugin's).
#[derive(Debug, Clone, Copy)]
pub struct Lead<'a> {
    /// The lead's Droid working state (`orchestratorWorkingState`).
    pub state: &'a str,
    /// The lead waits on the person's answer (`isAskUserWaitingOnUser`).
    pub asks: bool,
    pub archived: bool,
}

/// The activity line, when it shows: `{ working, live }`.
pub fn line(agents: &[Agent], lead: Lead) -> Option<Json> {
    let working: Vec<&Agent> = agents.iter().filter(|a| a.status == Status::Working).collect();
    let free = lead.state == "idle" || lead.state == "waiting_for_tool_confirmation" || (lead.state == "executing_tool" && lead.asks);
    // (Factory's `isReadOnly` is a session shared to read; Daemon has none.)
    (!working.is_empty() && !lead.archived && free).then(|| {
        json!({
            "working": working.len(),
            "live": working.iter().any(|a| a.live || a.pending == Some(true)),
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(session: &str, status: Status, since: Option<i64>, order: usize) -> Agent {
        Agent {
            session: session.into(),
            name: session.to_uppercase(),
            status,
            attention: (status == Status::WaitingOnYou).then(|| format!("{session} needs you")),
            attention_since_ms: since,
            listed_wait: None,
            live: false,
            since: 0,
            order,
            unread: false,
            pending: None,
            pr: None,
            step: None,
            request: None,
        }
    }

    /// The card names the agent waiting longest and counts the rest; the
    /// line counts working agents only while the lead is free (`IYd`).
    #[test]
    fn the_card_and_the_line_are_factorys() {
        let mut team = vec![
            agent("late", Status::WaitingOnYou, Some(20), 0),
            agent("busy", Status::Working, None, 1),
            agent("early", Status::WaitingOnYou, Some(10), 2),
            agent("also", Status::Working, None, 3),
        ];
        assert_eq!(card(&team), Some(json!({ "session": "early", "name": "EARLY", "summary": "early needs you", "waiting": 2 })));
        assert_eq!(card(&team[1..2]), None);
        let idle = Lead { state: "idle", asks: false, archived: false };
        assert_eq!(line(&team, idle), Some(json!({ "working": 2, "live": false })));
        for (state, asks, shows) in [
            ("streaming_assistant_message", false, false),
            ("executing_tool", false, false),
            ("executing_tool", true, true),
            ("waiting_for_tool_confirmation", false, true),
        ] {
            assert_eq!(line(&team, Lead { state, asks, ..idle }).is_some(), shows, "{state} {asks}");
        }
        assert_eq!(line(&team, Lead { archived: true, ..idle }), None);
        team[1].pending = Some(true);
        assert_eq!(line(&team, idle).unwrap()["live"], true, "a spawn in flight is live");
    }
}
