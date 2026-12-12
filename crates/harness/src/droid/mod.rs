//! Factory's Droid, driven as the Factory desktop app drives it: as a client
//! of `droid daemon` ([`daemon_client`]), which hosts every session.
//!
//! - A run holds one session ([`session`]). The session is resumed by id on the
//!   next run; one Droid no longer has starts fresh with a visible notice.
//! - Turns end on Droid's `agent_turn_completed`, including the turns Droid
//!   starts itself when background work finishes, so the turn end is
//!   deterministic. Steers are queued prompts Droid folds into the running
//!   turn at its next response boundary; a stop is `daemon.interrupt_session`
//!   and leaves the session (and its background work) running.
//! - Access modes are Droid autonomy levels: supervised is `off`, auto-accept
//!   edits `low`, full access `high`; plan mode is Droid's spec mode. Model,
//!   effort, access and plan change on the live session.
//! - A chat's transcript is its session, read from the daemon ([`store`],
//!   [`thread`]); subagents (`Task`) stream into their own docs ([`subagent`]).
//! - The model catalog comes from the daemon too (`daemon.list_models`).
//! - Droid's own settings (`~/.factory`, or `FACTORY_HOME_OVERRIDE`) decide
//!   its models and providers, so a BYOK or airgapped build works unchanged.
//! - Droid's background service, which runs automations on schedule, is
//!   kept running and told what the Automations page asks ([`daemon`]).
pub mod automation_prompts;
pub mod automations;
mod activity;
mod app_commands;
mod catalog;
mod chat_commands;
mod chat_threads;
mod commands;
mod daemon;
mod daemon_client;
mod daemon_process;
mod host;
mod mission;
mod mission_v2;
pub mod readiness;
mod normalize;
pub mod opencode;
mod permission;
mod queued_ask;
mod rpc;
mod session;
pub mod session_markdown;
mod stale_prompts;
pub mod store;
mod subagent;
mod usage;
pub mod system_blocks;
pub mod thread;
mod working_states;
mod shared_folder;
pub use permission::{SpecHandoff, SpecRequest, take_spec_handoff};
pub use shared_folder::{
    FILES_TAB_CAP, SharedBinary, SharedContents, SharedDocument, SharedFolder, SharedFolderError, SharedListing, SharedRefusal, SharedReplace, zip_files,
};
mod workstream_launch;
pub use workstream_launch::{FolderCheck, HACKBOT_AIRGAP, HACKBOT_HQ, LaunchedLead, RunSettings, WorkstreamLaunch, WorktreeLaunch, check_folder, launch_workstream};

pub use automations::AutomationAction;
pub use daemon::keep_running as keep_daemon_running;

/// A run's env: the id Droid files its opening message under (`messageId`).
pub const MESSAGE_ID_ENV: &str = "ZERON_DROID_MESSAGE_ID";

/// What entering Mission mode in `cwd` shows first on this device.
pub async fn mission_entry(cwd: &Path) -> Result<readiness::MissionEntry, HarnessError> {
    let port = daemon_client::port(&Default::default());
    readiness::mission_entry_at(cwd, port).await
}

/// The person went ahead with Mission mode in `cwd`.
pub async fn acknowledge_mission_entry(cwd: &Path) -> Result<(), HarnessError> {
    let port = daemon_client::port(&Default::default());
    readiness::acknowledge_mission_entry_at(cwd, port).await
}

/// This device's missions, most recently changed first, as Droid's daemon
/// lists them (`list_available_sessions` over Missions 1.0 sessions: each
/// carries its mission's state, title, folder and progress), as the Factory
/// desktop app lists sessions.
pub async fn list_missions() -> Result<Vec<zeron_proto::mission::MissionListing>, HarnessError> {
    missions_on(daemon_client::port(&Default::default())).await
}

/// The Missions 1.0 missions Droid's daemon on `port` lists.
async fn missions_on(port: u16) -> Result<Vec<zeron_proto::mission::MissionListing>, HarnessError> {
    let mut missions = Vec::new();
    let mut cursor: Option<serde_json::Value> = None;
    loop {
        // Factory's Mission Control asks for the mission records too
        // (`includeMissionMetadata: version !== "v2"`, R:917541): without
        // it the daemon lists the sessions bare and no row can be drawn.
        let mut params = json!({
            "limit": 100,
            "includeMissionMetadata": true,
            "filter": {"missionSessions": true, "missionVersion": "v1"},
        });
        if let Some(cursor) = &cursor {
            params["endBefore"] = cursor.clone();
        }
        let page = store::call(port, "daemon.list_available_sessions", params).await?;
        missions.extend(
            page["sessions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|s| s["archivedAt"].is_null())
                .filter_map(mission_listing),
        );
        // A cursor that doesn't move would page forever (R:855503).
        if page["hasMore"] != true || page["nextCursor"].is_null() || cursor.as_ref() == Some(&page["nextCursor"]) {
            break;
        }
        cursor = Some(page["nextCursor"].clone());
    }
    missions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(missions)
}

/// A listed session's mission, as the listing reports it.
fn mission_listing(session: &serde_json::Value) -> Option<zeron_proto::mission::MissionListing> {
    let mission = session.get("mission").filter(|m| m.is_object())?;
    let text = |value: &serde_json::Value| value.as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    Some(zeron_proto::mission::MissionListing {
        session_id: session["sessionId"].as_str()?.to_owned(),
        state: serde_json::from_value(mission["state"].clone()).ok()?,
        title: text(&mission["title"]).or_else(|| text(&session["title"])),
        working_directory: text(&mission["workingDirectory"]).or_else(|| text(&session["cwd"])),
        created_at: text(&mission["createdAt"]),
        updated_at: text(&mission["updatedAt"]),
        elapsed_ms: mission["elapsedMs"].as_i64(),
        completed_features: mission["completedFeatures"].as_u64().map(|n| n as usize),
        total_features: mission["totalFeatures"].as_u64().map(|n| n as usize),
        v2_agents: None,
    })
}

/// The workstreams Droid's daemon on `port` reports, live.
pub async fn workstreams_on(
    port: u16,
) -> Result<Vec<zeron_proto::mission::MissionV2Listing>, HarnessError> {
    let connection = daemon_client::Connection::shared(port).await?;
    mission_v2::list_live(&connection).await
}

/// This device's workstreams, most recently active first, as Droid's daemon
/// reports them. Like the desktop app, there is no other source: when the
/// daemon can't be reached, the error says so.
pub async fn list_missions_v2() -> Result<Vec<zeron_proto::mission::MissionV2Listing>, HarnessError> {
    workstreams_on(daemon_client::port(&Default::default())).await
}

/// Every session's working-state change this device's Droid daemon
/// broadcasts ([`working_states`]), until the connection to it drops.
pub async fn working_states()
-> Result<BoxStream<'static, zeron_proto::mission::WorkingStateBroadcast>, HarnessError> {
    working_states::watch(daemon_client::port(&Default::default())).await
}

