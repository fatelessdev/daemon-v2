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

fn reasoning_of(models: &[Model], model: Option<&str>) -> Vec<Json> {
    levels(models, model).iter().map(|l| choice(Some(effort(*l)), reasoning_label(*l).to_string())).collect()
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
    agent_models.extend(models_of(models));
    let effective = agent_model.or(lead_model);
    let inherited = lead_effort.and_then(|e| levels(models, effective).iter().find(|l| effort(**l) == e)).map(|l| reasoning_label(*l).to_string());
    let mut agent_reasoning = vec![inherit(inherited)];
    agent_reasoning.extend(reasoning_of(models, effective));
    json!({
        "orchestrator_model": { "value": lead_model.unwrap_or_default(), "choices": models_of(models) },
        "orchestrator_reasoning": { "value": lead_effort.unwrap_or_default(), "choices": reasoning_of(models, lead_model) },
        "agent_model": { "value": agent_model.unwrap_or_default(), "choices": agent_models },
        "agent_reasoning": { "value": agent_effort.unwrap_or_default(), "choices": agent_reasoning },
    })
}

/// The lead chat's config with `field` picked (GPUI's
/// `pick_workstream_setting`): the lead's model and effort never cleared,
/// the agents' cleared by Inherit.
pub fn picked(config: &Json, field: Field, value: Option<&str>) -> Json {
    let mut config = config.clone();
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
