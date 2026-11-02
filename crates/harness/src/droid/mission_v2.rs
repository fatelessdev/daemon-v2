//! Missions 2.0 on this device's disk. A mission has no folder of its own:
//! its lead is a session whose `<id>.settings.json` carries Droid's
//! `mission-v2` tag `{kind: "orchestrator", missionId: <its own id>}`, and
//! each agent is a session tagged `{kind: "agent", missionId: <the lead>}`,
//! all under `<factory home>/sessions/<cwd slug>/`. Archived agents
//! (`archivedAt`) are left out, as Droid's roster does.
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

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

/// A transcript's tail read for an agent's status and preview.
const TAIL_BYTES: u64 = 64 * 1024;

struct Session {
    id: String,
    kind: String,
    mission: String,
    archived: bool,
    transcript: PathBuf,
}

fn tagged_sessions(sessions_dir: &Path) -> Vec<Session> {
    let Ok(dirs) = std::fs::read_dir(sessions_dir) else {
        return Vec::new();
    };
    let mut sessions = Vec::new();
    for dir in dirs.flatten().filter(|d| d.path().is_dir()) {
        let Ok(files) = std::fs::read_dir(dir.path()) else {
            continue;
        };
        for file in files.flatten() {
            let path = file.path();
            let Some(id) = path
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(|n| n.strip_suffix(".settings.json"))
                .map(str::to_owned)
            else {
                continue;
            };
            let Ok(text) = std::fs::read_to_string(&path) else {
                continue;
            };
            // Cheap filter before parsing: most sessions are not missions.
            if !text.contains(TAG) {
                continue;
            }
            let Ok(settings) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            let Some(tag) = settings["tags"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|tag| tag["name"] == TAG && tag["metadata"]["missionId"].is_string())
            else {
                continue;
            };
            sessions.push(Session {
                kind: tag["metadata"]["kind"].as_str().unwrap_or_default().to_owned(),
                mission: tag["metadata"]["missionId"].as_str().unwrap_or_default().to_owned(),
                archived: settings.get("archivedAt").is_some_and(|v| !v.is_null()),
                transcript: dir.path().join(format!("{id}.jsonl")),
                id,
            });
        }
    }
    sessions
}

/// The transcript's `session_start` record (its first line).
fn session_start(transcript: &Path) -> Value {
    std::fs::File::open(transcript)
        .ok()
        .and_then(|file| BufReader::new(file).lines().next()?.ok())
        .and_then(|line| serde_json::from_str(&line).ok())
        .unwrap_or(Value::Null)
}

fn modified(path: &Path) -> Option<String> {
    let time = std::fs::metadata(path).ok()?.modified().ok()?;
    Some(DateTime::<Utc>::from(time).to_rfc3339())
}