/// This device's automations, by name, as Droid's daemon hosts them.
pub async fn list_automations() -> Result<zeron_proto::automation::AutomationsListing, HarnessError> {
    automations::list(daemon_client::port(&Default::default())).await
}

/// A Droid session's own record, kept in step with its chat as the desktop
/// app keeps it: a rename is `rename_session` (Droid then never retitles
/// it), an archive `archive_session` / `unarchive_session`. A session still
/// working is archived only with `force`, which the person gives through the
/// app's "Stop and archive" (archiving alone would hide a session that keeps
/// spending).
pub async fn follow_chat(session: &str, change: ChatChange) -> Result<(), HarnessError> {
    let (method, params) = match change {
        ChatChange::Renamed(title) => ("daemon.rename_session", json!({"sessionId": session, "title": title})),
        ChatChange::Archived {
            archived: true,
            force,
        } => (
            "daemon.archive_session",
            json!({"sessionId": session, "force": force}),
        ),
        ChatChange::Archived { archived: false, .. } => {
            ("daemon.unarchive_session", json!({"sessionId": session}))
        }
    };
    let connection = daemon_client::Connection::shared(daemon_client::port(&Default::default())).await?;
    connection
        .call(method, params)
        .await?
        .map(drop)
        .map_err(|f| HarnessError::Protocol(format!("Factory daemon: {}", f.message)))
}

/// Fork a Droid session as the desktop app's Fork Session does
/// (`daemon.fork_session`): a new, independent session carrying the
/// conversation so far, under `title` when given (`/create-skill`'s fork).
/// Returns its id.
pub async fn fork_session(session: &str, title: Option<&str>) -> Result<String, HarnessError> {
    fork_session_on(daemon_client::port(&Default::default()), session, title).await
}

