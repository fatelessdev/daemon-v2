//! Workstreams (Droid's Missions 2.0) as Droid's daemon reports them. A
//! workstream has no folder of its own: its lead is a session tagged
//! `mission-v2` `{kind: "orchestrator", missionId: <its own id>}`, and each
//! agent a session tagged `{kind: "agent", missionId: <the lead>}`.
use std::collections::HashMap;

use chrono::{DateTime, Utc};
use serde_json::Value;
use zeron_proto::mission::{MissionV2Agent, MissionV2AgentStatus, MissionV2Listing, WorkstreamPullRequest};

/// Droid's tag on every Missions 2.0 session (`MISSION_V2_SESSION_TAG`).
pub(super) const TAG: &str = "mission-v2";

/// The session's tags with it made the lead of its own Missions 2.0 mission
/// (Droid's `getMissionLeadTags`); its agents run on `agents.model` and
/// `agents.reasoning` when set (the desktop app's `W7r`).
pub(super) fn lead_tags(tags: &Value, session: &str, agents: &AgentSettings) -> Value {
    let mut metadata = serde_json::json!({"kind": "orchestrator", "missionId": session});
    if let Some(model) = &agents.model {
        metadata["agentModel"] = Value::String(model.clone());
    }
    if let Some(effort) = &agents.reasoning {
        metadata["agentReasoningEffort"] = Value::String(effort.clone());
    }
    let mut tags = without_tag(tags);
    if let Value::Array(list) = &mut tags {
        list.push(serde_json::json!({"name": TAG, "metadata": metadata}));
    }
    tags
}

/// The session's tags without its Missions 2.0 role.
pub(super) fn without_tag(tags: &Value) -> Value {
    Value::Array(
        tags.as_array()
            .into_iter()
            .flatten()
            .filter(|tag| tag["name"] != TAG)
            .cloned()
            .collect(),
    )
}

/// What a lead's agents run on (unset: they inherit).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct AgentSettings {
    pub model: Option<String>,
    pub reasoning: Option<String>,
}

/// What the lead's tags give its agents.
pub(super) fn agent_settings(tags: &Value) -> AgentSettings {
    let metadata = tags
        .as_array()
        .into_iter()
        .flatten()
        .find(|tag| tag["name"] == TAG && tag["metadata"]["kind"] == "orchestrator")
        .map(|tag| &tag["metadata"]);
    AgentSettings {
        model: metadata.and_then(|m| m["agentModel"].as_str()).map(str::to_owned),
        reasoning: metadata.and_then(|m| m["agentReasoningEffort"].as_str()).map(str::to_owned),
    }
}

/// Whether the tags make the session a Missions 2.0 lead.
pub(super) fn is_lead(tags: &Value) -> bool {
    tags.as_array()
        .into_iter()
        .flatten()
        .any(|tag| tag["name"] == TAG && tag["metadata"]["kind"] == "orchestrator")
}

