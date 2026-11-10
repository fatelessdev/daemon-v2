//! Session defaults → Subagent Task Models, decided as the Factory desktop
//! app's Session defaults page (`Fzu`, R:1018250-1019085; one tier's
//! controls `Ozu`, R:1017582): the subagent autonomy level, then a tab per
//! task tier (`dfe` light/medium/heavy, default "light"), each with a model
//! and, once the tier names a model of its own, a reasoning level. Wording is
//! Factory's (`sessionDefaultsSettings.*`, `constants.subagentTier*`).
use serde_json::{Value, json};

pub const TITLE: &str = "Subagent Task Models";
pub const DESCRIPTION: &str =
    "Models used by the Task tool when subagents are spawned with light, medium, or heavy complexity.";
pub const AUTONOMY_LABEL: &str = "Subagent autonomy level";
/// `constants.subagentInheritOption`, `sessionDefaultsSettings.inheritParentSession`.
pub const INHERIT: &str = "Inherit (parent session)";
/// The autonomy setting's inherit value (`VI.Inherit`).
pub const AUTONOMY_INHERIT: &str = "inherit";

/// A Task tool complexity tier (`dfe`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Tier {
    #[default]
    Light,
    Medium,
    Heavy,
}

impl Tier {
    pub const ALL: [Tier; 3] = [Tier::Light, Tier::Medium, Tier::Heavy];

    pub fn wire(self) -> &'static str {
        match self {
            Tier::Light => "light",
            Tier::Medium => "medium",
            Tier::Heavy => "heavy",
        }
    }

    /// The tab (`constants.subagentTierTab.*`).
    pub fn tab(self) -> &'static str {
        match self {
            Tier::Light => "Light task",
            Tier::Medium => "Medium task",
            Tier::Heavy => "Heavy task",
        }
    }

    /// The model control's name (`constants.subagentTier.*`).
    pub fn model_label(self) -> &'static str {
        match self {
            Tier::Light => "Light task model",
            Tier::Medium => "Medium task model",
            Tier::Heavy => "Heavy task model",
        }
    }

    /// `subagentModelSettings` key for the model (`UL`).
    pub fn model_key(self) -> String {
        format!("{}Model", self.wire())
    }

    /// `subagentModelSettings` key for the reasoning level (`Ope`).
    pub fn reasoning_key(self) -> String {
        format!("{}ReasoningEffort", self.wire())
    }

    /// What an inheriting tier's disabled reasoning select shows
    /// (`lXn`, `constants.subagentInheritedReasoning.*`).
    pub fn inherited_reasoning(self) -> &'static str {
        match self {
            Tier::Light => "Inherit (Low)",
            Tier::Medium => "Inherit (Medium)",
            Tier::Heavy => "Inherit (High)",
        }
    }

    /// The tier's own model, if it names one; none means it inherits the
    /// spawning session's (`f === void 0`).
    pub fn stored_model(self, defaults: &Value) -> Option<&str> {
        defaults["subagentModelSettings"][self.model_key()].as_str()
    }

    pub fn stored_reasoning(self, defaults: &Value) -> Option<&str> {
        defaults["subagentModelSettings"][self.reasoning_key()].as_str()
    }

    /// The reasoning level the select shows for a tier with its own model:
    /// the stored one, else the model's default, else the session default's
    /// (`_ = h ?? Y`, `Y = model.defaultReasoningEffort ?? o`, R:1017640).
    pub fn reasoning<'a>(self, defaults: &'a Value, model_default: Option<&'a str>) -> &'a str {
        self.stored_reasoning(defaults)
            .or(model_default)
            .or(defaults["reasoningEffort"].as_str())
            .unwrap_or("medium")
    }

    /// What picking a model sends (`$e`, R:1018226): Inherit clears the tier
    /// (`subagentInheritTiers`), a model sets it.
    pub fn model_patch(self, model: Option<&str>) -> Value {
        match model {
            None => json!({ "subagentInheritTiers": [self.wire()] }),
            Some(id) => json!({ "subagentModelSettings": { self.model_key(): id } }),
        }
    }

    pub fn reasoning_patch(self, effort: &str) -> Value {
        json!({ "subagentModelSettings": { self.reasoning_key(): effort } })
    }
}

/// The autonomy select's options: Inherit, then the levels the defaults
/// allow (`N = [aXn, ...L]`), and which one is chosen: the stored level, or
/// the last option when the stored one isn't offered (`He`, R:1018213).
pub fn autonomy_choice(levels: &[&'static str], stored: Option<&str>) -> (Vec<&'static str>, usize) {
    let mut options = vec![AUTONOMY_INHERIT];
    options.extend_from_slice(levels);
    let stored = stored.unwrap_or(AUTONOMY_INHERIT);
    let selected = options.iter().position(|v| *v == stored).unwrap_or(options.len() - 1);
    (options, selected)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inherit_clears_the_tier_and_a_model_sets_it() {
        assert_eq!(Tier::Medium.model_patch(None), json!({ "subagentInheritTiers": ["medium"] }));
        assert_eq!(
            Tier::Heavy.model_patch(Some("custom:go-kimi")),
            json!({ "subagentModelSettings": { "heavyModel": "custom:go-kimi" } })
        );
        assert_eq!(
            Tier::Light.reasoning_patch("high"),
            json!({ "subagentModelSettings": { "lightReasoningEffort": "high" } })
        );
    }

    #[test]
    fn reasoning_falls_back_stored_then_model_then_session() {
        let defaults = json!({
            "reasoningEffort": "low",
            "subagentModelSettings": { "lightModel": "a", "lightReasoningEffort": "xhigh", "mediumModel": "b" }
        });
        assert_eq!(Tier::Light.reasoning(&defaults, Some("medium")), "xhigh");
        assert_eq!(Tier::Medium.reasoning(&defaults, Some("high")), "high");
        assert_eq!(Tier::Medium.reasoning(&defaults, None), "low");
        assert_eq!(Tier::Heavy.reasoning(&json!({}), None), "medium");
        assert_eq!(Tier::Medium.stored_model(&defaults), Some("b"));
        assert_eq!(Tier::Heavy.stored_model(&defaults), None);
    }

    #[test]
    fn autonomy_unknown_level_falls_to_the_last_option() {
        let levels = ["off", "low", "medium"];
        assert_eq!(autonomy_choice(&levels, None).1, 0);
        assert_eq!(autonomy_choice(&levels, Some("low")).1, 2);
        assert_eq!(autonomy_choice(&levels, Some("high")).1, 3);
    }
}
