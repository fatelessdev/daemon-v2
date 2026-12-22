//! Daemon: Workstream settings (findings 5.26, B22d), as the Factory
//! desktop app's dialog (`lrc` R:559484, words `RFu` I:16318) decides it,
//! carried from the frozen GPUI app's rules (crates/ui/src/harness/
//! workstream_settings.rs) and its saves (shell/workstream_settings.rs):
//! General's Name and the four model fields. A pick is kept in the lead
//! chat's config and applied to the lead's session at once
//! (`updateSessionSettings` R:1056486; Droid's `ApplyWorkstreamModels`).
//!
//! The user's calls (2026-11-18): the page sits in Zeron's Settings under
//! "Daemon", one row per workstream (hook S1); Name and Models now, PR
//! auto-fix with the held PRs research (5.26 Q8); Usage left out.

use serde_json::{Value as Json, json};
use zeron_proto::{Model, ReasoningLevel};

pub const OPS: &[&str] = &["ws_settings", "ws_rename", "ws_pick"];
pub const LIST_MODELS: &str = "ListModels";

pub const RENAME_FAILED: &str = "Couldn't rename the workstream. Try again.";
pub const MODEL_SAVE_FAILED: &str = "Couldn't change the model. Try again.";

/// One of the four model fields.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Field {
    OrchestratorModel,
    OrchestratorReasoning,
    AgentModel,
    AgentReasoning,
}

impl Field {
    fn of(name: &str) -> Option<Field> {
        Some(match name {
            "orchestrator_model" => Field::OrchestratorModel,
            "orchestrator_reasoning" => Field::OrchestratorReasoning,
            "agent_model" => Field::AgentModel,
            "agent_reasoning" => Field::AgentReasoning,
            _ => return None,
        })
    }
}

#[derive(Debug, PartialEq)]
pub enum Op {
    /// The window's workstreams, each with its name and its fields.
    List,
    Rename { chat: String, title: String },
    /// A field picked; `value` none for Inherit.
    Pick { chat: String, field: Field, value: Option<String> },
}

pub fn call(op: &str, asked: &Json) -> Option<Result<Op, String>> {
    let field = |k: &str| asked[k].as_str().map(str::trim).filter(|v| !v.is_empty()).map(str::to_string);
    Some(match op {
        "ws_settings" => Ok(Op::List),
        "ws_rename" => match (field("chat"), field("title")) {
            (Some(chat), Some(title)) => Ok(Op::Rename { chat, title }),
            _ => Err(RENAME_FAILED.into()),
        },
        "ws_pick" => match (field("chat"), field("field").as_deref().and_then(Field::of)) {
            (Some(chat), Some(which)) => Ok(Op::Pick { chat, field: which, value: field("value") }),
            _ => Err(MODEL_SAVE_FAILED.into()),
        },
        _ => return None,
    })
}

fn reasoning_label(level: ReasoningLevel) -> &'static str {
    match level {
        ReasoningLevel::Minimal => "Minimal",
        ReasoningLevel::Low => "Low",
        ReasoningLevel::Medium => "Medium",
        ReasoningLevel::High => "High",
        ReasoningLevel::XHigh => "X-High",
        ReasoningLevel::Max => "Max",
        ReasoningLevel::Ultra => "Ultra",
        ReasoningLevel::Persistent => "Persistent",
        ReasoningLevel::Ultracode => "Ultracode",
        ReasoningLevel::Ultrathink => "Ultrathink",
    }
}

fn effort(level: ReasoningLevel) -> String {
    serde_json::to_value(level).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default()
}

fn levels<'a>(models: &'a [Model], model: Option<&str>) -> &'a [ReasoningLevel] {
    model.and_then(|id| models.iter().find(|m| m.id == id)).map(|m| m.reasoning_levels.as_slice()).unwrap_or_default()
}

fn choice(value: Option<String>, label: String) -> Json {
    json!({ "value": value.unwrap_or_default(), "label": label })
}

/// "Inherit ({name})", or "Inherit" with nothing to name.
fn inherit(name: Option<String>) -> Json {
    choice(None, name.map_or_else(|| "Inherit".to_string(), |n| format!("Inherit ({n})")))
}

fn models_of(models: &[Model]) -> Vec<Json> {
    models.iter().map(|m| choice(Some(m.id.clone()), m.label.clone())).collect()
}

