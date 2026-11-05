//! Settings → Droid: Droid's defaults for new sessions, the Factory desktop
//! app's Session defaults page (`sessionDefaultsSettings`, `specMode`,
//! compaction, mission orchestrator rows), read and saved through Droid's
//! daemon (`daemon.get_default_settings`, `daemon.update_session_defaults`),
//! as the desktop app does. Wording is Factory's.
//!
//! The mission rows are Factory's Mission Defaults (`missionDefaultsSettings`,
//! R:833146-833155).
//!
//! Factory's Workstream Defaults (remote delegation, environments, machines,
//! the orchestrator compaction budget) live on Factory's backend, which an
//! airgapped Droid has none of; they're not here (ranking: Tier XL).
use gpui::{
    AnyElement, Context, Entity, InteractiveElement, IntoElement, ParentElement, Render,
    SharedString, StatefulInteractiveElement, Styled, Task, Window, div, prelude::FluentBuilder, px,
};
use serde_json::{Value, json};
use zeron_proto::droid_session::Autonomy;
use zeron_rpc::methods;

use crate::{popover::Loadable, settings::widgets, state::AppState, theme::Theme};

/// The selects on the page, one state each.
#[derive(Default)]
struct Selects {
    model: widgets::SelectState,
    reasoning: widgets::SelectState,
    autonomy: widgets::SelectState,
    spec_model: widgets::SelectState,
    spec_reasoning: widgets::SelectState,
    orchestrator: widgets::SelectState,
    orchestrator_reasoning: widgets::SelectState,
    worker: widgets::SelectState,
    worker_reasoning: widgets::SelectState,
    validator: widgets::SelectState,
    validator_reasoning: widgets::SelectState,
}

pub struct DroidDefaultsPage {
    state: Entity<AppState>,
    defaults: Loadable<Value>,
    selects: Selects,
    scroll: widgets::PageScroll,
    error: Option<String>,
    task: Option<Task<()>>,
}

/// A model the defaults can name.
#[derive(Clone)]
pub(super) struct ModelRow {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) efforts: Vec<String>,
}

impl DroidDefaultsPage {
    pub fn new(state: Entity<AppState>, cx: &mut Context<Self>) -> Self {
        let mut page = Self {
            state,
            defaults: Loadable::Idle,
            selects: Selects::default(),
            scroll: widgets::PageScroll::default(),
            error: None,
            task: None,
        };
        page.call(None, cx);
        page
    }

