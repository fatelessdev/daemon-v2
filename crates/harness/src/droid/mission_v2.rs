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
/// `agents.reasoning` when set (the desktop app's `W7r`). What the tag
/// already holds stays (its symbol, shared folder, Ledger), as
/// `Vit` overlays the new values on it (R:200367); an agent pick that's
/// unset now goes, as `G7r` removes a key.
pub(super) fn lead_tags(tags: &Value, session: &str, agents: &AgentSettings) -> Value {
    let mut metadata = tags
        .as_array()
        .into_iter()
        .flatten()
        .find(|tag| tag["name"] == TAG && tag["metadata"]["kind"] == "orchestrator")
        .and_then(|tag| tag["metadata"].as_object().cloned())
        .unwrap_or_default();
    metadata.insert("kind".into(), Value::String("orchestrator".into()));
    metadata.insert("missionId".into(), Value::String(session.to_owned()));
    for (key, value) in [("agentModel", &agents.model), ("agentReasoningEffort", &agents.reasoning)] {
        match value {
            Some(value) => metadata.insert(key.into(), Value::String(value.clone())),
            None => metadata.remove(key),
        };
    }
    let metadata = Value::Object(metadata);
    let mut tags = without_tag(tags);
    if let Value::Array(list) = &mut tags {
        list.push(serde_json::json!({"name": TAG, "metadata": metadata}));
    }
    tags
}

/// A lead's tags with `symbol` set; any other session's unchanged (`V7r`,
/// R:200391).
pub(super) fn with_symbol(tags: &Value, symbol: &str) -> Value {
    let mut tags = tags.clone();
    let lead = tags.as_array_mut().and_then(|list| {
        list.iter_mut().find(|tag| tag["name"] == TAG && tag["metadata"]["kind"] == "orchestrator")
    });
    if let Some(lead) = lead {
        lead["metadata"]["symbol"] = Value::String(symbol.to_owned());
    }
    tags
}

