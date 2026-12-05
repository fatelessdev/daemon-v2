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
    let Some(patch) = patch else {
        let mut read = zeron_harness::droid::session_defaults()
            .await
            .map_err(|e| RpcError::Failed(e.to_string()))?;
        // Daemon (Hackbot HQ): the host this engine and its Droid daemon run
        // on, so New Workstream can refuse Hackbot HQ off Linux (bubblewrap
        // airgap) even when the workstream starts on a remote device. Read
        // only: no caller sends the whole reply back as a patch.
        if let Some(read) = read.as_object_mut() {
            read.insert("platform".into(), serde_json::json!(std::env::consts::OS));
            read.insert(
                "hackbotGateway".into(),
                serde_json::json!(std::path::Path::new("/run/hackbot/hb.sock").exists()),
            );
        }
        return Ok(read);
    };
    zeron_harness::droid::update_session_defaults(patch)
        .await
        .map_err(|e| RpcError::Failed(e.to_string()))
}

/// Whether this engine keeps Droid's worktree folder in step with Zeron's:
/// only the app's own engine (`run_managed`), never one a test builds, which
/// would write to whatever Droid answers on the port.
static FOLLOWS_WORKTREES: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The app's engine starts keeping Droid's worktree folder in step.
pub(crate) fn follow_worktrees() {
    FOLLOWS_WORKTREES.store(true, std::sync::atomic::Ordering::Relaxed);
}

/// Daemon (findings 5.30 Q8, the user's option C, one folder for both):
/// Droid's worktrees go where Zeron's do. Droid's `worktreeDirectory` is set
/// to Zeron's worktree folder (`GetWorktreeSettings`' effective directory)
/// as the engine starts, tried every 5 s for two minutes while Droid's
/// daemon comes up, and again whenever Settings › General › Git changes it.
pub(crate) fn follow_worktree_folder(dir: String) {
    if !FOLLOWS_WORKTREES.load(std::sync::atomic::Ordering::Relaxed) || tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    tokio::spawn(async move {
        for _ in 0..24 {
            match defaults(Some(serde_json::json!({ "worktreeDirectory": dir }))).await {
                Ok(_) => return,
                Err(error) => {
                    tracing::debug!(%error, "Droid's worktree folder not set yet");
                    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                }
            }
        }
        tracing::warn!("Droid's worktree folder couldn't follow Zeron's");
    });
}

/// `DroidSessionAction`: one of the session's own actions, run on a task of
/// its own (B19a), whose stack starts at the top of a runtime worker's. In a
/// debug build `EngineRpc::handle`'s frame alone takes about 1.5 MiB of a
/// worker's 2 MiB, and the actions reached 1.9 to 2 MiB under it: the
/// deepest, `/create-skill`'s prepare (load, Spec mode, skills), overflowed
/// the stack and the engine died, leaving the fork's chat empty (R26 and R27
/// item 15). The task ends with the call when the call is dropped.
pub(crate) async fn act(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    tokio_util::task::AbortOnDropHandle::new(tokio::spawn(run(params)))
        .await
        .map_err(|e| RpcError::Failed(format!("Droid session action stopped: {e}")))?
}

