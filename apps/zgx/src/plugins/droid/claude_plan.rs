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
//! (`daemon.upsert_custom_model`), one per model the signed-in `claude`
//! takes ([`models`]: Zeron's Claude Code catalog on Droid's registry), and
//! keeps them equal to those while connected, as Factory's follow the
//! registry.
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
/// Droid's registry. Which of them the plan offers is [`models`]' call.
pub const REGISTRY: [(&str, &str, u64); 14] = [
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

/// Zeron's model catalog (`ListModels`), asked for Claude Code's.
pub const LIST_MODELS: &str = "ListModels";

/// One model the plan offers: what Droid asks Anthropic for (`model`), and
/// the registry model whose prompt additions, tools, thinking, efforts and
/// limits Droid gives it (`base`, the row's `baseModelId`: Droid resolves a
/// custom model's registry config from it, `resolveCustomModelCapabilityId`).
#[derive(Debug, Clone, PartialEq)]
pub struct PlanModel {
    pub model: String,
    pub base: &'static str,
    pub name: String,
    pub context: u64,
}

/// A Claude model id's family and version: `claude-fable-5-2[1m]` is
/// ("fable", [5, 2]), `claude-haiku-4-5-20251001` ("haiku", [4, 5]),
/// `claude-fable-5.1` ("fable", [5, 1]). None for an alias or anything else.
fn family_version(id: &str) -> Option<(&str, Vec<u32>)> {
    let rest = id.strip_prefix("claude-")?;
    let rest = rest.strip_suffix("[1m]").unwrap_or(rest);
    let (family, version) = rest.split_once('-')?;
    let version: Vec<u32> = version
        .split(['-', '.'])
        .take_while(|part| part.len() < 8)
        .map(str::parse)
        .collect::<Result<_, _>>()
        .ok()?;
    (!family.is_empty() && !version.is_empty()).then_some((family, version))
}

/// The plan's models: the ones Zeron's Claude Code catalog lists
/// (`ListModels` for `claude-code`: the models this `claude` takes, as
/// Zeron's adapter curates them and drops what the CLI is too old for,
/// crates/harness/src/claude/catalog.rs), in its order. Each runs on Droid's
/// registry model of the same family and version (a dated snapshot, or
/// `5.1` for `5-1`, is the same); a model the registry doesn't have yet
/// (Fable 5.2) runs on the registry's newest of its family at or below its
/// version (Fable 5.1), under its own id and name. A model with no such
/// registry model is left out. (The user, 2026-11-22: Zeron's adapter
/// "shows older models too thats perfect but doesnt show anything that wont
/// work with claude cli".)
pub fn models(claude_code: &[Json]) -> Vec<PlanModel> {
    let mut out: Vec<PlanModel> = Vec::new();
    for entry in claude_code {
        let Some(id) = entry["id"].as_str() else { continue };
        let Some((family, version)) = family_version(id) else { continue };
        let same = REGISTRY.iter().find(|(m, _, _)| family_version(m).as_ref() == Some(&(family, version.clone())));
        let model = match same {
            Some((m, name, context)) => PlanModel { model: (*m).into(), base: m, name: (*name).into(), context: *context },
            None => {
                let below = REGISTRY
                    .iter()
                    .filter_map(|r| family_version(r.0).filter(|(f, v)| *f == family && *v <= version).map(|(_, v)| (v, r)))
                    .max_by(|a, b| a.0.cmp(&b.0));
                let Some((_, (base, _, context))) = below else { continue };
                let id = id.strip_suffix("[1m]").unwrap_or(id);
                let label = entry["label"].as_str().map(str::trim).filter(|l| !l.is_empty() && *l != id);
                PlanModel { model: id.into(), base, name: label.unwrap_or(id).into(), context: *context }
            }
        };
        if !out.iter().any(|o| o.model == model.model) {
            out.push(model);
        }
    }
    out
}

/// The picker id of a plan model: `custom:claude-plan-opus-5-5`.
pub fn row_id(model: &str) -> String {
    format!("custom:{SOURCE}-{}", model.strip_prefix("claude-").unwrap_or(model))
}

/// The row Droid keeps for a plan model, the fields Factory derives for a
/// connected provider's (`deriveProviderConfigurations`) with the plan's
/// credential in place of a key.
pub fn configuration(m: &PlanModel) -> Json {
    json!({
        "id": row_id(&m.model),
        "model": m.model,
        "displayName": format!("{} · {LABEL}", m.name),
        "provider": "anthropic",
        "baseUrl": BASE_URL,
        "credentialSource": SOURCE,
        "baseModelId": m.base,
        "noImageSupport": false,
        "maxContextLimit": m.context,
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

/// One change that brings Droid's plan rows to the plan's models.
#[derive(Debug, PartialEq)]
pub enum Change {
    Add(Json),
    Remove { index: u64, model: String },
}

/// How far a sync goes. `Prune` (Connect): the rows become exactly the
/// plan's models. `Keep` (the background sync): a row whose model the
/// catalog doesn't list now is left, because the engine answers with
/// Claude Code's built-in fallback list while its live one can't be read
/// (model_catalogs.rs, a login that just changed), and that list lacks
/// models `claude` takes.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Sync {
    Prune,
    Keep,
}

/// The next change toward `want` plan rows (all of `models` connected,
/// none disconnected): a stray, stale or repeated plan row removed first,
/// then a missing model added. None once Droid's rows are as wanted. Each
/// change is sent against the listing Droid answered the last one with.
pub fn next_change(listing: &Json, want: bool, models: &[PlanModel], sync: Sync) -> Option<Change> {
    let rows = rows(listing);
    let mut seen: Vec<&str> = Vec::new();
    for row in rows.iter().filter(|r| is_plan_row(r)) {
        let offered = models.iter().find(|m| row.model == m.model);
        let unlisted_kept = want && sync == Sync::Keep && offered.is_none();
        let wanted = want
            && (unlisted_kept || offered.is_some_and(|m| row.editable.as_ref().is_some_and(|c| holds(c, &configuration(m)))))
            && !seen.contains(&row.model.as_str());
        if !wanted {
            return Some(Change::Remove { index: row.raw_index, model: row.model.clone() });
        }
        seen.push(&row.model);
    }
    if !want {
        return None;
    }
    models.iter().find(|m| !seen.contains(&m.model.as_str())).map(|m| Change::Add(configuration(m)))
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
    Plan { plan: String },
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
        Some(a) => Login::Plan { plan: a["planLabel"].as_str().unwrap_or_default().to_owned() },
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

/// `chat.model_accounts` for the plan models: Claude Code's accounts
/// (`of`, Daemon's hook A2 in screens/chat/shared.luau), so a plan model's
/// Account row lists every saved Claude login with its usage, the chip's
/// ring shows the live one's, and picking another switches Claude Code's
/// live login, which the relay's `claude` runs on (deviation 225; Zeron's
/// own switch, `agent_accounts.rs` `activate`).
pub fn accounts(listing: &Json, login: &Login) -> Json {
    if !matches!(login, Login::Plan { .. }) {
        return json!({});
    }
    let rows = rows(listing);
    let ids = picker_ids(&rows);
    let models: serde_json::Map<String, Json> = rows
        .iter()
        .zip(ids)
        .filter(|(row, _)| is_plan_row(row))
        .map(|(_, id)| (format!("{DROID_SLUG}/{id}"), json!([{ "of": CLAUDE_CODE }])))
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
        let model = (0..plan().len()).prop_map(|i| plan()[i].clone());
        prop_oneof![
            model.clone().prop_map(|m| configuration(&m)),
            model.prop_map(|m| configuration(&PlanModel { context: 200_000, ..m })),
            Just(configuration(&PlanModel { model: "claude-opus-3".into(), base: "claude-opus-3", name: "Opus 3".into(), context: 200_000 })),
            "[a-z]{1,6}".prop_map(|m| json!({ "model": m, "provider": "openai", "baseUrl": "https://api.example.com/v1" })),
        ]
    }

    /// The plan's models from a catalog as Zeron's adapter lists Claude Code's.
    fn plan() -> Vec<PlanModel> {
        let ids = ["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-4-6", "claude-haiku-4-5"];
        models(&ids.map(|id| json!({ "id": id, "label": id })))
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

    /// Any id Claude Code's catalog could list: a registry model as Zeron
    /// writes it (undated, `5-1` for `5.1`) or dated, a version the registry
    /// doesn't have, an alias, or something else.
    fn any_catalog_id() -> impl Strategy<Value = String> {
        let registry = (0..REGISTRY.len()).prop_map(|i| REGISTRY[i].0.to_owned());
        prop_oneof![
            registry.clone(),
            registry.prop_map(|m| {
                let (family, version) = family_version(&m).unwrap();
                format!("claude-{family}-{}", version.iter().map(u32::to_string).collect::<Vec<_>>().join("-"))
            }),
            (prop::sample::select(vec!["fable", "opus", "sonnet", "haiku", "mythos"]), 3u32..7, 0u32..9, any::<bool>())
                .prop_map(|(f, major, minor, wide)| format!("claude-{f}-{major}-{minor}{}", if wide { "[1m]" } else { "" })),
            prop::sample::select(vec!["opus", "default", "sonnet[1m]", "gpt-6"]).prop_map(str::to_owned),
        ]
    }

    proptest! {
        /// Every model the plan offers is one the catalog listed, once,
        /// running on a registry model of its own family at or below its
        /// version, and a registry model the catalog lists runs on itself.
        #[test]
        fn plan_models_are_the_catalogs_on_the_registry(ids in proptest::collection::vec(any_catalog_id(), 0..12)) {
            let catalog: Vec<Json> = ids.iter().map(|id| json!({ "id": id, "label": id })).collect();
            let plan = models(&catalog);
            let listed: Vec<_> = ids.iter().filter_map(|id| family_version(id)).collect();
            for (i, m) in plan.iter().enumerate() {
                prop_assert!(!plan[..i].iter().any(|o| o.model == m.model), "{} twice", m.model);
                let mine = family_version(&m.model).unwrap();
                prop_assert!(listed.contains(&mine), "{} not listed", m.model);
                let base = family_version(m.base).unwrap();
                prop_assert!(REGISTRY.iter().any(|r| r.0 == m.base));
                prop_assert!(base.0 == mine.0 && base.1 <= mine.1, "{} on {}", m.model, m.base);
                if REGISTRY.iter().any(|r| family_version(r.0) == Some(mine.clone())) {
                    prop_assert_eq!(m.model.as_str(), m.base);
                }
            }
            for (f, v) in &listed {
                let below = REGISTRY.iter().any(|r| family_version(r.0).is_some_and(|(rf, rv)| rf == *f && rv <= *v));
                prop_assert_eq!(below, plan.iter().any(|m| family_version(&m.model).as_ref() == Some(&(*f, v.clone()))));
            }
        }

        /// The background sync from any list ends with every plan model's
        /// current row once, never takes out a plan row for a model the
        /// catalog doesn't list, and leaves the user's own models alone.
        #[test]
        fn the_background_sync_adds_and_keeps(start in proptest::collection::vec(any_row(), 0..8)) {
            let mut configs = start.clone();
            let mut steps = 0;
            while let Some(change) = next_change(&listing(&configs), true, &plan(), Sync::Keep) {
                apply(&mut configs, change);
                steps += 1;
                prop_assert!(steps <= start.len() + plan().len(), "no end");
            }
            for m in plan() {
                prop_assert_eq!(configs.iter().filter(|c| **c == configuration(&m)).count(), 1, "{}", m.model);
            }
            for c in &start {
                let unlisted = c["credentialSource"] == json!(SOURCE) && !plan().iter().any(|m| c["model"] == json!(m.model));
                if c["credentialSource"] != json!(SOURCE) || unlisted {
                    prop_assert!(configs.iter().any(|k| k["model"] == c["model"]), "{} taken out", c["model"]);
                }
            }
        }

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
                while let Some(change) = next_change(&listing(&configs), want, &plan(), Sync::Prune) {
                    apply(&mut configs, change);
                    steps += 1;
                    prop_assert!(steps <= start.len() + plan().len(), "no end");
                }
                let kept: Vec<Json> = configs.iter().filter(|c| c["credentialSource"] != json!(SOURCE)).cloned().collect();
                prop_assert_eq!(&kept, &own);
                let plan: Vec<&Json> = configs.iter().filter(|c| c["credentialSource"] == json!(SOURCE)).collect();
                if want {
                    prop_assert_eq!(plan.len(), self::plan().len());
                    for m in self::plan() {
                        prop_assert!(plan.contains(&&configuration(&m)), "{} missing", m.model);
                    }
                } else {
                    prop_assert!(plan.is_empty());
                }
                prop_assert_eq!(connected(&listing(&configs)), want);
            }
        }
    }
}
