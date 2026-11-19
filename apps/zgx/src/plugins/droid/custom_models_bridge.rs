//! Daemon: the window's side of Settings › Custom Models (custom_models.rs,
//! custom_model_editor.rs): Droid's custom models listed, removed and saved
//! through the engine's `DroidDaemonCall`, as Factory's `FDo` calls Droid's
//! daemon. The open editor is kept here, one at a time as Factory's modal.
//! After a removal or a save the engine lists Droid's catalog again (row
//! 195) and the composer's own copy is read again, so the picker follows.
//! Each listing also reads the OpenCode Go allowance (go_usage.rs): the
//! page's meters, and the window's `chat.model_accounts` for the chip's ring,
//! read every `go_usage::POLL` as well.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Mutex;

use serde_json::{Value as Json, json};
use zgx_script::Shared;

use super::super::{Bridge, call, json_value};
use super::go_usage;
use super::custom_model_editor::{self as editor, Editor};
use super::custom_model_form::Summary;
use super::custom_models::{self as cm, Op};

static OPEN: Mutex<Option<Editor>> = Mutex::new(None);

thread_local! {
    /// The window's `chat.model_accounts`, once the poll started.
    static ACCOUNTS: RefCell<Option<Shared>> = const { RefCell::new(None) };
}

/// The allowance read for a listing: the window's accounts set from it, and
/// the page's section.
async fn go_read(listing: &Json) -> Json {
    let usage = call(go_usage::USAGE, json!({})).await;
    if let Ok(usage) = &usage {
        let accounts = json_value(&go_usage::accounts(listing, usage));
        ACCOUNTS.with(|a| {
            if let Some(shared) = a.borrow().as_ref() {
                shared.set(accounts);
            }
        });
    }
    go_usage::section(listing, &usage)
}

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

/// A listing as the page draws it, with the allowance's section.
async fn shown(listing: &Json) -> Json {
    let mut page = cm::page(listing);
    page["go"] = go_read(listing).await;
    page
}

impl Bridge {
    /// The allowance read every `go_usage::POLL` while the window lives
    /// (GPUI's ring's poll); once, however many plugins have a Droid.
    pub(super) fn droid_go_usage(self: &Rc<Self>) {
        if ACCOUNTS.with(|a| a.borrow().is_some()) {
            return;
        }
        let shared = self.host.shared(go_usage::ACCOUNTS, json_value(&json!({})));
        ACCOUNTS.with(|a| *a.borrow_mut() = Some(shared));
        self.tasks.spawn(async move {
            loop {
                if let Ok(listing) = daemon(cm::LIST, json!({})).await {
                    go_read(&listing).await;
                }
                zgx::timer::sleep(go_usage::POLL).await;
            }
        });
    }

    pub(super) async fn droid_custom_models(op: Op) -> Result<Json, String> {
        match op {
            Op::List => {
                let listing = daemon(cm::LIST, json!({})).await.map_err(|e| cm::words(&e, cm::LOAD_FAILED))?;
                Ok(shown(&listing).await)
            }
            Op::Remove { index, model, revision } => {
                let after = daemon(cm::DELETE, cm::delete_params(index, &model, &revision)).await.map_err(|e| cm::words(&e, cm::REMOVE_FAILED))?;
                crate::chat::accounts_changed("", zeron_proto::HarnessId::Droid.as_str());
                // Droid answers with the list as it now is (`FDo`).
                Ok(shown(&after).await)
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
                        Ok(json!({ "list": shown(&answer).await }))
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
