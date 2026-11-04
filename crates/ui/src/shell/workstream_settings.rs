//! A workstream's settings dialog, opened from its Workstream tab, as the
//! Factory desktop app's "Workstream settings" (decided in
//! [`crate::harness::workstream_settings`]): the workstream's name (the
//! lead's title) and its models. A model pick is saved in the lead chat's
//! config and applied to the lead's session at once, as Factory's dialog
//! does (`updateSessionSettings`, R:1056486-1056505); while it saves the
//! models wait, and a refusal shows under them (`modelsError`).
use super::*;
use crate::harness::workstream_settings::{self as ws, Choice};

/// Which of the dialog's selects is open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Select {
    OrchestratorModel,
    OrchestratorReasoning,
    AgentModel,
    AgentReasoning,
}

#[derive(Debug, Default)]
pub(super) struct SettingsDialog {
    open: Option<Select>,
    /// The last rename was refused (`renameFailed`).
    rename_failed: bool,
    /// A model change is on its way to Droid (`isSavingModels`).
    saving: bool,
    /// Why the last model change was refused (`modelsError`).
    models_error: Option<String>,
}

impl Shell {
    pub(super) fn open_workstream_settings(&mut self, cx: &mut Context<Self>) {
        if let Some(view) = self.mission_v2.as_mut() {
            view.settings = Some(SettingsDialog::default());
        }
        cx.notify();
    }

    fn close_workstream_settings(&mut self, cx: &mut Context<Self>) {
        if self
            .chat_rename
            .as_ref()
            .is_some_and(|r| r.surface == ChatRenameSurface::WorkstreamSettings)
        {
            self.finish_rename_chat(true, cx);
        }
        if let Some(view) = self.mission_v2.as_mut() {
            view.settings = None;
        }
        cx.notify();
    }

    fn edit_workstream_name(&mut self, cx: &mut Context<Self>) {
        let Some(chat_id) = self.mission_v2.as_ref().map(|v| v.chat_id.clone()) else {
            return;
        };
        let current = self.workstream_name(&chat_id, cx);
        self.start_inline_rename(chat_id, ChatRenameSurface::WorkstreamSettings, current, None, cx);
    }

    fn workstream_name(&self, chat_id: &str, cx: &App) -> String {
        self.state
            .read(cx)
            .chats
            .iter()
            .find(|c| c.id == chat_id)
            .and_then(|c| c.title.clone())
            .unwrap_or_default()
    }

