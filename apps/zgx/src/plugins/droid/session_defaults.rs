//! Daemon: Settings › Session Defaults (findings 5.29, B26b), as the Factory
//! desktop app's page decides it (`Fzu` R:1017949-1019097, data hook `jk`
//! R:738875, words `r7u` I:8305-8370): Droid's defaults for new sessions,
//! read with `DroidDefaults` (`daemon.get_default_settings`, no `cwd`: the
//! user's own defaults, 5.29 Q10) and each row saved as it is picked with
//! `UpdateDroidDefaults` (`daemon.update_session_defaults`). This file is
//! the rules: the rows Factory draws from Droid's answer, and the patch a
//! pick sends: General, Spec Mode, Compaction and Subagent Task Models,
//! and for the sibling pages (B26d) Mission Defaults (`zQo`) and Workstream
//! Defaults' budget (row 91), read from the same answer.
//!
//! Left out, as Daemon has no Factory account (deviation 196): preference
//! sync, the Droid Core model row, the legacy-model warning, hiding models
//! the organisation disabled, the gpt-5.5 fallback for an empty list
//! ("No models available" instead) and remote delegation.

use serde_json::{Map, Value as Json, json};

pub const OPS: &[&str] = &["sd_get", "sd_set", "sd_override"];
pub const GET: &str = "DroidDefaults";
pub const SET: &str = "UpdateDroidDefaults";
/// `failedToLoadOrSaveSession` (I:8318).
pub const FAILED: &str = "Failed to load or save session defaults.";

#[derive(Debug, PartialEq)]
pub enum Op {
    Get,
    /// A row picked: `key` is Droid's request field (dotted for a nested
    /// one), `value` as the row holds it ("" for a row's null choice).
    Set { key: String, value: Json },
    /// A model's compaction override set (`limit`, as typed) or removed
    /// (none): Factory's `Bzu` Add, `Tzu`'s select and Remove.
    Override { model: String, limit: Option<String> },
}

pub fn call(op: &str, asked: &Json) -> Option<Result<Op, String>> {
    Some(match op {
        "sd_get" => Ok(Op::Get),
        "sd_set" => match asked["key"].as_str().filter(|k| ROWS.contains(k) || tier_key(k).is_some()) {
            Some(key) => Ok(Op::Set { key: key.to_owned(), value: asked["value"].clone() }),
            None => Err(FAILED.into()),
        },
        "sd_override" => match asked["model"].as_str().filter(|m| !m.is_empty()) {
            Some(model) => Ok(Op::Override {
                model: model.to_owned(),
                limit: match &asked["limit"] {
                    Json::String(s) => Some(s.clone()),
                    Json::Number(n) => Some(n.to_string()),
                    _ => None,
                },
            }),
            None => Err(FAILED.into()),
        },
        _ => return None,
    })
}

/// The rows a pick may save, by Droid's request field.
const ROWS: &[&str] = &[
    "modelId",
    "reasoningEffort",
    "interactionMode",
    "autonomyLevel",
    "imageGenerationModel",
    "enableOneHourAnthropicCaching",
    "specModeModelId",
    "specModeReasoningEffort",
    "specSaveDir",
    "compactionTokenLimit",
    "compactionModel",
    "compactionThresholdCheckEnabled",
    "subagentAutonomyLevel",
    "missionOrchestratorModel",
    "missionOrchestratorReasoningEffort",
    "missionModelSettings.workerModel",
    "missionModelSettings.workerReasoningEffort",
    "missionModelSettings.validationWorkerModel",
    "missionModelSettings.validationWorkerReasoningEffort",
    "missionModelSettings.skipScrutiny",
    "missionModelSettings.skipUserTesting",
    "orchestratorCompactionTokenLimit",
];

/// The Task tool's tiers (`dfe`; GPUI's `subagent_defaults.rs` `Tier`), with
/// the reasoning shown while a tier inherits (`Inherit (Low)`, …).
const TIERS: [(&str, &str, &str); 3] = [("light", "Light task", "Low"), ("medium", "Medium task", "Medium"), ("heavy", "Heavy task", "High")];

