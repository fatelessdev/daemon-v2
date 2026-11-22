//! Daemon: the Claude plan as a model provider account (deviations 220,
//! 223; docs/claude-plan-relay.md). Factory's Settings › General "Model
//! Provider Accounts" (`qIu` R:978596, row actions `VIu`: Connect, Manage,
//! None) offers a connected ChatGPT plan's models in Droid; Daemon offers the
//! Claude plan's the same way, and Droid runs them through its relay to the
//! signed-in `claude` (`credentialSource: "claude-plan"`).
//!
//! Factory derives a connected provider's rows from Droid's registry on
//! every read (`deriveProviderConfigurations`, runtime/settings
//! ModelProviders.ts), but only behind the `byok_providers` flag. Daemon
//! writes the same rows into the custom models instead
//! (`daemon.upsert_custom_model`), one per registry model Anthropic's API
//! serves, and keeps them equal to [`MODELS`] while connected, so they follow
//! Daemon's Droid as Factory's follow the registry.
//!
//! The account is Zeron's own Claude Code login (`ListAgentAccounts`): the
//! engine keeps `~/.claude`'s login, which the relay's `claude` runs on. Only
//! whether it is signed in, how, and the plan's name are read, never who.

use serde_json::{Value as Json, json};
use zeron_proto::DROID_SLUG;

use super::custom_model_form::{Summary, picker_ids};

pub const SOURCE: &str = "claude-plan";
/// `CREDENTIAL_SOURCE_BASE_URLS["claude-plan"]` (droid/packages/utils/src/llm).
pub const BASE_URL: &str = "https://api.anthropic.com";
/// The provider's label in a row's name (`getProviderModelIdentity`:
/// `<registry name> · <provider label>`).
pub const LABEL: &str = "Claude";
pub const HARNESSES: &str = "ListHarnesses";
pub const ACCOUNTS: &str = "ListAgentAccounts";
const CLAUDE_CODE: &str = "claude-code";

/// The registry models Anthropic's API serves, as Droid lists them
/// (`listProviderOfferableModels` with `ApiProvider.ANTHROPIC` routed):
/// id, name, and the context ceiling at the default effort
/// (`contextLimits(reasoningEffort.default).maxInputTokens`). None of them
/// refuses images. The `claude-plan` journey checks this list against
/// Droid's registry.
pub const MODELS: [(&str, &str, u64); 14] = [
    ("claude-fable-5.1", "Fable 5.1", 867_000),
    ("claude-fable-5", "Fable 5", 867_000),
    ("claude-opus-5-5", "Opus 5.5", 872_000),
    ("claude-opus-5", "Opus 5", 867_000),
    ("claude-opus-4-8", "Opus 4.8", 867_000),
    ("claude-opus-4-7", "Opus 4.7", 867_000),
    ("claude-opus-4-6", "Opus 4.6", 867_000),
    ("claude-opus-4-5-20251101", "Opus 4.5", 180_000),
    ("claude-sonnet-5-5", "Sonnet 5.5", 872_000),
    ("claude-sonnet-5", "Sonnet 5", 872_000),
    ("claude-sonnet-4-6", "Sonnet 4.6", 931_000),
    ("claude-sonnet-4-5-20250929", "Sonnet 4.5", 180_000),
    ("claude-haiku-5-5", "Haiku 5.5", 872_000),
    ("claude-haiku-4-5-20251001", "Haiku 4.5", 180_000),
];

/// The picker id of a plan model: `custom:claude-plan-opus-5-5`.
pub fn row_id(model: &str) -> String {
    format!("custom:{SOURCE}-{}", model.strip_prefix("claude-").unwrap_or(model))
}

/// The row Droid keeps for a plan model, the fields Factory derives for a
/// connected provider's (`deriveProviderConfigurations`) with the plan's
/// credential in place of a key.
pub fn configuration(model: &str, name: &str, context: u64) -> Json {
    json!({
        "id": row_id(model),
        "model": model,
        "displayName": format!("{name} · {LABEL}"),
        "provider": "anthropic",
        "baseUrl": BASE_URL,
        "credentialSource": SOURCE,
        "baseModelId": model,
        "noImageSupport": false,
        "maxContextLimit": context,
    })
}