/// Every workstream as Droid's daemon reports it, most recently active
/// first: its sessions listing (`daemon.list_available_sessions`, every
/// page, archived agents included) for who is in it, and its opened sessions
/// (`daemon.list_opened_sessions`) for what each live one is doing. Each
/// agent's status is the desktop roster's (`renderer-index.js` `rLo`):
/// waiting on you with an open question or permission or a pending tool
/// confirmation, working while not idle, archived, else idle.
pub(super) async fn list_live(
    connection: &super::daemon_client::Connection,
) -> Result<Vec<MissionV2Listing>, crate::HarnessError> {
    let mut sessions = Vec::new();
    let mut end_before: Option<Value> = None;
    loop {
        let mut params = serde_json::json!({
            "limit": 100,
            "includeArchived": true,
            "filter": {"missionSessions": true, "missionVersion": "v2"},
        });
        if let Some(cursor) = end_before.take() {
            params["endBefore"] = cursor;
        }
        let page = answer(connection.call("daemon.list_available_sessions", params).await?)?;
        sessions.extend(page["sessions"].as_array().cloned().unwrap_or_default());
        match (page["hasMore"].as_bool(), page.get("nextCursor")) {
            (Some(true), Some(cursor)) if !cursor.is_null() => end_before = Some(cursor.clone()),
            _ => break,
        }
    }
    let opened = answer(
        connection
            .call("daemon.list_opened_sessions", serde_json::json!({"includeArchived": true}))
            .await?,
    )?;
    let working: HashMap<String, String> = opened["sessions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|s| Some((s["sessionId"].as_str()?.to_owned(), s["workingState"].as_str()?.to_owned())))
        .collect();
    Ok(listings_from_daemon(&sessions, &working))
}

fn answer(
    result: Result<Value, super::rpc::Failure>,
) -> Result<Value, crate::HarnessError> {
    result.map_err(|f| crate::HarnessError::Protocol(format!("Factory daemon: {}", f.message)))
}

/// The tag's role and mission in a listed session.
fn role(session: &Value) -> Option<(&str, &str)> {
    session["tags"].as_array()?.iter().find_map(|tag| {
        (tag["name"] == TAG).then(|| {
            (
                tag["metadata"]["kind"].as_str().unwrap_or_default(),
                tag["metadata"]["missionId"].as_str().unwrap_or_default(),
            )
        })
    })
}

/// The shared folder on a lead's tag (`U7r`: `metadata.spaceId`).
fn space_id(session: &Value) -> Option<String> {
    tag_text(session, "spaceId")
}

/// The lead runs on the Ledger (`isMissionV2LedgerOn`,
/// `droid/packages/utils/src/session/index.ts`).
fn ledger(session: &Value) -> bool {
    session["tags"]
        .as_array()
        .is_some_and(|tags| tags.iter().any(|tag| tag["name"] == TAG && tag["metadata"]["ledger"] == true))
}

/// A text field of the session's mission tag's metadata, when not empty.
fn tag_text(session: &Value, key: &str) -> Option<String> {
    session["tags"].as_array()?.iter().find(|tag| tag["name"] == TAG).and_then(|tag| {
        tag["metadata"][key].as_str().filter(|s| !s.is_empty()).map(str::to_owned)
    })
}

fn epoch(seconds: &Value) -> Option<String> {
    let seconds = seconds.as_f64()?;
    DateTime::<Utc>::from_timestamp(seconds as i64, 0).map(|t| t.to_rfc3339())
}

/// A `pull_request` artifact as the desktop app reads one (`hbl`): created,
/// updated, closed or merged (a `view` is not one), with a number its URL
/// names (GitHub's `/pull/N`, GitLab's `/-/merge_requests/N`).
fn pull_request(artifact: &Value) -> Option<WorkstreamPullRequest> {
    if artifact["kind"] != "pull_request" {
        return None;
    }
    let action = artifact["action"].as_str().unwrap_or("create");
    if !["create", "update", "close", "merge"].contains(&action) {
        return None;
    }
    let url = artifact["url"].as_str()?;
    let path: Vec<&str> = url.split('?').next()?.split('/').filter(|p| !p.is_empty()).collect();
    let at = path.iter().rposition(|p| *p == "pull" || *p == "merge_requests")?;
    let number = path.get(at + 1)?.parse().ok()?;
    let recorded_at_ms = artifact["createdAt"]
        .as_str()
        .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
        .map_or(0, |t| t.timestamp_millis());
    Some(WorkstreamPullRequest {
        url: url.to_owned(),
        number,
        title: artifact["title"].as_str().map(str::to_owned),
        last_action: action.to_owned(),
        recorded_at_ms,
    })
}

/// How much an action says about a pull request's state (`FQn`).
fn weight(action: &str) -> u8 {
    match action {
        "merge" => 2,
        "close" => 1,
        _ => 0,
    }
}

/// The pull requests of several sessions' artifacts, one per URL (`jke`):
/// the newest record's title, the weightiest action, the latest time.
fn pull_requests<'a>(artifacts: impl IntoIterator<Item = &'a Value>) -> Vec<WorkstreamPullRequest> {
    let mut merged: Vec<WorkstreamPullRequest> = Vec::new();
    for pr in artifacts
        .into_iter()
        .flat_map(|a| a.as_array().into_iter().flatten())
        .filter_map(pull_request)
    {
        let Some(seen) = merged.iter_mut().find(|m| m.url == pr.url) else {
            merged.push(pr);
            continue;
        };
        let title = if pr.recorded_at_ms >= seen.recorded_at_ms {
            pr.title.or(seen.title.take())
        } else {
            seen.title.take().or(pr.title)
        };
        seen.title = title;
        if weight(&pr.last_action) > weight(&seen.last_action) {
            seen.last_action = pr.last_action;
        }
        seen.recorded_at_ms = seen.recorded_at_ms.max(pr.recorded_at_ms);
    }
    merged
}

