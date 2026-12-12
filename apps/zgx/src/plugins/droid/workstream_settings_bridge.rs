//! Daemon: the window's side of Workstream settings (workstream_settings.rs):
//! the window's lead chats with their fields, a rename, and a pick saved in
//! the lead chat's config then applied to the lead's session, as the GPUI
//! page did (shell/workstream_settings.rs).

use std::rc::Weak;

use serde_json::{Value as Json, json};
use zeron_proto::Model;

use super::super::{Bridge, call};
use super::automations::MUTATE;
use super::spec::{DROID_SESSION_ACTION, session_action};
use super::workstream_settings::{self as ws, Op};

async fn list_models() -> Result<Vec<Model>, String> {
    let list = call(ws::LIST_MODELS, json!({ "harness": zeron_proto::HarnessId::Droid })).await?;
    serde_json::from_value(list).map_err(|e| e.to_string())
}

impl Bridge {
    pub(super) async fn droid_workstream_settings(me: Weak<Bridge>, op: Op) -> Result<Json, String> {
        match op {
            Op::List => {
                let leads = me.upgrade().ok_or("This plugin isn't on")?.droid.borrow().lead_chats();
                let models = list_models().await.unwrap_or_else(|e| {
                    eprintln!("zeron-zgx: plugins: workstream settings: {} failed: {e}", ws::LIST_MODELS);
                    Vec::new()
                });
                let rows: Vec<Json> = crate::sessions::with_chats(|_, chats| {
                    leads
                        .iter()
                        .filter_map(|lead| chats.as_array()?.iter().find(|c| c["id"].as_str() == Some(lead)))
                        .map(|c| json!({ "chat": c["id"], "title": c["title"], "fields": ws::fields(&c["config"], &models) }))
                        .collect()
                });
                Ok(json!({ "workstreams": rows }))
            }
            Op::Rename { chat, title } => call(MUTATE, json!({ "op": "renameChat", "chatId": chat, "title": title }))
                .await
                .map(|_| Json::Null)
                .map_err(|_| ws::RENAME_FAILED.to_string()),
            Op::Pick { chat, field, value } => {
                let config = crate::sessions::with_chats(|_, chats| {
                    chats.as_array().and_then(|l| l.iter().find(|c| c["id"].as_str() == Some(&chat))).map(|c| c["config"].clone())
                })
                .ok_or(ws::MODEL_SAVE_FAILED)?;
                let models = list_models().await.map_err(|e| ws::model_failure(&e))?;
                let config = ws::picked(&config, field, value.as_deref(), &models);
                let params = crate::sessions::with_chats(|here, chats| session_action(chats, here, &chat, ws::apply_action(&config)));
                if let Some(params) = params {
                    call(DROID_SESSION_ACTION, params).await.map_err(|e| ws::model_failure(&e))?;
                }
                call(MUTATE, json!({ "op": "setChatConfig", "chatId": chat, "config": config })).await.map_err(|e| {
                    eprintln!("zeron-zgx: plugins: workstream settings: setChatConfig failed: {e}");
                    ws::model_failure(&e)
                })?;
                Ok(Json::Null)
            }
        }
    }
}
