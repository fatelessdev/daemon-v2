//! Daemon: "Set defaults for {mode} Mode", the model picker's gear on the
//! Droid tab (hook M1, findings 5.29 section 4). Factory's rows are `P9o`
//! R:833083-833800, its panel `O5r` R:188064 and its Confirm `Gt`
//! R:189185, with words from `HMu` I:11459 and `L9u`/`VMu` I:12280. The
//! rows are those of GPUI's `harness/mode_defaults.rs`.
//!
//! - The rows per mode, read from Droid's defaults as Settings shows them
//!   (session_defaults.rs `page`), each with a draft. Picking a model moves
//!   its reasoning to one the model supports (`V2e`/`$Qd`: kept if it
//!   supports it, else the model's default, else its first).
//! - Confirm saves each row whose draft differs, in the rows' order, one
//!   `update_session_defaults` each (Factory's `onValueChange`). Then each
//!   changed row goes to the composer's chat as well (`onApplyCurrentValue`,
//!   the user's Q6): an open chat's config (`onto_config`), or a new chat's
//!   composer (`for_new_chat`).
//! - The open dialog is kept here, one at a time as Factory's panel is.

use serde_json::{Map, Value as Json, json};
use zeron_proto::DROID_SLUG;
use zeron_proto::droid_session::{SPEC_MODEL_OPTION, SPEC_REASONING_OPTION};

use super::session_defaults as sd;

pub const OPS: &[&str] = &["md_open", "md_pick", "md_confirm", "md_close"];
/// `L9u`/`VMu` I:12280.
pub const SAVE_FAILED: &str = "Failed to update model defaults";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Normal,
    Spec,
    Mission,
}

impl Mode {
    fn of(name: &str) -> Option<Mode> {
        Some(match name {
            "normal" => Mode::Normal,
            "spec" => Mode::Spec,
            "mission" => Mode::Mission,
            _ => return None,
        })
    }

    /// `FIt` R:833026's words in "Set defaults for {{mode}} Mode".
    fn title(self) -> &'static str {
        match self {
            Mode::Normal => "Set defaults for Normal Mode",
            Mode::Spec => "Set defaults for Spec Mode",
            Mode::Mission => "Set defaults for Mission Mode",
        }
    }

    /// Each row: its field, its label, and the model row its reasoning
    /// follows (a reasoning row's).
    fn rows(self) -> &'static [(&'static str, &'static str, Option<&'static str>)] {
        match self {
            Mode::Normal => &[("modelId", "Model", None), ("reasoningEffort", "Reasoning", Some("modelId")), ("autonomyLevel", "Autonomy", None)],
            Mode::Spec => &[
                ("specModeModelId", "Default spec mode model", None),
                ("specModeReasoningEffort", "Default spec mode reasoning level", Some("specModeModelId")),
            ],
            Mode::Mission => &[
                ("missionOrchestratorModel", "Orchestrator model", None),
                ("missionOrchestratorReasoningEffort", "Orchestrator reasoning level", Some("missionOrchestratorModel")),
                ("missionModelSettings.workerModel", "Worker model", None),
                ("missionModelSettings.workerReasoningEffort", "Worker reasoning level", Some("missionModelSettings.workerModel")),
                ("missionModelSettings.validationWorkerModel", "Validator model", None),
                (
                    "missionModelSettings.validationWorkerReasoningEffort",
                    "Validator reasoning level",
                    Some("missionModelSettings.validationWorkerModel"),
                ),
            ],
        }
    }
}

