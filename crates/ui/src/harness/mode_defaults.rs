//! "Set defaults for {mode} Mode", from the gear in the composer's model picker
//! (Factory's `chatComposerModelSelector.setDefaults`, R:190214; its rows per
//! mode, R:833140-833560). The rows change a draft; Confirm saves them together
//! through Droid's daemon, as the settings page does. Factory swaps the picker's
//! own content for these rows; here they're a dialog (`factory-deviations.md`).
use std::collections::HashMap;

use gpui::{
    AnyElement, Context, Entity, EventEmitter, FocusHandle, Focusable, InteractiveElement,
    IntoElement, KeyDownEvent, ParentElement, Render, SharedString, StatefulInteractiveElement,
    Styled, Task, Window, div, px,
};
use serde_json::{Value, json};
use zeron_proto::droid_session::Autonomy;
use zeron_rpc::methods;

use super::defaults_page::{ModelRow, effort_label, level_name, merge_patch, models, patch_of};
use crate::{popover, popover::Loadable, settings::widgets, state::AppState, theme::Theme};

/// Which composer mode's defaults (`FIt`, R:833026).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Normal,
    Spec,
    Mission,
}

impl Mode {
    fn title(self) -> &'static str {
        match self {
            Mode::Normal => "Set defaults for Normal Mode",
            Mode::Spec => "Set defaults for Spec Mode",
            Mode::Mission => "Set defaults for Mission Mode",
        }
    }
}

#[derive(Clone, Copy)]
enum Kind {
    /// A model; `inherit` offers Factory's "no model of its own" first.
    Model { inherit: Option<&'static str> },
    /// A reasoning level, of the model the row at this index names.
    Effort { model_row: usize },
    Autonomy,
}

#[derive(Clone, Copy)]
struct Row {
    label: &'static str,
    /// Where it saves (`patch_of`).
    key: &'static str,
    /// Where `daemon.get_default_settings` reports it.
    read: &'static [&'static str],
    /// What it shows when nothing is stored (R:833233-833240).
    fallback: &'static [&'static [&'static str]],
    kind: Kind,
}

const SESSION_MODEL: &[&str] = &["modelId"];
const ORCHESTRATOR: &[&str] = &["missionOrchestratorModel"];

const fn model(
    label: &'static str,
    key: &'static str,
    read: &'static [&'static str],
    fallback: &'static [&'static [&'static str]],
    inherit: Option<&'static str>,
) -> Row {
    Row { label, key, read, fallback, kind: Kind::Model { inherit } }
}

const fn effort(
    label: &'static str,
    key: &'static str,
    read: &'static [&'static str],
    model_row: usize,
) -> Row {
    Row { label, key, read, fallback: &[], kind: Kind::Effort { model_row } }
}

const NORMAL: &[Row] = &[
    model("Model", "modelId", SESSION_MODEL, &[], None),
    effort("Reasoning", "reasoningEffort", &["reasoningEffort"], 0),
    Row {
        label: "Autonomy",
        key: "autonomyLevel",
        read: &["autonomyLevel"],
        fallback: &[],
        kind: Kind::Autonomy,
    },
];

const SPEC: &[Row] = &[
    model(
        "Default spec mode model",
        "specModeModelId",
        &["specModeModelId"],
        &[],
        Some("Same as the session"),
    ),
    effort(
        "Default spec mode reasoning level",
        "specModeReasoningEffort",
        &["specModeReasoningEffort"],
        0,
    ),
];

const MISSION: &[Row] = &[
    model(
        "Orchestrator model",
        "missionOrchestratorModel",
        ORCHESTRATOR,
        &[SESSION_MODEL],
        None,
    ),
    effort(
        "Orchestrator reasoning level",
        "missionOrchestratorReasoningEffort",
        &["missionOrchestratorReasoningEffort"],
        0,
    ),
    model(
        "Worker model",
        "missionModelSettings.workerModel",
        &["missionSettings", "workerModel"],
        &[ORCHESTRATOR, SESSION_MODEL],
        None,
    ),
    effort(
        "Worker reasoning level",
        "missionModelSettings.workerReasoningEffort",
        &["missionSettings", "workerReasoningEffort"],
        2,
    ),
    model(
        "Validator model",
        "missionModelSettings.validationWorkerModel",
        &["missionSettings", "validationWorkerModel"],
        &[ORCHESTRATOR, SESSION_MODEL],
        None,
    ),
    effort(
        "Validator reasoning level",
        "missionModelSettings.validationWorkerReasoningEffort",
        &["missionSettings", "validationWorkerReasoningEffort"],
        4,
    ),
];

