//! Daemon: the window's side of Workstream settings (workstream_settings.rs):
//! the window's lead chats with their fields, a rename, and a pick saved in
//! the lead chat's config then applied to the lead's session, as the GPUI
//! page did (shell/workstream_settings.rs).

use std::future::Future;
use std::rc::Weak;

use serde_json::{Value as Json, json};
use zeron_proto::Model;

use super::super::{Bridge, call};
use super::automations::MUTATE;
use super::spec::{DROID_SESSION_ACTION, session_action};
use super::workstream_settings::{self as ws, Op};

pub(super) async fn list_models_with<F, Fut>(rpc: &F) -> Result<Vec<Model>, String>
where
    F: Fn(&'static str, Json) -> Fut,
    Fut: Future<Output = Result<Json, String>>,
{
    let list = rpc(ws::LIST_MODELS, json!({ "harness": zeron_proto::HarnessId::Droid })).await.map_err(|e| {
        eprintln!("zeron-zgx: plugins: workstream settings: {} failed: {e}", ws::LIST_MODELS);
        e
    })?;
    serde_json::from_value(list).map_err(|e| {
        eprintln!("zeron-zgx: plugins: workstream settings: {} decode failed: {e}", ws::LIST_MODELS);
        e.to_string()
    })
}

async fn list_models() -> Result<Vec<Model>, String> {
    list_models_with(&call).await
}

fn workstream_rows(leads: &[String], chats: &Json, models: &[Model]) -> Vec<Json> {
    leads
        .iter()
        .filter_map(|lead| chats.as_array()?.iter().find(|c| c["id"].as_str() == Some(lead)))
        .map(|c| json!({ "chat": c["id"], "title": c["title"], "fields": ws::fields(&c["config"], models) }))
        .collect()
}

#[cfg(test)]
pub(super) async fn list_with<F, Fut>(leads: &[String], chats: &Json, rpc: &F) -> Result<Json, String>
where
    F: Fn(&'static str, Json) -> Fut,
    Fut: Future<Output = Result<Json, String>>,
{
    let models = list_models_with(rpc).await?;
    Ok(json!({ "workstreams": workstream_rows(leads, chats, &models) }))
}

pub(super) async fn pick_with<F, Fut>(
    chat: String,
    field: ws::Field,
    value: Option<String>,
    config: Option<Json>,
    apply_params: impl FnOnce(&Json) -> Option<Json>,
    rpc: &F,
) -> Result<Json, String>
where
    F: Fn(&'static str, Json) -> Fut,
    Fut: Future<Output = Result<Json, String>>,
{
    let config = config.ok_or(ws::MODEL_SAVE_FAILED)?;
    let models = list_models_with(rpc).await.map_err(|e| ws::model_failure(&e))?;
    let config = ws::picked(&config, field, value.as_deref(), &models);
    rpc(MUTATE, json!({ "op": "setChatConfig", "chatId": chat, "config": config })).await.map_err(|e| ws::model_failure(&e))?;
    if let Some(params) = apply_params(&config) {
        rpc(DROID_SESSION_ACTION, params).await.map_err(|e| ws::model_failure(&e))?;
    }
    Ok(Json::Null)
}

impl Bridge {
    pub(super) async fn droid_workstream_settings(me: Weak<Bridge>, op: Op) -> Result<Json, String> {
        match op {
            Op::List => {
                let leads = me.upgrade().ok_or("This plugin isn't on")?.droid.borrow().lead_chats();
                let models = list_models().await?;
                let rows = crate::sessions::with_chats(|_, chats| workstream_rows(&leads, chats, &models));
                Ok(json!({ "workstreams": rows }))
            }
            Op::Rename { chat, title } => call(MUTATE, json!({ "op": "renameChat", "chatId": chat, "title": title }))
                .await
                .map(|_| Json::Null)
                .map_err(|_| ws::RENAME_FAILED.to_string()),
            Op::Pick { chat, field, value } => {
                let config = crate::sessions::with_chats(|_, chats| {
                    chats.as_array().and_then(|l| l.iter().find(|c| c["id"].as_str() == Some(&chat))).map(|c| c["config"].clone())
                });
                let chat_id = chat.clone();
                pick_with(
                    chat,
                    field,
                    value,
                    config,
                    |config| crate::sessions::with_chats(|here, chats| session_action(chats, here, &chat_id, ws::apply_action(config))),
                    &call,
                )
                .await
            }
        }
    }
}