/// A tier's row key, `subagentModel.<tier>` or `subagentReasoning.<tier>`:
/// (the tier, whether it is the model).
fn tier_key(key: &str) -> Option<(&str, bool)> {
    let (row, tier) = key.split_once('.')?;
    let model = match row {
        "subagentModel" => true,
        "subagentReasoning" => false,
        _ => return None,
    };
    TIERS.iter().any(|(t, _, _)| *t == tier).then_some((tier, model))
}

/// What saving row `key` sends (Factory's `Ae` calls in `Fzu`): the
/// compaction limit as a number; Inherit for the subagents' autonomy as
/// null; a tier's model as `subagentInheritTiers` for Inherit, else
/// `subagentModelSettings.<tier>Model`, its reasoning as
/// `<tier>ReasoningEffort`; any other row as [`patch_of`].
pub fn patch_for(key: &str, value: Json) -> Json {
    if let Some((tier, model)) = tier_key(key) {
        return match (model, value.as_str()) {
            (true, Some("") | None) => json!({ "subagentInheritTiers": [tier] }),
            (true, Some(id)) => json!({ "subagentModelSettings": { format!("{tier}Model"): id } }),
            (false, _) => json!({ "subagentModelSettings": { format!("{tier}ReasoningEffort"): value } }),
        };
    }
    match key {
        "compactionTokenLimit" | "orchestratorCompactionTokenLimit" => json!({ key: value.as_str().and_then(|v| v.parse::<u64>().ok()).map_or(value.clone(), Json::from) }),
        "subagentAutonomyLevel" if value.as_str() == Some("inherit") => json!({ key: Json::Null }),
        _ => patch_of(key, value),
    }
}

/// The per-model compaction limits with `model`'s set to `limit` (a whole
/// number above 0, as typed: Factory's `Number.isInteger(ki) && ki > 0`)
/// or removed (none), the others as they were.
pub fn with_override(current: &Json, model: &str, limit: Option<&str>) -> Result<Json, String> {
    let mut map = current.as_object().cloned().unwrap_or_default();
    match limit {
        None => {
            map.remove(model);
        }
        Some(limit) => match limit.trim().parse::<u64>() {
            Ok(n) if n > 0 => {
                map.insert(model.to_owned(), json!(n));
            }
            _ => return Err(OVERRIDE_INVALID.into()),
        },
    }
    Ok(Json::Object(map))
}

/// A limit that isn't a whole number above 0 (Factory leaves Add doing
/// nothing; Daemon's toast says why).
pub const OVERRIDE_INVALID: &str = "The token limit must be a whole number above 0.";

/// What saving `key` sends: a dotted key is a nested setting
/// (`missionModelSettings.workerModel`, R:798353), carried from the GPUI
/// page (crates/ui/src/harness/defaults_page.rs `patch_of`). A row's null
/// choice ("" in the row: "Same as main" `JV`, the image model's default
/// `aEt`, User home for the spec folder) saves null, as Factory's do.
pub fn patch_of(key: &str, value: Json) -> Json {
    let value = if value.as_str() == Some("") { Json::Null } else { value };
    match key.split_once('.') {
        Some((outer, inner)) => json!({ outer: { inner: value } }),
        None => json!({ key: value }),
    }
}

/// `patch` with `more` laid over it, nested settings kept together (the
/// GPUI page's `merge_patch`).
pub fn merge_patch(patch: &mut Json, more: Json) {
    match (patch, more) {
        (Json::Object(patch), Json::Object(more)) => {
            for (key, value) in more {
                merge_patch(patch.entry(key).or_insert(Json::Null), value);
            }
        }
        (patch, more) => *patch = more,
    }
}