/// [`fork_session`] on the daemon at `port`.
pub async fn fork_session_on(port: u16, session: &str, title: Option<&str>) -> Result<String, HarnessError> {
    let connection = daemon_client::Connection::shared(port).await?;
    let mut params = json!({"sessionId": session});
    if let Some(title) = title {
        params["title"] = json!(title);
    }
    let forked = connection
        .call("daemon.fork_session", params)
        .await?
        .map_err(|f| HarnessError::Protocol(format!("Factory daemon: {}", f.message)))?;
    forked["newSessionId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| HarnessError::Protocol("Factory daemon forked no session".into()))
}

/// Follow a Droid session's live state ([`store`]) on this device's daemon.
pub async fn watch_session(
    session: &str,
) -> Result<tokio::sync::watch::Receiver<zeron_proto::droid_session::DroidSessionState>, HarnessError> {
    let port = daemon_client::port(&Default::default());
    store::watch(port, session).await
}

/// Follow a Droid session's conversation on this device's daemon.
pub async fn watch_thread(session: &str) -> Result<store::ThreadWatch, HarnessError> {
    store::watch_thread(daemon_client::port(&Default::default()), session).await
}

/// Send a working session a message, into Droid's queue. Answers its request
/// id.
pub async fn queue_message(
    session: &str,
    text: &str,
    image_paths: &[String],
    wait_for_turn_end: bool,
) -> Result<String, HarnessError> {
    let port = daemon_client::port(&Default::default());
    store::queue_message(port, session, text, image_paths, wait_for_turn_end).await
}

/// A queued message steers instead of waiting.
pub async fn send_queued_now(session: &str, request_id: &str) -> Result<(), HarnessError> {
    store::send_queued_now(daemon_client::port(&Default::default()), session, request_id).await
}

/// A queued message leaves the queue.
pub async fn remove_queued(session: &str, request_id: &str) -> Result<(), HarnessError> {
    store::remove_queued(daemon_client::port(&Default::default()), session, request_id).await
}

/// Answer a question Droid is waiting on that no run took. False when the
/// session isn't waiting on it.
pub async fn answer_question(
    session: &str,
    request: &str,
    answers: &[zeron_proto::UserInputAnswer],
) -> Result<bool, HarnessError> {
    answer_question_on(daemon_client::port(&Default::default()), session, request, answers).await
}

/// [`answer_question`] on the daemon on `port`.
pub async fn answer_question_on(
    port: u16,
    session: &str,
    request: &str,
    answers: &[zeron_proto::UserInputAnswer],
) -> Result<bool, HarnessError> {
    store::answer(port, session, request, answers).await
}

/// Stop a session's turn on Droid's daemon when no Zeron run holds it.
/// Idempotent on an idle session.
pub async fn interrupt_session(session: &str) -> Result<(), HarnessError> {
    interrupt_session_on(daemon_client::port(&Default::default()), session).await
}

/// [`interrupt_session`] on the daemon on `port`.
pub async fn interrupt_session_on(port: u16, session: &str) -> Result<(), HarnessError> {
    store::call(port, "daemon.interrupt_session", json!({"sessionId": session}))
        .await
        .map(drop)
}

/// A person's image in a watched session, by its part's id: (media type,
/// base64 data).
pub fn thread_image(session: &str, part: &str) -> Option<(String, String)> {
    store::thread_image(daemon_client::port(&Default::default()), session, part)
}

/// A call in a watched session, by its tool use id: its name, input and
/// result as the session's messages hold them.
pub fn thread_call(session: &str, tool: &str) -> Option<thread::Call> {
    store::thread_call(daemon_client::port(&Default::default()), session, tool)
}

/// What a watched session's conversation draws now.
pub fn thread_view(session: &str) -> Option<store::ThreadView> {
    store::thread_view(daemon_client::port(&Default::default()), session)
}

/// `/compress` (or, `handoff`, `/handoff`): compact the session through the
/// daemon, as the desktop app's commands do (`compact_session`).
pub async fn compact_session(
    session: &str,
    instructions: Option<&str>,
    handoff: bool,
) -> Result<serde_json::Value, HarnessError> {
    compact_session_on(daemon_client::port(&Default::default()), session, instructions, handoff).await
}

/// [`compact_session`] on the daemon at `port`.
pub async fn compact_session_on(
    port: u16,
    session: &str,
    instructions: Option<&str>,
    handoff: bool,
) -> Result<serde_json::Value, HarnessError> {
    store::call(port, "daemon.compact_session", compact_params(session, instructions, handoff)).await
}

/// `compact_session`'s params (`IPs` R:83456-83460: `{ sessionId,
/// customInstructions?, mode?: "handoff" }`).
pub(super) fn compact_params(session: &str, instructions: Option<&str>, handoff: bool) -> serde_json::Value {
    let mut params = json!({"sessionId": session});
    if let Some(instructions) = instructions.map(str::trim).filter(|i| !i.is_empty()) {
        params["customInstructions"] = json!(instructions);
    }
    if handoff {
        params["mode"] = json!("handoff");
    }
    params
}

/// What app command `seq` of `session` came to, taken once (the window that
/// takes it acts on it: a toast, a new chat, a dialog).
pub fn take_app_command(session: &str, seq: u64) -> Option<zeron_proto::droid_session::AppCommand> {
    store::take_app_command(daemon_client::port(&Default::default()), session, seq)
}

/// `/create-skill`'s fork made ready as the desktop app's `HZd` readies it
/// (R:867461-867505, steps 3-5): loaded (`loadSession`), put in Spec mode
/// (`updateSessionSettings`, `interactionMode: Spec`), and its skills listed
/// (`listSkills`): their files, for the first message.
pub async fn prepare_skill_creation(session: &str) -> Result<Vec<String>, HarnessError> {
    let port = daemon_client::port(&Default::default());
    let connection = daemon_client::Connection::shared(port).await?;
    connection
        .load_session(session)
        .await?
        .map_err(|f| HarnessError::Protocol(format!("Factory daemon: {}", f.message)))?;
    store::call(port, "daemon.update_session_settings", json!({"sessionId": session, "interactionMode": "spec"})).await?;
    skill_files_on(port, session).await
}

/// `/create-skill`'s fork sent `text` as the person's message (`HZd` step
/// 6, `addUserMessage`), once [`prepare_skill_creation`] has loaded it.
pub async fn start_skill_creation(session: &str, text: &str) -> Result<(), HarnessError> {
    let port = daemon_client::port(&Default::default());
    let message = json!({"sessionId": session, "messageId": uuid::Uuid::new_v4().to_string(), "text": text});
    store::call(port, "daemon.add_user_message", message).await.map(drop)
}

/// The person's reply in a MessageUser lead's thread: `add_user_message`
/// with `replyTo: [reply_to]` (the desktop app's `SN`, R28:393963). Factory
/// offers replying only where the daemon says it keeps `replyTo`
/// (`supportsThreadReplies`); the Droid Daemon ships always does
/// (`daemon-connection-handler.ts:1390`).
pub async fn reply_in_thread(session: &str, text: &str, reply_to: &str) -> Result<(), HarnessError> {
    let port = daemon_client::port(&Default::default());
    let message = json!({
        "sessionId": session,
        "messageId": uuid::Uuid::new_v4().to_string(),
        "text": text,
        "replyTo": [reply_to],
    });
    store::call(port, "daemon.add_user_message", message).await.map(drop)
}

/// Whether Droid trusts the folder `path` (`daemon.check_folder_trust`):
/// `{isTrusted, trustRootPath, promptRequired}`. With `trust`, trust it
/// first (`daemon.trust_folder`).
pub async fn folder_trust(path: &str, trust: bool) -> Result<serde_json::Value, HarnessError> {
    let port = daemon_client::port(&Default::default());
    if trust {
        store::call(port, "daemon.trust_folder", json!({"path": path})).await?;
    }
    store::call(port, "daemon.check_folder_trust", json!({"path": path})).await
}

/// "Copy as Markdown": the session as the desktop app writes it
/// ([`session_markdown`], `C0a`), from every message Droid's daemon keeps
/// for it (`daemon.get_session_messages`, pages newest first, read whole).
pub async fn session_markdown(session: &str) -> Result<String, HarnessError> {
    session_markdown_on(daemon_client::port(&Default::default()), session).await
}

/// [`session_markdown`] on the daemon at `port`.
pub async fn session_markdown_on(port: u16, session: &str) -> Result<String, HarnessError> {
    let mut messages = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let mut params = json!({"sessionId": session, "limit": 100});
        if let Some(cursor) = cursor.take() {
            params["cursor"] = json!(cursor);
        }
        let page = store::call(port, "daemon.get_session_messages", params).await?;
        messages.extend(page["messages"].as_array().into_iter().flatten().cloned());
        match page["nextCursor"].as_str().filter(|_| page["hasMore"] == true) {
            Some(next) => cursor = Some(next.to_owned()),
            None => break,
        }
    }
    messages.reverse();
    Ok(session_markdown::markdown(&messages, None))
}

