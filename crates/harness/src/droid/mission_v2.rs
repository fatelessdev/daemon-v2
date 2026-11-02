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
use zeron_proto::mission::{
    MissionV2Agent, MissionV2AgentStatus, MissionV2Listing, MissionV2TranscriptEntry,
};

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
    }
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

/// One mission session's transcript as the Agents panel shows it: the
/// messages' text and each tool call's name, oldest first.
pub fn transcript(sessions_dir: &Path, session_id: &str) -> Vec<MissionV2TranscriptEntry> {
    let Some(path) = tagged_sessions(sessions_dir)
        .into_iter()
        .find(|s| s.id == session_id)
        .map(|s| s.transcript)
    else {
        return Vec::new();
    };
    let Ok(file) = std::fs::File::open(path) else {
        return Vec::new();
    };
    let mut entries = Vec::new();
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let Ok(record) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if record["type"] != "message" {
            continue;
        }
        let message = &record["message"];
        let role = message["role"].as_str().unwrap_or_default();
        if let Some(text) = text_of(message) {
            entries.push(MissionV2TranscriptEntry {
                role: role.to_owned(),
                text,
                sender: message["sender"]["title"]
                    .as_str()
                    .or_else(|| message["sender"]["kind"].as_str())
                    .map(str::to_owned),
            });
        }
        for block in message["content"].as_array().into_iter().flatten() {
            if block["type"] == "tool_use"
                && let Some(name) = block["name"].as_str()
            {
                entries.push(MissionV2TranscriptEntry {
                    role: "tool".into(),
                    text: name.to_owned(),
                    sender: None,
                });
            }
        }
    }
    entries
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
    fn lists_leads_with_their_agents_and_reads_transcripts() {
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

        let lead = transcript(home.path(), "lead");
        assert_eq!(lead[0].sender.as_deref(), Some("Asker"));
        let asker = transcript(home.path(), "a1");
        assert_eq!(
            asker.iter().map(|e| (e.role.as_str(), e.text.as_str())).collect::<Vec<_>>(),
            [("assistant", "waiting"), ("tool", "SendMessage")]
        );
    }
}
