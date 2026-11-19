//! Daemon: the OpenCode Go allowance behind Droid's OpenCode Go models
//! (deviation 109, findings 5.29 Q8). Factory has none: Droid keeps no
//! usage for a custom model. The engine reads it (`OpenCodeGoUsage`,
//! crates/engine/src/opencode_go.rs) with the key Daemon kept when the
//! editor saved a Go model.
//!
//! Shown twice, as GPUI's harness mode showed it (go_usage_ring.rs,
//! custom_models_page.rs `render_go_usage`):
//! - as the Droid agent's account for a model on OpenCode Go, so Zeron's own
//!   account ring on the model chip and the picker's account row draw it
//!   (`chat.model_accounts`, read by hook A1 in ui/screens/chat/shared.luau);
//! - as meters under the Custom Models list (`go` in its page).
//!
//! Read every `POLL` (GPUI's five minutes), and again whenever the custom
//! models are listed, saved or removed.

use std::time::Duration;

use serde_json::{Map, Value as Json, json};
use zeron_proto::DROID_SLUG;

use super::custom_model_editor::is_go_base_url;
use super::custom_model_form::{Summary, picker_ids};

pub const USAGE: &str = "OpenCodeGoUsage";
/// The window's accounts that agents don't report themselves (hook A1).
pub const ACCOUNTS: &str = "chat.model_accounts";
pub const POLL: Duration = Duration::from_secs(5 * 60);

/// The picker's values (`{harness}/{id}`, src/chat.rs) of Droid's custom
/// models on OpenCode Go, by Droid's own ids for them (`picker_ids`).
pub fn go_models(listing: &Json) -> Vec<String> {
    let rows: Vec<Summary> = listing["models"].as_array().into_iter().flatten().filter_map(Summary::from_value).collect();
    let ids = picker_ids(&rows);
    rows.iter()
        .zip(ids)
        .filter(|(row, _)| row.base_url.as_deref().is_some_and(is_go_base_url))
        .map(|(_, id)| format!("{DROID_SLUG}/{id}"))
        .collect()
}

/// The allowance's windows (5 hours, Weekly, Monthly) as Zeron's accounts
/// carry them: `{label, used}` with `used` a fraction, and `resets` in
/// seconds since the epoch when Go says.
fn windows(usage: &Json) -> Vec<Json> {
    usage["usage"]["meters"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let mut w = json!({
                "label": m["label"].as_str()?,
                "used": m["percent"].as_f64()?.clamp(0.0, 100.0) / 100.0,
            });
            if let Some(at) = m["resetsAt"].as_str().and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok()) {
                w["resets"] = json!(at.timestamp());
            }
            Some(w)
        })
        .collect()
}

/// `chat.model_accounts`: each Go model's one account, the allowance, while
/// Go reports its windows (GPUI's ring showed only then).
pub fn accounts(listing: &Json, usage: &Json) -> Json {
    let windows = windows(usage);
    let mut models = Map::new();
    if !windows.is_empty() {
        let account = json!({
            "id": "opencode-go",
            "email": "OpenCode Go",
            "plan": "Go",
            "active": true,
            "can_switch": false,
            "windows": windows,
        });
        for model in go_models(listing) {
            models.insert(model, json!([account.clone()]));
        }
    }
    if models.is_empty() { json!({}) } else { json!({ DROID_SLUG: models }) }
}

/// The Custom Models page's section, shown while a Go model is listed or a
/// Go key is kept (`render_go_usage`): `state` "unconfigured", "error"
/// (with `error`), "none" (the key's workspace has no Go) or "ok" (with
/// `meters`).
pub fn section(listing: &Json, usage: &Result<Json, String>) -> Json {
    let has_go = !go_models(listing).is_empty();
    match usage {
        Err(error) if has_go => json!({ "state": "error", "error": error }),
        Err(_) => Json::Null,
        Ok(usage) => {
            let configured = usage["configured"].as_bool().unwrap_or(false);
            if !has_go && !configured {
                Json::Null
            } else if !configured {
                json!({ "state": "unconfigured" })
            } else if let Some(error) = usage["error"].as_str() {
                json!({ "state": "error", "error": error })
            } else if usage["usage"].is_null() {
                json!({ "state": "none" })
            } else {
                json!({ "state": "ok", "meters": windows(usage) })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    /// A custom model on one of these endpoints, named or not.
    fn row() -> impl Strategy<Value = (Option<String>, String, String)> {
        let url = prop_oneof![
            Just("https://opencode.ai/inference/go/openai/v1".to_owned()),
            Just("https://opencode.ai/inference/go/".to_owned()),
            Just("https://opencode.ai/zen/v1".to_owned()),
            Just("https://opencode.ai/inference/gopher".to_owned()),
            Just("https://api.example.com/v1".to_owned()),
        ];
        (proptest::option::of("[A-Z][a-z]{0,3}( [0-9])?"), "[a-z]{1,4}", url)
    }

    proptest! {
        /// The allowance is the account of exactly the models on Go's
        /// endpoint, under the values the picker gives them, and the chip's
        /// ring reads its fullest window.
        #[test]
        fn the_go_allowance_is_the_account_of_the_go_models_alone(rows in proptest::collection::vec(row(), 0..6), weekly in 0.0f64..=100.0) {
            let models: Vec<Json> = rows.iter().enumerate().map(|(index, (name, model, url))| {
                let mut m = json!({ "rawIndex": index, "model": model, "provider": "generic-chat-completion-api", "baseUrl": url });
                if let Some(name) = name {
                    m["displayName"] = json!(name);
                }
                m
            }).collect();
            let listing = json!({ "models": models, "revision": "r1" });
            let usage = json!({ "configured": true, "usage": { "meters": [
                { "label": "5 hours", "percent": 10.0, "limited": false },
                { "label": "Weekly", "percent": weekly, "limited": false, "resetsAt": "2026-11-20T00:00:00Z" },
                { "label": "Monthly", "percent": 5.0, "limited": false },
            ] } });
            let summaries: Vec<Summary> = listing["models"].as_array().unwrap().iter().filter_map(Summary::from_value).collect();
            let values: Vec<String> = picker_ids(&summaries).into_iter().map(|id| format!("{DROID_SLUG}/{id}")).collect();
            let published = accounts(&listing, &usage);
            for ((_, _, url), value) in rows.iter().zip(&values) {
                let on_go = url.starts_with("https://opencode.ai/inference/go/");
                let account = &published[DROID_SLUG][value];
                prop_assert_eq!(account.is_array(), on_go, "{} on {}: {}", value, url, published);
                if on_go {
                    let a = &account[0];
                    prop_assert_eq!((&a["email"], &a["plan"]), (&json!("OpenCode Go"), &json!("Go")));
                    let most = a["windows"].as_array().unwrap().iter().filter_map(|w| w["used"].as_f64()).fold(0.0, f64::max);
                    prop_assert!((most - weekly.max(10.0) / 100.0).abs() < 1e-9, "{}", a);
                }
            }
        }
    }
}