/// `choices` with `current` first when they lack it, named `label`
/// (Factory's `Sx`, R:797473): a picker always names what is set.
fn keep(mut choices: Vec<Json>, current: Option<&str>, label: impl FnOnce(&str) -> String) -> Vec<Json> {
    if let Some(c) = current.filter(|c| !c.is_empty())
        && !choices.iter().any(|x| x["value"].as_str() == Some(c))
    {
        choices.insert(0, choice(Some(c.to_string()), label(c)));
    }
    choices
}

/// A model's choices with `current` kept, by its id (Factory's `rH`).
fn models_kept(models: &[Model], current: Option<&str>) -> Vec<Json> {
    keep(models_of(models), current, str::to_string)
}

fn effort_label(e: &str) -> String {
    serde_json::from_value::<ReasoningLevel>(json!(e)).map_or_else(|_| e.to_string(), |l| reasoning_label(l).to_string())
}

/// A model's efforts, Medium when it names none (Factory's `k5`,
/// R:797500-797512), `current` kept.
fn reasoning_of(models: &[Model], model: Option<&str>, current: Option<&str>) -> Vec<Json> {
    let mut choices: Vec<Json> = levels(models, model).iter().map(|l| choice(Some(effort(*l)), reasoning_label(*l).to_string())).collect();
    if choices.is_empty() {
        choices.push(choice(Some(effort(ReasoningLevel::Medium)), reasoning_label(ReasoningLevel::Medium).to_string()));
    }
    keep(choices, current, effort_label)
}

/// A lead chat's four fields, `{ value, choices }` each (`value` "" for
/// Inherit), as GPUI's rules offer them: agents inherit the lead's model and
/// effort, named in Inherit's label while the model offers that effort.
pub fn fields(config: &Json, models: &[Model]) -> Json {
    let options = &config["modelOptions"];
    let lead_model = config["model"].as_str().filter(|m| !m.is_empty());
    let lead_effort = config["reasoning"].as_str();
    let agent_model = options[zeron_proto::mission::WORKSTREAM_AGENT_MODEL_OPTION].as_str();
    let agent_effort = options[zeron_proto::mission::WORKSTREAM_AGENT_REASONING_OPTION].as_str();
    let label_of = |id: &str| models.iter().find(|m| m.id == id).map_or_else(|| id.to_string(), |m| m.label.clone());
    let mut agent_models = vec![inherit(lead_model.map(label_of))];
    agent_models.extend(models_kept(models, agent_model));
    let effective = agent_model.or(lead_model);
    let inherited = lead_effort.and_then(|e| levels(models, effective).iter().find(|l| effort(**l) == e)).map(|l| reasoning_label(*l).to_string());
    let mut agent_reasoning = vec![inherit(inherited)];
    agent_reasoning.extend(reasoning_of(models, effective, agent_effort));
    json!({
        "orchestrator_model": { "value": lead_model.unwrap_or_default(), "choices": models_kept(models, lead_model) },
        "orchestrator_reasoning": { "value": lead_effort.unwrap_or_default(), "choices": reasoning_of(models, lead_model, lead_effort) },
        "agent_model": { "value": agent_model.unwrap_or_default(), "choices": agent_models },
        "agent_reasoning": { "value": agent_effort.unwrap_or_default(), "choices": agent_reasoning },
    })
}

/// The effort kept for `model` (Factory's `wdt`, R:718716): `current` when
/// the model is unknown or offers it, else the model's first level (Droid's
/// `Model` names no default effort), else `current`.
fn clamped(models: &[Model], model: &str, current: Option<&str>) -> Option<String> {
    let Some(m) = models.iter().find(|m| m.id == model) else {
        return current.map(str::to_string);
    };
    let offered: Vec<String> = m.reasoning_levels.iter().map(|l| effort(*l)).collect();
    match current {
        Some(c) if offered.iter().any(|o| o == c) => Some(c.to_string()),
        _ => offered.into_iter().next().or(current.map(str::to_string)),
    }
}