/// `/context`: the session's context window, by what fills it.
pub async fn context_breakdown(session: &str) -> Result<serde_json::Value, HarnessError> {
    store::call(
        daemon_client::port(&Default::default()),
        "daemon.get_context_breakdown",
        json!({"sessionId": session}),
    )
    .await
}

/// A file in a session's folder as base64, as the desktop app reads a
/// picture a spec names (`IWd`'s `getWorkspaceFileContent`, R:859185):
/// `{content, mimeType?}`, or `{failed}` with Droid's words when it answered
/// with an error, which the app doesn't ask again (`vWd` retries only a
/// connection that failed, the `Err` here).
pub async fn workspace_file(session: &str, path: &str) -> Result<serde_json::Value, HarnessError> {
    let connection = daemon_client::Connection::shared(daemon_client::port(&Default::default())).await?;
    let asked = json!({"sessionId": session, "filePath": path, "encoding": "base64"});
    Ok(match connection.call("daemon.get_workspace_file_content", asked).await? {
        Ok(file) => json!({"content": file["content"], "mimeType": file["mimeType"]}),
        Err(failure) => json!({"failed": failure.message}),
    })
}

/// `/cwd`: move a session to another folder, as the desktop app does
/// (`Ftu`: `change_working_directory`). Answers the folder Droid resolved.
pub async fn change_working_directory(session: &str, directory: &str) -> Result<String, HarnessError> {
    let result = store::call(
        daemon_client::port(&Default::default()),
        "daemon.change_working_directory",
        json!({"sessionId": session, "workingDirectory": directory}),
    )
    .await?;
    result["resolvedPath"]
        .as_str()
        .filter(|path| !path.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| HarnessError::Protocol("Invalid working directory.".into()))
}

/// A workstream's model picks, applied to its lead at once as Factory's
/// Workstream settings does (R:1056486-1056505): the lead's model and effort
/// with `update_session_settings`, and what its agents spawn on as the lead's
/// tags (`W7r`). Unset agent picks follow the lead's model, as a run's do.
pub async fn apply_workstream_models(
    session: &str,
    model: Option<&str>,
    reasoning: Option<zeron_proto::ReasoningLevel>,
    agent_model: Option<&str>,
    agent_reasoning: Option<&str>,
) -> Result<(), HarnessError> {
    let port = daemon_client::port(&Default::default());
    let tags = store::tags(port, session)
        .ok_or_else(|| HarnessError::Protocol("the workstream's lead isn't loaded".into()))?;
    let model = model.map(str::trim).filter(|m| !m.is_empty() && *m != "default");
    let agents = mission_v2::AgentSettings {
        model: agent_model.or(model).map(str::to_owned),
        reasoning: agent_reasoning.map(str::to_owned),
    };
    let mut params = json!({"sessionId": session, "tags": mission_v2::lead_tags(&tags, session, &agents)});
    if let Some(model) = model {
        params["modelId"] = json!(model);
    }
    if let Some(effort) = catalog::effort(reasoning) {
        params["reasoningEffort"] = json!(effort);
    }
    store::call(port, "daemon.update_session_settings", params).await.map(drop)
}

/// Change a workstream's symbol on its lead's tag, as the desktop app's
/// `changeSymbol` does (R:1060715): a lead not being watched is loaded first
/// for its tags.
pub async fn set_workstream_symbol(session: &str, symbol: &str) -> Result<(), HarnessError> {
    let port = daemon_client::port(&Default::default());
    let tags = match store::tags(port, session) {
        Some(tags) => tags,
        None => {
            let connection = daemon_client::Connection::shared(port).await?;
            connection
                .load_session(session)
                .await?
                .map_err(|f| HarnessError::Protocol(format!("Factory daemon: {}", f.message)))?["settings"]["tags"]
                .clone()
        }
    };
    let params = json!({"sessionId": session, "tags": mission_v2::with_symbol(&tags, symbol)});
    store::call(port, "daemon.update_session_settings", params).await.map(drop)
}

/// End one of a Droid session's background processes, as the TUI's
/// background tasks panel does (`kill_background_process`).
pub async fn kill_background_process(session: &str, process: &str) -> Result<(), HarnessError> {
    store::kill(daemon_client::port(&Default::default()), session, process).await
}

/// Droid's search over its sessions' content (`daemon.search_sessions`,
/// the query alone, as the desktop app's search asks), each session with
/// its best snippet.
pub async fn search_sessions(query: &str) -> Result<Vec<zeron_proto::droid_session::SessionSearchHit>, HarnessError> {
    let result = store::call(
        daemon_client::port(&Default::default()),
        "daemon.search_sessions",
        json!({"query": query}),
    )
    .await?;
    Ok(zeron_proto::droid_session::SessionSearchHit::from_result(&result))
}

/// A session's working directory, as Droid's listing of its sessions has it
/// (newest first, archived ones too).
pub async fn session_cwd(session: &str) -> Result<Option<String>, HarnessError> {
    let port = daemon_client::port(&Default::default());
    let mut end_before: Option<serde_json::Value> = None;
    loop {
        let mut params = json!({"limit": 100, "includeArchived": true});
        if let Some(cursor) = end_before.take() {
            params["endBefore"] = cursor;
        }
        let sent = params.get("endBefore").cloned();
        let page = store::call(port, "daemon.list_available_sessions", params).await?;
        let sessions = page["sessions"].as_array().cloned().unwrap_or_default();
        if let Some(found) = sessions.iter().find(|s| s["sessionId"] == session) {
            return Ok(found["cwd"].as_str().map(str::to_owned));
        }
        // A cursor that doesn't move would page forever (R:855503).
        match (page["hasMore"].as_bool(), page.get("nextCursor")) {
            (Some(true), Some(cursor)) if !cursor.is_null() && sent.as_ref() != Some(cursor) => {
                end_before = Some(cursor.clone())
            }
            _ => return Ok(None),
        }
    }
}

