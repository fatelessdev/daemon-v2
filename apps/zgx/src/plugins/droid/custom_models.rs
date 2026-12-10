//! Daemon: Settings › Custom Models (findings 5.29, B26e), as the Factory
//! desktop app's page decides it (`ZFo` R:951825-952060, rows `Fyu`, the
//! remove dialog `Nyu`, words `zku` I:5750, `Hku`, `$ku`): Droid's custom
//! models read with `daemon.list_custom_models` and one removed with
//! `daemon.delete_custom_model { rawIndex, expectedModel, expectedRevision }`
//! (`FDo` R:792279), through the engine's `DroidDaemonCall`. This file is the
//! rules: the rows the page draws and what Remove sends. The editor (Add
//! Model, Edit; B26f) is custom_model_editor.rs, saved with
//! `daemon.upsert_custom_model`.

use serde_json::{Value as Json, json};

use super::claude_plan;
use super::custom_model_form::{Summary, provider_label};

pub const OPS: &[&str] = &["cm_list", "cm_remove", "cm_test", "cm_open", "cm_edit", "cm_save", "cm_close", "cm_claude_connect", "cm_claude_disconnect"];
pub const DAEMON_CALL: &str = "DroidDaemonCall";
pub const LIST: &str = "daemon.list_custom_models";
pub const DELETE: &str = "daemon.delete_custom_model";
pub const UPSERT: &str = "daemon.upsert_custom_model";
pub const TEST: &str = "daemon.test_custom_model";
/// The models an OpenCode endpoint lists, for the editor's suggestions.
pub const SUGGEST: &str = "ListProviderModels";
/// Daemon keeps the OpenCode Go key for the allowance (row 109).
pub const GO_KEY: &str = "SetOpenCodeGoKey";
/// `failedToLoadCustomModels`, shown when Droid gives no words of its own
/// (`Nxt`).
pub const LOAD_FAILED: &str = "Failed to load custom models from the local Droid service.";
/// `failedToRemoveCustomModel`, the same way.
pub const REMOVE_FAILED: &str = "Failed to remove custom model";
/// Fallback when `daemon.test_custom_model` fails without provider words.
pub const TEST_FAILED: &str = "Failed to test custom model";
/// Daemon's words when the Claude plan's models could not all be added or
/// taken out (Factory's connect has none for a local write).
pub const CLAUDE_FAILED: &str = "Could not update the Claude plan's models. Try again.";
pub const CLAUDE_SIGNED_OUT: &str = "Sign in to Claude Code with a Claude plan first.";

#[derive(Debug, PartialEq)]
pub enum Op {
    List,
    /// The row the dialog named, as the list the page holds had it.
    Remove { index: u64, model: String, revision: String },
    /// A stored row probed through `daemon.test_custom_model`.
    Test { index: u64, model: String, revision: String },
    /// The editor opened on a row (`index`) or on a new model.
    Open { index: Option<u64> },
    /// One change in the open editor (custom_model_editor.rs `edit`).
    Edit { change: Json },
    Save,
    Close,
    /// The Claude plan's models added to Droid's (`true`) or taken out
    /// (claude_plan.rs).
    ClaudePlan(bool),
}

pub fn call(op: &str, asked: &Json) -> Option<Result<Op, String>> {
    Some(match op {
        "cm_list" => Ok(Op::List),
        "cm_remove" => match (asked["index"].as_u64(), asked["model"].as_str(), asked["revision"].as_str()) {
            (Some(index), Some(model), Some(revision)) => Ok(Op::Remove { index, model: model.to_owned(), revision: revision.to_owned() }),
            _ => Err(REMOVE_FAILED.into()),
        },
        "cm_test" => match (asked["index"].as_u64(), asked["model"].as_str(), asked["revision"].as_str()) {
            (Some(index), Some(model), Some(revision)) => Ok(Op::Test { index, model: model.to_owned(), revision: revision.to_owned() }),
            _ => Err(TEST_FAILED.into()),
        },
        "cm_open" => Ok(Op::Open { index: asked["index"].as_u64() }),
        "cm_edit" => Ok(Op::Edit { change: asked["change"].clone() }),
        "cm_save" => Ok(Op::Save),
        "cm_close" => Ok(Op::Close),
        "cm_claude_connect" => Ok(Op::ClaudePlan(true)),
        "cm_claude_disconnect" => Ok(Op::ClaudePlan(false)),
        _ => return None,
    })
}

/// What Remove sends (`ZFo`'s `w`).
pub fn delete_params(index: u64, model: &str, revision: &str) -> Json {
    json!({ "rawIndex": index, "expectedModel": model, "expectedRevision": revision })
}

/// What Test sends (`DaemonTestCustomModelRequestParamsSchema`), bounded below
/// the 30 s engine RPC budget.
pub fn test_params(index: u64, model: &str, revision: &str) -> Json {
    json!({ "rawIndex": index, "expectedModel": model, "expectedRevision": revision, "timeoutMs": 25_000 })
}

/// Droid's words for a failure, else Factory's (`Nxt`).
pub fn words(error: &str, fallback: &str) -> String {
    if error.trim().is_empty() { fallback.to_owned() } else { error.to_owned() }
}

/// The page from Droid's list: each row (`Fyu`) its name (`displayName ??
/// model`), its provider, "Invalid" when Droid says so, and its second line
/// `model · baseUrl · apiKeyMask`; the revision a removal or an edit must
/// name. Without one, Droid is too old to edit (`updateAndRestartDroidToEdit`).
/// The Claude plan's rows are its account's, not the list's, as Factory's
/// connected providers' never join the custom models (claude_plan.rs).
pub fn page(listing: &Json) -> Json {
    let rows: Vec<Json> = listing["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Summary::from_value)
        .filter(|row| !claude_plan::is_plan_row(row))
        .map(|row| {
            let mut meta = vec![row.model.clone()];
            meta.extend(row.base_url.clone());
            meta.extend(row.api_key_mask.clone());
            json!({
                "index": row.raw_index,
                "model": row.model,
                "name": row.name(),
                "provider": provider_label(&row.provider, row.bedrock),
                "meta": meta.join(" · "),
                "invalid": !row.valid,
                "editable": row.editable.is_some(),
            })
        })
        .collect();
    json!({ "total": rows.len(), "models": rows, "revision": listing["revision"] })
}