async fn run(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        session_id: String,
        action: DroidSessionAction,
    }
    let Params { session_id, action } = zeron_rpc::parse_params(params)?;
    let done = match action {
        DroidSessionAction::TakeAppCommand { seq } => {
            let taken = zeron_harness::droid::take_app_command(&session_id, seq);
            // A compaction in place left the session idle with no
            // working-state broadcast, as `Compact` below.
            if taken.as_ref().is_some_and(|c| c.name == "compress" && c.error.is_none()) {
                crate::droid_mirror::nudge(&session_id);
            }
            Ok(taken.map(|taken| serde_json::to_value(taken).unwrap_or_default()).unwrap_or(serde_json::Value::Null))
        }
        DroidSessionAction::PrepareSkillCreation => zeron_harness::droid::prepare_skill_creation(&session_id)
            .await
            .map(|files| serde_json::json!(files)),
        DroidSessionAction::StartSkillCreation { text } => zeron_harness::droid::start_skill_creation(&session_id, &text)
            .await
            .map(|()| serde_json::json!({})),
        DroidSessionAction::ReplyInThread { text, reply_to } => zeron_harness::droid::reply_in_thread(&session_id, &text, &reply_to)
            .await
            .map(|()| serde_json::json!({})),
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
        DroidSessionAction::SetWorkstreamSymbol { symbol } => {
            zeron_harness::droid::set_workstream_symbol(&session_id, &symbol)
                .await
                .map(|()| serde_json::json!({}))
        }
        DroidSessionAction::KillBackgroundProcess { process_id } => {
            zeron_harness::droid::kill_background_process(&session_id, &process_id)
                .await
                .map(|()| serde_json::json!({}))
        }
        DroidSessionAction::Compact { instructions, handoff } => {
            let done = zeron_harness::droid::compact_session(&session_id, instructions.as_deref(), handoff).await;
            // Compacting in place rewrites the session with no working-state
            // broadcast (`handleCompactSession`); a handoff writes only the
            // new session, which its new chat follows.
            if done.is_ok() && !handoff {
                crate::droid_mirror::nudge(&session_id);
            }
            done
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
        DroidSessionAction::ClearAttention { request_id } => {
            loop_done(zeron_harness::droid::clear_attention_request(&session_id, &request_id).await)
        }
        DroidSessionAction::Markdown => zeron_harness::droid::session_markdown(&session_id)
            .await
            .map(|markdown| serde_json::json!({ "markdown": markdown })),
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
        DroidSessionAction::TakeSpecHandoff => Ok(serde_json::json!(zeron_harness::droid::take_spec_handoff(&session_id))),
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
        DroidSessionAction::WorkspaceFile { file_path } => {
            zeron_harness::droid::workspace_file(&session_id, &file_path).await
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

/// `LaunchDroidWorkstream`: New Workstream's Start initializes the lead's
/// session now, as the Factory desktop app does (R:861300-861400).
pub(crate) async fn launch_workstream(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Worktree {
        #[serde(default)]
        base_branch: Option<String>,
        #[serde(default)]
        base_branch_from_origin: bool,
        prompt_slug: String,
        #[serde(default)]
        branch_mode: Option<String>,
        #[serde(default)]
        new_branch: Option<String>,
        lifecycle: String,
        #[serde(default)]
        setup_profile_id: Option<String>,
        #[serde(default)]
        setup_script: bool,
        #[serde(default)]
        initial_prompt: Option<String>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        cwd: String,
        title: String,
        config: zeron_proto::ChatConfig,
        #[serde(default)]
        worktree: Option<Worktree>,
        #[serde(default)]
        symbol: Option<String>,
        #[serde(default)]
        pull_from_origin: bool,
        // Daemon (Hackbot ADR-0003): the run's own settings, each optional.
        #[serde(default)]
        autonomy_level: Option<String>,
        #[serde(default)]
        model_id: Option<String>,
        #[serde(default)]
        reasoning_effort: Option<String>,
        /// `on` or `off`, the chat's Script mode values.
        #[serde(default)]
        script_mode: Option<String>,
        #[serde(default)]
        allow_subagents_in_scripts: Option<bool>,
        #[serde(default)]
        sandbox_profile: Option<String>,
        #[serde(default)]
        restrict_tool_ids: Option<Vec<String>>,
        #[serde(default)]
        mcp_servers: Option<serde_json::Value>,
        #[serde(default)]
        droid_session: Option<serde_json::Map<String, serde_json::Value>>,
        #[serde(default)]
        workstream_profile: Option<String>,
    }
    let p: Params = zeron_rpc::parse_params(params)?;
    let autonomy = p
        .autonomy_level
        .as_deref()
        .map(|wire| {
            zeron_proto::droid_session::Autonomy::from_wire(wire)
                .ok_or_else(|| RpcError::BadParams(format!("unknown autonomyLevel {wire:?}")))
        })
        .transpose()?;
    let script_mode = match p.script_mode.as_deref() {
        None => None,
        Some("on") => Some(true),
        Some("off") => Some(false),
        Some(other) => return Err(RpcError::BadParams(format!("scriptMode is on or off, not {other:?}"))),
    };
    if let Some(profile) = p.sandbox_profile.as_deref()
        && profile != zeron_harness::droid::HACKBOT_AIRGAP
    {
        return Err(RpcError::BadParams(format!("unknown sandboxProfile {profile:?}")));
    }
    if let Some(profile) = p.workstream_profile.as_deref()
        && profile != zeron_harness::droid::HACKBOT_HQ
    {
        return Err(RpcError::BadParams(format!("unknown workstreamProfile {profile:?}")));
    }
    let run = zeron_harness::droid::RunSettings {
        autonomy,
        model_id: p.model_id.filter(|m| !m.is_empty()),
        reasoning_effort: p.reasoning_effort.filter(|r| !r.is_empty()),
        script_mode,
        allow_subagents_in_scripts: p.allow_subagents_in_scripts,
        sandbox_profile: p.sandbox_profile,
        restrict_tool_ids: p.restrict_tool_ids,
        mcp_servers: p.mcp_servers,
        workstream_profile: p.workstream_profile,
        session: p.droid_session.unwrap_or_default(),
    };
    let launch = zeron_harness::droid::WorkstreamLaunch {
        cwd: p.cwd,
        title: p.title,
        config: p.config,
        worktree: p.worktree.map(|w| zeron_harness::droid::WorktreeLaunch {
            base_branch: w.base_branch.filter(|b| !b.is_empty()),
            base_branch_from_origin: w.base_branch_from_origin,
            prompt_slug: w.prompt_slug,
            branch_mode: w.branch_mode,
            new_branch: w.new_branch.filter(|b| !b.is_empty()),
            lifecycle: w.lifecycle,
            setup_profile_id: w.setup_profile_id,
            setup_script: w.setup_script,
            initial_prompt: w.initial_prompt.filter(|p| !p.trim().is_empty()),
        }),
        symbol: p.symbol,
        pull_from_origin: p.pull_from_origin,
        run,
    };
    let lead = zeron_harness::droid::launch_workstream(&launch)
        .await
        .map_err(|e| RpcError::Failed(e.to_string()))?;
    Ok(serde_json::json!({
        "sessionId": lead.session_id,
        "cwd": lead.cwd,
        "branch": lead.branch,
        "autonomyLevel": lead.autonomy.wire(),
    }))
}

/// `CheckDroidFolder`: New Workstream's folder check (`validateCwd`, R:845523).
pub(crate) async fn check_folder(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    #[derive(Deserialize)]
    struct Params {
        path: String,
    }
    let Params { path } = zeron_rpc::parse_params(params)?;
    let check = zeron_harness::droid::check_folder(&path)
        .await
        .map_err(|e| RpcError::Failed(e.to_string()))?;
    Ok(serde_json::json!({
        "error": check.error,
        "isGitRepository": check.is_git_repository,
        "resolvedPath": check.resolved_path,
    }))
}

/// `DroidDaemonCall`: one of the desktop app's branch and worktree calls.
pub(crate) async fn daemon_call(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    #[derive(Deserialize)]
    struct Params {
        method: String,
        #[serde(default)]
        params: serde_json::Value,
        /// Droid's refusal as an answer, `{ result }` or `{ failure }`
        /// (New Workstream's branch switch reads its code and data).
        #[serde(default)]
        answered: bool,
    }
    let Params { method, params, answered } = zeron_rpc::parse_params(params)?;
    if answered {
        return zeron_harness::droid::daemon_call_answered(&method, params).await.map_err(|e| RpcError::Failed(e.to_string()));
    }
    zeron_harness::droid::daemon_call(&method, params)
        .await
        .map_err(|e| RpcError::Failed(e.to_string()))
}

/// `ListSharedFiles`: a workstream's shared folder, capped as the Files tab
/// caps it (`o8o`).
pub(crate) async fn list_shared_files(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        space_id: String,
        /// The whole folder, for a download (`cap: void 0`).
        #[serde(default)]
        all: bool,
    }
    let Params { space_id, all } = zeron_rpc::parse_params(params)?;
    let folder = zeron_harness::droid::SharedFolder::local();
    let cap = if all { usize::MAX } else { zeron_harness::droid::FILES_TAB_CAP };
    let listing = folder
        .list(&space_id, cap)
        .await
        .map_err(|e| RpcError::Failed(zeron_harness::HarnessError::from(e).to_string()))?;
    serde_json::to_value(listing).map_err(|e| RpcError::Failed(e.to_string()))
}

/// `ReadSharedFile`: one shared-folder file with its contents.
pub(crate) async fn read_shared_file(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    use base64::Engine as _;
    use zeron_harness::droid::{SharedContents, SharedFolderError};
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        space_id: String,
        document_id: String,
    }
    let p: Params = zeron_rpc::parse_params(params)?;
    match zeron_harness::droid::SharedFolder::local().read(&p.space_id, &p.document_id).await {
        Ok((document, SharedContents::Text(text))) => Ok(serde_json::json!({"document": document, "text": text})),
        Ok((document, SharedContents::Bytes { content_type, bytes })) => Ok(serde_json::json!({
            "document": document,
            "contentType": content_type,
            "base64": base64::engine::general_purpose::STANDARD.encode(bytes),
        })),
        Err(SharedFolderError::NotFound) => Ok(serde_json::json!({"notFound": true})),
        Err(e) => Err(RpcError::Failed(zeron_harness::HarnessError::from(e).to_string())),
    }
}

/// `FindSharedFile`: the live document at a path.
pub(crate) async fn find_shared_file(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        space_id: String,
        path: String,
    }
    let p: Params = zeron_rpc::parse_params(params)?;
    let document = zeron_harness::droid::SharedFolder::local()
        .find(&p.space_id, &p.path)
        .await
        .map_err(|e| RpcError::Failed(zeron_harness::HarnessError::from(e).to_string()))?;
    Ok(serde_json::json!({ "document": document }))
}

