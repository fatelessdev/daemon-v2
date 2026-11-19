//! Daemon: the window's side of Settings › Custom Models (custom_models.rs,
//! custom_model_editor.rs): Droid's custom models listed, removed and saved
//! through the engine's `DroidDaemonCall`, as Factory's `FDo` calls Droid's
//! daemon. The open editor is kept here, one at a time as Factory's modal.
//! After a removal or a save the engine lists Droid's catalog again (row
//! 195) and the composer's own copy is read again, so the picker follows.

use std::sync::Mutex;

use serde_json::{Value as Json, json};

use super::super::{Bridge, call};
use super::custom_model_editor::{self as editor, Editor};
use super::custom_model_form::Summary;
use super::custom_models::{self as cm, Op};

static OPEN: Mutex<Option<Editor>> = Mutex::new(None);

async fn daemon(method: &str, params: Json) -> Result<Json, String> {
    call(cm::DAEMON_CALL, json!({ "method": method, "params": params })).await
}

fn view() -> Json {
    OPEN.lock().unwrap().as_ref().map_or(Json::Null, |e| json!({ "editor": e.view() }))
}

/// The open editor's suggestions, asked again when its endpoint changed.
async fn suggest() {
    let Some((url, key)) = OPEN.lock().unwrap().as_mut().and_then(Editor::wants_suggestions) else { return };
    let Ok(answer) = call(cm::SUGGEST, json!({ "url": url, "apiKey": key })).await else { return };
    if let Some(open) = OPEN.lock().unwrap().as_mut().filter(|e| e.suggestions_from == Some(url)) {
        open.suggestions = answer["models"].as_array().into_iter().flatten().filter_map(|m| m.as_str().map(str::to_owned)).collect();
    }
}

impl Bridge {
    pub(super) async fn droid_custom_models(op: Op) -> Result<Json, String> {
        match op {
            Op::List => daemon(cm::LIST, json!({})).await.map(|l| cm::page(&l)).map_err(|e| cm::words(&e, cm::LOAD_FAILED)),
            Op::Remove { index, model, revision } => {
                let after = daemon(cm::DELETE, cm::delete_params(index, &model, &revision)).await.map_err(|e| cm::words(&e, cm::REMOVE_FAILED))?;
                crate::chat::accounts_changed("", zeron_proto::HarnessId::Droid.as_str());
                // Droid answers with the list as it now is (`FDo`).
                Ok(cm::page(&after))
            }
            // The editor opens on the list as Droid has it now (its
            // revision is what a save must name).
            Op::Open { index } => {
                let listing = daemon(cm::LIST, json!({})).await.map_err(|e| cm::words(&e, cm::LOAD_FAILED))?;
                let revision = listing["revision"].as_str().ok_or(cm::LOAD_FAILED)?.to_owned();
                let rows: Vec<Summary> = listing["models"].as_array().into_iter().flatten().filter_map(Summary::from_value).collect();
                let row = match index {
                    Some(index) => Some(rows.iter().find(|r| r.raw_index == index).ok_or(cm::LOAD_FAILED)?),
                    None => None,
                };
                *OPEN.lock().unwrap() = Some(Editor::open(row, &revision).ok_or(cm::LOAD_FAILED)?);
                suggest().await;
                Ok(view())
            }
            Op::Edit { change } => {
                match OPEN.lock().unwrap().as_mut() {
                    Some(open) => open.edit(&change),
                    None => return Ok(Json::Null),
                }
                suggest().await;
                Ok(view())
            }
            Op::Save => {
                let Some(params) = OPEN.lock().unwrap().as_mut().and_then(Editor::save) else { return Ok(view()) };
                match daemon(cm::UPSERT, params.clone()).await {
                    Ok(answer) => {
                        if let Some(key) = editor::go_key(&params) {
                            call(cm::GO_KEY, key).await.ok();
                        }
                        *OPEN.lock().unwrap() = None;
                        crate::chat::accounts_changed("", zeron_proto::HarnessId::Droid.as_str());
                        Ok(json!({ "list": cm::page(&answer) }))
                    }
                    Err(error) => {
                        if let Some(open) = OPEN.lock().unwrap().as_mut() {
                            open.failed(&error);
                        }
                        Ok(view())
                    }
                }
            }
            Op::Close => {
                *OPEN.lock().unwrap() = None;
                Ok(Json::Null)
            }
        }
    }
}
