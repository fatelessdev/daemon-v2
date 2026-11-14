//! A workstream's agent roster, decided as the Factory desktop app decides it
//! (`renderer-index.js` R:864319-864501): each agent's status (`rLo`), the
//! groups and their order (`yYd`: Working by name, the rest by their latest
//! change), the attention line (`gYd`), the unread dot, and the "New agent"
//! rows a lead's spawn shows before its agent exists (`aLo`).
use std::collections::HashMap;

use zeron_doc::{MessagePart, SessionMessageEntry};
use zeron_proto::{
    ToolCall,
    mission::{AgentAttention, MissionSnapshot, MissionV2AgentStatus, MissionV2Listing, WorkerActivity},
};

/// The roster's groups, in the app's order (`missionV2Agents.group.*`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Status {
    WaitingOnYou,
    Working,
    Idle,
    Archived,
}

impl Status {
    pub const ORDER: [Status; 4] = [
        Status::WaitingOnYou,
        Status::Working,
        Status::Idle,
        Status::Archived,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Status::WaitingOnYou => "Waiting on you",
            Status::Working => "Working",
            Status::Idle => "Idle",
            Status::Archived => "Archived",
        }
    }
}

/// One roster row.
#[derive(Debug, Clone, PartialEq)]
pub struct Agent {
    /// Its session; a pending spawn's tool call id until it has one.
    pub session: String,
    pub name: String,
    pub status: Status,
    /// What it needs from the person (`gYd`), when it waits on you.
    pub attention: Option<String>,
    /// What kind of prompt it waits on, from the live state.
    pub waiting_on: Option<AgentAttention>,
    /// Since when it has waited on that prompt, in Unix milliseconds
    /// (`attention.sinceMs`).
    pub attention_since_ms: Option<i64>,
    /// Its status comes from the live state, not the last listing
    /// (`statusSource === Live`).
    pub live: bool,
    /// When its status last changed, in Unix milliseconds.
    pub changed_at_ms: i64,
    /// Its place in the lead's spawn order.
    pub spawn_index: usize,
    /// It came to need the person since they last opened it. The app marks
    /// a session unread when it needs input while not on show; a subagent
    /// finishing doesn't count (`EZu`), and opening it clears the mark.
    pub unread: bool,
    /// A spawn the lead made whose agent isn't listed yet (`pendingSpawn`):
    /// `true` while the spawn call is still in flight.
    pub pending_spawn: Option<bool>,
    pub updated_at: Option<String>,
    /// Its newest pull request and the badge naming it (`giu`, `miu`).
    pub pull_request: Option<(String, String)>,
    /// What it is doing now, from its own messages (`latestActivity`).
    pub step: Option<String>,
    /// The listener that started it; a listener agent's is its own session.
    pub listener: Option<String>,
    /// What that listener started it for.
    pub listener_item: Option<zeron_proto::mission::ListenerItem>,
}

/// A data source as Factory names it (`eRe`): its key and its label.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Source {
    pub key: String,
    pub label: String,
}

impl Source {
    pub fn of(kind: &str) -> Source {
        let key = kind.trim().to_lowercase().split(|c: char| c.is_whitespace() || c == '-').filter(|s| !s.is_empty()).collect::<Vec<_>>().join("_");
        let key = if key.is_empty() { "integration".to_owned() } else { key };
        let known = match key.as_str() {
            "amazon_s3" => Some("Amazon S3"),
            "bitbucket" => Some("Bitbucket"),
            "datadog" => Some("Datadog"),
            "email" => Some("Email"),
            "git" => Some("Git"),
            "github" => Some("GitHub"),
            "gitlab" => Some("GitLab"),
            "google_drive" => Some("Google Drive"),
            "jira" => Some("Jira"),
            "linear" => Some("Linear"),
            "microsoft_teams" => Some("Microsoft Teams"),
            "notion" => Some("Notion"),
            "pager_duty" | "pagerduty" => Some("PagerDuty"),
            "sentry" => Some("Sentry"),
            "slack" => Some("Slack"),
            "stripe" => Some("Stripe"),
            _ => None,
        };
        let label = known.map(str::to_owned).unwrap_or_else(|| {
            key.split('_')
                .filter(|w| !w.is_empty())
                .map(|w| {
                    let mut chars = w.chars();
                    chars.next().map(|c| c.to_uppercase().chain(chars).collect::<String>()).unwrap_or_default()
                })
                .collect::<Vec<_>>()
                .join(" ")
        });
        Source { key, label }
    }
}

/// The roster's automation filter (`filter.listenerId`): only the agents a
/// listener started, and the listener itself.
pub fn matches_listener(agent: &Agent, filter: Option<&str>) -> bool {
    filter.is_none_or(|id| agent.listener.as_deref() == Some(id))
}