/// What the composer's chat takes when row `key` changed: each field with
/// the row whose drafted value it takes. Factory's `onApplyCurrentValue` per
/// row (`P9o` R:833290-833810): a model row takes its reasoning's draft too
/// (`o({modelId, reasoningEffort})`, `o({specModeModelId,
/// specModeReasoningEffort})`), a reasoning row only itself, Autonomy its
/// level (`i({autonomyLevel})`); the worker's and validator's rows nothing.
fn applies(key: &str) -> &'static [(&'static str, &'static str)] {
    match key {
        "modelId" => &[("model", "modelId"), ("effort", "reasoningEffort")],
        "reasoningEffort" => &[("effort", "reasoningEffort")],
        "autonomyLevel" => &[("autonomy", "autonomyLevel")],
        "specModeModelId" => &[("specModel", "specModeModelId"), ("specEffort", "specModeReasoningEffort")],
        "specModeReasoningEffort" => &[("specEffort", "specModeReasoningEffort")],
        "missionOrchestratorModel" => &[("model", "missionOrchestratorModel"), ("effort", "missionOrchestratorReasoningEffort")],
        "missionOrchestratorReasoningEffort" => &[("effort", "missionOrchestratorReasoningEffort")],
        _ => &[],
    }
}

/// What Confirm applied (`Panel::applied`), onto an open Droid chat's
/// config: its model and reasoning, its autonomy level with the nearest
/// access mode (`droid_autonomy::merge`, as the chip writes it), and the
/// spec model and reasoning in its model options (the driver's
/// `droidSpecModel`, `droidSpecReasoning`; "Same as main" clears the model).
pub fn onto_config(config: &mut Json, apply: &Json) {
    if let Some(model) = apply["model"].as_str() {
        config["model"] = json!(model);
    }
    if let Some(effort) = apply["effort"].as_str() {
        config["reasoning"] = json!(effort);
    }
    if let Some(level) = apply["autonomy"].as_str() {
        let was = config.clone();
        crate::droid_autonomy::merge(config, &was, Some(level));
    }
    match apply.get("specModel").map(|m| m.as_str().unwrap_or("")) {
        Some("") => {
            if let Some(options) = config["modelOptions"].as_object_mut() {
                options.remove(SPEC_MODEL_OPTION);
            }
        }
        Some(model) => config["modelOptions"][SPEC_MODEL_OPTION] = json!(model),
        None => {}
    }
    if let Some(effort) = apply["specEffort"].as_str() {
        config["modelOptions"][SPEC_REASONING_OPTION] = json!(effort);
    }
}

/// The same, as a new chat's composer takes it through `chat.mode_asked`
/// (ui/screens/chat/chat_modes `follow`): the model as a picker value, the
/// level on the access chip, the spec rows as model options ("" clears).
pub fn for_new_chat(apply: &Json) -> Json {
    let mut ask = Map::new();
    if let Some(model) = apply["model"].as_str() {
        ask.insert("model".into(), json!(format!("{DROID_SLUG}/{model}")));
    }
    if let Some(effort) = apply["effort"].as_str() {
        ask.insert("effort".into(), json!(effort));
    }
    if let Some(level) = apply["autonomy"].as_str() {
        ask.insert("access".into(), json!(level));
    }
    let mut options = Map::new();
    if let Some(model) = apply.get("specModel") {
        options.insert(SPEC_MODEL_OPTION.into(), json!(model.as_str().unwrap_or("")));
    }
    if let Some(effort) = apply["specEffort"].as_str() {
        options.insert(SPEC_REASONING_OPTION.into(), json!(effort));
    }
    if !options.is_empty() {
        ask.insert("options".into(), Json::Object(options));
    }
    Json::Object(ask)
}

#[derive(Debug, Clone, PartialEq)]
pub enum Op {
    Open { mode: Mode },
    Pick { key: String, value: String },
    Confirm { chat: Option<String> },
    Close,
}

pub fn call(op: &str, asked: &Json) -> Option<Result<Op, String>> {
    Some(match op {
        "md_open" => asked["mode"].as_str().and_then(Mode::of).map(|mode| Op::Open { mode }).ok_or_else(|| SAVE_FAILED.to_owned()),
        "md_pick" => match (asked["key"].as_str(), asked["value"].as_str()) {
            (Some(key), Some(value)) => Ok(Op::Pick { key: key.to_owned(), value: value.to_owned() }),
            _ => Err(SAVE_FAILED.into()),
        },
        "md_confirm" => Ok(Op::Confirm { chat: asked["chat"].as_str().filter(|c| !c.is_empty()).map(str::to_owned) }),
        "md_close" => Ok(Op::Close),
        _ => return None,
    })
}