    /// The Name field's commit: an empty or unchanged name is dropped; a
    /// refused rename says so under the field.
    pub(super) fn rename_workstream(&mut self, chat_id: String, draft: String, cx: &mut Context<Self>) {
        let current = self.workstream_name(&chat_id, cx);
        let Some(title) = ws::name_to_save(&draft, &current) else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        if let Some(dialog) = self.mission_v2.as_mut().and_then(|v| v.settings.as_mut()) {
            dialog.rename_failed = false;
        }
        let params = serde_json::json!({ "op": "renameChat", "chatId": chat_id, "title": title });
        cx.spawn(async move |this, cx| {
            let failed = engine.client().call(methods::MUTATE, params).await.is_err();
            this.update(cx, |shell, cx| {
                if let Some(dialog) = shell.mission_v2.as_mut().and_then(|v| v.settings.as_mut()) {
                    dialog.rename_failed = failed;
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn toggle_settings_select(&mut self, select: Select, cx: &mut Context<Self>) {
        if let Some(dialog) = self.mission_v2.as_mut().and_then(|v| v.settings.as_mut())
            && !dialog.saving
        {
            dialog.open = (dialog.open != Some(select)).then_some(select);
        }
        cx.notify();
    }

    /// Save a pick into the lead chat's config, then apply it to the lead.
    fn pick_workstream_setting(&mut self, select: Select, value: Option<String>, cx: &mut Context<Self>) {
        if self.mission_v2.as_ref().and_then(|v| v.settings.as_ref()).is_some_and(|d| d.saving) {
            return;
        }
        self.composer.update(cx, |composer, cx| {
            composer.pickers().update(cx, |pickers, cx| {
                pickers.update_chat_config(cx, |config| {
                    let option = |config: &mut zeron_proto::ChatConfig, key: &str, value: Option<String>| match value {
                        Some(value) => {
                            config.model_options.insert(key.into(), serde_json::Value::String(value));
                        }
                        None => {
                            config.model_options.remove(key);
                        }
                    };
                    match select {
                        Select::OrchestratorModel => {
                            if value.is_some() {
                                config.model = value;
                            }
                        }
                        Select::OrchestratorReasoning => {
                            if let Some(level) = value.and_then(|v| serde_json::from_value(serde_json::json!(v)).ok()) {
                                config.reasoning = Some(level);
                            }
                        }
                        Select::AgentModel => {
                            option(config, zeron_proto::mission::WORKSTREAM_AGENT_MODEL_OPTION, value)
                        }
                        Select::AgentReasoning => {
                            option(config, zeron_proto::mission::WORKSTREAM_AGENT_REASONING_OPTION, value)
                        }
                    }
                });
                cx.notify();
            })
        });
        if let Some(dialog) = self.mission_v2.as_mut().and_then(|v| v.settings.as_mut()) {
            dialog.open = None;
        }
        self.apply_workstream_models(cx);
        cx.notify();
    }

    /// Send the lead chat's model picks to its session now.
    fn apply_workstream_models(&mut self, cx: &mut Context<Self>) {
        let Some((chat_id, session, device)) = self.droid_session_target(cx) else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let Some(config) = self
            .state
            .read(cx)
            .chats
            .iter()
            .find(|c| c.id == chat_id)
            .and_then(|c| c.config.clone())
        else {
            return;
        };
        let options = &config.model_options;
        let action = zeron_proto::droid_session::DroidSessionAction::ApplyWorkstreamModels {
            model: config.model.clone(),
            reasoning: config.reasoning,
            agent_model: zeron_proto::mission::workstream_agent_model(options).map(str::to_owned),
            agent_reasoning: zeron_proto::mission::workstream_agent_reasoning(options).map(str::to_owned),
        };
        let mut params = serde_json::json!({ "sessionId": session, "action": action });
        if let Some(device) = device {
            params["targetDeviceId"] = serde_json::json!(device);
        }
        if let Some(dialog) = self.mission_v2.as_mut().and_then(|v| v.settings.as_mut()) {
            dialog.saving = true;
            dialog.models_error = None;
        }
        cx.spawn(async move |this, cx| {
            let done = engine.client().call(methods::DROID_SESSION_ACTION, params).await;
            this.update(cx, |this, cx| {
                if let Some(dialog) = this.mission_v2.as_mut().and_then(|v| v.settings.as_mut()) {
                    dialog.saving = false;
                    // The daemon's reason when it gave one, else Factory's words.
                    dialog.models_error = done.err().map(|error| {
                        let error = error.to_string();
                        error
                            .split_once("Factory daemon: ")
                            .map(|(_, reason)| reason.trim().to_owned())
                            .filter(|reason| !reason.is_empty())
                            .unwrap_or_else(|| ws::MODEL_SAVE_FAILED.to_owned())
                    });
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// The dialog over the window, while open.
    pub(super) fn workstream_settings_overlay(
        &self,
        viewport: gpui::Size<Pixels>,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let chat_id = self.mission_v2_chat(cx)?;
        let view = self.mission_v2.as_ref().filter(|v| v.chat_id == chat_id)?;
        let dialog = view.settings.as_ref()?;
        let theme = Theme::of(cx).for_popup();
        let config = self
            .state
            .read(cx)
            .chats
            .iter()
            .find(|c| c.id == chat_id)
            .and_then(|c| c.config.clone());
        let lead_model = config.as_ref().and_then(|c| c.model.clone());
        let lead_effort = config.as_ref().and_then(|c| c.reasoning).map(ws::effort);
        let options = config.map(|c| c.model_options).unwrap_or_default();
        let agent_model = zeron_proto::mission::workstream_agent_model(&options).map(str::to_owned);
        let agent_effort = zeron_proto::mission::workstream_agent_reasoning(&options).map(str::to_owned);
        let models = &view.models;
        let selects = [
            (
                Select::OrchestratorModel,
                ws::ORCHESTRATOR_MODEL,
                ws::ORCHESTRATOR_MODEL_DESCRIPTION,
                ws::orchestrator_models(models),
                lead_model.clone(),
            ),
            (
                Select::OrchestratorReasoning,
                ws::ORCHESTRATOR_REASONING,
                ws::ORCHESTRATOR_REASONING_DESCRIPTION,
                ws::orchestrator_reasoning(models, lead_model.as_deref()),
                lead_effort.clone(),
            ),
            (
                Select::AgentModel,
                ws::AGENT_MODEL,
                ws::AGENT_MODEL_DESCRIPTION,
                ws::agent_models(models, lead_model.as_deref()),
                agent_model.clone(),
            ),
            (
                Select::AgentReasoning,
                ws::AGENT_REASONING,
                ws::AGENT_REASONING_DESCRIPTION,
                ws::agent_reasoning(models, agent_model.as_deref(), lead_model.as_deref(), lead_effort.as_deref()),
                agent_effort,
            ),
        ];
        let setting = |title: &'static str, description: &'static str, control: AnyElement| {
            div()
                .flex()
                .items_start()
                .justify_between()
                .gap(px(16.0))
                .py(px(10.0))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .child(div().text_size(crate::typography::ui_rems(13.0)).child(title))
                        .child(
                            div()
                                .text_size(crate::typography::ui_rems(12.0))
                                .text_color(theme.text_muted)
                                .whitespace_normal()
                                .child(description),
                        ),
                )
                .child(div().flex_none().w(px(240.0)).child(control))
        };
        let section = |label: &'static str| {
            div()
                .pt(px(12.0))
                .text_size(crate::typography::ui_rems(12.0))
                .font_weight(gpui::FontWeight::MEDIUM)
                .text_color(theme.text_faint)
                .child(label)
        };
        let name_control = match self.rename_input_for(&chat_id, ChatRenameSurface::WorkstreamSettings) {
            Some(input) => chat_title_editor("workstream-settings-name-editor".into(), input, &theme),
            None => div()
                .id("workstream-settings-name")
                .h(px(30.0))
                .px(px(10.0))
                .flex()
                .items_center()
                .rounded(px(8.0))
                .border_1()
                .border_color(if dialog.rename_failed { theme.danger } else { theme.border })
                .cursor_text()
                .text_size(crate::typography::ui_rems(13.0))
                .child(div().truncate().child(SharedString::from(self.workstream_name(&chat_id, cx))))
                .on_click(cx.listener(|this, _, _, cx| this.edit_workstream_name(cx)))
                .into_any_element(),
        };
        let name_control = div()
            .flex()
            .flex_col()
            .gap(px(4.0))
            .child(name_control)
            .when(dialog.rename_failed, |el| {
                el.child(
                    div()
                        .text_size(crate::typography::ui_rems(12.0))
                        .text_color(theme.danger)
                        .child(ws::RENAME_FAILED),
                )
            })
            .into_any_element();
        let mut body = div()
            .flex()
            .flex_col()
            .child(section(ws::GENERAL))
            .child(setting(ws::NAME, ws::NAME_DESCRIPTION, name_control))
            .child(section(ws::MODELS));
        for (select, title, description, choices, value) in selects {
            let control = self.render_settings_select(select, dialog.open == Some(select), &choices, value, &theme, cx);
            let control = div().when(dialog.saving, |el| el.opacity(0.5)).child(control).into_any_element();
            body = body.child(setting(title, description, control));
        }
        if let Some(error) = dialog.models_error.clone() {
            body = body.child(
                div()
                    .text_size(crate::typography::ui_rems(12.0))
                    .text_color(theme.danger)
                    .whitespace_normal()
                    .child(SharedString::from(error)),
            );
        }
        let card = popover::popover_card(&theme)
            .id("workstream-settings")
            .w(px(620.0))
            .p(px(20.0))
            .flex()
            .flex_col()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_size(crate::typography::ui_rems(15.0))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .child(ws::TITLE),
                    )
                    .child(
                        div()
                            .id("workstream-settings-close")
                            .size(px(26.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(6.0))
                            .cursor_pointer()
                            .hover(|style| style.bg(theme.glass_hover()))
                            .child(icon(icons::CLOSE).size(px(14.0)).text_color(theme.text_muted))
                            .on_click(cx.listener(|this, _, _, cx| this.close_workstream_settings(cx))),
                    ),
            )
            .child(body)
            .on_mouse_down_out(cx.listener(|this, _, _, cx| this.close_workstream_settings(cx)));
        Some(popover::modal("workstream-settings-overlay", viewport, card.into_any_element()))
    }

    fn render_settings_select(
        &self,
        select: Select,
        open: bool,
        choices: &[Choice],
        value: Option<String>,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let shown = ws::shown(choices, value.as_deref());
        let trigger = div()
            .id(SharedString::from(format!("workstream-settings-{select:?}")))
            .h(px(30.0))
            .px(px(10.0))
            .flex()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .rounded(px(8.0))
            .border_1()
            .border_color(theme.border)
            .cursor_pointer()
            .hover(|style| style.bg(theme.glass_hover()))
            .text_size(crate::typography::ui_rems(13.0))
            .child(div().min_w_0().truncate().child(SharedString::from(shown)))
            .child(icon(icons::ALT_ARROW_DOWN).size(px(12.0)).text_color(theme.text_muted))
            .on_click(cx.listener(move |this, _, _, cx| this.toggle_settings_select(select, cx)));
        let mut root = div().flex().flex_col().gap(px(4.0)).child(trigger);
        if open {
            let list = div()
                .id(SharedString::from(format!("workstream-settings-{select:?}-list")))
                .max_h(px(220.0))
                .overflow_y_scroll()
                .rounded(px(8.0))
                .border_1()
                .border_color(theme.border)
                .py(px(4.0))
                .children(choices.iter().enumerate().map(|(ix, choice)| {
                    let picked = choice.value == value;
                    let pick = choice.value.clone();
                    div()
                        .id(SharedString::from(format!("workstream-settings-{select:?}-{ix}")))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(8.0))
                        .px(px(10.0))
                        .py(px(5.0))
                        .cursor_pointer()
                        .hover(|style| style.bg(theme.glass_hover()))
                        .text_size(crate::typography::ui_rems(12.5))
                        .text_color(if picked { theme.text } else { theme.text_muted })
                        .child(div().min_w_0().truncate().child(SharedString::from(choice.label.clone())))
                        .when(picked, |el| el.child(icon(icons::CHECK).size(px(12.0)).text_color(theme.text_muted)))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.pick_workstream_setting(select, pick.clone(), cx)
                        }))
                }));
            root = root.child(list);
        }
        root.into_any_element()
    }
}