/// An agent's newest pull request, and its badge: `#12`, or `#12 +2` when
/// it has more (Factory's `giu`, `miu`, R:884139-884146).
pub fn pull_request_badge(prs: &[zeron_proto::mission::WorkstreamPullRequest]) -> Option<(String, String)> {
    let newest = prs.iter().max_by_key(|pr| pr.recorded_at_ms)?;
    let extra = prs.len() - 1;
    let label = if extra > 0 { format!("#{} +{extra}", newest.number) } else { format!("#{}", newest.number) };
    Some((newest.url.clone(), label))
}

/// How long a returned spawn shows as a "New agent" row before its agent
/// is listed (`r8o`).
const SPAWN_GRACE_MS: i64 = 60_000;
/// The lead's spawn tool (`AH`).
const SPAWN_TOOL: &str = "SpawnAgent";

/// What the roster reads.
pub struct Inputs<'a> {
    pub listing: Option<&'a MissionV2Listing>,
    pub snapshot: Option<&'a MissionSnapshot>,
    /// The listed agents' working states Droid's daemon broadcast since the
    /// connection to it last opened (`getBroadcastWorkingState` while
    /// `isCurrent`).
    pub broadcast: &'a HashMap<String, WorkerActivity>,
    /// The lead's transcript, for its spawns.
    pub lead: &'a [SessionMessageEntry],
    /// The lead's turn is running (`isOrchestratorWorking`).
    pub lead_working: bool,
    /// When the person last opened each agent, in Unix milliseconds.
    pub seen: &'a HashMap<String, i64>,
    /// When each spawn (by tool call id) was first seen returned, from
    /// [`stamp_returned`]; the grace counts from it (`returnedAtMs`).
    pub returned: &'a HashMap<String, i64>,
    pub now_ms: i64,
}

/// Stamps the lead's spawns that came back since the last look. Only while
/// the lead works: a spawn already back when the roster first opens has no
/// live return time, and [`pending_spawns`] then counts from the end of its
/// turn instead.
pub fn stamp_returned(lead: &[SessionMessageEntry], lead_working: bool, returned: &mut HashMap<String, i64>, now_ms: i64) {
    if !lead_working {
        return;
    }
    for part in lead.iter().flat_map(|e| &e.parts) {
        if let MessagePart::Tool { id, call: ToolCall::Unknown { name, .. }, resolved: true, .. } = part
            && name == SPAWN_TOOL
        {
            returned.entry(id.clone()).or_insert(now_ms);
        }
    }
}

/// Every agent of the workstream, then its pending spawns.
pub fn agents(inputs: &Inputs) -> Vec<Agent> {
    let snapshot = inputs.snapshot;
    let mut agents: Vec<Agent> = Vec::new();
    for listed in inputs
        .listing
        .map(|l| l.agents.as_slice())
        .unwrap_or_default()
    {
        if agents.iter().any(|a| a.session == listed.session_id) {
            continue;
        }
        let session = listed.session_id.as_str();
        // Live when the lead relays the agent's state or the daemon's
        // broadcast of it is current (`wcu`: `s || a?.isCurrent`); the
        // newer of the two when both are.
        let live = newest(
            snapshot.and_then(|s| s.worker_activity.get(session)),
            inputs.broadcast.get(session),
        );
        let waiting_on = snapshot
            .and_then(|s| s.agent_attention.get(session))
            .copied();
        let attention = waiting_on
            .map(|_| {
                snapshot
                    .and_then(|s| s.agent_attention_summary.get(session).cloned())
                    .unwrap_or_else(|| "Needs your approval".into())
            })
            .or_else(|| listed_attention(listed.pending_questions, listed.pending_permissions));
        let status = if attention.is_some()
            || live.is_some_and(|a| a.state == "waiting_for_tool_confirmation")
        {
            Status::WaitingOnYou
        } else {
            match live.map(|a| a.state.as_str()) {
                Some("idle") => Status::Idle,
                Some(_) => Status::Working,
                None => match listed.status {
                    MissionV2AgentStatus::Working => Status::Working,
                    MissionV2AgentStatus::WaitingOnYou => Status::WaitingOnYou,
                    _ => Status::Idle,
                },
            }
        };
        // An archived agent reads Archived once it's idle; one still working
        // or waiting shows that (R:902231).
        let status = if status == Status::Idle && listed.status == MissionV2AgentStatus::Archived {
            Status::Archived
        } else {
            status
        };
        let updated_ms = listed.updated_at.as_deref().and_then(epoch_ms);
        let attention_since_ms = snapshot.and_then(|s| s.agent_attention_since.get(session).copied());
        // Since when it's been in this state: an open prompt's own time
        // first (`attention.sinceMs`, R:902248), else the live state's.
        let changed_at_ms = attention_since_ms
            .or(live.map(|a| a.changed_at_ms))
            .or(updated_ms)
            .unwrap_or_default();
        let seen = inputs.seen.get(session).copied();
        let unread = status == Status::WaitingOnYou
            && seen.is_none_or(|seen| attention_since_ms.or(updated_ms).is_some_and(|since| since > seen));
        agents.push(Agent {
            session: session.to_owned(),
            name: listed
                .title
                .clone()
                .filter(|t| !t.trim().is_empty())
                .unwrap_or_else(|| fallback_name(session)),
            status,
            attention: attention.filter(|_| status == Status::WaitingOnYou),
            waiting_on,
            attention_since_ms,
            live: live.is_some() || waiting_on.is_some(),
            changed_at_ms,
            spawn_index: agents.len(),
            unread,
            pending_spawn: None,
            updated_at: listed.updated_at.clone(),
            pull_request: pull_request_badge(&listed.pull_requests),
            step: snapshot.and_then(|s| s.worker_step.get(session).cloned()),
            listener: listed.listener_id.clone(),
            listener_item: listed.listener_item.clone(),
        });
    }
    // Live agents the listing doesn't have yet.
    if let Some(snapshot) = snapshot {
        let live = snapshot
            .worker_activity
            .keys()
            .chain(snapshot.agent_attention.keys());
        for session in live {
            if agents.iter().any(|a| &a.session == session) {
                continue;
            }
            let waiting_on = snapshot.agent_attention.get(session).copied();
            let activity = snapshot.worker_activity.get(session);
            let status = if waiting_on.is_some() {
                Status::WaitingOnYou
            } else if activity.is_some_and(|a| a.state != "idle") {
                Status::Working
            } else {
                Status::Idle
            };
            agents.push(Agent {
                session: session.clone(),
                name: fallback_name(session),
                status,
                attention: waiting_on.map(|_| {
                    snapshot
                        .agent_attention_summary
                        .get(session)
                        .cloned()
                        .unwrap_or_else(|| "Needs your approval".into())
                }),
                waiting_on,
                attention_since_ms: snapshot.agent_attention_since.get(session).copied(),
                live: true,
                changed_at_ms: activity.map(|a| a.changed_at_ms).unwrap_or_default(),
                spawn_index: agents.len(),
                unread: false,
                pending_spawn: None,
                updated_at: None,
                pull_request: None,
                step: snapshot.worker_step.get(session).cloned(),
                listener: None,
                listener_item: None,
            });
        }
    }
    let pending = pending_spawns(inputs, &agents);
    agents.extend(pending);
    agents
}