/// Daemon (Hackbot HQ): a lead's tags with its workstream profile mirrored
/// (`metadata.workstreamProfile`), for listing; Droid's session settings
/// hold the authority. Factory has no profile.
pub(super) fn with_profile(tags: &Value, profile: &str) -> Value {
    let mut tags = tags.clone();
    let lead = tags.as_array_mut().and_then(|list| {
        list.iter_mut().find(|tag| tag["name"] == TAG && tag["metadata"]["kind"] == "orchestrator")
    });
    if let Some(lead) = lead {
        lead["metadata"]["workstreamProfile"] = Value::String(profile.to_owned());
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

impl AgentSettings {
    /// A lead chat's picks for its agents, with what "Inherit" means filled
    /// in. The settings dialog labels an unset agent model "Inherit (<the
    /// lead's model>)" and an unset effort "Inherit (<the lead's effort>)"
    /// (R:1056280-1056300), but Droid spawns an untagged agent on the
    /// computer's default model (`spawn-agent.ts:147`), so the tags carry
    /// the lead's own. The lead's effort comes along only with its model: a
    /// model picked for the agents may not offer that effort, and then
    /// Droid's default for that model applies.
    pub fn inheriting(
        options: &serde_json::Map<String, Value>,
        lead_model: Option<&str>,
        lead_effort: Option<&str>,
    ) -> Self {
        let picked = zeron_proto::mission::workstream_agent_model(options);
        Self {
            model: picked.or(lead_model).map(str::to_owned),
            reasoning: zeron_proto::mission::workstream_agent_reasoning(options)
                .or(lead_effort.filter(|_| picked.is_none() && lead_model.is_some()))
                .map(str::to_owned),
        }
    }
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
        let sent = params.get("endBefore").cloned();
        let page = answer(connection.call("daemon.list_available_sessions", params).await?)?;
        sessions.extend(page["sessions"].as_array().cloned().unwrap_or_default());
        // A cursor that doesn't move would page forever (R:855503).
        match (page["hasMore"].as_bool(), page.get("nextCursor")) {
            (Some(true), Some(cursor)) if !cursor.is_null() && sent.as_ref() != Some(cursor) => {
                end_before = Some(cursor.clone())
            }
            _ => break,
        }
    }
    let opened = answer(
        connection
            .call("daemon.list_opened_sessions", serde_json::json!({"includeArchived": true}))
            .await?,
    )?;
    let opened: Vec<Value> = opened["sessions"].as_array().cloned().unwrap_or_default();
    Ok(listings_from_daemon(&with_opened(sessions, &opened)))
}

/// The listed sessions with the opened ones laid over them, as `ZGd`
/// merges them (R:855458-855463): an opened session's fields win, its tags
/// only when it has some, and one opened but not listed yet joins.
fn with_opened(sessions: Vec<Value>, opened: &[Value]) -> Vec<Value> {
    let mut merged = sessions;
    for live in opened {
        let Some(id) = live["sessionId"].as_str() else {
            continue;
        };
        let Some(fields) = live.as_object() else {
            continue;
        };
        match merged.iter_mut().find(|s| s["sessionId"] == id) {
            Some(listed) => {
                let tags = listed["tags"].take();
                if let Some(listed) = listed.as_object_mut() {
                    listed.extend(fields.clone());
                }
                if listed["tags"].is_null() {
                    listed["tags"] = tags;
                }
            }
            None => merged.push(live.clone()),
        }
    }
    merged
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
/// `droid/packages/utils/src/session/index.ts`). Droid writes the tag's
/// values as strings (`ledger: 'true'`); the desktop app takes either
/// (`lbr`, R:168487).
fn ledger(session: &Value) -> bool {
    session["tags"].as_array().is_some_and(|tags| {
        tags.iter().any(|tag| {
            let ledger = &tag["metadata"]["ledger"];
            tag["name"] == TAG && (*ledger == true || *ledger == "true")
        })
    })
}

/// A lead that reaches the person only through MessageUser
/// (`isMissionV2ToolMessagingOn`, packages/utils/src/session/index.ts; the
/// desktop app's `O0t`, R28:99171): an orchestrator's tag, its kind absent
/// read as one (`getMissionV2SessionTagMetadata`'s fallback), with
/// `userMessaging: "tool"`.
pub(super) fn message_user(tags: &Value) -> bool {
    tags.as_array().is_some_and(|tags| {
        tags.iter().any(|tag| {
            let meta = &tag["metadata"];
            tag["name"] == TAG
                && matches!(meta["kind"].as_str(), None | Some("orchestrator"))
                && meta["userMessaging"] == "tool"
        })
    })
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

fn listings_from_daemon(sessions: &[Value]) -> Vec<MissionV2Listing> {
    /// An agent, when it was made (`createdAt ?? updatedAt`, `ZGd`), and when
    /// it last changed.
    type Member = ((f64, String), f64, MissionV2Agent);
    let mut agents: HashMap<&str, Vec<Member>> = HashMap::new();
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
        let state = session["workingState"]
            .as_str()
            .map(|s| super::working_states::decode_display_state(s, session["activity"].as_str()));
        let state = state.as_deref();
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
        };
        let updated = session["updatedAt"].as_f64().unwrap_or_default();
        let created = session["createdAt"].as_f64().unwrap_or(updated);
        agents.entry(mission).or_default().push(((created, id.to_owned()), updated, agent));
    }
    let mut leads: Vec<(f64, MissionV2Listing)> = sessions
        .iter()
        .filter_map(|session| {
            let id = session["sessionId"].as_str()?;
            match role(session) {
                Some(("orchestrator", mission)) if mission == id => {}
                _ => return None,
            }
            // In the order they were made, then by id (`ZGd`, R:855484).
            let mut team = agents.remove(id).unwrap_or_default();
            team.sort_by(|a, b| a.0.0.total_cmp(&b.0.0).then_with(|| a.0.1.cmp(&b.0.1)));
            let updated = team
                .iter()
                .map(|(_, t, _)| *t)
                .fold(session["updatedAt"].as_f64().unwrap_or_default(), f64::max);
            Some((
                updated,
                MissionV2Listing {
                    session_id: id.to_owned(),
                    title: session["title"].as_str().map(str::to_owned),
                    cwd: session["cwd"].as_str().map(str::to_owned),
                    updated_at: epoch(&serde_json::json!(updated)),
                    agents: team.into_iter().map(|(_, _, a)| a).collect(),
                    pull_requests: pull_requests(
                        std::iter::once(&session["artifacts"])
                            .chain(artifacts.get(id).into_iter().flatten().copied()),
                    ),
                    space_id: space_id(session),
                    ledger: ledger(session),
                    symbol: tag_text(session, "symbol"),
                    workstream_profile: tag_text(session, "workstreamProfile"),
                    archived: !session["archivedAt"].is_null(),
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
    fn inherit_carries_the_leads_model_and_its_effort_together() {
        use zeron_proto::mission::{WORKSTREAM_AGENT_MODEL_OPTION as MODEL, WORKSTREAM_AGENT_REASONING_OPTION as EFFORT};
        let options = |pairs: &[(&str, &str)]| {
            pairs.iter().map(|(k, v)| ((*k).to_owned(), serde_json::json!(v))).collect::<serde_json::Map<_, _>>()
        };
        let of = |o: &[(&str, &str)]| {
            let s = AgentSettings::inheriting(&options(o), Some("lead-m"), Some("high"));
            (s.model, s.reasoning)
        };
        let some = |s: &str| Some(s.to_owned());
        assert_eq!(of(&[]), (some("lead-m"), some("high")), "Inherit: the lead's model at the lead's effort");
        assert_eq!(of(&[(MODEL, "m2")]), (some("m2"), None), "a picked model: Droid's default effort for it");
        assert_eq!(of(&[(MODEL, "m2"), (EFFORT, "low")]), (some("m2"), some("low")));
        assert_eq!(of(&[(EFFORT, "low")]), (some("lead-m"), some("low")));
        let none = AgentSettings::inheriting(&options(&[]), None, Some("high"));
        assert_eq!((none.model, none.reasoning), (None, None), "no lead model: Droid's defaults");
    }

    #[test]
    fn daemon_listing_groups_agents_as_the_desktop_roster_does() {
        let tag = |kind: &str, mission: &str| {
            serde_json::json!([{"name": "mission-v2", "metadata": {"kind": kind, "missionId": mission}}])
        };
        let sessions = vec![
            serde_json::json!({"sessionId": "lead", "title": "Ship it", "cwd": "C:/w", "updatedAt": 100, "tags": tag("orchestrator", "lead")}),
            serde_json::json!({"sessionId": "asks", "title": "Asker", "updatedAt": 110, "pendingAskUserRequestCount": 1, "tags": tag("agent", "lead")}),
            serde_json::json!({"sessionId": "busy", "createdAt": 50, "updatedAt": 120, "tags": tag("agent", "lead")}),
            serde_json::json!({"sessionId": "gone", "updatedAt": 90, "archivedAt": "2026-11-01T00:00:00Z", "tags": tag("agent", "lead")}),
            serde_json::json!({"sessionId": "rest", "updatedAt": 95, "tags": tag("agent", "lead")}),
            serde_json::json!({"sessionId": "owed", "updatedAt": 115, "tags": tag("agent", "lead")}),
            serde_json::json!({"sessionId": "other", "updatedAt": 1, "tags": tag("agent", "elsewhere")}),
        ];
        let opened = vec![
            serde_json::json!({"sessionId": "busy", "updatedAt": 130, "workingState": "executing_tool"}),
            serde_json::json!({"sessionId": "rest", "updatedAt": 96, "workingState": "idle"}),
            serde_json::json!({"sessionId": "owed", "updatedAt": 116, "workingState": "idle", "activity": "awaiting_background_work"}),
            // Spawned a moment ago: opened, not listed yet.
            serde_json::json!({"sessionId": "new", "updatedAt": 140, "workingState": "streaming_assistant_message", "tags": tag("agent", "lead")}),
        ];
        let listings = listings_from_daemon(&with_opened(sessions, &opened));
        assert_eq!(listings.len(), 1);
        let lead = &listings[0];
        assert_eq!(lead.title.as_deref(), Some("Ship it"));
        let status: Vec<_> = lead.agents.iter().map(|a| (a.session_id.as_str(), a.status)).collect();
        // `ZGd`: in the order they were made (`createdAt ?? updatedAt`).
        assert_eq!(
            status,
            [
                ("busy", MissionV2AgentStatus::Working),
                ("gone", MissionV2AgentStatus::Archived),
                ("rest", MissionV2AgentStatus::Idle),
                ("asks", MissionV2AgentStatus::WaitingOnYou),
                ("owed", MissionV2AgentStatus::Working),
                ("new", MissionV2AgentStatus::Working),
            ]
        );
        assert_eq!(lead.agents[3].pending_questions, 1);
        assert_eq!(lead.updated_at, epoch(&serde_json::json!(140)), "the opened session's fresher time");
        assert_eq!(lead.workstream_profile, None, "no profile on its tag");
        // Daemon (Hackbot HQ): the profile mirrored on the lead's tag.
        let hq = serde_json::json!({"sessionId": "hq", "tags": [{"name": "mission-v2", "metadata": {"kind": "orchestrator", "missionId": "hq", "workstreamProfile": "hackbot-hq"}}]});
        assert_eq!(listings_from_daemon(&[hq])[0].workstream_profile.as_deref(), Some("hackbot-hq"));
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
