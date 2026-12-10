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
/// Shown when a connection test targets a revision Droid has moved past.
pub const TEST_STALE: &str = "Reload custom models and try again.";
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

/// What Test sends (`DaemonTestCustomModelRequestParamsSchema`).
pub fn test_params(index: u64, model: &str, revision: &str) -> Json {
    json!({ "rawIndex": index, "expectedModel": model, "expectedRevision": revision })
}

/// Normalizes a `CustomModelTestFailureReason` value and returns `(reason, label)`.
fn failure_reason(raw: Option<&str>) -> (&'static str, &'static str) {
    match raw {
        Some("invalid_key") => ("invalid_key", "Invalid API key"),
        Some("model_not_found") => ("model_not_found", "Model not found"),
        Some("base_url") => ("base_url", "Invalid endpoint"),
        Some("rate_limited") => ("rate_limited", "Rate limited"),
        Some("network") => ("network", "Network error"),
        _ => ("unknown", "Connection failed"),
    }
}

/// Collapses whitespace/control characters and bounds provider diagnostic detail.
fn sanitize_detail(raw: Option<&str>, status: Option<u64>) -> Option<String> {
    const MAX_LEN: usize = 240;
    let cleaned = raw
        .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|s| !s.is_empty());
    let detail = match cleaned {
        Some(text) if text.chars().count() > MAX_LEN => {
            let truncated: String = text.chars().take(MAX_LEN - 1).collect();
            Some(format!("{truncated}…"))
        }
        Some(text) => Some(text),
        None => status.map(|code| format!("HTTP {code}")),
    };
    detail
}

/// Formats a `daemon.test_custom_model` result (`DaemonTestCustomModelResultSchema`)
/// into structured JSON for the Luau Settings UI.
pub fn test_result(answer: &Json) -> Json {
    if answer["ok"].as_bool() == Some(true) {
        let latency_ms = answer["latencyMs"]
            .as_f64()
            .filter(|v| v.is_finite())
            .map_or(0, |v| v.max(0.0).round() as u64);
        let mut out = json!({
            "ok": true,
            "latency_ms": latency_ms,
            "summary": format!("Connected · {latency_ms} ms"),
        });
        if let Some(model_id) = answer["modelId"].as_str().filter(|s| !s.is_empty()) {
            out["model_id"] = json!(model_id);
        }
        return out;
    }
    let (reason, label) = failure_reason(answer["reason"].as_str());
    let status = answer["status"].as_u64();
    let detail = sanitize_detail(answer["detail"].as_str(), status);
    let summary = match &detail {
        Some(d) => format!("{label} · {d}"),
        None => label.to_owned(),
    };
    json!({
        "ok": false,
        "reason": reason,
        "label": label,
        "detail": detail,
        "status": status,
        "summary": summary,
    })
}

/// Formats a JSON-RPC / daemon error from `daemon.test_custom_model` so the UI
/// can display stale-revision conflicts or transport failures inline.
pub fn test_error(error: &str) -> Json {
    if error.contains("changed on disk") {
        let label = "Configuration changed";
        return json!({
            "ok": false,
            "reason": "stale",
            "label": label,
            "detail": TEST_STALE,
            "status": Json::Null,
            "summary": format!("{label} · {TEST_STALE}"),
        });
    }
    let detail = sanitize_detail(Some(&words(error, TEST_FAILED)), None);
    let label = "Connection failed";
    let summary = match &detail {
        Some(d) => format!("{label} · {d}"),
        None => label.to_owned(),
    };
    json!({
        "ok": false,
        "reason": "unknown",
        "label": label,
        "detail": detail,
        "status": Json::Null,
        "summary": summary,
    })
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cm_test_parses_and_builds_daemon_params() {
        assert!(OPS.contains(&"cm_test"));
        assert_eq!(
            call("cm_test", &json!({ "index": 2, "model": "kimi-k3", "revision": "r7" })),
            Some(Ok(Op::Test { index: 2, model: "kimi-k3".into(), revision: "r7".into() })),
        );
        assert_eq!(call("cm_test", &json!({ "index": 2, "model": "kimi-k3" })), Some(Err(TEST_FAILED.into())));
        assert_eq!(
            test_params(2, "kimi-k3", "r7"),
            json!({ "rawIndex": 2, "expectedModel": "kimi-k3", "expectedRevision": "r7" }),
        );
    }

    #[test]
    fn test_result_formats_success_and_all_failure_reasons() {
        let ok = test_result(&json!({ "ok": true, "latencyMs": 412.4, "modelId": "custom:Kimi-0" }));
        assert_eq!(ok["ok"], true);
        assert_eq!(ok["latency_ms"], 412);
        assert_eq!(ok["model_id"], "custom:Kimi-0");
        assert_eq!(ok["summary"], "Connected · 412 ms");

        for (reason, label) in [
            ("invalid_key", "Invalid API key"),
            ("model_not_found", "Model not found"),
            ("base_url", "Invalid endpoint"),
            ("rate_limited", "Rate limited"),
            ("network", "Network error"),
            ("unknown", "Connection failed"),
        ] {
            let res = test_result(&json!({
                "ok": false,
                "reason": reason,
                "detail": "  Provider\nsaid  ${API_KEY}  ",
                "status": 401,
            }));
            assert_eq!(res["ok"], false);
            assert_eq!(res["reason"], reason);
            assert_eq!(res["label"], label);
            assert_eq!(res["detail"], "Provider said ${API_KEY}");
            assert_eq!(res["summary"], format!("{label} · Provider said ${{API_KEY}}"));
        }

        let fallback = test_result(&json!({ "ok": false, "reason": "future_reason", "status": 503 }));
        assert_eq!(fallback["reason"], "unknown");
        assert_eq!(fallback["label"], "Connection failed");
        assert_eq!(fallback["detail"], "HTTP 503");
        assert_eq!(fallback["summary"], "Connection failed · HTTP 503");
    }

    #[test]
    fn test_error_classifies_stale_revision_and_fallback() {
        let stale = test_error("Custom models changed on disk; reload and retry.");
        assert_eq!(stale["ok"], false);
        assert_eq!(stale["reason"], "stale");
        assert_eq!(stale["label"], "Configuration changed");
        assert_eq!(stale["detail"], TEST_STALE);

        let empty = test_error("   ");
        assert_eq!(empty["ok"], false);
        assert_eq!(empty["reason"], "unknown");
        assert_eq!(empty["detail"], TEST_FAILED);
    }
}