/// The last whole records of a transcript.
fn tail_records(transcript: &Path) -> Vec<Value> {
    let Ok(mut file) = std::fs::File::open(transcript) else {
        return Vec::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let start = len.saturating_sub(TAIL_BYTES);
    if file.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut text = String::new();
    if file.read_to_string(&mut text).is_err() {
        // A cut multi-byte character: read lossily instead.
        let mut bytes = Vec::new();
        let _ = file.seek(SeekFrom::Start(start));
        let _ = file.read_to_end(&mut bytes);
        text = String::from_utf8_lossy(&bytes).into_owned();
    }
    text.lines()
        .skip(usize::from(start > 0))
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

fn text_of(message: &Value) -> Option<String> {
    let text: Vec<&str> = message["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str())
        .filter(|text| !text.starts_with("<system-reminder>"))
        .collect();
    (!text.is_empty()).then(|| text.join("\n"))
}

fn agent(session: &Session) -> MissionV2Agent {
    let records = tail_records(&session.transcript);
    let status = match records.last() {
        Some(last) if last["type"] == "agent_turn_outcome" => {
            if last["reason"] == "completed" {
                MissionV2AgentStatus::Idle
            } else {
                MissionV2AgentStatus::Failed
            }
        }
        _ => MissionV2AgentStatus::Working,
    };
    let last_text = records
        .iter()
        .rev()
        .filter(|record| record["type"] == "message" && record["message"]["role"] == "assistant")
        .find_map(|record| text_of(&record["message"]));
    MissionV2Agent {
        session_id: session.id.clone(),
        title: session_start(&session.transcript)["title"]
            .as_str()
            .map(str::to_owned),
        status,
        updated_at: modified(&session.transcript),
        last_text,
        pending_questions: 0,
        pending_permissions: 0,
    }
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

/// Every Missions 2.0 mission under `sessions_dir`, most recently active
/// first.
pub fn list(sessions_dir: &Path) -> Vec<MissionV2Listing> {
    let sessions = tagged_sessions(sessions_dir);
    let mut agents: HashMap<&str, Vec<MissionV2Agent>> = HashMap::new();
    for session in sessions.iter().filter(|s| s.kind == "agent" && !s.archived) {
        agents.entry(session.mission.as_str()).or_default().push(agent(session));
    }
    let mut listings: Vec<MissionV2Listing> = sessions
        .iter()
        .filter(|s| s.kind == "orchestrator" && s.mission == s.id)
        .map(|lead| {
            let start = session_start(&lead.transcript);
            let mut agents = agents.remove(lead.id.as_str()).unwrap_or_default();
            agents.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
            MissionV2Listing {
                session_id: lead.id.clone(),
                title: start["title"].as_str().map(str::to_owned),
                cwd: start["cwd"].as_str().map(str::to_owned),
                updated_at: modified(&lead.transcript),
                agents,
            }
        })
        .collect();
    listings.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    listings
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(dir: &Path, id: &str, tag: Value, lines: &[Value]) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(
            dir.join(format!("{id}.settings.json")),
            serde_json::json!({"tags": [{"name": TAG, "metadata": tag}]}).to_string(),
        )
        .unwrap();
        let body: Vec<String> = lines.iter().map(Value::to_string).collect();
        std::fs::write(dir.join(format!("{id}.jsonl")), body.join("\n")).unwrap();
    }

    #[test]
    fn lists_leads_with_their_agents() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("-C-project");
        let start = |id: &str, title: &str| {
            serde_json::json!({"type": "session_start", "id": id, "title": title, "cwd": "C:\\project"})
        };
        session(
            &dir,
            "lead",
            serde_json::json!({"kind": "orchestrator", "missionId": "lead"}),
            &[
                start("lead", "Ship it"),
                serde_json::json!({"type": "message", "message": {"role": "user",
                    "sender": {"kind": "agent", "title": "Asker"},
                    "content": [{"type": "text", "text": "done"}]}}),
            ],
        );
        session(
            &dir,
            "a1",
            serde_json::json!({"kind": "agent", "missionId": "lead"}),
            &[
                start("a1", "Asker"),
                serde_json::json!({"type": "message", "message": {"role": "assistant",
                    "content": [{"type": "text", "text": "waiting"}, {"type": "tool_use", "name": "SendMessage"}]}}),
                serde_json::json!({"type": "agent_turn_outcome", "reason": "completed"}),
            ],
        );
        session(
            &dir,
            "a2",
            serde_json::json!({"kind": "agent", "missionId": "elsewhere"}),
            &[start("a2", "Other")],
        );

        let listed = list(home.path());
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].title.as_deref(), Some("Ship it"));
        assert_eq!(listed[0].cwd.as_deref(), Some("C:\\project"));
        let agent = &listed[0].agents[0];
        assert_eq!((agent.title.as_deref(), agent.status), (Some("Asker"), MissionV2AgentStatus::Idle));
        assert_eq!(agent.last_text.as_deref(), Some("waiting"));
    }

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