/// Whether a save changes the model Droid starts sessions on, so Droid's
/// catalog (whose marked default it is, row 195) is read again.
pub fn changes_default_model(key: &str) -> bool {
    key == "modelId"
}

/// A reasoning effort as Factory names it (`sH` R:797446, I:6227-6236).
fn effort_label(effort: &str) -> String {
    match effort {
        "none" => "None".into(),
        "dynamic" => "Dynamic".into(),
        "off" => "Off".into(),
        "minimal" => "Minimal".into(),
        "low" => "Low".into(),
        "medium" => "Medium".into(),
        "high" => "High".into(),
        "xhigh" => "Extra High".into(),
        "max" => "Max".into(),
        other => other.into(),
    }
}

fn choice(value: &str, label: impl Into<String>) -> Json {
    json!({ "value": value, "label": label.into() })
}

/// Factory's `Sx`: the current value first when the list lacks it, by its
/// own name.
fn keep(mut choices: Vec<Json>, current: &str, label: impl Into<String>) -> Vec<Json> {
    if !current.is_empty() && !choices.iter().any(|c| c["value"] == current) {
        choices.insert(0, choice(current, label));
    }
    choices
}

fn text<'a>(defaults: &'a Json, key: &str) -> &'a str {
    defaults[key].as_str().unwrap_or("")
}

/// Why a row is locked (`jm` R:797457 with `O9o` R:833008's words,
/// I:3853-3857), or none.
fn locked(defaults: &Json, key: &str) -> Json {
    lock_words(&defaults["management"][key])
}

fn lock_words(lock: &Json) -> Json {
    if lock["disabled"] != true {
        return Json::Null;
    }
    json!(match lock["source"].as_str() {
        Some("org") => "Managed by organization settings",
        Some("project") => "Managed by project settings",
        Some("folder") => "Managed by folder settings",
        Some("user") => "Managed by user settings",
        _ => "Managed by settings",
    })
}

fn row(defaults: &Json, key: &str, value: &str, choices: Vec<Json>) -> Json {
    json!({ "value": value, "choices": choices, "locked": locked(defaults, key) })
}

/// The models a default may name (`rH` R:~797440 with `markDisabled`):
/// Droid's names, an unavailable one marked and not offered.
fn models(defaults: &Json) -> Vec<Json> {
    defaults["availableModels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let id = m["id"].as_str().filter(|id| !id.is_empty())?;
            let name = ["shortDisplayName", "displayName"].iter().find_map(|k| m[*k].as_str()).unwrap_or(id);
            Some(if m["disabled"] == true {
                json!({ "value": id, "label": format!("{name} (unavailable)"), "disabled": true })
            } else {
                choice(id, name)
            })
        })
        .collect()
}

/// A model's efforts (`k5`): its own, else Medium; the current kept.
fn efforts(defaults: &Json, model: &str, current: &str) -> Vec<Json> {
    let listed: Vec<Json> = defaults["availableModels"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|m| m["id"] == model)
        .and_then(|m| m["supportedReasoningEfforts"].as_array())
        .into_iter()
        .flatten()
        .filter_map(Json::as_str)
        .map(|e| choice(e, effort_label(e)))
        .collect();
    let listed = if listed.is_empty() { vec![choice("medium", "Medium")] } else { listed };
    keep(listed, current, effort_label(current))
}

