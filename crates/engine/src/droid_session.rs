//! A Droid session's live state and actions, served from this device's Droid
//! daemon ([`zeron_harness::droid::store`]). The chat doc plays no part: as
//! in the Factory desktop app, the daemon is the only source.
use futures::{StreamExt, stream::BoxStream};
use serde::Deserialize;
use zeron_proto::droid_session::DroidSessionAction;
use zeron_rpc::RpcError;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionParams {
    session_id: String,
}

/// `WatchDroidSession`: the session's state now, then each change.
pub(crate) async fn watch(params: serde_json::Value) -> Result<BoxStream<'static, serde_json::Value>, RpcError> {
    let SessionParams { session_id } = zeron_rpc::parse_params(params)?;
    let rx = zeron_harness::droid::watch_session(&session_id)
        .await
        .map_err(|e| RpcError::Failed(e.to_string()))?;
    Ok(futures::stream::unfold((rx, true), |(mut rx, first)| async move {
        if !first {
            rx.changed().await.ok()?;
        }
        let value = serde_json::to_value(&*rx.borrow_and_update()).ok()?;
        Some((value, (rx, false)))
    })
    .boxed())
}

/// `WatchDroidWorkingStates`: each working-state change Droid's daemon
/// broadcasts, until the connection to it drops.
pub(crate) async fn working_states() -> Result<BoxStream<'static, serde_json::Value>, RpcError> {
    let changes = zeron_harness::droid::working_states()
        .await
        .map_err(|e| RpcError::Failed(e.to_string()))?;
    Ok(changes.filter_map(|change| async move { serde_json::to_value(change).ok() }).boxed())
}

/// `DroidDefaults` (`patch` none) and `UpdateDroidDefaults`.
pub(crate) async fn defaults(patch: Option<serde_json::Value>) -> Result<serde_json::Value, RpcError> {
    match patch {
        None => zeron_harness::droid::session_defaults().await,
        Some(patch) => zeron_harness::droid::update_session_defaults(patch).await,
    }
    .map_err(|e| RpcError::Failed(e.to_string()))
}

/// `DroidSessionAction`: one of the session's own actions.
pub(crate) async fn act(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        session_id: String,
        action: DroidSessionAction,
    }
    let Params { session_id, action } = zeron_rpc::parse_params(params)?;
    let done = match action {
        DroidSessionAction::ChangeDirectory { .. } => {
            return Err(RpcError::BadParams("changing a session's folder needs its chat".into()));
        }
        DroidSessionAction::ApplyWorkstreamModels { model, reasoning, agent_model, agent_reasoning } => {
            zeron_harness::droid::apply_workstream_models(
                &session_id,
                model.as_deref(),
                reasoning,
                agent_model.as_deref(),
                agent_reasoning.as_deref(),
            )
            .await
            .map(|()| serde_json::json!({}))
        }
        DroidSessionAction::KillBackgroundProcess { process_id } => {
            zeron_harness::droid::kill_background_process(&session_id, &process_id)
                .await
                .map(|()| serde_json::json!({}))
        }
        DroidSessionAction::Compact { instructions, handoff } => {
            zeron_harness::droid::compact_session(&session_id, instructions.as_deref(), handoff).await
        }
        DroidSessionAction::ContextBreakdown => zeron_harness::droid::context_breakdown(&session_id).await,
        DroidSessionAction::PauseLoop { cron_id } => loop_done(
            zeron_harness::droid::update_session_loop(&session_id, &cron_id, Some("paused")).await,
        ),
        DroidSessionAction::ResumeLoop { cron_id } => loop_done(
            zeron_harness::droid::update_session_loop(&session_id, &cron_id, Some("active")).await,
        ),
        DroidSessionAction::StopLoop { cron_id } => {
            loop_done(zeron_harness::droid::update_session_loop(&session_id, &cron_id, None).await)
        }
        DroidSessionAction::RewindPoints => zeron_harness::droid::rewind_points(&session_id)
            .await
            .map(|points| serde_json::to_value(points).unwrap_or_default()),
        DroidSessionAction::Rewind { message_id, fork_title } => {
            zeron_harness::droid::rewind(&session_id, &message_id, &fork_title)
                .await
                .map(|id| serde_json::json!({ "newSessionId": id }))
        }
        DroidSessionAction::Fork { title } => zeron_harness::droid::fork_session(&session_id, Some(&title))
            .await
            .map(|id| serde_json::json!({ "newSessionId": id })),
        DroidSessionAction::Skills => zeron_harness::droid::skill_files(&session_id)
            .await
            .map(|files| serde_json::json!(files)),
        DroidSessionAction::QueueMessage { text, image_paths, wait_for_turn_end } => {
            zeron_harness::droid::queue_message(&session_id, &text, &image_paths, wait_for_turn_end)
                .await
                .map(|id| serde_json::json!({ "requestId": id }))
        }
        DroidSessionAction::SendQueuedNow { request_id } => {
            zeron_harness::droid::send_queued_now(&session_id, &request_id)
                .await
                .map(|()| serde_json::json!({}))
        }
        DroidSessionAction::RemoveQueued { request_id } => {
            zeron_harness::droid::remove_queued(&session_id, &request_id)
                .await
                .map(|()| serde_json::json!({}))
        }
    };
    done.map_err(|e| RpcError::Failed(e.to_string()))
}