fn rows(mode: Mode) -> &'static [Row] {
    match mode {
        Mode::Normal => NORMAL,
        Mode::Spec => SPEC,
        Mode::Mission => MISSION,
    }
}

fn read<'a>(defaults: &'a Value, path: &[&str]) -> Option<&'a str> {
    path.iter()
        .try_fold(defaults, |value, key| value.get(*key))?
        .as_str()
        .filter(|text| !text.is_empty())
}

/// What `row` shows: the draft, else what's stored, else its fallback.
fn current<'a>(row: &Row, draft: &'a HashMap<&'static str, Value>, defaults: &'a Value) -> Option<&'a str> {
    if let Some(value) = draft.get(row.key) {
        return value.as_str();
    }
    read(defaults, row.read).or_else(|| row.fallback.iter().find_map(|path| read(defaults, path)))
}

/// One patch holding every drafted row.
fn patch_from(draft: &HashMap<&'static str, Value>) -> Value {
    let mut patch = json!({});
    for (key, value) in draft {
        merge_patch(&mut patch, patch_of(key, value.clone()));
    }
    patch
}

pub enum ModeDefaultsEvent {
    Close,
}

pub struct ModeDefaults {
    state: Entity<AppState>,
    mode: Mode,
    defaults: Loadable<Value>,
    draft: HashMap<&'static str, Value>,
    selects: [widgets::SelectState; 6],
    saving: bool,
    error: Option<String>,
    focus: FocusHandle,
    task: Option<Task<()>>,
}

impl EventEmitter<ModeDefaultsEvent> for ModeDefaults {}

impl Focusable for ModeDefaults {
    fn focus_handle(&self, _: &gpui::App) -> FocusHandle {
        self.focus.clone()
    }
}

impl ModeDefaults {
    pub fn new(state: Entity<AppState>, mode: Mode, cx: &mut Context<Self>) -> Self {
        let mut view = Self {
            state,
            mode,
            defaults: Loadable::Loading,
            draft: HashMap::new(),
            selects: Default::default(),
            saving: false,
            error: None,
            focus: cx.focus_handle(),
            task: None,
        };
        view.load(cx);
        view
    }