/// When each of this device's sessions last moved, in Unix seconds, for the
/// sessions that moved at `since` or later: Droid's listing (newest first, as
/// the desktop app's sidebar pages it) has each session's `updatedAt`, its
/// file's last write, so this reads only as many pages as reach back that
/// far.
pub async fn sessions_moved_since(since: i64) -> Result<std::collections::HashMap<String, i64>, HarnessError> {
    let port = daemon_client::port(&Default::default());
    let mut moved = std::collections::HashMap::new();
    let mut end_before: Option<serde_json::Value> = None;
    loop {
        let mut params = json!({"limit": 100});
        if let Some(cursor) = end_before.take() {
            params["endBefore"] = cursor;
        }
        let sent = params.get("endBefore").cloned();
        let page = store::call(port, "daemon.list_available_sessions", params).await?;
        let mut reached = false;
        for session in page["sessions"].as_array().into_iter().flatten() {
            let (Some(id), Some(at)) = (session["sessionId"].as_str(), session["updatedAt"].as_i64()) else {
                continue;
            };
            if at < since {
                reached = true;
                continue;
            }
            moved.insert(id.to_owned(), at);
        }
        // A cursor that doesn't move would page forever (R:855503).
        match (page["hasMore"].as_bool(), page.get("nextCursor")) {
            (Some(true), Some(cursor)) if !reached && !cursor.is_null() && sent.as_ref() != Some(cursor) => {
                end_before = Some(cursor.clone())
            }
            _ => return Ok(moved),
        }
    }
}

/// Drop a session's doc request, opened or dismissed
/// (`daemon.clear_attention_request`); the session's state hears the list
/// that's left (`attention_requests_changed`).
pub async fn clear_attention_request(session: &str, request: &str) -> Result<(), HarnessError> {
    store::clear_attention_request(daemon_client::port(&Default::default()), session, request).await
}

/// Pause, resume (`update_cron` with the new `status`) or stop
/// (`delete_cron`) one of a session's scheduled loops, as the desktop app's
/// loop indicator does, then read its loops again.
pub async fn update_session_loop(session: &str, cron: &str, status: Option<&str>) -> Result<(), HarnessError> {
    let port = daemon_client::port(&Default::default());
    let done = match status {
        Some(status) => store::call(port, "daemon.update_cron", json!({"cronId": cron, "status": status})).await,
        None => store::call(port, "daemon.delete_cron", json!({"cronId": cron, "sessionId": session})).await,
    };
    store::refresh_loops(port, session).await;
    done.map(drop)
}

/// Droid's defaults for new sessions, as the desktop app's Session defaults
/// page reads them (`daemon.get_default_settings`): the defaults, and the
/// models they can name (`availableModels`).
pub async fn session_defaults() -> Result<serde_json::Value, HarnessError> {
    defaults_call("daemon.get_default_settings", json!({})).await
}

/// Change some of Droid's defaults for new sessions
/// (`daemon.update_session_defaults`, the fields Factory's page sends).
pub async fn update_session_defaults(patch: serde_json::Value) -> Result<serde_json::Value, HarnessError> {
    defaults_call("daemon.update_session_defaults", patch).await
}

/// The desktop app's branch, worktree and custom-model calls, which a client
/// may pass to Droid's daemon as they are (`daemon.*`, R:86353-86380,
/// R:103634-103664; Settings › Custom Models, `FDo`, R:792279).
const CLIENT_CALLS: [&str; 12] = [
    "daemon.list_git_branches",
    "daemon.checkout_git_branch",
    "daemon.list_worktree_setup_profiles",
    "daemon.save_worktree_setup_profile",
    "daemon.delete_worktree_setup_profile",
    "daemon.list_managed_worktrees",
    "daemon.inspect_worktree_deletion",
    "daemon.cleanup_worktree",
    "daemon.list_custom_models",
    "daemon.upsert_custom_model",
    "daemon.delete_custom_model",
    "daemon.test_custom_model",
];

/// One of [`CLIENT_CALLS`]. A failure carries Droid's own message.
pub async fn daemon_call(method: &str, params: serde_json::Value) -> Result<serde_json::Value, HarnessError> {
    if !CLIENT_CALLS.contains(&method) {
        return Err(HarnessError::Protocol(format!("not a client call: {method}")));
    }
    defaults_call(method, params).await
}

/// One of [`CLIENT_CALLS`], Droid's refusal answered rather than failed:
/// `{ result }`, or `{ failure: { code, message, data } }`, as the desktop
/// app reads a refusal's code and data (New Workstream's branch switch: the
/// occupied worktree's conflict, `pOo` R:843860; METHOD_NOT_FOUND, `gOo`).
pub async fn daemon_call_answered(method: &str, params: serde_json::Value) -> Result<serde_json::Value, HarnessError> {
    if !CLIENT_CALLS.contains(&method) {
        return Err(HarnessError::Protocol(format!("not a client call: {method}")));
    }
    let connection = daemon_client::Connection::shared(daemon_client::port(&Default::default())).await?;
    Ok(match connection.call(method, params).await? {
        Ok(result) => serde_json::json!({ "result": result }),
        Err(f) => serde_json::json!({ "failure": { "code": f.code, "message": f.message, "data": f.data } }),
    })
}

async fn defaults_call(method: &str, params: serde_json::Value) -> Result<serde_json::Value, HarnessError> {
    let connection = daemon_client::Connection::shared(daemon_client::port(&Default::default())).await?;
    connection
        .call(method, params)
        .await?
        .map_err(|f| HarnessError::Protocol(format!("Factory daemon: {}", f.message)))
}

/// What happened to a Droid chat that its session should follow.
#[derive(Debug, Clone)]
pub enum ChatChange {
    Renamed(String),
    /// `force`: archive it while it works (after "Stop and archive").
    Archived { archived: bool, force: bool },
}