/// The lead chat's config with `field` picked (GPUI's
/// `pick_workstream_setting`): the lead's model and effort never cleared,
/// the agents' cleared by Inherit. A model picked carries an effort it
/// offers, as Factory's `Lef` (the orchestrator: always) and `Nef` (the
/// agents: only an effort already set; Inherit keeps it) do, R:1056164.
pub fn picked(config: &Json, field: Field, value: Option<&str>, models: &[Model]) -> Json {
    let mut config = config.clone();
    let agent_effort_key = zeron_proto::mission::WORKSTREAM_AGENT_REASONING_OPTION;
    if let Some(v) = value {
        match field {
            Field::OrchestratorModel => {
                if let Some(e) = clamped(models, v, config["reasoning"].as_str()) {
                    config["reasoning"] = json!(e);
                }
            }
            Field::AgentModel => {
                let current = config["modelOptions"][agent_effort_key].as_str().map(str::to_string);
                if let Some(e) = current.and_then(|c| clamped(models, v, Some(&c))) {
                    config["modelOptions"][agent_effort_key] = json!(e);
                }
            }
            _ => {}
        }
    }
    let option = |config: &mut Json, key: &str| {
        if !config["modelOptions"].is_object() {
            config["modelOptions"] = json!({});
        }
        let options = config["modelOptions"].as_object_mut().unwrap();
        match value {
            Some(v) => {
                options.insert(key.into(), json!(v));
            }
            None => {
                options.remove(key);
            }
        }
    };
    match field {
        Field::OrchestratorModel => {
            if let Some(v) = value {
                config["model"] = json!(v);
            }
        }
        Field::OrchestratorReasoning => {
            if let Some(v) = value.filter(|v| serde_json::from_value::<ReasoningLevel>(json!(v)).is_ok()) {
                config["reasoning"] = json!(v);
            }
        }
        Field::AgentModel => option(&mut config, zeron_proto::mission::WORKSTREAM_AGENT_MODEL_OPTION),
        Field::AgentReasoning => option(&mut config, zeron_proto::mission::WORKSTREAM_AGENT_REASONING_OPTION),
    }
    config
}

/// What the lead's session is told of the picks (`ApplyWorkstreamModels`).
pub fn apply_action(config: &Json) -> Json {
    let options = &config["modelOptions"];
    let text = |v: &Json| v.as_str().map(str::to_string);
    let action = zeron_proto::droid_session::DroidSessionAction::ApplyWorkstreamModels {
        model: text(&config["model"]),
        reasoning: serde_json::from_value(config["reasoning"].clone()).ok(),
        agent_model: text(&options[zeron_proto::mission::WORKSTREAM_AGENT_MODEL_OPTION]),
        agent_reasoning: text(&options[zeron_proto::mission::WORKSTREAM_AGENT_REASONING_OPTION]),
    };
    serde_json::to_value(action).unwrap_or(Json::Null)
}