/// `AddSharedFile`: one file joins the shared folder, or the server's refusal.
pub(crate) async fn add_shared_file(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    use base64::Engine as _;
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        space_id: String,
        path: String,
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        content_type: Option<String>,
        #[serde(default)]
        base64: Option<String>,
        #[serde(default)]
        replace: Option<zeron_harness::droid::SharedReplace>,
    }
    let p: Params = zeron_rpc::parse_params(params)?;
    let folder = zeron_harness::droid::SharedFolder::local();
    let result = match (p.text, p.content_type, p.base64) {
        (Some(text), _, _) => folder.add_text(&p.space_id, &p.path, &text, p.replace.as_ref()).await,
        (None, Some(content_type), Some(encoded)) => {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|e| RpcError::Failed(e.to_string()))?;
            folder.add_binary(&p.space_id, &p.path, &content_type, bytes, p.replace.as_ref()).await
        }
        _ => return Err(RpcError::Failed("Neither text nor a file to add".into())),
    };
    Ok(match result {
        Ok(()) => serde_json::json!({ "added": true }),
        Err(refused) => serde_json::json!({ "refused": refused }),
    })
}

/// `DroidSessionCwd`: where a Droid session works.
pub(crate) async fn cwd(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let SessionParams { session_id } = zeron_rpc::parse_params(params)?;
    let cwd = zeron_harness::droid::session_cwd(&session_id)
        .await
        .map_err(|e| RpcError::Failed(e.to_string()))?;
    Ok(serde_json::json!({ "cwd": cwd }))
}