/// Pause, resume or delete an automation through Droid's daemon.
pub async fn automation_action(
    id: &str,
    action: AutomationAction,
) -> Result<Option<String>, HarnessError> {
    automations::act(id, action, daemon_client::port(&Default::default())).await
}

/// What Run now opens for an automation (Droid's `run_automation`).
pub async fn prepare_automation_run(
    id: &str,
) -> Result<zeron_proto::automation::AutomationRunSpec, HarnessError> {
    automations::prepare_run(id, daemon_client::port(&Default::default())).await
}

/// What Create with session opens: the setup session for a new automation,
/// in this device's home folder (the desktop app's machine `homedir`).
pub fn prepare_automation_setup(
    setup: &automation_prompts::AutomationSetup,
) -> zeron_proto::automation::AutomationRunSpec {
    let home = crate::executable::home_or_current_dir();
    automation_prompts::setup_spec(setup, &home.to_string_lossy())
}

/// What Edit with session opens: a review session in the automation's
/// folder, from Droid's `run_automation` answer as the desktop app builds it.
pub async fn prepare_automation_review(
    id: &str,
    focus: Option<&str>,
) -> Result<zeron_proto::automation::AutomationRunSpec, HarnessError> {
    let run = automations::prepare_run(id, daemon_client::port(&Default::default())).await?;
    let name = run.title.strip_prefix("[Automation] ").unwrap_or(&run.title).to_owned();
    let automation_id = run.session["tags"][0]["metadata"]["automationId"]
        .as_str()
        .unwrap_or(id)
        .to_owned();
    Ok(automation_prompts::review_spec(&run, &automation_id, &name, focus))
}

/// Save an automation's configuration through Droid's daemon.
pub async fn update_automation(
    id: &str,
    update: &zeron_proto::automation::AutomationUpdate,
) -> Result<(), HarnessError> {
    automations::update(id, update, daemon_client::port(&Default::default())).await
}

/// The page an automation's run drew (`VISUAL.html`).
pub async fn automation_visual(
    id: &str,
    session: Option<&str>,
) -> Result<zeron_proto::automation::AutomationVisual, HarnessError> {
    automations::visual(id, session, daemon_client::port(&Default::default())).await
}

/// A page of an automation's runs, newest first.
pub async fn automation_history(
    id: &str,
    limit: u64,
    offset: u64,
) -> Result<zeron_proto::automation::AutomationHistory, HarnessError> {
    automations::history(id, limit, offset, daemon_client::port(&Default::default())).await
}

/// A mission's state, from its orchestrator session on Droid's daemon
/// (`load_session`, as the desktop app loads a session it shows).
pub async fn mission_snapshot(session: &str) -> Option<zeron_proto::mission::MissionSnapshot> {
    let connection = daemon_client::Connection::shared(daemon_client::port(&Default::default()))
        .await
        .ok()?;
    let loaded = connection.load_session(session).await.ok()?.ok()?;
    mission::snapshot(&loaded)
}

/// A Droid session's transcript as events, from Droid's daemon
/// (`get_session_messages`, newest first, a page at a time).
pub async fn session_history(session: &str) -> Option<Vec<AgentEvent>> {
    let port = daemon_client::port(&Default::default());
    let mut messages = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let mut params = json!({"sessionId": session, "limit": 100});
        if let Some(cursor) = cursor.take() {
            params["cursor"] = json!(cursor);
        }
        let page = store::call(port, "daemon.get_session_messages", params).await.ok()?;
        messages.extend(page["messages"].as_array().into_iter().flatten().cloned());
        match page["nextCursor"].as_str().filter(|_| page["hasMore"] == true) {
            Some(next) => cursor = Some(next.to_owned()),
            None => break,
        }
    }
    messages.reverse();
    Some(subagent::transcript_events(&messages))
}

/// The session's own messages to rewind to, newest first, as the desktop
/// app's rewind modal lists them (`uWd`): the person's messages with text
/// (`daemon.get_session_messages`, `role: "user"`).
pub async fn rewind_points(session: &str) -> Result<Vec<zeron_proto::droid_session::RewindPoint>, HarnessError> {
    rewind_points_on(daemon_client::port(&Default::default()), session).await
}

/// [`rewind_points`] on the daemon at `port`.
pub async fn rewind_points_on(
    port: u16,
    session: &str,
) -> Result<Vec<zeron_proto::droid_session::RewindPoint>, HarnessError> {
    let mut points = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let mut params = json!({"sessionId": session, "limit": 100, "role": "user"});
        if let Some(cursor) = cursor.take() {
            params["cursor"] = json!(cursor);
        }
        let page = store::call(port, "daemon.get_session_messages", params).await?;
        points.extend(
            page["messages"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(zeron_proto::droid_session::RewindPoint::of),
        );
        match page["nextCursor"].as_str().filter(|_| page["hasMore"] == true) {
            Some(next) => cursor = Some(next.to_owned()),
            None => return Ok(points),
        }
    }
}

/// Rewind the session to just before `message` (`daemon.execute_rewind`,
/// files left as they are, as the desktop app sends it): a new session,
/// titled `title`, holding the conversation before it. Answers its id.
pub async fn rewind(session: &str, message: &str, title: &str) -> Result<String, HarnessError> {
    rewind_on(daemon_client::port(&Default::default()), session, message, title).await
}

/// [`rewind`] on the daemon at `port`.
pub async fn rewind_on(port: u16, session: &str, message: &str, title: &str) -> Result<String, HarnessError> {
    let result = store::call(
        port,
        "daemon.execute_rewind",
        json!({
            "sessionId": session,
            "messageId": message,
            "filesToRestore": [],
            "filesToDelete": [],
            "forkTitle": title,
        }),
    )
    .await?;
    result["newSessionId"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| HarnessError::Protocol("Factory daemon: rewind made no session".into()))
}

