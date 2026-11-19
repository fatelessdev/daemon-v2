//! Daemon: Settings › Session Defaults (findings 5.29, B26b), as the Factory
//! desktop app's page decides it (`Fzu` R:1017949-1019097, data hook `jk`
//! R:738875, words `r7u` I:8305-8370): Droid's defaults for new sessions,
//! read with `DroidDefaults` (`daemon.get_default_settings`, no `cwd`: the
//! user's own defaults, 5.29 Q10) and each row saved as it is picked with
//! `UpdateDroidDefaults` (`daemon.update_session_defaults`). This file is
//! the rules: the rows Factory draws from Droid's answer, and the patch a
//! pick sends. General and Spec Mode now; Compaction and Subagent Task
//! Models with B26c.
//!
//! Left out, as Daemon has no Factory account (deviation 196): preference
//! sync, the Droid Core model row, the legacy-model warning, hiding models
//! the organisation disabled, the gpt-5.5 fallback for an empty list
//! ("No models available" instead) and remote delegation.

use serde_json::{Map, Value as Json, json};

pub const OPS: &[&str] = &["sd_get", "sd_set"];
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
}

pub fn call(op: &str, asked: &Json) -> Option<Result<Op, String>> {
    Some(match op {
        "sd_get" => Ok(Op::Get),
        "sd_set" => match asked["key"].as_str().filter(|k| ROWS.contains(k)) {
            Some(key) => Ok(Op::Set { key: key.to_owned(), value: asked["value"].clone() }),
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
];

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
    let lock = &defaults["management"][key];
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
    spec_models.extend(keep(models, spec_model, spec_model));
    rows.insert("specModeModelId".into(), row(defaults, "specModeModelId", spec_model, spec_models));
    rows.insert(
        "specModeReasoningEffort".into(),
        row(defaults, "specModeReasoningEffort", spec_effort, efforts(defaults, spec_effort_model, spec_effort)),
    );
    rows.insert("specSaveDir".into(), spec_dir(defaults));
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