/// Autonomy's levels (`khn` R:797500): Off..High as Droid allows them
/// (`availableAutonomyLevels`, else up to `maxAutonomyLevel`); the saved
/// level when offered, else the highest offered.
fn autonomy(defaults: &Json) -> (String, Vec<Json>) {
    const LEVELS: [(&str, &str); 4] = [("off", "Off"), ("low", "Low"), ("medium", "Medium"), ("high", "High")];
    let allowed: Vec<&str> = defaults["availableAutonomyLevels"].as_array().into_iter().flatten().filter_map(Json::as_str).collect();
    let max = LEVELS.iter().position(|(l, _)| Some(*l) == defaults["maxAutonomyLevel"].as_str()).unwrap_or(LEVELS.len() - 1);
    let offered: Vec<(&str, &str)> = LEVELS
        .iter()
        .enumerate()
        .filter(|(i, (l, _))| if allowed.is_empty() { *i <= max } else { allowed.contains(l) })
        .map(|(_, l)| *l)
        .collect();
    let saved = defaults["autonomyLevel"].as_str().unwrap_or("off");
    let value = if offered.iter().any(|(l, _)| *l == saved) { saved } else { offered.last().map_or("off", |(l, _)| *l) };
    (value.to_owned(), offered.iter().map(|(l, label)| choice(l, *label)).collect())
}

/// The image model's default (`_zu`): Factory's, the organisation's or a
/// managed one, by its source.
fn image_default(fallback: &Json) -> String {
    match (fallback["name"].as_str(), fallback.get("source")) {
        (None, _) => "Factory default".into(),
        (Some(name), Some(Json::Null) | None) => format!("Factory default ({name})"),
        (Some(name), Some(source)) if source == "org" => format!("Org default ({name})"),
        (Some(name), _) => format!("Managed default ({name})"),
    }
}

/// The spec folder's presets (`jzu` R:1017833): the user's and the
/// project's, named by the user's Factory folder (`Thn`, ".factory").
fn spec_dir(defaults: &Json) -> Json {
    let dir = defaults["specSavePresets"]["userFactoryDir"]
        .as_str()
        .and_then(|d| d.split(['/', '\\']).filter(|s| !s.is_empty()).last())
        .unwrap_or(".factory")
        .to_owned();
    let (project, user) = (format!("{dir}/docs"), format!("~/{dir}/docs"));
    let saved = text(defaults, "specSaveDir");
    let which = if saved == project {
        "project"
    } else if saved.is_empty() || saved == user {
        "user"
    } else {
        "custom"
    };
    json!({ "which": which, "path": saved, "project": project, "user": user, "dir": dir, "locked": locked(defaults, "specSaveDir") })
}

/// A token count as Factory shows it (`Out`): 250K, 1M.
fn tokens_label(n: u64) -> String {
    if n >= 1_000_000 {
        format!("{}M", n as f64 / 1e6)
    } else {
        format!("{}K", n as f64 / 1e3)
    }
}

/// The compaction limits Factory offers (`_Re` R:655235).
const LIMITS: [u64; 11] = [100_000, 200_000, 250_000, 300_000, 400_000, 500_000, 600_000, 700_000, 800_000, 900_000, 1_000_000];

fn limit_row(defaults: &Json, key: &str, limit: u64) -> Json {
    let value = limit.to_string();
    let choices = LIMITS.iter().map(|l| choice(&l.to_string(), tokens_label(*l))).collect();
    row(defaults, key, &value, keep(choices, &value, tokens_label(limit)))
}