/// The skill files a session can use (`daemon.list_skills`, each skill's
/// `filePath`), as the desktop app lists them for `/create-skill`.
pub async fn skill_files(session: &str) -> Result<Vec<String>, HarnessError> {
    skill_files_on(daemon_client::port(&Default::default()), session).await
}

/// [`skill_files`] on the daemon at `port`.
pub async fn skill_files_on(port: u16, session: &str) -> Result<Vec<String>, HarnessError> {
    let result = store::call(
        port,
        "daemon.list_skills",
        json!({"sessionId": session}),
    )
    .await?;
    Ok(result["skills"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|skill| skill["filePath"].as_str())
        .map(str::to_owned)
        .collect())
}

use std::path::{Path, PathBuf};
use std::time::Duration;

use async_trait::async_trait;
use futures::{StreamExt, stream::BoxStream};
use serde_json::json;
use tokio::sync::mpsc;
use zeron_proto::{
    AccessMode, AgentEvent, HarnessId, Model, ReasoningLevel, RunRequest, SlashCommand, SteeringMode,
};

use crate::{Harness, HarnessError, RunControls};
use host::DaemonHost;

/// The Droid harness. Construct with [`DroidHarness::new`]; tests point it
/// at a fake CLI with [`DroidHarness::with_executable`].
pub struct DroidHarness {
    executable: Option<PathBuf>,
    models_cache: crate::catalog::Catalog,
    interrupt_grace: Duration,
}

impl Default for DroidHarness {
    fn default() -> Self {
        Self {
            executable: None,
            models_cache: Default::default(),
            interrupt_grace: Duration::from_secs(5),
        }
    }
}

impl DroidHarness {
    pub fn new() -> Self {
        Self::default()
    }

    /// Use a fixed CLI binary instead of PATH/known-location resolution.
    pub fn with_executable(mut self, path: impl Into<PathBuf>) -> Self {
        self.executable = Some(path.into());
        self
    }

    /// Tune how long a teardown waits for Droid to confirm the stop.
    pub fn with_interrupt_grace(mut self, interrupt: Duration) -> Self {
        self.interrupt_grace = interrupt;
        self
    }

    /// `DROID_EXECUTABLE` names a build to use (one built from source, say);
    /// otherwise `droid` on PATH or where Factory's installers put it.
    pub fn resolve_executable(&self) -> Result<PathBuf, HarnessError> {
        if let Some(path) = self
            .executable
            .clone()
            .or_else(|| std::env::var_os("DROID_EXECUTABLE").map(PathBuf::from))
        {
            return crate::executable::validate_native_override(&path);
        }
        let home = crate::executable::home_or_current_dir();
        crate::executable::find_on_paths(
            "droid",
            vec![
                home.join(".local/bin/droid"),
                home.join("bin/droid"),
                PathBuf::from("/opt/homebrew/bin/droid"),
                PathBuf::from("/usr/local/bin/droid"),
            ],
        )
        .ok_or_else(|| {
            HarnessError::NotInstalled(
                "Droid CLI: install it (curl -fsSL https://app.factory.ai/cli | sh) or set \
                 DROID_EXECUTABLE"
                    .into(),
            )
        })
    }

    /// The models Droid's daemon offers (`daemon.list_models`), as the
    /// desktop app lists them, with the one Droid starts a session on marked
    /// (`daemon.get_default_settings`' `modelId`, [`catalog::models`]).
    async fn discover_models(&self) -> Result<Vec<Model>, HarnessError> {
        let exe = self.resolve_executable()?;
        let env = Default::default();
        let result = tokio::time::timeout(Duration::from_secs(30), async {
            drop(daemon_host(&exe, &env).await?);
            let port = daemon_client::port(&env);
            let models = store::call(port, "daemon.list_models", json!({})).await?;
            // Unread defaults leave the mark to the first custom model.
            let defaults = store::call(port, "daemon.get_default_settings", json!({})).await.ok();
            Ok::<_, HarnessError>((models, defaults))
        })
        .await
        .unwrap_or_else(|_| {
            Err(HarnessError::Protocol(
                "Droid model discovery timed out".into(),
            ))
        });
        let (result, defaults) = result?;
        let default_id = defaults.as_ref().and_then(|d| d["modelId"].as_str());
        let models = catalog::models(&result, default_id);
        if models.is_empty() {
            return Err(HarnessError::Protocol(
                "Droid returned no models; sign in with `droid` or add customModels to \
                 ~/.factory/settings.json"
                    .into(),
            ));
        }
        Ok(models)
    }

    fn start(
        &self,
        request: RunRequest,
        controls: RunControls,
    ) -> Result<BoxStream<'static, Result<AgentEvent, HarnessError>>, HarnessError> {
        let exe = self.resolve_executable()?;
        let (tx, rx) = mpsc::channel(256);
        let interrupt_grace = self.interrupt_grace;
        tokio::spawn(async move {
            let host = match daemon_host(&exe, &request.env).await {
                Ok(host) => host,
                Err(error) => {
                    let _ = tx.send(Err(error)).await;
                    return;
                }
            };
            let mut runner = session::Runner::new(host, tx, request);
            // The lease lives through shutdown even if the consumer drops its stream.
            let RunControls {
                realtime: _,
                execution_lease: _lease,
                request_input,
                mut steering,
                interrupt,
                turn,
            } = controls;
            runner.input = Some(std::sync::Arc::from(request_input));
            runner.turn = turn;
            let consumer = runner.tx.clone();
            let result = tokio::select! {
                result = runner.run(&mut steering) => result,
                _ = interrupt.cancelled() => { runner.interrupt(interrupt_grace).await; Ok(()) },
                _ = consumer.closed() => Ok(()),
            };
            if let Err(error) = result {
                runner.error = Some(error.to_string());
            }
            let _ = runner.finish().await;
        });
        Ok(
            futures::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|v| (v, rx)) })
                .boxed(),
        )
    }
}