/// The daemon's reason when it gave one, else Factory's words.
pub fn model_failure(error: &str) -> String {
    error
        .split_once("Factory daemon: ")
        .map(|(_, reason)| reason.trim().to_owned())
        .filter(|reason| !reason.is_empty())
        .unwrap_or_else(|| MODEL_SAVE_FAILED.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    /// Every engine call the Droid plugin's proxy makes that names a harness
    /// names one the engine knows (`HarnessId`'s wire names): the engine
    /// refuses any other (BadParams). Workstream settings' model fields
    /// showed "Choose…" greyed out because both of its `ListModels` asked
    /// for `"droid"`, where Droid is `acp.daemon-droid` (R37c).
    #[test]
    fn every_harness_the_proxy_names_is_one_the_engine_knows() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/plugins");
        let (mut files, mut folders) = (vec![dir.join("droid.rs")], vec![dir.join("droid")]);
        while let Some(folder) = folders.pop() {
            for path in std::fs::read_dir(folder).unwrap().map(|e| e.unwrap().path()) {
                if path.is_dir() { folders.push(path) } else if path.extension().is_some_and(|e| e == "rs") { files.push(path) }
            }
        }
        let named = regex::Regex::new(r#""harness"\s*:\s*"([^"]*)""#).unwrap();
        let mut unknown = Vec::new();
        for file in files.iter().filter(|f| !f.file_name().unwrap().to_string_lossy().contains("test")) {
            let text = std::fs::read_to_string(file).unwrap().replace("\r\n", "\n");
            // A file's own tests may carry any config they like.
            let code = text.split("\n#[cfg(test)]\nmod tests").next().unwrap();
            for name in named.captures_iter(code).map(|c| c[1].to_owned()) {
                if serde_json::from_value::<zeron_proto::HarnessId>(json!(name)).is_err() {
                    unknown.push(format!("{}: {name}", file.display()));
                }
            }
        }
        assert!(unknown.is_empty(), "harnesses the engine refuses: {unknown:?}");
    }

    fn level() -> impl Strategy<Value = ReasoningLevel> {
        prop_oneof![Just(ReasoningLevel::Low), Just(ReasoningLevel::Medium), Just(ReasoningLevel::High), Just(ReasoningLevel::Max)]
    }

    proptest! {
        /// Whatever the lead's config and the models Droid lists, a field's
        /// value is one of its choices, so its picker names it: Factory
        /// puts a current model or effort the list lacks first, by its id
        /// (`Sx` through `rH` and `k5`, R:797476); R33 saw "Choose…" for a
        /// lead on a model the test daemon didn't list.
        #[test]
        fn a_fields_value_is_among_its_choices(
            listed in prop::collection::vec(("[a-c]", prop::collection::vec(level(), 0..3)), 0..3),
            lead in prop::option::of("[a-d]"),
            lead_effort in prop::option::of(level()),
            agent in prop::option::of("[a-d]"),
            agent_effort in prop::option::of(level()),
        ) {
            let models: Vec<Model> = listed.iter().map(|(id, levels)| serde_json::from_value(json!({ "id": id, "label": id.to_uppercase(), "reasoningLevels": levels })).unwrap()).collect();
            let mut options = serde_json::Map::new();
            if let Some(a) = &agent { options.insert(zeron_proto::mission::WORKSTREAM_AGENT_MODEL_OPTION.into(), json!(a)); }
            if let Some(e) = agent_effort { options.insert(zeron_proto::mission::WORKSTREAM_AGENT_REASONING_OPTION.into(), json!(effort(e))); }
            let config = json!({ "model": lead, "reasoning": lead_effort.map(effort), "modelOptions": options });
            let out = fields(&config, &models);
            for name in ["orchestrator_model", "orchestrator_reasoning", "agent_model", "agent_reasoning"] {
                let value = out[name]["value"].as_str().unwrap();
                let choices: Vec<&str> = out[name]["choices"].as_array().unwrap().iter().map(|c| c["value"].as_str().unwrap()).collect();
                prop_assert!(value.is_empty() || choices.contains(&value), "{name}: {value} not in {choices:?}");
            }
        }

        /// A model picked keeps an effort only if it offers it, else takes
        /// its first (Factory's `wdt` through `Lef` for the orchestrator and
        /// `Nef` for the agents, R:1056490; Droid names no default effort):
        /// the lead is never told an effort its new model lacks.
        #[test]
        fn a_picked_model_keeps_only_an_effort_it_offers(
            listed in prop::collection::vec(prop::collection::vec(level(), 0..3), 1..3),
            lead_effort in prop::option::of(level()),
            agent_effort in prop::option::of(level()),
            which in 0usize..3,
            agents in any::<bool>(),
        ) {
            let models: Vec<Model> = listed.iter().enumerate().map(|(i, levels)| serde_json::from_value(json!({ "id": format!("m{i}"), "label": format!("M{i}"), "reasoningLevels": levels })).unwrap()).collect();
            let model = &models[which % models.len()];
            let mut options = serde_json::Map::new();
            if let Some(e) = agent_effort { options.insert(zeron_proto::mission::WORKSTREAM_AGENT_REASONING_OPTION.into(), json!(effort(e))); }
            let config = json!({ "model": "m0", "reasoning": lead_effort.map(effort), "modelOptions": options });
            let (field, effort_of): (Field, fn(&Json) -> Option<String>) = if agents {
                (Field::AgentModel, |c: &Json| c["modelOptions"][zeron_proto::mission::WORKSTREAM_AGENT_REASONING_OPTION].as_str().map(str::to_string))
            } else {
                (Field::OrchestratorModel, |c: &Json| c["reasoning"].as_str().map(str::to_string))
            };
            let out = picked(&config, field, Some(&model.id), &models);
            let offered: Vec<String> = model.reasoning_levels.iter().map(|l| effort(*l)).collect();
            if let Some(e) = effort_of(&out) {
                prop_assert!(offered.is_empty() || offered.contains(&e), "{e} kept on {} offering {offered:?}", model.id);
            }
        }
    }
}