/// The open dialog: Droid's defaults as read, and the rows drafted.
#[derive(Debug, Clone)]
pub struct Panel {
    pub mode: Mode,
    defaults: Json,
    draft: Map<String, Json>,
    pub error: Option<String>,
}

/// `defaults` with `key` set to `value` where Droid reports it.
fn set(defaults: &mut Json, key: &str, value: &str) {
    let value = if value.is_empty() { Json::Null } else { json!(value) };
    match key.strip_prefix("missionModelSettings.") {
        Some(field) => {
            defaults["missionSettings"][field] = value;
            // (A drafted validator is the user's own: section 3's rule.)
            if field == "validationWorkerModel" {
                defaults["management"]["mission"]["validationWorkerModel"]["source"] = json!("user");
            }
        }
        None => defaults[key] = value,
    }
}

impl Panel {
    pub fn open(mode: Mode, defaults: Json) -> Panel {
        Panel { mode, defaults, draft: Map::new(), error: None }
    }

    fn drafted(&self) -> Json {
        let mut defaults = self.defaults.clone();
        for (key, value) in &self.draft {
            set(&mut defaults, key, value.as_str().unwrap_or(""));
        }
        defaults
    }

    fn shown(defaults: &Json) -> Json {
        sd::page(defaults)["rows"].clone()
    }

    /// The model a model row names, "" (Same as main) being the session's.
    fn model_of(rows: &Json, key: &str) -> String {
        match rows[key]["value"].as_str().unwrap_or("") {
            "" => rows["modelId"]["value"].as_str().unwrap_or("").to_owned(),
            id => id.to_owned(),
        }
    }

    /// A row picked; a model's reasoning moved to one it supports.
    pub fn pick(&mut self, key: &str, value: &str) {
        let Some(&(_, _, _)) = self.mode.rows().iter().find(|(k, _, _)| *k == key) else { return };
        self.draft.insert(key.to_owned(), json!(value));
        self.error = None;
        let Some(&(effort_key, _, _)) = self.mode.rows().iter().find(|(_, _, pair)| *pair == Some(key)) else { return };
        let drafted = self.drafted();
        let rows = Self::shown(&drafted);
        let model = Self::model_of(&rows, key);
        let Some(listed) = drafted["availableModels"].as_array().and_then(|l| l.iter().find(|m| m["id"] == model.as_str())) else { return };
        let supported: Vec<&str> = listed["supportedReasoningEfforts"].as_array().into_iter().flatten().filter_map(Json::as_str).collect();
        let current = rows[effort_key]["value"].as_str().unwrap_or("");
        if supported.is_empty() || supported.contains(&current) {
            return;
        }
        let to = listed["defaultReasoningEffort"].as_str().filter(|d| supported.contains(d)).unwrap_or(supported[0]);
        self.draft.insert(effort_key.to_owned(), json!(to));
    }

    /// The rows as the dialog draws them.
    pub fn view(&self) -> Json {
        let rows = Self::shown(&self.drafted());
        let list: Vec<Json> = self
            .mode
            .rows()
            .iter()
            .map(|(key, label, _)| {
                let row = &rows[*key];
                json!({ "key": key, "label": label, "value": row["value"], "choices": row["choices"], "locked": row["locked"] })
            })
            .collect();
        json!({ "title": self.mode.title(), "rows": list, "error": self.error })
    }