/// The later of two reports of a working state.
fn newest<'a>(a: Option<&'a WorkerActivity>, b: Option<&'a WorkerActivity>) -> Option<&'a WorkerActivity> {
    match (a, b) {
        (Some(a), Some(b)) => Some(if b.changed_at_ms > a.changed_at_ms { b } else { a }),
        (a, b) => a.or(b),
    }
}

/// A group folded until the person opens it: Archived (`Hru`).
pub fn folded_by_default(status: Status) -> bool {
    status == Status::Archived
}

/// The search's match: the agent's name or session id holds the query
/// (`zru`, R:896830), ignoring case.
pub fn matches_search(agent: &Agent, query: &str) -> bool {
    let query = query.trim().to_lowercase();
    query.is_empty() || [&agent.name, &agent.session].iter().any(|v| v.to_lowercase().contains(&query))
}

/// The agent a key moves to among the rows on show, as Factory's roster
/// moves (`zru`'s `onKeyDown`, R:896866-896900): Home and End to the ends;
/// Up and Down one row, held at the ends, starting from the last or the
/// first when none is selected. `None` for another key or no rows.
pub fn step_selection(order: &[String], current: Option<&str>, key: &str) -> Option<String> {
    let last = order.len().checked_sub(1)?;
    let at = current.and_then(|c| order.iter().position(|s| s == c));
    let next = match (key, at) {
        ("home", _) => 0,
        ("end", _) => last,
        ("down", None) => 0,
        ("up", None) => last,
        ("down", Some(at)) => (at + 1).min(last),
        ("up", Some(at)) => at.saturating_sub(1),
        _ => return None,
    };
    order.get(next).cloned()
}

/// The Idle group's "Last activity" window (`fCe`, R:507290; words
/// `missionAgentGroupHeader`, I:14808-14817).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LastActivity {
    #[default]
    All,
    OneHour,
    FourHours,
    EightHours,
    OneDay,
    TwoDays,
    SevenDays,
}

impl LastActivity {
    pub const ALL: [LastActivity; 7] = [
        LastActivity::All,
        LastActivity::OneHour,
        LastActivity::FourHours,
        LastActivity::EightHours,
        LastActivity::OneDay,
        LastActivity::TwoDays,
        LastActivity::SevenDays,
    ];

    pub fn label(self) -> &'static str {
        match self {
            LastActivity::All => "All",
            LastActivity::OneHour => "1 hour",
            LastActivity::FourHours => "4 hours",
            LastActivity::EightHours => "8 hours",
            LastActivity::OneDay => "1 day",
            LastActivity::TwoDays => "2 days",
            LastActivity::SevenDays => "7 days",
        }
    }

    fn max_age_ms(self) -> Option<i64> {
        const HOUR: i64 = 3_600_000;
        Some(match self {
            LastActivity::All => return None,
            LastActivity::OneHour => HOUR,
            LastActivity::FourHours => 4 * HOUR,
            LastActivity::EightHours => 8 * HOUR,
            LastActivity::OneDay => 24 * HOUR,
            LastActivity::TwoDays => 48 * HOUR,
            LastActivity::SevenDays => 7 * 24 * HOUR,
        })
    }

    /// Whether an idle agent whose state changed at `changed_at_ms` shows.
    pub fn admits(self, changed_at_ms: i64, now_ms: i64) -> bool {
        self.max_age_ms().is_none_or(|max| now_ms - changed_at_ms <= max)
    }
}

