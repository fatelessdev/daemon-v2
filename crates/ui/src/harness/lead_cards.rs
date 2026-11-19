//! What a workstream lead's chat shows above its composer about its agents,
//! decided as the Factory desktop app decides it (`renderer-index.js`
//! R:876477, R:878280-878310, R:880100-880125):
//!
//! - The attention card (`Xjl`): the agent that has waited on you longest
//!   (`xYd`: by `attention.sinceMs`, then spawn order), its attention line or
//!   "Needs your attention", "{count} waiting" when more than one waits, and
//!   View Agent.
//! - The activity line (`OFl` via `qWd`): "{count} agents working" with View
//!   agents, counting the Working agents and the lead's spawns not yet listed
//!   (`[...agents.filter(qdu), ...kcu(...)]`). It shows only while the lead
//!   itself isn't busy (`IYd`), and says it is as of the last listing unless
//!   one of those agents is followed live (`VWd`).
use super::roster::{Agent, Status};

/// The attention card's fallback line (`activeSession.needsYourAttention`).
pub const NEEDS_YOUR_ATTENTION: &str = "Needs your attention";
/// The card's button (`layout.missionAgentAttentionCard.viewAgent`).
pub const VIEW_AGENT: &str = "View Agent";
/// The line's button (`layout.missionAgentsActivityLine.viewAgents`).
pub const VIEW_AGENTS: &str = "View agents";
/// The line's tooltip when nothing in it is live (`asOfLastCheck`).
pub const AS_OF_LAST_CHECK: &str = "As of the last check of the agent list.";

/// The agents waiting on you, longest-waiting first (`xYd`).
pub fn waiting(agents: &[Agent]) -> Vec<Agent> {
    let mut waiting: Vec<Agent> = agents
        .iter()
        .filter(|a| a.status == Status::WaitingOnYou && a.attention.is_some())
        .cloned()
        .collect();
    waiting.sort_by(|a, b| {
        a.attention_since_ms
            .unwrap_or_default()
            .cmp(&b.attention_since_ms.unwrap_or_default())
            .then(a.spawn_index.cmp(&b.spawn_index))
    });
    waiting
}

/// The attention card for the longest-waiting agent, if any.
#[derive(Debug, Clone, PartialEq)]
pub struct AttentionCard {
    pub session: String,
    pub name: String,
    pub summary: String,
    /// Shown as "{count} waiting" only when more than one agent waits.
    pub waiting_count: usize,
}

impl AttentionCard {
    pub fn of(agents: &[Agent]) -> Option<Self> {
        let waiting = waiting(agents);
        let first = waiting.first()?;
        Some(Self {
            session: first.session.clone(),
            name: first.name.clone(),
            summary: first
                .attention
                .clone()
                .unwrap_or_else(|| NEEDS_YOUR_ATTENTION.to_owned()),
            waiting_count: waiting.len(),
        })
    }

    /// `layout.missionAgentAttentionCard.waitingCount`, when it shows.
    pub fn count_label(&self) -> Option<String> {
        (self.waiting_count > 1).then(|| format!("{} waiting", self.waiting_count))
    }
}

/// What decides whether the activity line shows (`IYd`).
#[derive(Debug, Clone, Copy)]
pub struct LineInputs<'a> {
    /// The lead's working state, as Droid names it.
    pub lead_state: &'a str,
    /// The lead waits on the person's answer to its own question.
    pub lead_asks: bool,
    pub archived: bool,
    pub read_only: bool,
    /// The roster is the tab on show in the side pane.
    pub agents_view_focused: bool,
}

/// The activity line: how many agents work, and whether that is live.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActivityLine {
    pub working: usize,
    /// One of them is followed live, or a spawn is still in flight (`VWd`).
    pub live: bool,
}

impl ActivityLine {
    /// The line, when it shows: Working agents plus the lead's spawns not yet
    /// listed (those rows are Working too), only while the lead is idle,
    /// waits on a tool confirmation, or runs a tool that asked you something.
    pub fn of(agents: &[Agent], inputs: LineInputs) -> Option<Self> {
        let working: Vec<&Agent> = agents.iter().filter(|a| a.status == Status::Working).collect();
        let lead_free = inputs.lead_state == "idle"
            || inputs.lead_state == "waiting_for_tool_confirmation"
            || (inputs.lead_state == "executing_tool" && inputs.lead_asks);
        let shows = !working.is_empty()
            && !inputs.archived
            && !inputs.read_only
            && lead_free
            && !inputs.agents_view_focused;
        shows.then(|| Self {
            working: working.len(),
            live: working.iter().any(|a| a.live || a.pending_spawn == Some(true)),
        })
    }

    /// `layout.missionAgentsActivityLine.working`.
    pub fn text(&self) -> String {
        match self.working {
            1 => "1 agent working".to_owned(),
            n => format!("{n} agents working"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(session: &str, status: Status, since: Option<i64>, spawn_index: usize) -> Agent {
        Agent {
            session: session.into(),
            name: session.to_uppercase(),
            status,
            attention: (status == Status::WaitingOnYou).then(|| format!("{session} needs you")),
            waiting_on: None,
            attention_since_ms: since,
            live: false,
            changed_at_ms: 0,
            spawn_index,
            unread: false,
            pending_spawn: None,
            updated_at: None,
            pull_request: None,
            step: None,
            listener: None,
            listener_item: None,
        }
    }

    #[test]
    fn the_card_shows_the_longest_waiting_agent_and_counts_the_rest() {
        let team = [
            agent("late", Status::WaitingOnYou, Some(20), 0),
            agent("busy", Status::Working, None, 1),
            agent("early", Status::WaitingOnYou, Some(10), 2),
        ];
        let card = AttentionCard::of(&team).unwrap();
        assert_eq!(card.session, "early");
        assert_eq!(card.summary, "early needs you");
        assert_eq!(card.count_label().as_deref(), Some("2 waiting"));
        let alone = AttentionCard::of(&team[..2]).unwrap();
        assert_eq!(alone.count_label(), None, "one waiting shows no count");
        assert_eq!(AttentionCard::of(&team[1..2]), None);
    }

    #[test]
    fn the_line_shows_only_while_the_lead_is_free() {
        let mut team = vec![
            agent("a", Status::Working, None, 0),
            agent("b", Status::Working, None, 1),
            agent("c", Status::Idle, None, 2),
        ];
        let idle = LineInputs {
            lead_state: "idle",
            lead_asks: false,
            archived: false,
            read_only: false,
            agents_view_focused: false,
        };
        let line = ActivityLine::of(&team, idle).unwrap();
        assert_eq!(line.text(), "2 agents working");
        assert!(!line.live, "from the listing alone: as of the last check");
        for (state, asks, shows) in [
            ("streaming_assistant_message", false, false),
            ("executing_tool", false, false),
            ("executing_tool", true, true),
            ("waiting_for_tool_confirmation", false, true),
        ] {
            let inputs = LineInputs { lead_state: state, lead_asks: asks, ..idle };
            assert_eq!(ActivityLine::of(&team, inputs).is_some(), shows, "{state} {asks}");
        }
        assert!(ActivityLine::of(&team, LineInputs { agents_view_focused: true, ..idle }).is_none());
        assert!(ActivityLine::of(&team, LineInputs { archived: true, ..idle }).is_none());
        team[0].pending_spawn = Some(true);
        assert!(ActivityLine::of(&team, idle).unwrap().live, "a spawn in flight is live");
        team.truncate(0);
        assert!(ActivityLine::of(&team, idle).is_none());
    }
}