fn listings_from_daemon(sessions: &[Value], working: &HashMap<String, String>) -> Vec<MissionV2Listing> {
    let mut agents: HashMap<&str, Vec<(f64, MissionV2Agent)>> = HashMap::new();
    let mut artifacts: HashMap<&str, Vec<&Value>> = HashMap::new();
    for session in sessions {
        let Some(("agent", mission)) = role(session) else {
            continue;
        };
        artifacts.entry(mission).or_default().push(&session["artifacts"]);
        let Some(id) = session["sessionId"].as_str() else {
            continue;
        };
        let count = |key: &str| session[key].as_u64().unwrap_or_default() as u32;
        let (questions, permissions) = (count("pendingAskUserRequestCount"), count("pendingPermissionRequestCount"));
        let state = working.get(id).map(String::as_str);
        let status = if questions > 0 || permissions > 0 || state == Some("waiting_for_tool_confirmation") {
            MissionV2AgentStatus::WaitingOnYou
        } else if state.is_some_and(|s| s != "idle") {
            MissionV2AgentStatus::Working
        } else if !session["archivedAt"].is_null() {
            MissionV2AgentStatus::Archived
        } else {
            MissionV2AgentStatus::Idle
        };
        let agent = MissionV2Agent {
            session_id: id.to_owned(),
            title: session["title"].as_str().map(str::to_owned),
            status,
            updated_at: epoch(&session["updatedAt"]),
            last_text: None,
            pending_questions: questions,
            pending_permissions: permissions,
            pull_requests: pull_requests(std::iter::once(&session["artifacts"])),
            listener_id: tag_text(session, "listenerId"),
            // `abr`: the item travels as JSON in a string.
            listener_item: tag_text(session, "listenerItem").and_then(|item| serde_json::from_str(&item).ok()),
        };
        let updated = session["updatedAt"].as_f64().unwrap_or_default();
        agents.entry(mission).or_default().push((updated, agent));
    }
    let mut leads: Vec<(f64, MissionV2Listing)> = sessions
        .iter()
        .filter_map(|session| {
            let id = session["sessionId"].as_str()?;
            match role(session) {
                Some(("orchestrator", mission)) if mission == id => {}
                _ => return None,
            }
            let mut team = agents.remove(id).unwrap_or_default();
            team.sort_by(|a, b| b.0.total_cmp(&a.0));
            let updated = team
                .iter()
                .map(|(t, _)| *t)
                .fold(session["updatedAt"].as_f64().unwrap_or_default(), f64::max);
            Some((
                updated,
                MissionV2Listing {
                    session_id: id.to_owned(),
                    title: session["title"].as_str().map(str::to_owned),
                    cwd: session["cwd"].as_str().map(str::to_owned),
                    updated_at: epoch(&serde_json::json!(updated)),
                    agents: team.into_iter().map(|(_, a)| a).collect(),
                    pull_requests: pull_requests(
                        std::iter::once(&session["artifacts"])
                            .chain(artifacts.get(id).into_iter().flatten().copied()),
                    ),
                    space_id: space_id(session),
                    ledger: ledger(session),
                },
            ))
        })
        .collect();
    leads.sort_by(|a, b| b.0.total_cmp(&a.0));
    leads.into_iter().map(|(_, l)| l).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn daemon_listing_groups_agents_as_the_desktop_roster_does() {
        let tag = |kind: &str, mission: &str| {
            serde_json::json!([{"name": "mission-v2", "metadata": {"kind": kind, "missionId": mission}}])
        };
        let sessions = vec![
            serde_json::json!({"sessionId": "lead", "title": "Ship it", "cwd": "C:/w", "updatedAt": 100, "tags": tag("orchestrator", "lead")}),
            serde_json::json!({"sessionId": "asks", "title": "Asker", "updatedAt": 110, "pendingAskUserRequestCount": 1, "tags": tag("agent", "lead")}),
            serde_json::json!({"sessionId": "busy", "updatedAt": 120, "tags": tag("agent", "lead")}),
            serde_json::json!({"sessionId": "gone", "updatedAt": 90, "archivedAt": "2026-11-01T00:00:00Z", "tags": tag("agent", "lead")}),
            serde_json::json!({"sessionId": "rest", "updatedAt": 95, "tags": tag("agent", "lead")}),
            serde_json::json!({"sessionId": "other", "updatedAt": 1, "tags": tag("agent", "elsewhere")}),
        ];
        let working = HashMap::from([
            ("busy".to_owned(), "executing_tool".to_owned()),
            ("rest".to_owned(), "idle".to_owned()),
        ]);
        let listings = listings_from_daemon(&sessions, &working);
        assert_eq!(listings.len(), 1);
        let lead = &listings[0];
        assert_eq!(lead.title.as_deref(), Some("Ship it"));
        let status: Vec<_> = lead.agents.iter().map(|a| (a.session_id.as_str(), a.status)).collect();
        assert_eq!(
            status,
            [
                ("busy", MissionV2AgentStatus::Working),
                ("asks", MissionV2AgentStatus::WaitingOnYou),
                ("rest", MissionV2AgentStatus::Idle),
                ("gone", MissionV2AgentStatus::Archived),
            ]
        );
        assert_eq!(lead.agents[1].pending_questions, 1);
    }

    #[test]
    fn pull_requests_merge_by_url_as_the_prs_tab_does() {
        let pr = |url: &str, action: &str, at: &str, title: Option<&str>| {
            serde_json::json!({"kind": "pull_request", "action": action, "url": url, "createdAt": at, "title": title})
        };
        let lead = serde_json::json!([
            pr("https://github.com/o/r/pull/7", "create", "2026-11-01T00:00:00Z", Some("Old title")),
            {"kind": "link", "action": "view", "url": "https://example.com"},
        ]);
        let agent = serde_json::json!([
            pr("https://github.com/o/r/pull/7", "merge", "2026-11-02T00:00:00Z", Some("New title")),
            pr("https://gitlab.com/g/p/-/merge_requests/3", "view", "2026-11-02T00:00:00Z", None),
            pr("https://github.com/o/r/pull/9", "close", "2026-11-03T00:00:00Z", None),
        ]);
        let prs = pull_requests([&lead, &agent]);
        assert_eq!(prs.len(), 2, "a view is not a pull request the workstream made");
        assert_eq!((prs[0].number, prs[0].last_action.as_str()), (7, "merge"));
        assert_eq!(prs[0].title.as_deref(), Some("New title"));
        assert_eq!((prs[1].number, prs[1].last_action.as_str()), (9, "close"));
    }
}