/// The roster in groups, each sorted as the app sorts it (`yYd`).
pub fn groups(agents: Vec<Agent>) -> Vec<(Status, Vec<Agent>)> {
    Status::ORDER
        .into_iter()
        .filter_map(|status| {
            let mut group: Vec<Agent> = agents
                .iter()
                .filter(|a| a.status == status)
                .cloned()
                .collect();
            if status == Status::Working {
                group.sort_by(|a, b| {
                    by_name(&a.name, &b.name).then_with(|| a.session.cmp(&b.session))
                });
            } else {
                group.sort_by(|a, b| {
                    b.changed_at_ms
                        .cmp(&a.changed_at_ms)
                        .then(a.spawn_index.cmp(&b.spawn_index))
                });
            }
            (!group.is_empty()).then_some((status, group))
        })
        .collect()
}

/// `Intl.Collator(numeric, sensitivity: base)`: case-blind, numbers by value.
fn by_name(a: &str, b: &str) -> std::cmp::Ordering {
    fn chunks(s: &str) -> Vec<(bool, String)> {
        let mut out: Vec<(bool, String)> = Vec::new();
        for c in s.chars() {
            let digit = c.is_ascii_digit();
            match out.last_mut() {
                Some((d, chunk)) if *d == digit => chunk.push(c),
                _ => out.push((digit, c.to_string())),
            }
        }
        out
    }
    let (a, b) = (chunks(&a.to_lowercase()), chunks(&b.to_lowercase()));
    for (x, y) in a.iter().zip(&b) {
        let order = match (x, y) {
            ((true, x), (true, y)) => {
                let (x, y) = (x.trim_start_matches('0'), y.trim_start_matches('0'));
                x.len().cmp(&y.len()).then_with(|| x.cmp(y))
            }
            ((_, x), (_, y)) => x.cmp(y),
        };
        if order.is_ne() {
            return order;
        }
    }
    a.len().cmp(&b.len())
}

/// The attention line from the listing's counts alone (no live prompt).
fn listed_attention(questions: u32, permissions: u32) -> Option<String> {
    if permissions > 0 {
        Some("Needs your approval".into())
    } else if questions == 1 {
        Some("Has 1 question for you".into())
    } else if questions > 1 {
        Some(format!("Has {questions} questions for you"))
    } else {
        None
    }
}

/// `missionV2Agents.fallbackAgentName`.
pub fn fallback_name(session: &str) -> String {
    format!("Agent {}", session.chars().take(8).collect::<String>())
}

/// The lead's spawns whose agent isn't listed yet (`aLo`): one still in
/// flight shows while the lead works and has given it a title; one that
/// returned shows until its agent is listed, for a minute at most. A spawn
/// that failed shows nothing.
fn pending_spawns(inputs: &Inputs, agents: &[Agent]) -> Vec<Agent> {
    let mut rows = Vec::new();
    for entry in inputs.lead {
        for part in &entry.parts {
            let MessagePart::Tool {
                id,
                call: ToolCall::Unknown { name, input },
                is_error,
                resolved,
                output,
                ..
            } = part
            else {
                continue;
            };
            if name != SPAWN_TOOL || *is_error {
                continue;
            }
            let title = input
                .as_ref()
                .and_then(|i| i["title"].as_str())
                .map(str::trim)
                .unwrap_or_default()
                .to_owned();
            let session = output.as_deref().and_then(spawned_session);
            if *resolved && session.is_none() {
                continue;
            }
            let in_flight = !*resolved;
            if in_flight && (!inputs.lead_working || title.is_empty()) {
                continue;
            }
            // Factory counts from `returnedAtMs ?? calledAtMs` (R:864477). The
            // doc keeps no return time, so the roster stamps it on first
            // sight; a spawn it never saw come back counts from the end of
            // its turn, which is no earlier than the return. Counting from
            // the call instead would hide a spawn that returned more than a
            // minute into a long turn before its agent is listed.
            let returned_at = inputs
                .returned
                .get(id)
                .copied()
                .unwrap_or(entry.created_at + entry.duration_ms.unwrap_or_default());
            if let Some(session) = &session
                && (agents.iter().any(|a| &a.session == session)
                    || inputs.now_ms - returned_at > SPAWN_GRACE_MS)
            {
                continue;
            }
            rows.push(Agent {
                session: session.unwrap_or_else(|| id.clone()),
                name: if title.is_empty() {
                    "New agent".into()
                } else {
                    title
                },
                status: Status::Working,
                attention: None,
                waiting_on: None,
                attention_since_ms: None,
                live: false,
                changed_at_ms: entry.created_at,
                spawn_index: agents.len() + rows.len(),
                unread: false,
                pending_spawn: Some(in_flight),
                updated_at: None,
                pull_request: None,
                step: None,
                listener: None,
                listener_item: None,
            });
        }
    }
    rows
}

