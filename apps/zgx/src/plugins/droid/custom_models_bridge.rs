//! Daemon: the window's side of Settings › Custom Models (custom_models.rs,
//! custom_model_editor.rs): Droid's custom models listed, removed and saved
//! through the engine's `DroidDaemonCall`, as Factory's `FDo` calls Droid's
//! daemon. The open editor is kept here, one at a time as Factory's modal.
//! After a removal or a save the engine lists Droid's catalog again (row
//! 195) and the composer's own copy is read again, so the picker follows.
//! Each listing also reads the OpenCode Go allowance (go_usage.rs) and the
//! Claude plan's account (claude_plan.rs): the page's sections, and the
//! window's `chat.model_accounts` for the chip's ring, read every
//! `go_usage::POLL` as well.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Mutex;

use serde_json::{Value as Json, json};
use zgx_script::Shared;

use super::super::{Bridge, call, json_value};
use super::claude_plan::{self, Change, Login, PlanModel, Sync};
use super::go_usage;
use super::custom_model_editor::{self as editor, Editor};
use super::custom_model_form::Summary;
use super::custom_models::{self as cm, Op};

static OPEN: Mutex<Option<Editor>> = Mutex::new(None);

thread_local! {
    /// The window's `chat.model_accounts`, once the poll started.
    static ACCOUNTS: RefCell<Option<Shared>> = const { RefCell::new(None) };
}

/// Zeron's Claude Code login, as the Claude plan's account.
async fn claude_login() -> Option<Login> {
    let harnesses = match call(claude_plan::HARNESSES, json!({})).await {
        Ok(harnesses) => harnesses,
        Err(e) => {
            eprintln!("zeron-zgx: plugins: custom models: {} failed: {e}", claude_plan::HARNESSES);
            return None;
        }
    };
    let accounts = match call(claude_plan::ACCOUNTS, json!({ "forceUsage": false })).await {
        Ok(accounts) => accounts,
        Err(e) => {
            eprintln!("zeron-zgx: plugins: custom models: {} failed: {e}", claude_plan::ACCOUNTS);
            return None;
        }
    };
    Some(claude_plan::login(&harnesses, &accounts))
}

/// The models the plan offers: Zeron's Claude Code catalog on Droid's
/// registry (`claude_plan::models`). Empty when the catalog can't be read.
async fn plan_models() -> Vec<PlanModel> {
    let catalog = call(claude_plan::LIST_MODELS, json!({ "harness": zeron_proto::HarnessId::ClaudeCode })).await.unwrap_or(Json::Null);
    claude_plan::models(catalog.as_array().map_or(&[], Vec::as_slice))
}

/// One `{harness: {model: accounts}}` from two.
fn merged(mut a: Json, b: Json) -> Json {
    if let (Some(a), Json::Object(b)) = (a.as_object_mut(), b) {
        for (harness, models) in b {
            match (a.get_mut(&harness).and_then(Json::as_object_mut), models) {
                (Some(into), Json::Object(models)) => into.extend(models),
                (_, models) => {
                    a.insert(harness, models);
                }
            }
        }
    }
    a
}

/// The accounts read for a listing (OpenCode Go's allowance, the Claude
/// plan's login): the window's accounts set from them, and the page's two
/// sections.
async fn extras(listing: &Json) -> (Json, Json) {
    let usage = call(go_usage::USAGE, json!({})).await;
    let login = claude_login().await;
    let go = usage.as_ref().map(|u| go_usage::accounts(listing, u)).unwrap_or_else(|_| json!({}));
    let claude = login.as_ref().map(|l| claude_plan::accounts(listing, l)).unwrap_or_else(|| json!({}));
    let accounts = json_value(&merged(go, claude));
    ACCOUNTS.with(|a| {
        if let Some(shared) = a.borrow().as_ref() {
            shared.set(accounts);
        }
    });
    let claude = login.map_or(Json::Null, |l| claude_plan::section(listing, &l));
    (go_usage::section(listing, &usage), claude)
}

/// Droid's Claude plan rows brought to all of `models` (`want`) or none,
/// one change at a time against the list Droid answered the last one with.
/// The list as it ends. (Connecting with no models read is refused: it
/// would take out every row.)
async fn settle(mut listing: Json, want: bool, models: &[PlanModel], sync: Sync) -> Result<Json, String> {
    if want && models.is_empty() {
        return Err(cm::CLAUDE_FAILED.into());
    }
    let most = listing["models"].as_array().map_or(0, Vec::len) + models.len();
    for _ in 0..=most {
        let Some(change) = claude_plan::next_change(&listing, want, models, sync) else { return Ok(listing) };
        let revision = listing["revision"].as_str().ok_or(cm::CLAUDE_FAILED)?.to_owned();
        listing = match change {
            Change::Add(config) => daemon(cm::UPSERT, claude_plan::upsert_params(&config, &revision)).await,
            Change::Remove { index, model } => daemon(cm::DELETE, cm::delete_params(index, &model, &revision)).await,
        }
        .map_err(|e| cm::words(&e, cm::CLAUDE_FAILED))?;
    }
    Err(cm::CLAUDE_FAILED.into())
}