    fn load(&mut self, cx: &mut Context<Self>) {
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            self.defaults = Loadable::Error("Engine not connected".into());
            return;
        };
        self.task = Some(cx.spawn(async move |this, cx| {
            let read = engine.client().call(methods::DROID_DEFAULTS, json!({})).await;
            this.update(cx, |view, cx| {
                view.defaults = match read {
                    Ok(defaults) => Loadable::Ready(defaults),
                    Err(error) => Loadable::Error(error.to_string()),
                };
                cx.notify();
            })
            .ok();
        }));
    }

    /// Factory's Confirm: save what changed, then back to where it opened.
    fn confirm(&mut self, cx: &mut Context<Self>) {
        if self.saving {
            return;
        }
        if self.draft.is_empty() {
            cx.emit(ModeDefaultsEvent::Close);
            return;
        }
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let patch = patch_from(&self.draft);
        self.saving = true;
        self.error = None;
        self.task = Some(cx.spawn(async move |this, cx| {
            let saved = engine
                .client()
                .call(methods::UPDATE_DROID_DEFAULTS, json!({ "patch": patch }))
                .await;
            this.update(cx, |view, cx| {
                view.saving = false;
                match saved {
                    Ok(_) => cx.emit(ModeDefaultsEvent::Close),
                    // Factory's `failedToUpdateModelDefaults`.
                    Err(_) => view.error = Some("Failed to update model defaults".into()),
                }
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    fn on_key(&mut self, event: &KeyDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        if event.keystroke.key == "escape" {
            cx.emit(ModeDefaultsEvent::Close);
            cx.stop_propagation();
        }
    }

    fn control(
        &self,
        ix: usize,
        row: &Row,
        defaults: &Value,
        models: &[ModelRow],
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let shown = current(row, &self.draft, defaults);
        let mut options = Vec::new();
        let mut values: Vec<Value> = Vec::new();
        match row.kind {
            Kind::Model { inherit } => {
                if let Some(inherit) = inherit {
                    options.push(widgets::SelectOption::new(inherit));
                    values.push(Value::Null);
                }
                for model in models {
                    options.push(widgets::SelectOption::new(model.name.clone()));
                    values.push(Value::String(model.id.clone()));
                }
            }
            Kind::Effort { model_row } => {
                let of = current(&rows(self.mode)[model_row], &self.draft, defaults)
                    .or_else(|| read(defaults, SESSION_MODEL));
                let efforts = of
                    .and_then(|id| models.iter().find(|m| m.id == id))
                    .map(|m| m.efforts.clone())
                    .unwrap_or_default();
                if efforts.is_empty() {
                    options.push(widgets::SelectOption::new("Model default"));
                    values.push(Value::Null);
                }
                for effort in efforts {
                    options.push(widgets::SelectOption::new(effort_label(&effort)));
                    values.push(Value::String(effort));
                }
            }
            Kind::Autonomy => {
                for level in Autonomy::ALL {
                    options.push(widgets::SelectOption::new(level_name(level)));
                    values.push(Value::String(level.wire().to_owned()));
                }
            }
        }
        let selected = values.iter().position(|v| v.as_str() == shown).unwrap_or(0);
        let key = row.key;
        widgets::select(
            SharedString::from(format!("mode-defaults-{ix}")),
            row.label,
            theme,
            move |view: &mut Self| &mut view.selects[ix],
        )
        .options(options, selected)
        .width(220.0)
        .on_select(move |view: &mut Self, picked, _, cx| {
            if let Some(value) = values.get(picked) {
                view.draft.insert(key, value.clone());
                cx.notify();
            }
        })
        .render(&self.selects[ix], cx)
        .into_any_element()
    }
}

impl Render for ModeDefaults {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        crate::toast::take_error(&mut self.error, cx);
        let theme = Theme::of(cx).for_popup();
        let note = |text: String| {
            div()
                .text_size(crate::typography::ui_rems(13.0))
                .text_color(theme.text_muted)
                .child(SharedString::from(text))
                .into_any_element()
        };
        let body: Vec<AnyElement> = match &self.defaults {
            Loadable::Idle | Loadable::Loading => vec![note("Loading defaults…".into())],
            // Factory's `composerDefaults.failedToLoadOrSave`.
            Loadable::Error(_) => vec![note("Failed to load or save defaults.".into())],
            Loadable::Ready(defaults) => {
                let defaults = defaults.clone();
                let models = models(&defaults);
                rows(self.mode)
                    .iter()
                    .enumerate()
                    .map(|(ix, row)| {
                        div()
                            .flex()
                            .flex_row()
                            .items_center()
                            .justify_between()
                            .gap(px(12.0))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .text_size(crate::typography::ui_rems(13.0))
                                    .text_color(theme.text_muted)
                                    .child(SharedString::from(row.label)),
                            )
                            .child(self.control(ix, row, &defaults, &models, &theme, cx))
                            .into_any_element()
                    })
                    .collect()
            }
        };
        popover::dialog_card(&theme)
            .id("mode-defaults")
            .key_context("ModeDefaults")
            .track_focus(&self.focus)
            .on_key_down(cx.listener(Self::on_key))
            .w(px(480.0))
            .gap(px(14.0))
            .child(popover::dialog_title(&theme, self.mode.title()))
            .children(body)
            .child(
                div()
                    .mt(px(4.0))
                    .flex()
                    .flex_row()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        popover::btn_ghost(&theme, "Back", "mode-defaults-back")
                            .id("mode-defaults-back")
                            .on_click(cx.listener(|_, _, _, cx| cx.emit(ModeDefaultsEvent::Close))),
                    )
                    .child(
                        popover::btn_primary(&theme, "Confirm")
                            .id("mode-defaults-confirm")
                            .on_click(cx.listener(|view, _, _, cx| view.confirm(cx))),
                    ),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_shows_the_orchestrator_until_it_has_its_own() {
        let defaults = json!({
            "modelId": "session",
            "missionOrchestratorModel": "orchestrator",
            "missionSettings": { "validationWorkerModel": "validator" },
        });
        let draft = HashMap::new();
        assert_eq!(current(&MISSION[2], &draft, &defaults), Some("orchestrator"));
        assert_eq!(current(&MISSION[4], &draft, &defaults), Some("validator"));
        assert_eq!(current(&MISSION[0], &draft, &json!({ "modelId": "session" })), Some("session"));
    }

    #[test]
    fn the_draft_saves_as_one_nested_patch() {
        let mut draft = HashMap::new();
        draft.insert(MISSION[0].key, json!("a"));
        draft.insert(MISSION[2].key, json!("b"));
        draft.insert(MISSION[3].key, json!("high"));
        assert_eq!(
            patch_from(&draft),
            json!({
                "missionOrchestratorModel": "a",
                "missionModelSettings": { "workerModel": "b", "workerReasoningEffort": "high" },
            })
        );
    }
}
