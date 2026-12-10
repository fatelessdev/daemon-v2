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
use std::future::Future;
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
async fn claude_login_with<F, Fut>(rpc: &F) -> Result<Login, String>
where
    F: Fn(&'static str, Json) -> Fut,
    Fut: Future<Output = Result<Json, String>>,
{
    let harnesses = rpc(claude_plan::HARNESSES, json!({})).await.map_err(|e| {
        eprintln!("zeron-zgx: plugins: custom models: {} failed: {e}", claude_plan::HARNESSES);
        e
    })?;
    let accounts = rpc(claude_plan::ACCOUNTS, json!({ "forceUsage": false })).await.map_err(|e| {
        eprintln!("zeron-zgx: plugins: custom models: {} failed: {e}", claude_plan::ACCOUNTS);
        e
    })?;
    Ok(claude_plan::login(&harnesses, &accounts))
}

/// The models the plan offers: Zeron's Claude Code catalog on Droid's
/// registry (`claude_plan::models`). Empty when the catalog can't be read.
async fn plan_models_with<F, Fut>(rpc: &F) -> Vec<PlanModel>
where
    F: Fn(&'static str, Json) -> Fut,
    Fut: Future<Output = Result<Json, String>>,
{
    let catalog = match rpc(claude_plan::LIST_MODELS, json!({ "harness": zeron_proto::HarnessId::ClaudeCode })).await {
        Ok(catalog) => catalog,
        Err(e) => {
            eprintln!("zeron-zgx: plugins: custom models: {} failed: {e}", claude_plan::LIST_MODELS);
            return Vec::new();
        }
    };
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
async fn extras_with<F, Fut>(listing: &Json, rpc: &F) -> (Json, Json)
where
    F: Fn(&'static str, Json) -> Fut,
    Fut: Future<Output = Result<Json, String>>,
{
    let usage = rpc(go_usage::USAGE, json!({})).await;
    let login = claude_login_with(rpc).await.ok();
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
async fn settle_with<F, Fut>(mut listing: Json, want: bool, models: &[PlanModel], sync: Sync, rpc: &F) -> Result<Json, String>
where
    F: Fn(&'static str, Json) -> Fut,
    Fut: Future<Output = Result<Json, String>>,
{
    if want && models.is_empty() {
        return Err(cm::CLAUDE_FAILED.into());
    }
    let most = listing["models"].as_array().map_or(0, Vec::len) + models.len();
    for _ in 0..=most {
        let Some(change) = claude_plan::next_change(&listing, want, models, sync) else { return Ok(listing) };
        let revision = listing["revision"].as_str().ok_or(cm::CLAUDE_FAILED)?.to_owned();
        listing = match change {
            Change::Add(config) => daemon_with(cm::UPSERT, claude_plan::upsert_params(&config, &revision), rpc).await,
            Change::Remove { index, model } => daemon_with(cm::DELETE, cm::delete_params(index, &model, &revision), rpc).await,
        }
        .map_err(|e| cm::words(&e, cm::CLAUDE_FAILED))?;
    }
    Err(cm::CLAUDE_FAILED.into())
}

/// While connected, the plan's rows kept to the models `claude` takes
/// (Factory's connected providers follow the registry on every read); left
/// as they are while Claude Code's catalog can't be read.
async fn kept_with<F, Fut>(listing: Json, rpc: &F) -> Json
where
    F: Fn(&'static str, Json) -> Fut,
    Fut: Future<Output = Result<Json, String>>,
{
    if !claude_plan::connected(&listing) {
        return listing;
    }
    let models = plan_models_with(rpc).await;
    if models.is_empty() || claude_plan::next_change(&listing, true, &models, Sync::Keep).is_none() {
        return listing;
    }
    match settle_with(listing.clone(), true, &models, Sync::Keep, rpc).await {
        Ok(after) => {
            crate::chat::accounts_changed("", zeron_proto::HarnessId::Droid.as_str());
            after
        }
        Err(e) => {
            eprintln!("zeron-zgx: plugins: custom models: keeping Claude plan models failed: {e}");
            listing
        }
    }
}

async fn daemon_with<F, Fut>(method: &str, params: Json, rpc: &F) -> Result<Json, String>
where
    F: Fn(&'static str, Json) -> Fut,
    Fut: Future<Output = Result<Json, String>>,
{
    rpc(cm::DAEMON_CALL, json!({ "method": method, "params": params })).await
}

fn view_of(open_state: &Mutex<Option<Editor>>) -> Json {
    open_state.lock().unwrap().as_ref().map_or(Json::Null, |e| json!({ "editor": e.view() }))
}

/// The open editor's suggestions, asked again when its endpoint changed.
async fn suggest_with<F, Fut>(open_state: &Mutex<Option<Editor>>, rpc: &F)
where
    F: Fn(&'static str, Json) -> Fut,
    Fut: Future<Output = Result<Json, String>>,
{
    let Some((url, key)) = open_state.lock().unwrap().as_mut().and_then(Editor::wants_suggestions) else { return };
    let answer = match rpc(cm::SUGGEST, json!({ "url": url, "apiKey": key })).await {
        Ok(answer) => answer,
        Err(e) => {
            eprintln!("zeron-zgx: plugins: custom models: {} ({url}) failed: {e}", cm::SUGGEST);
            return;
        }
    };
    if let Some(open) = open_state.lock().unwrap().as_mut().filter(|e| e.suggestions_from == Some(url)) {
        open.suggestions = answer["models"].as_array().into_iter().flatten().filter_map(|m| m.as_str().map(str::to_owned)).collect();
    }
}

/// A listing as the page draws it, with the allowance's and the Claude
/// plan's sections.
async fn shown_with<F, Fut>(listing: &Json, rpc: &F) -> Json
where
    F: Fn(&'static str, Json) -> Fut,
    Fut: Future<Output = Result<Json, String>>,
{
    let mut page = cm::page(listing);
    let (go, claude) = extras_with(listing, rpc).await;
    page["go"] = go;
    page["claude"] = claude;
    page
}

pub(super) async fn droid_custom_models_with<F, Fut>(op: Op, open_state: &Mutex<Option<Editor>>, rpc: &F) -> Result<Json, String>
where
    F: Fn(&'static str, Json) -> Fut,
    Fut: Future<Output = Result<Json, String>>,
{
    match op {
        Op::List => {
            let listing = daemon_with(cm::LIST, json!({}), rpc).await.map_err(|e| cm::words(&e, cm::LOAD_FAILED))?;
            Ok(shown_with(&kept_with(listing, rpc).await, rpc).await)
        }
        // Connect (`j5.Connect`, "Continue with Claude") and Disconnect:
        // the plan's rows written or taken out, and the picker told.
        Op::ClaudePlan(want) => {
            // (Connect is offered only on a plan login, `VIu`'s None
            // otherwise; asked anyway, refused.)
            if want {
                match claude_login_with(rpc).await {
                    Ok(Login::Plan { .. }) => {}
                    Ok(_) => return Err(cm::CLAUDE_SIGNED_OUT.into()),
                    Err(_) => return Err(cm::CLAUDE_FAILED.into()),
                }
            }
            let listing = daemon_with(cm::LIST, json!({}), rpc).await.map_err(|e| cm::words(&e, cm::LOAD_FAILED))?;
            let models = if want { plan_models_with(rpc).await } else { Vec::new() };
            let after = settle_with(listing, want, &models, Sync::Prune, rpc).await;
            crate::chat::accounts_changed("", zeron_proto::HarnessId::Droid.as_str());
            Ok(shown_with(&after?, rpc).await)
        }
        Op::Remove { index, model, revision } => {
            let after = daemon_with(cm::DELETE, cm::delete_params(index, &model, &revision), rpc)
                .await
                .map_err(|e| cm::words(&e, cm::REMOVE_FAILED))?;
            crate::chat::accounts_changed("", zeron_proto::HarnessId::Droid.as_str());
            // Droid answers with the list as it now is (`FDo`).
            Ok(shown_with(&after, rpc).await)
        }
        // The editor opens on the list as Droid has it now (its
        // revision is what a save must name).
        Op::Open { index } => {
            let listing = daemon_with(cm::LIST, json!({}), rpc).await.map_err(|e| cm::words(&e, cm::LOAD_FAILED))?;
            let revision = listing["revision"].as_str().ok_or(cm::LOAD_FAILED)?.to_owned();
            let rows: Vec<Summary> = listing["models"].as_array().into_iter().flatten().filter_map(Summary::from_value).collect();
            let row = match index {
                Some(index) => Some(rows.iter().find(|r| r.raw_index == index).ok_or(cm::LOAD_FAILED)?),
                None => None,
            };
            *open_state.lock().unwrap() = Some(Editor::open(row, &revision).ok_or(cm::LOAD_FAILED)?);
            suggest_with(open_state, rpc).await;
            Ok(view_of(open_state))
        }
        Op::Edit { change } => {
            match open_state.lock().unwrap().as_mut() {
                Some(open) => open.edit(&change),
                None => return Ok(Json::Null),
            }
            suggest_with(open_state, rpc).await;
            Ok(view_of(open_state))
        }
        Op::Save => {
            let Some(params) = open_state.lock().unwrap().as_mut().and_then(Editor::save) else { return Ok(view_of(open_state)) };
            match daemon_with(cm::UPSERT, params.clone(), rpc).await {
                Ok(answer) => {
                    if let Some(key) = editor::go_key(&params)
                        && let Err(error) = rpc(cm::GO_KEY, key).await
                    {
                        eprintln!("zeron-zgx: plugins: custom models: {} failed: {error}", cm::GO_KEY);
                        if let Some(revision) = answer["revision"].as_str()
                            && let Some(open) = open_state.lock().unwrap().as_mut()
                        {
                            open.revision = revision.to_owned();
                        }
                        crate::chat::accounts_changed("", zeron_proto::HarnessId::Droid.as_str());
                        return Err(cm::words(&error, editor::SAVE_FAILED));
                    }
                    *open_state.lock().unwrap() = None;
                    crate::chat::accounts_changed("", zeron_proto::HarnessId::Droid.as_str());
                    Ok(json!({ "list": shown_with(&answer, rpc).await }))
                }
                Err(error) => {
                    if let Some(open) = open_state.lock().unwrap().as_mut() {
                        open.failed(&error);
                    }
                    Ok(view_of(open_state))
                }
            }
        }
        Op::Close => {
            *open_state.lock().unwrap() = None;
            Ok(Json::Null)
        }
    }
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
                match daemon_with(cm::LIST, json!({}), &call).await {
                    Ok(mut listing) => {
                        // (The plan's rows follow the models `claude` takes:
                        // as the window starts, and on every poll after, since
                        // Claude Code's catalog may not be read yet at start.)
                        listing = kept_with(listing, &call).await;
                        extras_with(&listing, &call).await;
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
        droid_custom_models_with(op, &OPEN, &call).await
    }
}