/// Compaction (`Fzu`'s third section): the default limit (250K), each
/// model's override (`Tzu`) and what may still get one (`Bzu`: models with
/// none), the compaction model ("Current model" `lfe` and the models that
/// aren't routers, `Gzu`), the threshold switch (on unless saved off).
fn compaction(defaults: &Json, models: &[Json], rows: &mut Map<String, Json>) {
    rows.insert("compactionTokenLimit".into(), limit_row(defaults, "compactionTokenLimit", defaults["compactionTokenLimit"].as_u64().unwrap_or(250_000)));
    let per_model = defaults["compactionTokenLimitPerModel"].as_object().cloned().unwrap_or_default();
    let name = |id: &str| models.iter().find(|m| m["value"] == id).and_then(|m| m["label"].as_str()).unwrap_or(id).to_owned();
    let overrides: Vec<Json> = per_model
        .iter()
        .filter_map(|(id, limit)| {
            let mut r = limit_row(defaults, "compactionTokenLimitPerModel", limit.as_u64()?);
            r["model"] = json!(id);
            r["label"] = json!(name(id));
            Some(r)
        })
        .collect();
    let addable: Vec<Json> = models.iter().filter(|m| m["disabled"] != true && !per_model.contains_key(m["value"].as_str().unwrap_or(""))).cloned().collect();
    rows.insert(
        "compactionTokenLimitPerModel".into(),
        json!({ "overrides": overrides, "addable": addable, "locked": locked(defaults, "compactionTokenLimitPerModel") }),
    );
    let routers: Vec<&str> = defaults["availableModels"].as_array().into_iter().flatten().filter(|m| m["kind"] == "router").filter_map(|m| m["id"].as_str()).collect();
    let current = defaults["compactionModel"].as_str().unwrap_or("current-model");
    let mut choices = vec![choice("current-model", "Current model")];
    choices.extend(keep(models.iter().filter(|m| !routers.contains(&m["value"].as_str().unwrap_or(""))).cloned().collect(), current, current).into_iter().filter(|c| c["value"] != "current-model"));
    rows.insert("compactionModel".into(), row(defaults, "compactionModel", current, choices));
    rows.insert(
        "compactionThresholdCheckEnabled".into(),
        json!({ "on": defaults["compactionThresholdCheckEnabled"] != false, "locked": locked(defaults, "compactionThresholdCheckEnabled") }),
    );
}

/// Subagent Task Models (`Fzu`'s fourth section, GPUI's
/// `subagent_defaults.rs`): the subagents' autonomy (Inherit, then the
/// allowed levels, a saved one not offered last, `He` R:1018213), and per
/// tier its model ("Inherit (parent session)" first) and its reasoning,
/// which while the tier inherits is disabled and says "Inherit (Low)" and
/// so on; else the saved effort, the model's default, the session's, or
/// medium.
fn subagents(defaults: &Json, models: &[Json], rows: &mut Map<String, Json>) {
    let (_, levels) = autonomy(defaults);
    let saved = defaults["subagentAutonomyLevel"].as_str().unwrap_or("inherit");
    let mut choices = vec![choice("inherit", "Inherit (parent session)")];
    choices.extend(levels);
    if !saved.is_empty() && !choices.iter().any(|c| c["value"] == saved) {
        let label = saved[..1].to_uppercase() + &saved[1..];
        choices.push(choice(saved, label));
    }
    rows.insert("subagentAutonomyLevel".into(), row(defaults, "subagentAutonomyLevel", saved, choices));
    let settings = &defaults["subagentModelSettings"];
    for (tier, tab, inherited) in TIERS {
        let model = settings[format!("{tier}Model")].as_str().unwrap_or("");
        let mut choices = vec![choice("", "Inherit (parent session)")];
        choices.extend(keep(models.to_vec(), model, model));
        let mut model_row = row(defaults, "subagentModelSettings", model, choices);
        model_row["tab"] = json!(tab);
        rows.insert(format!("subagentModel.{tier}"), model_row);
        let reasoning = if model.is_empty() {
            json!({ "value": "", "choices": [choice("", format!("Inherit ({inherited})"))], "locked": Json::Null, "inherits": true })
        } else {
            let model_default = defaults["availableModels"].as_array().into_iter().flatten().find(|m| m["id"] == model).and_then(|m| m["defaultReasoningEffort"].as_str());
            let effort = settings[format!("{tier}ReasoningEffort")].as_str().or(model_default).or(defaults["reasoningEffort"].as_str()).unwrap_or("medium");
            row(defaults, "subagentModelSettings", effort, efforts(defaults, model, effort))
        };
        rows.insert(format!("subagentReasoning.{tier}"), reasoning);
    }
}