    /// Read the defaults, or save `patch` and read them again.
    fn call(&mut self, patch: Option<Value>, cx: &mut Context<Self>) {
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        if matches!(self.defaults, Loadable::Idle) {
            self.defaults = Loadable::Loading;
        }
        self.task = Some(cx.spawn(async move |this, cx| {
            let saved = match patch {
                Some(patch) => engine
                    .client()
                    .call(methods::UPDATE_DROID_DEFAULTS, json!({ "patch": patch }))
                    .await
                    .map(drop)
                    .map_err(|e| e.to_string()),
                None => Ok(()),
            };
            let read = engine
                .client()
                .call(methods::DROID_DEFAULTS, json!({}))
                .await
                .map_err(|e| e.to_string());
            this.update(cx, |page, cx| {
                if let Err(error) = saved {
                    // Factory's words for a failed save.
                    page.error = Some(format!(
                        "Session defaults could not be saved. Check local settings and permissions, then retry. ({error})"
                    ));
                }
                match read {
                    Ok(defaults) => page.defaults = Loadable::Ready(defaults),
                    Err(error) if matches!(page.defaults, Loadable::Ready(_)) => page.error = Some(error),
                    Err(error) => page.defaults = Loadable::Error(error),
                }
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    fn save(&mut self, patch: Value, cx: &mut Context<Self>) {
        self.call(Some(patch), cx);
    }
}

/// What saving `key` sends: a dotted key is a nested setting
/// (`missionModelSettings.workerModel`, R:798353).
pub(super) fn patch_of(key: &str, value: Value) -> Value {
    match key.split_once('.') {
        Some((outer, inner)) => json!({ outer: { inner: value } }),
        None => json!({ key: value }),
    }
}

/// `patch` with `more` laid over it, nested settings kept together.
pub(super) fn merge_patch(patch: &mut Value, more: Value) {
    match (patch, more) {
        (Value::Object(patch), Value::Object(more)) => {
            for (key, value) in more {
                merge_patch(patch.entry(key).or_insert(Value::Null), value);
            }
        }
        (patch, more) => *patch = more,
    }
}

pub(super) fn models(defaults: &Value) -> Vec<ModelRow> {
    defaults["availableModels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let id = m["id"].as_str().filter(|s| !s.is_empty())?;
            let name = ["displayName", "name", "modelName"]
                .iter()
                .find_map(|k| m[*k].as_str().filter(|s| !s.is_empty()))
                .unwrap_or(id);
            let efforts = m["supportedReasoningEfforts"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|e| e.as_str().map(str::to_owned))
                .collect();
            Some(ModelRow {
                id: id.to_owned(),
                name: name.to_owned(),
                efforts,
            })
        })
        .collect()
}

/// A reasoning effort as Factory names it.
pub(super) fn effort_label(effort: &str) -> String {
    match effort {
        "xhigh" => "Extra high".into(),
        "none" | "off" => "Off".into(),
        other => {
            let mut chars = other.chars();
            chars.next().map(|c| c.to_uppercase().chain(chars).collect()).unwrap_or_default()
        }
    }
}

/// Factory's settings description per level (`autonomyLevelDescription`).
fn autonomy_description(level: Autonomy) -> &'static str {
    match level {
        Autonomy::Off => "Require approval for all actions",
        Autonomy::Low => "Allow file edits and read-only commands",
        Autonomy::Medium => "Allow reversible commands",
        Autonomy::High => "Allow all commands",
    }
}

pub(super) fn level_name(level: Autonomy) -> &'static str {
    match level {
        Autonomy::Off => "Off",
        Autonomy::Low => "Low",
        Autonomy::Medium => "Medium",
        Autonomy::High => "High",
    }
}

type Reach = fn(&mut DroidDefaultsPage) -> &mut widgets::SelectState;

impl DroidDefaultsPage {
    fn row(theme: &Theme, first: bool, title: &str, description: Option<&str>, control: AnyElement) -> AnyElement {
        widgets::card_row(theme, first)
            .flex()
            .flex_row()
            .items_center()
            .gap(px(16.0))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(widgets::row_title(theme, title.to_owned()))
                    .when_some(description, |el, d| {
                        el.child(
                            div()
                                .text_size(crate::typography::ui_rems(12.0))
                                .text_color(theme.text_muted)
                                .child(SharedString::from(d.to_owned())),
                        )
                    }),
            )
            .child(control)
            .into_any_element()
    }

    /// A model select: `none_label` offers "no model of its own" first.
    #[allow(clippy::too_many_arguments)]
    fn model_select(
        &self,
        theme: &Theme,
        id: &'static str,
        label: &'static str,
        reach: Reach,
        state: &widgets::SelectState,
        models: &[ModelRow],
        current: Option<&str>,
        none_label: Option<&'static str>,
        key: &'static str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut options = Vec::new();
        let mut ids: Vec<Option<String>> = Vec::new();
        if let Some(none) = none_label {
            options.push(widgets::SelectOption::new(none));
            ids.push(None);
        }
        for model in models {
            options.push(widgets::SelectOption::new(model.name.clone()));
            ids.push(Some(model.id.clone()));
        }
        let selected = ids.iter().position(|m| m.as_deref() == current).unwrap_or(0);
        widgets::select(id, label, theme, reach)
            .options(options, selected)
            .width(240.0)
            .on_select(move |page: &mut Self, ix, _, cx| {
                let value = ids.get(ix).cloned().flatten().map_or(Value::Null, Value::String);
                page.save(patch_of(key, value), cx);
            })
            .render(state, cx)
            .into_any_element()
    }
}

impl Render for DroidDefaultsPage {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        crate::toast::take_error(&mut self.error, cx);
        let theme = Theme::of(cx).for_settings_surface();
        let body: AnyElement = match &self.defaults {
            Loadable::Idle | Loadable::Loading => div()
                .mt(px(24.0))
                .text_color(theme.text_muted)
                .child(SharedString::from("Loading session defaults…"))
                .into_any_element(),
            Loadable::Error(error) => widgets::error_strip(&theme, format!("Droid's daemon: {error}")).into_any_element(),
            Loadable::Ready(defaults) => self.render_defaults(&defaults.clone(), &theme, cx),
        };
        div().id("droid-defaults-host").relative().size_full().child(
            div()
                .id("droid-defaults")
                .size_full()
                .overflow_y_scroll()
                .track_scroll(&self.scroll.scroll)
                .child(
                    widgets::page_column()
                        .child(widgets::page_header(&theme, "Session defaults", None))
                        .child(widgets::page_subtitle(&theme, "Model and behavior defaults for new sessions."))
                        .child(body),
                ),
        )
    }
}

impl DroidDefaultsPage {
    fn render_defaults(&mut self, defaults: &Value, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let models = models(defaults);
        let effort_of = |model: Option<&str>| -> Vec<String> {
            model
                .and_then(|id| models.iter().find(|m| m.id == id))
                .map(|m| m.efforts.clone())
                .unwrap_or_default()
        };
        let model = defaults["modelId"].as_str().map(str::to_owned);
        let spec_model = defaults["specModeModelId"].as_str().map(str::to_owned);
        let orchestrator = defaults["missionOrchestratorModel"].as_str().map(str::to_owned);
        let worker = defaults["missionSettings"]["workerModel"].as_str().map(str::to_owned);
        let validator = defaults["missionSettings"]["validationWorkerModel"].as_str().map(str::to_owned);

        let general = widgets::section_card(theme)
            .child(Self::row(
                theme,
                true,
                "Default model",
                None,
                self.model_select(theme, "droid-default-model", "Default model", |p| &mut p.selects.model, &self.selects.model, &models, model.as_deref(), None, "modelId", cx),
            ))
            .child(Self::row(
                theme,
                false,
                "Default reasoning level",
                None,
                self.effort_select(theme, "droid-default-reasoning", "Default reasoning level", |p| &mut p.selects.reasoning, &self.selects.reasoning, &effort_of(model.as_deref()), defaults["reasoningEffort"].as_str(), "reasoningEffort", false, cx),
            ))
            .child(Self::row(theme, false, "Default autonomy level", None, self.autonomy_select(theme, defaults, cx)));

        let spec = widgets::section_card(theme)
            .child(Self::row(
                theme,
                true,
                "Default spec mode model",
                None,
                self.model_select(theme, "droid-spec-model", "Default spec mode model", |p| &mut p.selects.spec_model, &self.selects.spec_model, &models, spec_model.as_deref(), Some("Same as the session"), "specModeModelId", cx),
            ))
            .child(Self::row(
                theme,
                false,
                "Default spec mode reasoning level",
                None,
                self.effort_select(theme, "droid-spec-reasoning", "Default spec mode reasoning level", |p| &mut p.selects.spec_reasoning, &self.selects.spec_reasoning, &effort_of(spec_model.as_deref().or(model.as_deref())), defaults["specModeReasoningEffort"].as_str(), "specModeReasoningEffort", true, cx),
            ));

        let threshold = defaults["compactionThresholdCheckEnabled"].as_bool().unwrap_or(true);
        let compaction = widgets::section_card(theme).child(Self::row(
            theme,
            true,
            "Enable threshold compaction",
            Some("When enabled, new sessions automatically compact after they cross the configured token threshold."),
            div()
                .id("droid-threshold-compaction")
                .cursor_pointer()
                .child(widgets::toggle_switch(theme, threshold, "droid-threshold-compaction-switch"))
                .on_click(cx.listener(move |page, _, _, cx| {
                    page.save(json!({ "compactionThresholdCheckEnabled": !threshold }), cx);
                }))
                .into_any_element(),
        ));

        let missions = widgets::section_card(theme)
            .child(Self::row(
                theme,
                true,
                "Orchestrator model",
                None,
                self.model_select(theme, "droid-orchestrator-model", "Orchestrator model", |p| &mut p.selects.orchestrator, &self.selects.orchestrator, &models, orchestrator.as_deref(), Some("Same as the session"), "missionOrchestratorModel", cx),
            ))
            .child(Self::row(
                theme,
                false,
                "Orchestrator reasoning level",
                None,
                self.effort_select(theme, "droid-orchestrator-reasoning", "Orchestrator reasoning level", |p| &mut p.selects.orchestrator_reasoning, &self.selects.orchestrator_reasoning, &effort_of(orchestrator.as_deref().or(model.as_deref())), defaults["missionOrchestratorReasoningEffort"].as_str(), "missionOrchestratorReasoningEffort", true, cx),
            ))
            .child(Self::row(
                theme,
                false,
                "Worker model",
                None,
                self.model_select(theme, "droid-worker-model", "Worker model", |p| &mut p.selects.worker, &self.selects.worker, &models, worker.as_deref(), None, "missionModelSettings.workerModel", cx),
            ))
            .child(Self::row(
                theme,
                false,
                "Worker reasoning level",
                None,
                self.effort_select(theme, "droid-worker-reasoning", "Worker reasoning level", |p| &mut p.selects.worker_reasoning, &self.selects.worker_reasoning, &effort_of(worker.as_deref().or(orchestrator.as_deref()).or(model.as_deref())), defaults["missionSettings"]["workerReasoningEffort"].as_str(), "missionModelSettings.workerReasoningEffort", false, cx),
            ))
            .child(Self::row(
                theme,
                false,
                "Validator model",
                None,
                self.model_select(theme, "droid-validator-model", "Validator model", |p| &mut p.selects.validator, &self.selects.validator, &models, validator.as_deref(), None, "missionModelSettings.validationWorkerModel", cx),
            ))
            .child(Self::row(
                theme,
                false,
                "Validator reasoning level",
                None,
                self.effort_select(theme, "droid-validator-reasoning", "Validator reasoning level", |p| &mut p.selects.validator_reasoning, &self.selects.validator_reasoning, &effort_of(validator.as_deref().or(orchestrator.as_deref()).or(model.as_deref())), defaults["missionSettings"]["validationWorkerReasoningEffort"].as_str(), "missionModelSettings.validationWorkerReasoningEffort", false, cx),
            ));

        div()
            .flex()
            .flex_col()
            .child(widgets::section(theme, "General", general))
            .child(widgets::section(theme, "Spec Mode", div().child(widgets::page_subtitle(theme, "Defaults used when planning sessions in spec mode.")).child(spec)))
            .child(widgets::section(theme, "Compaction", compaction))
            .child(widgets::section(theme, "Missions", missions))
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn effort_select(
        &self,
        theme: &Theme,
        id: &'static str,
        label: &'static str,
        reach: Reach,
        state: &widgets::SelectState,
        efforts: &[String],
        current: Option<&str>,
        key: &'static str,
        nullable: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut ids: Vec<Option<String>> = Vec::new();
        let mut options = Vec::new();
        if nullable || efforts.is_empty() {
            options.push(widgets::SelectOption::new("Model default"));
            ids.push(None);
        }
        for effort in efforts {
            options.push(widgets::SelectOption::new(effort_label(effort)));
            ids.push(Some(effort.clone()));
        }
        let selected = ids.iter().position(|e| e.as_deref() == current).unwrap_or(0);
        widgets::select(id, label, theme, reach)
            .options(options, selected)
            .width(180.0)
            .on_select(move |page: &mut Self, ix, _, cx| {
                let value = ids.get(ix).cloned().flatten().map_or(Value::Null, Value::String);
                page.save(patch_of(key, value), cx);
            })
            .render(state, cx)
            .into_any_element()
    }

    fn autonomy_select(&self, theme: &Theme, defaults: &Value, cx: &mut Context<Self>) -> AnyElement {
        let allowed: Vec<Autonomy> = match defaults["availableAutonomyLevels"].as_array() {
            Some(levels) => levels.iter().filter_map(|l| l.as_str().and_then(Autonomy::from_wire)).collect(),
            None => Autonomy::ALL.to_vec(),
        };
        let current = defaults["autonomyLevel"].as_str().and_then(Autonomy::from_wire);
        let options = allowed.iter().map(|level| {
            widgets::SelectOption::new(level_name(*level)).detail(autonomy_description(*level))
        });
        let selected = allowed.iter().position(|l| Some(*l) == current).unwrap_or(0);
        let reach: Reach = |p| &mut p.selects.autonomy;
        widgets::select("droid-default-autonomy", "Default autonomy level", theme, reach)
            .options(options, selected)
            .width(180.0)
            .menu_width(320.0)
            .on_select(move |page: &mut Self, ix, _, cx| {
                if let Some(level) = allowed.get(ix) {
                    page.save(json!({ "autonomyLevel": level.wire() }), cx);
                }
            })
            .render(&self.selects.autonomy, cx)
            .into_any_element()
    }
}