/// The run's session on Droid's daemon. The daemon on Factory's port is
/// restarted the desktop app's way when it is gone; there is no other way to
/// run a chat, as in the desktop app. A test's own daemon is only connected.
async fn daemon_host(
    exe: &Path,
    env: &std::collections::BTreeMap<String, String>,
) -> Result<DaemonHost, HarnessError> {
    let port = daemon_client::port(env);
    match DaemonHost::open(port).await {
        Ok(host) => Ok(host),
        Err(_) if port == daemon::PORT => {
            daemon::ensure_running(exe).await?;
            DaemonHost::open(port).await
        }
        Err(error) => Err(error),
    }
}

#[async_trait]
impl Harness for DroidHarness {
    fn id(&self) -> HarnessId {
        HarnessId::Droid
    }
    fn display_name(&self) -> &str {
        "Droid"
    }
    fn supports_steering(&self) -> bool {
        true
    }
    /// Droid drains queued prompts into the running turn at each response
    /// boundary.
    fn steering_mode(&self) -> SteeringMode {
        SteeringMode::StepBoundary
    }
    /// Efforts are per model (`supportedReasoningEfforts`).
    fn reasoning_levels(&self) -> &[ReasoningLevel] {
        &[]
    }
    fn access_modes(&self) -> &[AccessMode] {
        &AccessMode::ALL
    }
    /// Droid's spec mode: it researches and proposes; approving the plan
    /// (`ExitSpecMode`) starts the work.
    fn supports_plan(&self) -> bool {
        true
    }
    fn installed(&self) -> bool {
        self.resolve_executable().is_ok()
    }
    fn executable_path(&self) -> Option<PathBuf> {
        self.resolve_executable().ok()
    }
    fn deterministic_turn_end(&self) -> bool {
        true
    }
    fn stops_turn_in_place(&self) -> bool {
        true
    }
    /// The launch reads only the directory, environment and MCP servers;
    /// everything else moves with `droid.update_session_settings`.
    fn same_runtime(&self, live: &RunRequest, next: &RunRequest) -> bool {
        live.model == next.model
            && live.reasoning == next.reasoning
            && crate::same_model_options(&live.model_options, &next.model_options)
            && live.access == next.access
            && live.auto_approve == next.auto_approve
            && live.plan == next.plan
            && launch_matches(live, next)
    }
    fn reconfigures_in_place(&self, live: &RunRequest, next: &RunRequest) -> bool {
        launch_matches(live, next)
    }
    async fn models(&self) -> Result<Vec<Model>, HarnessError> {
        Ok(self.model_catalog(false).await?.models)
    }
    /// A new chat's `/` (no chat yet): all of Factory's own rows.
    async fn commands_for(&self, _cwd: &Path) -> Result<Vec<SlashCommand>, HarnessError> {
        Ok(app_commands::rows(app_commands::Offer::ALL))
    }
    /// One chat's `/`: its session's list ([`chat_commands`]).
    async fn chat_commands(&self, _cwd: &Path, chat: &crate::ChatCommands) -> Result<Vec<SlashCommand>, HarnessError> {
        Ok(chat_commands::for_chat(daemon_client::port(&Default::default()), chat).await)
    }
    /// Droid's settings decide its custom (BYOK) models: editing them
    /// refreshes the catalog.
    fn model_context(&self) -> Result<Option<crate::ModelContext>, HarnessError> {
        let home = factory_home(&Default::default());
        let settings = [home.join("settings.json"), home.join("settings.local.json")];
        crate::model_context::context(HarnessId::Droid, &self.resolve_executable()?, &settings)
            .map(Some)
    }
    async fn model_catalog(&self, force: bool) -> Result<crate::ModelCatalog, HarnessError> {
        self.models_cache
            .get_with_timeout(
                force,
                Duration::from_secs(35),
                || Ok(self.model_context()?.expect("Droid model context").key()),
                || self.discover_models(),
            )
            .await
    }
    async fn run(
        &self,
        request: RunRequest,
        controls: RunControls,
    ) -> Result<BoxStream<'static, Result<AgentEvent, HarnessError>>, HarnessError> {
        self.start(request, controls)
    }
}

/// Droid's `.factory` directory, in the home `FACTORY_HOME_OVERRIDE` names
/// (the run's, then ours) or the user's.
fn factory_home(run_env: &std::collections::BTreeMap<String, String>) -> PathBuf {
    run_env
        .get("FACTORY_HOME_OVERRIDE")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("FACTORY_HOME_OVERRIDE").map(PathBuf::from))
        .filter(|home| !home.as_os_str().is_empty())
        .unwrap_or_else(crate::executable::home_or_current_dir)
        .join(".factory")
}

fn launch_matches(live: &RunRequest, next: &RunRequest) -> bool {
    live.cwd == next.cwd && live.env == next.env && live.mcp == next.mcp
}

#[cfg(test)]
mod mission_list_tests {
    use super::*;

    /// The daemon leaves each session's mission record out unless asked
    /// (`includeMissionMetadata`), as Droid's daemon does; Mission Control
    /// must ask, or it lists nothing.
    #[tokio::test]
    async fn mission_control_lists_missions_with_their_records() {
        let port = daemon_client::tests::fake_daemon(|frame| {
            let params = &frame["params"];
            let mut session = json!({"sessionId":"m-1","title":"Session title","cwd":"C:/work"});
            if params["includeMissionMetadata"] == true {
                session["mission"] = json!({"state":"completed","title":"Test Mission Control",
                    "updatedAt":"2026-11-05T00:36:18.585Z","completedFeatures":3,"totalFeatures":3});
            }
            vec![json!({"type":"response","id":frame["id"],"result":{"sessions":[session],"hasMore":false}})]
        })
        .await;
        let missions = missions_on(port).await.unwrap();
        assert_eq!(missions.len(), 1);
        assert_eq!(missions[0].title.as_deref(), Some("Test Mission Control"));
        assert_eq!(missions[0].state, zeron_proto::mission::MissionState::Completed);
        assert_eq!(missions[0].total_features, Some(3));
    }
}