fn loop_done(done: Result<(), zeron_harness::HarnessError>) -> Result<serde_json::Value, zeron_harness::HarnessError> {
    done.map(|()| serde_json::json!({}))
}

/// `SearchDroidSessions`: Droid's search over its sessions.
pub(crate) async fn search(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    #[derive(Deserialize)]
    struct Params {
        query: String,
    }
    let Params { query } = zeron_rpc::parse_params(params)?;
    let hits = zeron_harness::droid::search_sessions(&query)
        .await
        .map_err(|e| RpcError::Failed(e.to_string()))?;
    serde_json::to_value(hits).map_err(|e| RpcError::Failed(e.to_string()))
}

/// `/cwd` (`DroidSessionAction::ChangeDirectory`): the session moves on
/// Droid's daemon, then its chat follows, folder and stored session alike, so
/// its runs keep resuming the session there instead of pinning it back.
/// `None` for any other action.
pub(crate) async fn change_directory(
    params: &serde_json::Value,
    workspace: &crate::workspace_host::WorkspaceHost,
    sessions: &crate::sessions::SessionsEngine,
) -> Result<Option<serde_json::Value>, RpcError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        session_id: String,
        chat_id: Option<String>,
        action: DroidSessionAction,
    }
    let Ok(Params { session_id, chat_id, action: DroidSessionAction::ChangeDirectory { working_directory } }) =
        serde_json::from_value(params.clone())
    else {
        return Ok(None);
    };
    let chat_id = chat_id.ok_or_else(|| RpcError::BadParams("chatId is required".into()))?;
    let resolved = zeron_harness::droid::change_working_directory(&session_id, &working_directory)
        .await
        .map_err(|e| RpcError::Failed(e.to_string()))?;
    workspace
        .set_chat_cwd(&chat_id, &resolved)
        .map_err(|e| RpcError::Failed(e.to_string()))?;
    sessions.move_harness_session(&chat_id, &session_id, &resolved, zeron_proto::HarnessId::Droid);
    Ok(Some(serde_json::json!({ "resolvedPath": resolved })))
}

/// `DroidSessionCwd`: where a Droid session works.
pub(crate) async fn cwd(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let SessionParams { session_id } = zeron_rpc::parse_params(params)?;
    let cwd = zeron_harness::droid::session_cwd(&session_id)
        .await
        .map_err(|e| RpcError::Failed(e.to_string()))?;
    Ok(serde_json::json!({ "cwd": cwd }))
}