/// What `daemon.upsert_custom_model` adds a plan model with.
pub fn upsert_params(config: &Json, revision: &str) -> Json {
    json!({
        "model": config["model"],
        "provider": config["provider"],
        "configuration": config,
        "expectedRevision": revision,
    })
}

pub fn is_plan_row(row: &Summary) -> bool {
    row.editable.as_ref().and_then(|c| c.get("credentialSource")).and_then(Json::as_str) == Some(SOURCE)
}

fn rows(listing: &Json) -> Vec<Summary> {
    listing["models"].as_array().into_iter().flatten().filter_map(Summary::from_value).collect()
}

/// Whether a stored row says what `config` says (Droid may add fields of
/// its own when it stores one).
fn holds(stored: &serde_json::Map<String, Json>, config: &Json) -> bool {
    config.as_object().is_some_and(|c| c.iter().all(|(k, v)| stored.get(k) == Some(v)))
}

/// One change that brings Droid's plan rows to [`MODELS`].
#[derive(Debug, PartialEq)]
pub enum Change {
    Add(Json),
    Remove { index: u64, model: String },
}

/// The next change toward `want` plan rows (all of [`MODELS`] connected,
/// none disconnected): a stray or repeated plan row removed first, then a
/// missing model added. None once Droid's rows are as wanted. Each change is
/// sent against the listing Droid answered the last one with.
pub fn next_change(listing: &Json, want: bool) -> Option<Change> {
    let rows = rows(listing);
    let mut seen: Vec<&str> = Vec::new();
    for row in rows.iter().filter(|r| is_plan_row(r)) {
        let wanted = want
            && MODELS.iter().any(|(m, name, context)| {
                row.model == *m && row.editable.as_ref().is_some_and(|c| holds(c, &configuration(m, name, *context)))
            })
            && !seen.contains(&row.model.as_str());
        if !wanted {
            return Some(Change::Remove { index: row.raw_index, model: row.model.clone() });
        }
        seen.push(&row.model);
    }
    if !want {
        return None;
    }
    MODELS
        .iter()
        .find(|(m, _, _)| !seen.contains(m))
        .map(|(m, name, context)| Change::Add(configuration(m, name, *context)))
}

pub fn connected(listing: &Json) -> bool {
    rows(listing).iter().any(is_plan_row)
}

/// Zeron's Claude Code login as the plan's account: whether `claude` is
/// here, and the active login's kind and plan. Never its name or email.
#[derive(Debug, Clone, PartialEq)]
pub enum Login {
    NotInstalled,
    SignedOut,
    ApiKey,
    Plan { plan: String, windows: Vec<Json> },
}

/// From `ListHarnesses` and `ListAgentAccounts`.
pub fn login(harnesses: &Json, accounts: &Json) -> Login {
    let installed = harnesses
        .as_array()
        .into_iter()
        .flatten()
        .any(|h| h["id"].as_str() == Some(CLAUDE_CODE) && h["installed"].as_bool().unwrap_or(false));
    if !installed {
        return Login::NotInstalled;
    }
    let active = accounts["accounts"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|a| a["harness"].as_str() == Some(CLAUDE_CODE) && a["active"].as_bool().unwrap_or(false));
    match active {
        None => Login::SignedOut,
        Some(a) if a["authKind"].as_str() == Some("api-key") => Login::ApiKey,
        Some(a) => Login::Plan {
            plan: a["planLabel"].as_str().unwrap_or_default().to_owned(),
            windows: a["usageWindows"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|w| {
                    let mut out = json!({
                        "label": w["label"].as_str()?,
                        "used": w["usedFraction"].as_f64()?.clamp(0.0, 1.0),
                    });
                    if let Some(at) = w["resetsAt"].as_str().and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok()) {
                        out["resets"] = json!(at.timestamp());
                    }
                    Some(out)
                })
                .collect(),
        },
    }
}

/// The page's Claude row (`qIu`'s row): `connected`, and `login`
/// "not_installed", "signed_out", "api_key" or "plan" (with `plan`).
pub fn section(listing: &Json, login: &Login) -> Json {
    let (state, plan) = match login {
        Login::NotInstalled => ("not_installed", None),
        Login::SignedOut => ("signed_out", None),
        Login::ApiKey => ("api_key", None),
        Login::Plan { plan, .. } => ("plan", Some(plan.as_str()).filter(|p| !p.is_empty())),
    };
    json!({ "connected": connected(listing), "login": state, "plan": plan })
}