/// The agent a spawn's result names (`{"sessionId": …}`, read as `lnn`).
fn spawned_session(output: &str) -> Option<String> {
    let start = output.find('{')?;
    let value: serde_json::Value = serde_json::from_str(output[start..].trim()).ok()?;
    value["sessionId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn epoch_ms(rfc3339: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(rfc3339)
        .ok()
        .map(|t| t.timestamp_millis())
}

/// A roster row's second line and whether it shimmers, as Factory's `kYd`
/// decides it (R:864571-864605): what the agent waits on, else "Starting"
/// for a spawn in flight, else, while it works, its latest step ("Running 2
/// commands", `Nkt`) or "Working"; nothing when idle.
pub fn activity_line(agent: &Agent) -> Option<(String, bool)> {
    if agent.pending_spawn == Some(true) {
        return Some(("Starting".to_owned(), true));
    }
    if let Some(attention) = &agent.attention {
        return Some((attention.clone(), false));
    }
    (agent.status == Status::Working)
        .then(|| (agent.step.clone().unwrap_or_else(|| "Working".to_owned()), true))
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeron_doc::MessageRole;
    use zeron_proto::mission::MissionV2Agent;

    fn listed(
        session: &str,
        title: &str,
        status: MissionV2AgentStatus,
        updated: &str,
    ) -> MissionV2Agent {
        MissionV2Agent {
            session_id: session.into(),
            title: Some(title.into()),
            status,
            updated_at: Some(updated.into()),
            last_text: None,
            pending_questions: 0,
            pending_permissions: 0,
            pull_requests: Vec::new(),
            listener_id: None,
            listener_item: None,
        }
    }

    fn spawn(
        id: &str,
        title: &str,
        resolved: bool,
        output: Option<&str>,
        at: i64,
    ) -> SessionMessageEntry {
        SessionMessageEntry {
            id: format!("m-{id}"),
            role: MessageRole::Assistant,
            parts: vec![MessagePart::Tool {
                id: id.into(),
                call: ToolCall::Unknown {
                    name: SPAWN_TOOL.into(),
                    input: Some(serde_json::json!({"title": title})),
                },
                is_error: false,
                resolved,
                output: output.map(str::to_owned),
                diff: None,
                preview_paths: Vec::new(),
                output_ref: None,
                output_bytes: None,
                diff_ref: None,
                diff_stats: None,
                subagent_ref: None,
                subagent_status: None,
                subagent_tail: None,
                exit_code: None,
                output_truncated: false,
                output_lines: None,
            }],
            created_at: at,
            device_id: "d".into(),
            status: None,
            continuation_of: None,
            duration_ms: None,
        }
    }

    #[test]
    fn grouped_and_sorted_as_the_desktop_roster() {
        let listing = MissionV2Listing {
            pull_requests: Vec::new(),
            space_id: None,
            ledger: false,
            symbol: None,
            archived: false,
            session_id: "lead".into(),
            title: None,
            cwd: None,
            updated_at: None,
            agents: vec![
                listed(
                    "a",
                    "Agent 10",
                    MissionV2AgentStatus::Working,
                    "2026-11-03T10:00:00Z",
                ),
                listed(
                    "b",
                    "agent 9",
                    MissionV2AgentStatus::Working,
                    "2026-11-03T09:00:00Z",
                ),
                listed(
                    "c",
                    "Old",
                    MissionV2AgentStatus::Idle,
                    "2026-11-03T08:00:00Z",
                ),
                listed(
                    "d",
                    "New",
                    MissionV2AgentStatus::Idle,
                    "2026-11-03T11:00:00Z",
                ),
                listed(
                    "e",
                    "Gone",
                    MissionV2AgentStatus::Archived,
                    "2026-11-03T07:00:00Z",
                ),
            ],
        };
        let mut snapshot = MissionSnapshot::default();
        snapshot
            .agent_attention
            .insert("c".into(), AgentAttention::Permission);
        snapshot
            .agent_attention_summary
            .insert("c".into(), "Needs approval to run Execute".into());
        let seen = HashMap::from([("d".to_owned(), epoch_ms("2026-11-03T12:00:00Z").unwrap())]);
        let inputs = Inputs {
            listing: Some(&listing),
            snapshot: Some(&snapshot),
            lead: &[],
            lead_working: true,
            broadcast: &HashMap::new(),
            seen: &seen,
            returned: &HashMap::new(),
            now_ms: 0,
        };
        let grouped = groups(agents(&inputs));
        let shape: Vec<(Status, Vec<&str>)> = grouped
            .iter()
            .map(|(s, g)| (*s, g.iter().map(|a| a.session.as_str()).collect()))
            .collect();
        assert_eq!(
            shape,
            [
                (Status::WaitingOnYou, vec!["c"]),
                (Status::Working, vec!["b", "a"]),
                (Status::Idle, vec!["d"]),
                (Status::Archived, vec!["e"]),
            ]
        );
        assert_eq!(
            grouped[0].1[0].attention.as_deref(),
            Some("Needs approval to run Execute")
        );
        assert!(grouped[0].1[0].unread, "it needs the person, who hasn't opened it");
        assert!(!grouped[1].1[0].unread, "working doesn't count");
        assert!(!grouped[2].1[0].unread, "nor does an agent finishing");
    }

    #[test]
    fn live_state_wins_over_the_listing() {
        let listing = MissionV2Listing {
            pull_requests: Vec::new(),
            space_id: None,
            ledger: false,
            symbol: None,
            archived: false,
            session_id: "lead".into(),
            title: None,
            cwd: None,
            updated_at: None,
            agents: vec![listed(
                "a",
                "A",
                MissionV2AgentStatus::Working,
                "2026-11-03T10:00:00Z",
            )],
        };
        let mut snapshot = MissionSnapshot::default();
        snapshot.worker_activity.insert(
            "a".into(),
            WorkerActivity {
                state: "idle".into(),
                changed_at_ms: 5,
            },
        );
        snapshot.worker_activity.insert(
            "fresh".into(),
            WorkerActivity {
                state: "executing_tool".into(),
                changed_at_ms: 6,
            },
        );
        let seen = HashMap::new();
        let all = agents(&Inputs {
            listing: Some(&listing),
            snapshot: Some(&snapshot),
            broadcast: &HashMap::new(),
            lead: &[],
            lead_working: false,
            seen: &seen,
            returned: &HashMap::new(),
            now_ms: 0,
        });
        let of = |s: &str| all.iter().find(|a| a.session == s).unwrap().status;
        assert_eq!(of("a"), Status::Idle);
        assert_eq!(of("fresh"), Status::Working);
        assert_eq!(
            all.iter().find(|a| a.session == "fresh").unwrap().name,
            "Agent fresh"
        );
    }

    #[test]
    fn a_current_broadcast_is_live_and_the_newer_report_wins() {
        let listing = MissionV2Listing {
            pull_requests: Vec::new(),
            space_id: None,
            ledger: false,
            symbol: None,
            archived: false,
            session_id: "lead".into(),
            title: None,
            cwd: None,
            updated_at: None,
            agents: vec![
                listed("a", "A", MissionV2AgentStatus::Idle, "2026-11-03T10:00:00Z"),
                listed("b", "B", MissionV2AgentStatus::Working, "2026-11-03T10:00:00Z"),
            ],
        };
        let activity = |state: &str, changed_at_ms| WorkerActivity { state: state.into(), changed_at_ms };
        let mut snapshot = MissionSnapshot::default();
        snapshot.worker_activity.insert("b".into(), activity("executing_tool", 5));
        let broadcast = HashMap::from([
            ("a".to_owned(), activity("streaming_assistant_message", 7)),
            ("b".to_owned(), activity("idle", 9)),
        ]);
        let seen = HashMap::new();
        let all = agents(&Inputs {
            listing: Some(&listing),
            snapshot: Some(&snapshot),
            broadcast: &broadcast,
            lead: &[],
            lead_working: false,
            seen: &seen,
            returned: &HashMap::new(),
            now_ms: 0,
        });
        let of = |s: &str| all.iter().find(|a| a.session == s).unwrap();
        assert_eq!((of("a").status, of("a").live, of("a").changed_at_ms), (Status::Working, true, 7));
        assert_eq!((of("b").status, of("b").changed_at_ms), (Status::Idle, 9));
    }

    #[test]
    fn a_spawn_shows_as_a_new_agent_until_its_agent_is_listed() {
        let listing = MissionV2Listing {
            pull_requests: Vec::new(),
            space_id: None,
            ledger: false,
            symbol: None,
            archived: false,
            session_id: "lead".into(),
            title: None,
            cwd: None,
            updated_at: None,
            agents: vec![listed(
                "listed",
                "Listed",
                MissionV2AgentStatus::Idle,
                "2026-11-03T10:00:00Z",
            )],
        };
        let lead = vec![
            spawn("t1", "Keeper", false, None, 1_000),
            spawn("t2", "", false, None, 1_000),
            spawn("t3", "Done", true, Some(r#"{"sessionId":"listed"}"#), 1_000),
            spawn("t4", "Fresh", true, Some(r#"{"sessionId":"s-4"}"#), 1_000),
            spawn(
                "t5",
                "Stale",
                true,
                Some(r#"{"sessionId":"s-5"}"#),
                -100_000,
            ),
            spawn("t6", "Failed", true, Some("error"), 1_000),
        ];
        let seen = HashMap::new();
        let broadcast = HashMap::new();
        let returned = HashMap::new();
        let inputs = |working| Inputs {
            listing: Some(&listing),
            snapshot: None,
            broadcast: &broadcast,
            lead: &lead,
            lead_working: working,
            seen: &seen,
            returned: &returned,
            now_ms: 2_000,
        };
        let pending: Vec<(String, String, Option<bool>)> = agents(&inputs(true))
            .into_iter()
            .filter(|a| a.pending_spawn.is_some())
            .map(|a| (a.session, a.name, a.pending_spawn))
            .collect();
        assert_eq!(
            pending,
            [
                ("t1".into(), "Keeper".into(), Some(true)),
                ("s-4".into(), "Fresh".into(), Some(false)),
            ]
        );
        assert!(
            agents(&inputs(false))
                .iter()
                .all(|a| a.pending_spawn != Some(true))
        );
    }

    #[test]
    fn archived_reads_only_when_idle_and_waiting_dates_from_the_ask() {
        let listing = MissionV2Listing {
            pull_requests: Vec::new(),
            space_id: None,
            ledger: false,
            symbol: None,
            archived: false,
            session_id: "lead".into(),
            title: None,
            cwd: None,
            updated_at: None,
            agents: vec![
                listed("busy", "Busy", MissionV2AgentStatus::Archived, "2026-11-03T10:00:00Z"),
                listed("done", "Done", MissionV2AgentStatus::Archived, "2026-11-03T10:00:00Z"),
                listed("asks", "Asks", MissionV2AgentStatus::Working, "2026-11-03T10:00:00Z"),
            ],
        };
        let activity = |state: &str, changed_at_ms| WorkerActivity { state: state.into(), changed_at_ms };
        let mut snapshot = MissionSnapshot::default();
        snapshot.agent_attention.insert("asks".into(), AgentAttention::Permission);
        snapshot.agent_attention_since.insert("asks".into(), 42);
        let broadcast = HashMap::from([
            ("busy".to_owned(), activity("executing_tool", 7)),
            ("asks".to_owned(), activity("executing_tool", 99)),
        ]);
        let seen = HashMap::new();
        let all = agents(&Inputs {
            listing: Some(&listing),
            snapshot: Some(&snapshot),
            broadcast: &broadcast,
            lead: &[],
            lead_working: false,
            seen: &seen,
            returned: &HashMap::new(),
            now_ms: 0,
        });
        let of = |s: &str| all.iter().find(|a| a.session == s).unwrap();
        // R:902231: Archived only when the agent would otherwise read Idle.
        assert_eq!(of("busy").status, Status::Working);
        assert_eq!(of("done").status, Status::Archived);
        // R:902248: `attention.sinceMs` first.
        assert_eq!((of("asks").status, of("asks").changed_at_ms), (Status::WaitingOnYou, 42));
    }

    #[test]
    fn a_spawn_counts_its_grace_from_its_return_not_its_call() {
        let lead = vec![spawn("t1", "Late", true, Some(r#"{"sessionId":"s-1"}"#), 0)];
        let (seen, broadcast) = (HashMap::new(), HashMap::new());
        let mut returned = HashMap::new();
        // The spawn comes back 90 s into the lead's turn; the roster sees it then.
        stamp_returned(&lead, true, &mut returned, 90_000);
        let shown = |returned: &HashMap<String, i64>, now_ms| {
            agents(&Inputs {
                listing: None,
                snapshot: None,
                broadcast: &broadcast,
                lead: &lead,
                lead_working: true,
                seen: &seen,
                returned,
                now_ms,
            })
            .iter()
            .any(|a| a.session == "s-1")
        };
        assert!(shown(&returned, 100_000), "a minute from the return, not the call");
        assert!(!shown(&returned, 160_000));
        // Never seen returning, nor the turn's end known: counts from the call.
        assert!(!shown(&HashMap::new(), 100_000));
        // Stamping waits for a working lead and keeps the first sighting.
        stamp_returned(&lead, true, &mut returned, 150_000);
        assert_eq!(returned["t1"], 90_000);
        let mut idle = HashMap::new();
        stamp_returned(&lead, false, &mut idle, 1);
        assert!(idle.is_empty());
    }

    #[test]
    fn names_sort_numerically_and_without_case() {
        assert!(by_name("agent 9", "Agent 10").is_lt());
        assert!(by_name("Beta", "alpha").is_gt());
    }

    #[test]
    fn a_rows_second_line_is_factorys() {
        let agent = |status, attention: Option<&str>, pending: Option<bool>| Agent {
            session: "s".into(),
            name: "A".into(),
            status,
            attention: attention.map(Into::into),
            waiting_on: None,
            attention_since_ms: None,
            live: true,
            changed_at_ms: 0,
            spawn_index: 0,
            unread: false,
            pending_spawn: pending,
            updated_at: None,
            pull_request: None,
            step: None,
            listener: None,
            listener_item: None,
        };
        assert_eq!(activity_line(&agent(Status::Working, None, Some(true))), Some(("Starting".into(), true)));
        assert_eq!(
            activity_line(&agent(Status::WaitingOnYou, Some("Has 1 question for you"), None)),
            Some(("Has 1 question for you".into(), false))
        );
        assert_eq!(activity_line(&agent(Status::Working, None, None)), Some(("Working".into(), true)));
        let mut running = agent(Status::Working, None, None);
        running.step = Some("Running 2 commands".into());
        assert_eq!(activity_line(&running), Some(("Running 2 commands".into(), true)));
        running.status = Status::Idle;
        assert_eq!(activity_line(&running), None);
        assert_eq!(activity_line(&agent(Status::Idle, None, None)), None);
    }

    #[test]
    fn an_agents_badge_names_its_newest_pull_request() {
        use zeron_proto::mission::WorkstreamPullRequest;
        let pr = |number, at| WorkstreamPullRequest {
            url: format!("https://github.com/o/r/pull/{number}"),
            number,
            title: None,
            last_action: "create".into(),
            recorded_at_ms: at,
        };
        assert_eq!(pull_request_badge(&[]), None);
        assert_eq!(pull_request_badge(&[pr(7, 1)]), Some(("https://github.com/o/r/pull/7".into(), "#7".into())));
        assert_eq!(pull_request_badge(&[pr(7, 1), pr(9, 5), pr(8, 3)]).map(|(_, l)| l), Some("#9 +2".into()));
    }

    #[test]
    fn folding_search_and_the_idle_window_are_factorys() {
        assert!(folded_by_default(Status::Archived));
        assert!(!folded_by_default(Status::Idle));
        let mut agent = Agent {
            session: "abc123".into(),
            name: "Question Asker".into(),
            status: Status::Idle,
            attention: None,
            waiting_on: None,
            attention_since_ms: None,
            live: false,
            changed_at_ms: 0,
            spawn_index: 0,
            unread: false,
            pending_spawn: None,
            updated_at: None,
            pull_request: None,
            step: None,
            listener: None,
            listener_item: None,
        };
        assert!(matches_search(&agent, "asker"));
        assert!(matches_search(&agent, "ABC1"));
        assert!(!matches_search(&agent, "writer"));
        agent.changed_at_ms = 0;
        let hour = 3_600_000;
        assert!(LastActivity::All.admits(0, 100 * hour));
        assert!(LastActivity::OneHour.admits(0, hour));
        assert!(!LastActivity::OneHour.admits(0, hour + 1));
        assert!(LastActivity::SevenDays.admits(0, 7 * 24 * hour));
        assert_eq!(LastActivity::ALL.map(LastActivity::label).join(", "), "All, 1 hour, 4 hours, 8 hours, 1 day, 2 days, 7 days");
    }

    #[test]
    fn listeners_and_what_they_started_carry_factorys_marks() {
        let base = Agent {
            session: "listener-1".into(),
            name: "Triage".into(),
            status: Status::Idle,
            attention: None,
            waiting_on: None,
            attention_since_ms: None,
            live: false,
            changed_at_ms: 0,
            spawn_index: 0,
            unread: false,
            pending_spawn: None,
            updated_at: None,
            pull_request: None,
            step: None,
            listener: Some("listener-1".into()),
            listener_item: None,
        };
        let started = Agent {
            session: "agent-2".into(),
            listener_item: Some(zeron_proto::mission::ListenerItem {
                source: "pager-duty".into(),
                label: Some("P1".into()),
                id: "INC-7".into(),
                title: "Checkout is down".into(),
                url: Some("javascript:alert(1)".into()),
                details: None,
            }),
            ..base.clone()
        };
        let source = Source::of("pager-duty");
        assert_eq!((source.key.as_str(), source.label.as_str()), ("pager_duty", "PagerDuty"));
        assert_eq!(Source::of("custom feed").label, "Custom Feed");
        let other = Agent { session: "agent-3".into(), listener: None, listener_item: None, ..base.clone() };
        assert!(matches_listener(&started, Some("listener-1")));
        assert!(!matches_listener(&other, Some("listener-1")));
        assert!(matches_listener(&other, None));
    }

    #[test]
    fn keys_move_through_the_rows_as_factorys_do() {
        let order: Vec<String> = ["a", "b", "c"].map(Into::into).to_vec();
        assert_eq!(step_selection(&order, None, "down").as_deref(), Some("a"));
        assert_eq!(step_selection(&order, None, "up").as_deref(), Some("c"));
        assert_eq!(step_selection(&order, Some("b"), "down").as_deref(), Some("c"));
        assert_eq!(step_selection(&order, Some("c"), "down").as_deref(), Some("c"));
        assert_eq!(step_selection(&order, Some("a"), "up").as_deref(), Some("a"));
        assert_eq!(step_selection(&order, Some("b"), "home").as_deref(), Some("a"));
        assert_eq!(step_selection(&order, Some("a"), "end").as_deref(), Some("c"));
        assert_eq!(step_selection(&order, Some("a"), "x"), None);
        assert_eq!(step_selection(&[], None, "down"), None);
    }
}