/// Mission Defaults (`zQo` R:1009447-1009920), keyed by the field each
/// saves: the orchestrator's model (saved ?? the session's) and reasoning
/// (?? High), the worker's (`missionSettings.workerModel` ?? the
/// session's), the validator's, and the two switches (off unless saved).
/// Locks come from `management.mission` (`Gz` R:1009364). The validator's
/// model nobody saved shows as the orchestrator's (5.29 Q4, row 199), not
/// Factory's `zTe` (GPT_6_1_SOL), which Droid's `resolveMissionModelSettings`
/// fills in and a BYOK Droid can't run.
fn missions(defaults: &Json, models: &[Json], session_model: &str, rows: &mut Map<String, Json>) {
    let lock = |key: &str| lock_words(&defaults["management"]["mission"][key]);
    let settings = &defaults["missionSettings"];
    let orchestrator = defaults["missionOrchestratorModel"].as_str().unwrap_or(session_model);
    let worker = settings["workerModel"].as_str().unwrap_or(session_model);
    let validator_saved = !defaults["management"]["mission"]["validationWorkerModel"]["source"].is_null();
    let validator = settings["validationWorkerModel"].as_str().filter(|_| validator_saved).unwrap_or(orchestrator);
    let pair = [
        ("missionOrchestratorModel", "orchestratorModel", orchestrator, "missionOrchestratorReasoningEffort", "orchestratorReasoningEffort", defaults["missionOrchestratorReasoningEffort"].as_str()),
        ("missionModelSettings.workerModel", "workerModel", worker, "missionModelSettings.workerReasoningEffort", "workerReasoningEffort", settings["workerReasoningEffort"].as_str()),
        (
            "missionModelSettings.validationWorkerModel",
            "validationWorkerModel",
            validator,
            "missionModelSettings.validationWorkerReasoningEffort",
            "validationWorkerReasoningEffort",
            settings["validationWorkerReasoningEffort"].as_str(),
        ),
    ];
    for (model_key, model_lock, model, effort_key, effort_lock, effort) in pair {
        let effort = effort.unwrap_or("high");
        rows.insert(model_key.into(), json!({ "value": model, "choices": keep(models.to_vec(), model, model), "locked": lock(model_lock) }));
        rows.insert(effort_key.into(), json!({ "value": effort, "choices": efforts(defaults, model, effort), "locked": lock(effort_lock) }));
    }
    for key in ["skipScrutiny", "skipUserTesting"] {
        rows.insert(format!("missionModelSettings.{key}"), json!({ "on": settings[key] == true, "locked": lock(key) }));
    }
}

/// Workstream Defaults' one row (row 91): the orchestrator compaction
/// budget (`missionDefaultsV2Section` R:1031635), 500K unless saved
/// (`LPl` R:502224), with Factory's limits and a saved one off the list
/// kept by `Out`'s name.
fn budget(defaults: &Json, rows: &mut Map<String, Json>) {
    let saved = defaults["orchestratorCompactionTokenLimit"].as_u64().unwrap_or(500_000);
    rows.insert("orchestratorCompactionTokenLimit".into(), limit_row(defaults, "orchestratorCompactionTokenLimit", saved));
}

