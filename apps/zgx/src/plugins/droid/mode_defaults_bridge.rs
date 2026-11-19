//! Daemon: the window's side of "Set defaults for {mode} Mode"
//! (mode_defaults.rs). Droid's defaults are read and each changed row is
//! saved through the engine, as Factory's `Gt` saves one row at a time. Then
//! the open chat takes the changed rows through `setChatConfig`, as the
//! composer's own picks do (the user's Q6; mode_defaults.rs `onto_config`).
//! A new chat takes them through the plugin's `chat.mode_asked` instead, so
//! they're answered as `apply` (`for_new_chat`).

use std::sync::Mutex;

use serde_json::{Value as Json, json};
use zeron_proto::DROID_SLUG;

use super::super::{Bridge, call};
use super::automations::MUTATE;
use super::mode_defaults::{self as md, Op, Panel};
use super::session_defaults as sd;

static OPEN: Mutex<Option<Panel>> = Mutex::new(None);

fn view() -> Json {
    OPEN.lock().unwrap().as_ref().map_or(Json::Null, |p| json!({ "panel": p.view() }))
}

fn failed(error: &str) -> Json {
    if let Some(open) = OPEN.lock().unwrap().as_mut() {
        open.error = Some(error.to_owned());
    }
    view()
}

impl Bridge {
    pub(super) async fn droid_mode_defaults(op: Op) -> Result<Json, String> {
        match op {
            Op::Open { mode } => {
                let defaults = call(sd::GET, json!({})).await.map_err(|_| sd::FAILED.to_owned())?;
                *OPEN.lock().unwrap() = Some(Panel::open(mode, defaults));
                Ok(view())
            }
            Op::Pick { key, value } => {
                if let Some(open) = OPEN.lock().unwrap().as_mut() {
                    open.pick(&key, &value);
                }
                Ok(view())
            }
            Op::Confirm { chat } => {
                let Some(panel) = OPEN.lock().unwrap().clone() else { return Ok(Json::Null) };
                let changes = panel.changes();
                for (key, value) in &changes {
                    if call(sd::SET, json!({ "patch": sd::patch_for(key, value.clone()) })).await.is_err() {
                        return Ok(failed(md::SAVE_FAILED));
                    }
                }
                if changes.iter().any(|(key, _)| sd::changes_default_model(key)) {
                    crate::chat::accounts_changed("", zeron_proto::HarnessId::Droid.as_str());
                }
                let applied = panel.applied();
                if let (Some(apply), Some(chat)) = (&applied, &chat) {
                    let config = crate::sessions::with_chats(|_, chats| {
                        chats.as_array().and_then(|l| l.iter().find(|c| c["id"].as_str() == Some(chat))).map(|c| c["config"].clone())
                    });
                    if let Some(mut config) = config.filter(|c| c["harness"] == DROID_SLUG) {
                        md::onto_config(&mut config, apply);
                        if call(MUTATE, json!({ "op": "setChatConfig", "chatId": chat, "config": config })).await.is_err() {
                            return Ok(failed(md::SAVE_FAILED));
                        }
                    }
                }
                *OPEN.lock().unwrap() = None;
                Ok(json!({
                    "done": true,
                    "apply": applied.as_ref().map(md::for_new_chat),
                }))
            }
            Op::Close => {
                *OPEN.lock().unwrap() = None;
                Ok(Json::Null)
            }
        }
    }
}