    /// The rows whose draft differs from what was shown, in order, each
    /// as its own save (`Gt`).
    pub fn changes(&self) -> Vec<(String, Json)> {
        let before = Self::shown(&self.defaults);
        let after = Self::shown(&self.drafted());
        self.mode
            .rows()
            .iter()
            .filter(|(key, _, _)| self.draft.contains_key(*key) && before[*key]["value"] != after[*key]["value"])
            .map(|(key, _, _)| (key.to_string(), after[*key]["value"].clone()))
            .collect()
    }

    /// What the chat takes, once saved: for each changed row, the fields
    /// it applies (`applies`) with their drafted values; nothing when no
    /// changed row applies any.
    pub fn applied(&self) -> Option<Json> {
        let rows = Self::shown(&self.drafted());
        let mut out = Map::new();
        for (key, _) in self.changes() {
            for (field, from) in applies(&key) {
                let value = match *field {
                    "model" => json!(Self::model_of(&rows, from)),
                    "specModel" => json!(rows[*from]["value"].as_str().unwrap_or("")),
                    _ => rows[*from]["value"].clone(),
                };
                out.insert((*field).to_owned(), value);
            }
        }
        (!out.is_empty()).then_some(Json::Object(out))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn defaults(models: &[(String, Vec<&'static str>, Option<&'static str>)]) -> Json {
        let available: Vec<Json> = models
            .iter()
            .map(|(id, efforts, default)| json!({ "id": id, "displayName": id, "supportedReasoningEfforts": efforts, "defaultReasoningEffort": default }))
            .collect();
        json!({ "modelId": models[0].0, "reasoningEffort": "high", "availableModels": available, "missionSettings": {}, "management": {} })
    }

    fn efforts() -> impl Strategy<Value = Vec<&'static str>> {
        proptest::sample::subsequence(vec!["low", "medium", "high", "xhigh"], 0..=4)
    }

    proptest! {
        /// Whatever models are picked in whatever mode, every reasoning
        /// row ends on a level its model supports when the model lists any
        /// (`V2e`), and Confirm
        /// saves exactly the rows that changed, in the rows' order.
        #[test]
        fn a_picked_models_reasoning_is_one_it_supports(
            models in proptest::collection::vec((efforts(), proptest::option::of(proptest::sample::select(vec!["low", "medium", "high", "xhigh"]))), 1..4),
            mode in proptest::sample::select(vec![Mode::Normal, Mode::Spec, Mode::Mission]),
            picks in proptest::collection::vec((0usize..6, 0usize..4), 0..6),
        ) {
            let models: Vec<(String, Vec<&'static str>, Option<&'static str>)> = models.into_iter().enumerate().map(|(i, (e, d))| (format!("m{i}"), e, d)).collect();
            let mut panel = Panel::open(mode, defaults(&models));
            let model_rows: Vec<&str> = mode.rows().iter().filter(|(k, _, pair)| pair.is_none() && *k != "autonomyLevel").map(|(k, _, _)| *k).collect();
            for (row, model) in picks {
                let key = model_rows[row % model_rows.len()];
                panel.pick(key, &models[model % models.len()].0);
            }
            let rows = Panel::shown(&panel.drafted());
            for (key, _, pair) in mode.rows() {
                let Some(model_key) = pair else { continue };
                if !panel.draft.contains_key(*model_key) {
                    continue;
                }
                let model = Panel::model_of(&rows, model_key);
                let (_, supported, _) = models.iter().find(|(id, _, _)| *id == model).unwrap();
                let effort = rows[*key]["value"].as_str().unwrap();
                if !supported.is_empty() {
                    prop_assert!(supported.contains(&effort), "{key}: {effort} for {model} {supported:?}");
                }
            }
            let changes = panel.changes();
            let order: Vec<&str> = mode.rows().iter().map(|(k, _, _)| *k).filter(|k| changes.iter().any(|(c, _)| c == k)).collect();
            prop_assert_eq!(changes.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(), order);
            let before = Panel::shown(&panel.defaults);
            for (key, value) in &changes {
                prop_assert_ne!(&before[key.as_str()]["value"], value);
            }
        }
    }
}