/// The page's rows from Droid's answer, keyed by the request field each
/// saves. A model the list lacks is kept, by its id (`Sx`).
pub fn page(defaults: &Json) -> Json {
    let models = models(defaults);
    let model = match text(defaults, "modelId") {
        "" => models.first().and_then(|m| m["value"].as_str()).unwrap_or("").to_owned(),
        id => id.to_owned(),
    };
    let effort = defaults["reasoningEffort"].as_str().unwrap_or("medium");
    let mode = defaults["interactionMode"].as_str().unwrap_or("auto");
    let (level, levels) = autonomy(defaults);
    let spec_model = text(defaults, "specModeModelId");
    let spec_effort = defaults["specModeReasoningEffort"].as_str().unwrap_or(effort);
    let spec_effort_model = if spec_model.is_empty() { &model } else { spec_model };
    let mut rows = Map::new();
    rows.insert("modelId".into(), row(defaults, "modelId", &model, keep(models.clone(), &model, &model)));
    rows.insert("reasoningEffort".into(), row(defaults, "reasoningEffort", effort, efforts(defaults, &model, effort)));
    rows.insert("interactionMode".into(), row(defaults, "interactionMode", mode, keep(vec![choice("auto", "Auto"), choice("spec", "Spec")], mode, mode)));
    rows.insert("autonomyLevel".into(), row(defaults, "autonomyLevel", &level, levels));
    let images = defaults["availableImageGenerationModels"].as_array().filter(|l| !l.is_empty());
    if let Some(images) = images {
        let mut choices = vec![choice("", image_default(&defaults["imageGenerationModelFallback"]))];
        choices.extend(images.iter().filter_map(|m| Some(choice(m["id"].as_str()?, m["name"].as_str().unwrap_or_default()))));
        // The user's own pick only; anyone else's shows as the default.
        let mine = defaults["management"]["imageGenerationModel"]["source"] == "user";
        let value = if mine { text(defaults, "imageGenerationModel") } else { "" };
        rows.insert("imageGenerationModel".into(), row(defaults, "imageGenerationModel", value, keep(choices, value, value)));
    }
    rows.insert(
        "enableOneHourAnthropicCaching".into(),
        json!({ "on": defaults["enableOneHourAnthropicCaching"] == true, "locked": locked(defaults, "enableOneHourAnthropicCaching") }),
    );
    let mut spec_models = vec![choice("", "Same as main")];
    spec_models.extend(keep(models.clone(), spec_model, spec_model));
    rows.insert("specModeModelId".into(), row(defaults, "specModeModelId", spec_model, spec_models));
    rows.insert(
        "specModeReasoningEffort".into(),
        row(defaults, "specModeReasoningEffort", spec_effort, efforts(defaults, spec_effort_model, spec_effort)),
    );
    rows.insert("specSaveDir".into(), spec_dir(defaults));
    compaction(defaults, &models, &mut rows);
    subagents(defaults, &models, &mut rows);
    missions(defaults, &models, &model, &mut rows);
    budget(defaults, &mut rows);
    json!({ "rows": rows, "empty": defaults["availableModels"].as_array().is_none_or(|l| l.is_empty()) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn read<'a>(object: &'a Json, key: &str) -> &'a Json {
        key.split('.').fold(object, |at, part| &at[part])
    }

    fn json_leaf() -> impl Strategy<Value = Json> {
        prop_oneof![
            Just(Json::Null),
            any::<bool>().prop_map(Json::from),
            any::<i64>().prop_map(Json::from),
            "[a-z]{0,3}".prop_map(Json::from),
        ]
    }

    proptest! {
        /// Mission Defaults' models, for any defaults: the validator's
        /// model nobody saved shows as the orchestrator's (5.29 Q4), a saved
        /// one as saved; the orchestrator's falls back to the session's
        /// model and the worker's to the session's as Factory's (`zQo`);
        /// every row's value is one of its choices (`Sx`).
        #[test]
        fn the_mission_rows_show_what_droid_runs(
            session in prop::option::of("[a-c]"),
            orchestrator in prop::option::of("[a-d]"),
            worker in prop::option::of("[a-d]"),
            validator in "[a-e]",
            validator_source in prop::option::of(prop_oneof![Just("user"), Just("project")]),
            listed in prop::collection::btree_set("[a-e]", 0..4),
        ) {
            let defaults = json!({
                "modelId": session,
                "availableModels": listed.iter().map(|id| json!({ "id": id })).collect::<Vec<_>>(),
                "missionOrchestratorModel": orchestrator,
                "missionSettings": { "workerModel": worker, "validationWorkerModel": validator },
                "management": { "mission": { "validationWorkerModel": { "disabled": false, "source": validator_source } } },
            });
            let page = page(&defaults);
            let rows = &page["rows"];
            let session_model = session.clone().or_else(|| listed.iter().next().cloned()).unwrap_or_default();
            let orchestrator_shown = orchestrator.clone().unwrap_or(session_model.clone());
            prop_assert_eq!(&rows["missionOrchestratorModel"]["value"], &json!(orchestrator_shown));
            prop_assert_eq!(&rows["missionModelSettings.workerModel"]["value"], &json!(worker.clone().unwrap_or(session_model)));
            let validator_shown = if validator_source.is_some() { validator.clone() } else { orchestrator_shown };
            prop_assert_eq!(&rows["missionModelSettings.validationWorkerModel"]["value"], &json!(validator_shown));
            for key in ["missionOrchestratorModel", "missionModelSettings.workerModel", "missionModelSettings.validationWorkerModel", "orchestratorCompactionTokenLimit"] {
                let row = &rows[key];
                prop_assert!(row["value"] == "" || row["choices"].as_array().unwrap().iter().any(|c| c["value"] == row["value"]), "{} not offered", key);
            }
        }

        /// A model's compaction override, added or removed: an added one is
        /// saved only as a whole number above 0, for that model alone; a
        /// removed one is gone; every other model's limit is as it was
        /// (Factory's `Bzu` Add and `Tzu` Remove, R:1017284-1017414).
        #[test]
        fn an_override_changes_only_its_model(
            current in prop::collection::btree_map("[a-d]", 1u64..2_000_000, 0..4),
            model in "[a-e]",
            typed in prop::option::of(prop_oneof!["[0-9]{1,7}", "-?[0-9]{1,3}[.][0-9]", " ?[0-9]{1,6} ?", "[a-z]{1,3}", Just(String::new())]),
        ) {
            let before = json!(current);
            match with_override(&before, &model, typed.as_deref()) {
                Ok(after) => {
                    match typed.as_deref() {
                        None => prop_assert!(after.get(&model).is_none()),
                        Some(t) => {
                            let n: u64 = t.trim().parse().unwrap();
                            prop_assert!(n > 0);
                            prop_assert_eq!(&after[&model], &json!(n));
                        }
                    }
                    for (k, v) in &current {
                        if *k != model {
                            prop_assert_eq!(&after[k], &json!(v), "{} changed", k);
                        }
                    }
                    prop_assert_eq!(after.as_object().unwrap().keys().filter(|k| **k != model).count(), current.keys().filter(|k| **k != model).count());
                }
                Err(_) => prop_assert!(typed.as_deref().is_some_and(|t| !t.trim().parse::<u64>().is_ok_and(|n| n > 0))),
            }
        }

        /// A save leaves Droid's defaults, as the page knows them, holding
        /// the picked value at its key and nothing else changed: the patch
        /// of any key, dotted or not, laid over any defaults reads back as
        /// the value ("" as null, a row's null choice), and every other
        /// key, nested ones beside it included, is untouched.
        #[test]
        fn a_saved_key_reads_back_and_leaves_the_rest(
            defaults in prop::collection::btree_map("[a-c]", prop::collection::btree_map("[x-z]", json_leaf(), 0..3).prop_map(|m| json!(m)), 0..4),
            outer in "[a-d]",
            inner in prop::option::of("[x-z]"),
            value in json_leaf(),
        ) {
            let before = json!(defaults);
            let key = match &inner { Some(inner) => format!("{outer}.{inner}"), None => outer.clone() };
            let mut after = before.clone();
            merge_patch(&mut after, patch_of(&key, value.clone()));
            let expected = if value == json!("") { Json::Null } else { value };
            prop_assert_eq!(read(&after, &key), &expected);
            for (k, v) in before.as_object().unwrap() {
                if *k != outer {
                    prop_assert_eq!(&after[k], v, "{} changed", k);
                } else if let (Some(inner), Some(old)) = (&inner, v.as_object()) {
                    for (ik, iv) in old {
                        if ik != inner {
                            prop_assert_eq!(&after[k][ik], iv, "{}.{} changed", k, ik);
                        }
                    }
                }
            }
        }
    }
}
