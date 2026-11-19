//! A workstream's settings dialog, decided as the Factory desktop app's
//! "Workstream settings" decides it (`renderer-index.js` R:559420-559970
//! `lrc`, its container R:1056260-1056500, words `missions.missionSettings`):
//!
//! - Name: the lead's title. Enter or leaving the field saves it; an empty
//!   or unchanged name puts the field back (`B`).
//! - Models: the orchestrator's model and reasoning (the lead's own), and
//!   the agents' model and reasoning, each "Inherit ({name})" until picked.
//!   Reasoning offers what the chosen model has (`k5`).
use zeron_proto::{Model, ReasoningLevel};

pub const TITLE: &str = "Workstream settings";
pub const GENERAL: &str = "General";
pub const NAME: &str = "Name";
pub const NAME_DESCRIPTION: &str = "Shown in the sidebar and above the workstream.";
pub const RENAME_FAILED: &str = "Couldn't rename the workstream. Try again.";
pub const MODELS: &str = "Models";
/// `missionSettings.modelSaveFailed`, when the daemon gives no reason.
pub const MODEL_SAVE_FAILED: &str = "Couldn't change the model. Try again.";
pub const ORCHESTRATOR_MODEL: &str = "Orchestrator model";
pub const ORCHESTRATOR_MODEL_DESCRIPTION: &str =
    "Plans the workstream and coordinates its agents. Applies from its next turn.";
pub const ORCHESTRATOR_REASONING: &str = "Orchestrator reasoning";
pub const ORCHESTRATOR_REASONING_DESCRIPTION: &str = "Reasoning effort for the orchestrator's next turns.";
pub const AGENT_MODEL: &str = "Agent model";
pub const AGENT_MODEL_DESCRIPTION: &str =
    "Model for all agents. Running agents switch at their next turn; Inherit applies only to new agents.";
pub const AGENT_REASONING: &str = "Agent reasoning";
pub const AGENT_REASONING_DESCRIPTION: &str =
    "Reasoning effort for all agents. Running agents switch at their next turn; Inherit applies only to new agents.";

/// The name to save from the field, if any (`B`: trimmed, not empty, not
/// the current one).
pub fn name_to_save(draft: &str, current: &str) -> Option<String> {
    let name = draft.trim();
    (!name.is_empty() && name != current).then(|| name.to_owned())
}

/// One choice in a select; `None` is Inherit (`OM`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Choice {
    pub value: Option<String>,
    pub label: String,
}

fn model_label(models: &[Model], id: &str) -> String {
    models
        .iter()
        .find(|m| m.id == id)
        .map_or_else(|| id.to_owned(), |m| m.label.clone())
}

fn inherit(name: Option<String>) -> Choice {
    Choice {
        value: None,
        label: match name {
            Some(name) => format!("Inherit ({name})"),
            None => "Inherit".into(),
        },
    }
}

/// The levels `model` offers, as Droid names them.
fn levels(models: &[Model], model: Option<&str>) -> Vec<ReasoningLevel> {
    model
        .and_then(|id| models.iter().find(|m| m.id == id))
        .map(|m| m.reasoning_levels.clone())
        .unwrap_or_default()
}

/// Droid's name for a level (`ReasoningLevel` is serialized as Droid's
/// efforts are named).
pub fn effort(level: ReasoningLevel) -> String {
    serde_json::to_value(level)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default()
}

fn level_label(models: &[Model], model: Option<&str>, effort_name: &str) -> Option<String> {
    levels(models, model)
        .into_iter()
        .find(|l| effort(*l) == effort_name)
        .map(|l| crate::pickers::reasoning_label(l).to_owned())
}

/// The orchestrator's models: every model.
pub fn orchestrator_models(models: &[Model]) -> Vec<Choice> {
    models
        .iter()
        .map(|m| Choice { value: Some(m.id.clone()), label: m.label.clone() })
        .collect()
}

/// The orchestrator's reasoning: what its model offers.
pub fn orchestrator_reasoning(models: &[Model], model: Option<&str>) -> Vec<Choice> {
    levels(models, model)
        .into_iter()
        .map(|l| Choice { value: Some(effort(l)), label: crate::pickers::reasoning_label(l).to_owned() })
        .collect()
}

/// The agents' models: Inherit (the lead's model), then every model.
pub fn agent_models(models: &[Model], lead_model: Option<&str>) -> Vec<Choice> {
    std::iter::once(inherit(lead_model.map(|id| model_label(models, id))))
        .chain(orchestrator_models(models))
        .collect()
}

/// The agents' reasoning: Inherit (the lead's effort, when the agents'
/// model has it), then what the agents' model offers.
pub fn agent_reasoning(
    models: &[Model],
    agent_model: Option<&str>,
    lead_model: Option<&str>,
    lead_effort: Option<&str>,
) -> Vec<Choice> {
    let model = agent_model.or(lead_model);
    let inherited = lead_effort.and_then(|e| level_label(models, model, e));
    std::iter::once(inherit(inherited))
        .chain(orchestrator_reasoning(models, model))
        .collect()
}

/// The label a select shows for `value` among `choices`.
pub fn shown(choices: &[Choice], value: Option<&str>) -> String {
    choices
        .iter()
        .find(|c| c.value.as_deref() == value)
        .or(choices.first())
        .map(|c| c.label.clone())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(id: &str, levels: &[ReasoningLevel]) -> Model {
        Model {
            id: id.into(),
            label: id.to_uppercase(),
            description: None,
            reasoning_levels: levels.to_vec(),
            options: Vec::new(),
            provider: None,
            default: false,
        }
    }

    #[test]
    fn a_name_saves_only_when_it_changed() {
        assert_eq!(name_to_save("  Ship it ", "Old"), Some("Ship it".into()));
        assert_eq!(name_to_save("Old", "Old"), None);
        assert_eq!(name_to_save("   ", "Old"), None);
    }

    #[test]
    fn agents_inherit_the_leads_model_and_effort() {
        use ReasoningLevel::*;
        let models = [model("a", &[Low, High]), model("b", &[Medium])];
        let agent = agent_models(&models, Some("a"));
        assert_eq!(agent[0], Choice { value: None, label: "Inherit (A)".into() });
        assert_eq!(agent.len(), 3);
        let reasoning = agent_reasoning(&models, None, Some("a"), Some("high"));
        assert_eq!(reasoning[0].label, "Inherit (High)");
        assert_eq!(reasoning[1].value.as_deref(), Some("low"));
        let other = agent_reasoning(&models, Some("b"), Some("a"), Some("high"));
        assert_eq!(other[0].label, "Inherit", "b has no High");
        assert_eq!(shown(&other, Some("medium")), "Medium");
        assert_eq!(shown(&other, None), "Inherit");
    }
}