/// `chat.model_accounts` for the plan models: the Claude plan, its windows
/// as Claude Code's account reports them, so the model chip's ring shows
/// what the plan has left. Switched from Claude Code's own picker, not here.
pub fn accounts(listing: &Json, login: &Login) -> Json {
    let Login::Plan { plan, windows } = login else { return json!({}) };
    if windows.is_empty() {
        return json!({});
    }
    let rows = rows(listing);
    let ids = picker_ids(&rows);
    let account = json!({
        "id": SOURCE,
        "email": LABEL,
        "plan": plan,
        "active": true,
        "can_switch": false,
        "windows": windows,
    });
    let models: serde_json::Map<String, Json> = rows
        .iter()
        .zip(ids)
        .filter(|(row, _)| is_plan_row(row))
        .map(|(_, id)| (format!("{DROID_SLUG}/{id}"), json!([account.clone()])))
        .collect();
    if models.is_empty() { json!({}) } else { json!({ DROID_SLUG: models }) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    /// A custom models listing as Droid answers it, from rows given as
    /// their editable configuration.
    fn listing(configs: &[Json]) -> Json {
        let models: Vec<Json> = configs
            .iter()
            .enumerate()
            .map(|(i, c)| json!({ "rawIndex": i, "model": c["model"], "provider": c["provider"], "baseUrl": c["baseUrl"], "editableConfig": c }))
            .collect();
        json!({ "models": models, "revision": format!("r{}", configs.len()) })
    }

    /// Any row Droid could hold: a plan row (current, stale or repeated),
    /// or someone's own model.
    fn any_row() -> impl Strategy<Value = Json> {
        let model = (0..MODELS.len()).prop_map(|i| MODELS[i]);
        prop_oneof![
            model.clone().prop_map(|(m, n, c)| configuration(m, n, c)),
            model.prop_map(|(m, n, _)| configuration(m, n, 200_000)),
            Just(configuration("claude-opus-3", "Opus 3", 200_000)),
            "[a-z]{1,6}".prop_map(|m| json!({ "model": m, "provider": "openai", "baseUrl": "https://api.example.com/v1" })),
        ]
    }

    /// Droid's answer to a change: the list as it now is.
    fn apply(configs: &mut Vec<Json>, change: Change) {
        match change {
            Change::Add(config) => configs.push(config),
            Change::Remove { index, model } => {
                assert_eq!(configs[index as usize]["model"], json!(model));
                configs.remove(index as usize);
            }
        }
    }

    proptest! {
        /// Connecting from any list ends with exactly one current row per
        /// plan model and the user's own models untouched, connecting
        /// again changes nothing, and disconnecting leaves only the user's
        /// own models.
        #[test]
        fn connect_and_disconnect_settle_on_the_plan_models(start in proptest::collection::vec(any_row(), 0..8)) {
            let own: Vec<Json> = start.iter().filter(|c| c["credentialSource"] != json!(SOURCE)).cloned().collect();
            for want in [true, false] {
                let mut configs = start.clone();
                let mut steps = 0;
                while let Some(change) = next_change(&listing(&configs), want) {
                    apply(&mut configs, change);
                    steps += 1;
                    prop_assert!(steps <= start.len() + MODELS.len(), "no end");
                }
                let kept: Vec<Json> = configs.iter().filter(|c| c["credentialSource"] != json!(SOURCE)).cloned().collect();
                prop_assert_eq!(&kept, &own);
                let plan: Vec<&Json> = configs.iter().filter(|c| c["credentialSource"] == json!(SOURCE)).collect();
                if want {
                    prop_assert_eq!(plan.len(), MODELS.len());
                    for (m, n, c) in MODELS {
                        prop_assert!(plan.contains(&&configuration(m, n, c)), "{} missing", m);
                    }
                } else {
                    prop_assert!(plan.is_empty());
                }
                prop_assert_eq!(connected(&listing(&configs)), want);
            }
        }
    }
}
