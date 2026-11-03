//! Workstreams (Droid's Missions 2.0) as Droid's daemon reports them. A
//! workstream has no folder of its own: its lead is a session tagged
//! `mission-v2` `{kind: "orchestrator", missionId: <its own id>}`, and each
//! agent a session tagged `{kind: "agent", missionId: <the lead>}`.
use std::collections::HashMap;

use chrono::{DateTime, Utc};
use serde_json::Value;
use zeron_proto::mission::{MissionV2Agent, MissionV2AgentStatus, MissionV2Listing};

/// Droid's tag on every Missions 2.0 session (`MISSION_V2_SESSION_TAG`).
pub(super) const TAG: &str = "mission-v2";

/// The session's tags with it made the lead of its own Missions 2.0 mission
/// (Droid's `getMissionLeadTags`); its agents run on `agent_model` when set.
pub(super) fn lead_tags(tags: &Value, session: &str, agent_model: Option<&str>) -> Value {
    let mut metadata = serde_json::json!({"kind": "orchestrator", "missionId": session});
    if let Some(model) = agent_model {
        metadata["agentModel"] = Value::String(model.to_owned());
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

/// The model the lead's tags give its agents, if any.
pub(super) fn agent_model(tags: &Value) -> Option<&str> {
    tags.as_array()
        .into_iter()
        .flatten()
        .find(|tag| tag["name"] == TAG && tag["metadata"]["kind"] == "orchestrator")
        .and_then(|tag| tag["metadata"]["agentModel"].as_str())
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

fn epoch(seconds: &Value) -> Option<String> {
    let seconds = seconds.as_f64()?;
    DateTime::<Utc>::from_timestamp(seconds as i64, 0).map(|t| t.to_rfc3339())
}

fn listings_from_daemon(sessions: &[Value], working: &HashMap<String, String>) -> Vec<MissionV2Listing> {
    let mut agents: HashMap<&str, Vec<(f64, MissionV2Agent)>> = HashMap::new();
    for session in sessions {
        let Some(("agent", mission)) = role(session) else {
            continue;
        };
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
}
