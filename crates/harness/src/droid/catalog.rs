//! `droid.list_models` → [`Model`]s, and the reasoning efforts both ways.
use serde_json::Value;
use zeron_proto::{Model, ReasoningLevel};

use super::normalize::string;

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
                options: vec![],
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