/// While connected, the plan's rows kept to the models `claude` takes
/// (Factory's connected providers follow the registry on every read); left
/// as they are while Claude Code's catalog can't be read.
async fn kept(listing: Json) -> Json {
    if !claude_plan::connected(&listing) {
        return listing;
    }
    let models = plan_models().await;
    if models.is_empty() || claude_plan::next_change(&listing, true, &models, Sync::Keep).is_none() {
        return listing;
    }
    match settle(listing.clone(), true, &models, Sync::Keep).await {
        Ok(after) => {
            crate::chat::accounts_changed("", zeron_proto::HarnessId::Droid.as_str());
            after
        }
        Err(_) => listing,
    }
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

/// A listing as the page draws it, with the allowance's and the Claude
/// plan's sections.
async fn shown(listing: &Json) -> Json {
    let mut page = cm::page(listing);
    let (go, claude) = extras(listing).await;
    page["go"] = go;
    page["claude"] = claude;
    page
}

impl Bridge {
    /// The allowance read every `go_usage::POLL` while the window lives
    /// (GPUI's ring's poll); once, however many plugins have a Droid.
    pub(super) fn droid_go_usage(self: &Rc<Self>) {
        if std::mem::replace(&mut self.droid.borrow_mut().go_poll_started, true) {
            return;
        }
        let shared = self.host.shared(go_usage::ACCOUNTS, json_value(&json!({})));
        ACCOUNTS.with(|a| *a.borrow_mut() = Some(shared));
        self.tasks.spawn(async move {
            loop {
                match daemon(cm::LIST, json!({})).await {
                    Ok(mut listing) => {
                        // (The plan's rows follow the models `claude` takes:
                        // as the window starts, and on every poll after, since
                        // Claude Code's catalog may not be read yet at start.)
                        listing = kept(listing).await;
                        extras(&listing).await;
                    }
                    Err(e) => {
                        eprintln!("zeron-zgx: plugins: custom models: {} poll failed: {e}", cm::LIST);
                    }
                }
                zgx::timer::sleep(go_usage::POLL).await;
            }
        });
    }

    pub(super) async fn droid_custom_models(op: Op) -> Result<Json, String> {
        match op {
            Op::List => {
                let listing = daemon(cm::LIST, json!({})).await.map_err(|e| cm::words(&e, cm::LOAD_FAILED))?;
                Ok(shown(&kept(listing).await).await)
            }
            // Connect (`j5.Connect`, "Continue with Claude") and Disconnect:
            // the plan's rows written or taken out, and the picker told.
            Op::ClaudePlan(want) => {
                // (Connect is offered only on a plan login, `VIu`'s None
                // otherwise; asked anyway, refused.)
                if want {
                    match claude_login().await {
                        Some(Login::Plan { .. }) => {}
                        Some(_) => return Err(cm::CLAUDE_SIGNED_OUT.into()),
                        None => return Err(cm::CLAUDE_FAILED.into()),
                    }
                }
                let listing = daemon(cm::LIST, json!({})).await.map_err(|e| cm::words(&e, cm::LOAD_FAILED))?;
                let models = if want { plan_models().await } else { Vec::new() };
                let after = settle(listing, want, &models, Sync::Prune).await;
                crate::chat::accounts_changed("", zeron_proto::HarnessId::Droid.as_str());
                Ok(shown(&after?).await)
            }
            Op::Remove { index, model, revision } => {
                let after = daemon(cm::DELETE, cm::delete_params(index, &model, &revision)).await.map_err(|e| cm::words(&e, cm::REMOVE_FAILED))?;
                crate::chat::accounts_changed("", zeron_proto::HarnessId::Droid.as_str());
                // Droid answers with the list as it now is (`FDo`).
                Ok(shown(&after).await)
            }
            Op::Test { index, model, revision } => {
                daemon(cm::TEST, cm::test_params(index, &model, &revision)).await.map_err(|e| cm::words(&e, cm::TEST_FAILED))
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
                        if let Some(key) = editor::go_key(&params)
                            && let Err(e) = call(cm::GO_KEY, key).await
                        {
                            eprintln!("zeron-zgx: plugins: custom models: {} failed: {e}", cm::GO_KEY);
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
