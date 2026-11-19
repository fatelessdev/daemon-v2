//! A Droid chat's session follows what happens to the chat, as the Factory
//! desktop app keeps its sessions: renamed and archived in Droid's daemon
//! too, so Droid's own lists (a workstream's roster, `droid --resume`) agree
//! with the chat. Only the chat's host can reach the daemon that holds it.
use zeron_harness::droid::ChatChange;
use zeron_proto::HarnessId;
use zeron_proto::droid_session::{AUTONOMY_OPTION, Autonomy};

use crate::workspace_host::WorkspaceHost;

/// The Droid session a fork of `source` resumes: Droid's own fork of the
/// source's session, so the forked chat's model keeps the conversation, as
/// the desktop app forks. `None` for a chat that isn't Droid's or has no
/// session yet.
pub(crate) async fn fork(
    source: &zeron_proto::Chat,
) -> Result<Option<String>, zeron_harness::HarnessError> {
    let droid = source
        .config
        .as_ref()
        .is_some_and(|c| c.harness == HarnessId::Droid);
    let Some(session) = source
        .harness_session_id
        .as_deref()
        .filter(|s| droid && !s.is_empty())
    else {
        return Ok(None);
    };
    zeron_harness::droid::fork_session(session, None).await.map(Some)
}

/// The chat follows the model its Droid session reports running on: its
/// model choice becomes that model, as the desktop app's model selector
/// shows the session's own (`settings_updated` → `setModelId`).
pub(crate) fn session_model(workspace: &WorkspaceHost, chat_id: &str, model: &str) {
    let Ok(Some(chat)) = workspace.chat(chat_id) else {
        return;
    };
    let Some(mut config) = chat.config.filter(|c| c.harness == HarnessId::Droid) else {
        return;
    };
    if config.model.as_deref() == Some(model) {
        return;
    }
    config.model = Some(model.to_owned());
    if let Err(error) = workspace.set_chat_config(chat_id, &config) {
        tracing::warn!(%chat_id, %error, "chat did not take its Droid session's model");
    }
}

/// The chat follows the mode and autonomy level its Droid session moved to,
/// as the desktop app's composer shows the session's own
/// (`settings_updated` → `applyInteractionSettings`, R:100820-100830): an
/// approved spec takes the chat out of plan mode at the level picked. Only
/// what the session reported moves; the level is kept as a child chat's is
/// ([`crate::droid_child::seed`]).
pub(crate) fn session_mode(workspace: &WorkspaceHost, chat_id: &str, plan: Option<bool>, autonomy: Option<&str>) {
    let Ok(Some(chat)) = workspace.chat(chat_id) else {
        return;
    };
    let Some(mut config) = chat.config.filter(|c| c.harness == HarnessId::Droid) else {
        return;
    };
    let before = config.clone();
    if let Some(plan) = plan {
        config.plan = plan;
    }
    if let Some(level) = autonomy.and_then(Autonomy::from_wire) {
        config.model_options.insert(AUTONOMY_OPTION.to_owned(), serde_json::json!(level.wire()));
        config.access = level.access();
    }
    if config == before {
        return;
    }
    if let Err(error) = workspace.set_chat_config(chat_id, &config) {
        tracing::warn!(%chat_id, %error, "chat did not take its Droid session's mode");
    }
}

/// Pass `change` to the Droid session of `chat_id`, when this device hosts a
/// Droid chat that has one.
pub(crate) fn follow(workspace: &WorkspaceHost, chat_id: &str, change: ChatChange) {
    let Ok(Some(chat)) = workspace.chat(chat_id) else {
        return;
    };
    let droid = chat
        .config
        .as_ref()
        .is_some_and(|c| c.harness == HarnessId::Droid);
    let Some(session) = chat.harness_session_id.filter(|_| droid) else {
        return;
    };
    if chat.device_id != workspace.device_id() {
        return;
    }
    tokio::spawn(async move {
        if let Err(error) = zeron_harness::droid::follow_chat(&session, change).await {
            tracing::warn!(%session, %error, "Droid's session did not follow its chat");
        }
    });
}
