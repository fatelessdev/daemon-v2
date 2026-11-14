//! `droid.list_models` → [`Model`]s, and the reasoning efforts both ways.
use serde_json::{Map, Value};
use zeron_proto::{Model, ModelOption, ModelOptionChoice, ReasoningLevel};

use super::normalize::string;

/// The chat's Script mode choice (`model_options`), offered on every model.
/// Its default is the model's own surface; either explicit choice wins for
/// any model, keeping the model's prompt and tool variants.
pub(super) const SCRIPT_MODE: &str = "scriptMode";

/// Droid's `toolExecutionMode` for the chat's choice; `None` leaves the
/// model's default.
pub(super) fn tool_execution_mode(options: &Map<String, Value>) -> Option<&'static str> {
    match options.get(SCRIPT_MODE)?.as_str()? {
        "on" => Some("script_only"),
        "off" => Some("direct_only"),
        _ => None,
    }
}

fn script_mode(row: &Value) -> ModelOption {
    let default = if string(row, "defaultToolExecutionMode") == "script_only" {
        "on"
    } else {
        "off"
    };
    ModelOption {
        id: SCRIPT_MODE.into(),
        label: "Script mode".into(),
        choices: [("off", "Off"), ("on", "On")]
            .into_iter()
            .map(|(id, label)| ModelOptionChoice {
                id: id.into(),
                label: label.into(),
            })
            .collect(),
        default_choice: default.into(),
    }
}

/// Droid's effort for a Zeron reasoning level. Levels Droid has no effort
/// for (`ultra`, `ultracode`, `ultrathink`) leave the model's default.
pub(super) fn effort(level: Option<ReasoningLevel>) -> Option<&'static str> {
    Some(match level? {
        ReasoningLevel::Minimal => "minimal",
        ReasoningLevel::Low => "low",
        ReasoningLevel::Medium => "medium",
        ReasoningLevel::High => "high",
        ReasoningLevel::XHigh => "xhigh",
        ReasoningLevel::Max => "max",
        ReasoningLevel::Ultra | ReasoningLevel::Ultracode | ReasoningLevel::Ultrathink => {
            return None;
        }
    })
}

/// Droid's `none`, `off` and `dynamic` have no Zeron level: the picker leaves
/// them to the model's default.
fn level(effort: &str) -> Option<ReasoningLevel> {
    Some(match effort {
        "minimal" => ReasoningLevel::Minimal,
        "low" => ReasoningLevel::Low,
        "medium" => ReasoningLevel::Medium,
        "high" => ReasoningLevel::High,
        "xhigh" => ReasoningLevel::XHigh,
        "max" => ReasoningLevel::Max,
        _ => return None,
    })
}

/// The models a session may use, in Droid's order: built-in ones the account
/// has, then the user's own (BYOK `customModels` from settings.json).
pub(super) fn models(result: &Value) -> Vec<Model> {
    let mut seen = std::collections::HashSet::new();
    result["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["disabled"] != true)
        .filter_map(|row| {
            let id = string(row, "id").trim();
            if id.is_empty() || !seen.insert(id.to_owned()) {
                return None;
            }
            let label = [string(row, "displayName"), string(row, "shortDisplayName")]
                .into_iter()
                .map(str::trim)
                .find(|label| !label.is_empty())
                .unwrap_or(id);
            let mut levels: Vec<ReasoningLevel> = row["supportedReasoningEfforts"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter_map(level)
                .collect();
            levels.sort();
            levels.dedup();
            Some(Model {
                id: id.into(),
                label: label.into(),
                description: (row["isCustom"] == true).then(|| "Your own model (BYOK)".into()),
                reasoning_levels: levels,
                options: vec![script_mode(row)],
                provider: None,
                default: false,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rows_become_models_with_their_effort_ladders() {
        let models = models(&json!({"models": [
            {"id":"auto","displayName":"Auto Model","supportedReasoningEfforts":["none"],"kind":"router"},
            {"id":"custom:GPT-6-Luna-0","displayName":"GPT-6 Luna","isCustom":true,
             "supportedReasoningEfforts":["none","low","medium","high","xhigh","max"]},
            {"id":"custom:GPT-6-Luna-0","displayName":"duplicate"},
            {"id":"claude-opus-5-5","shortDisplayName":"Opus 5.5","disabled":true},
            {"id":"  ","displayName":"blank"},
        ]}));
        assert_eq!(
            models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["auto", "custom:GPT-6-Luna-0"]
        );
        assert!(models[0].reasoning_levels.is_empty());
        assert_eq!(
            models[1].reasoning_levels,
            [
                ReasoningLevel::Low,
                ReasoningLevel::Medium,
                ReasoningLevel::High,
                ReasoningLevel::XHigh,
                ReasoningLevel::Max
            ]
        );
        assert_eq!(models[1].label, "GPT-6 Luna");
        assert!(models[1].description.is_some() && models[0].description.is_none());
    }

    #[test]
    fn script_mode_defaults_to_the_models_own_surface() {
        let models = models(&json!({"models": [
            {"id":"gpt-6.1-sol","defaultToolExecutionMode":"script_only"},
            {"id":"custom:Gemini-3.8-Flash-2","defaultToolExecutionMode":"direct_only"},
            {"id":"older-droid-without-the-field"},
        ]}));
        let defaults: Vec<_> = models
            .iter()
            .map(|m| (m.options[0].id.as_str(), m.options[0].default_choice.as_str()))
            .collect();
        assert_eq!(
            defaults,
            [(SCRIPT_MODE, "on"), (SCRIPT_MODE, "off"), (SCRIPT_MODE, "off")]
        );
        let pick = |choice: &str| {
            let mut options = Map::new();
            options.insert(SCRIPT_MODE.into(), json!(choice));
            tool_execution_mode(&options)
        };
        assert_eq!(pick("on"), Some("script_only"));
        assert_eq!(pick("off"), Some("direct_only"));
        assert_eq!(tool_execution_mode(&Map::new()), None);
    }

    #[test]
    fn efforts_round_trip_where_droid_has_one() {
        for level in [
            ReasoningLevel::Minimal,
            ReasoningLevel::Low,
            ReasoningLevel::Medium,
            ReasoningLevel::High,
            ReasoningLevel::XHigh,
            ReasoningLevel::Max,
        ] {
            assert_eq!(super::level(effort(Some(level)).unwrap()), Some(level));
        }
        assert_eq!(effort(Some(ReasoningLevel::Ultrathink)), None);
        assert_eq!(effort(None), None);
    }
}
