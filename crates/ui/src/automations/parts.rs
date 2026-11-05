//! Small pieces every Automations screen draws with, in Zeron's look: the
//! status colours, labels, chips, fields and the model / reasoning pickers.
use gpui::{
    AnyElement, Context, Hsla, InteractiveElement, IntoElement, ParentElement, SharedString,
    StatefulInteractiveElement, Styled, div, prelude::FluentBuilder as _, px,
};

use super::model::Tone;
use super::page::{AutomationsPage, Field, Select};
use crate::harness::workstream_settings::{self as choices, Choice};
use crate::icons::{self, icon};
use crate::theme::Theme;

pub fn tone_color(tone: Tone, theme: &Theme) -> Hsla {
    match tone {
        Tone::Info => theme.accent,
        Tone::Neutral => theme.text_faint,
        Tone::Warning => theme.warning,
        Tone::Error => theme.danger,
        Tone::Success => theme.success,
    }
}

/// A small label over a value or field, in Zeron's type as the Missions
/// table's headers draw it. Factory's are mono uppercase ("SCHEDULE"); the
/// user chose Zeron's type here (deviation 70).
pub fn label(text: impl Into<SharedString>, theme: &Theme) -> gpui::Div {
    div()
        .text_size(crate::typography::ui_rems(12.0))
        .font_weight(gpui::FontWeight::MEDIUM)
        .text_color(theme.text_muted)
        .child(text.into())
}

pub fn dot(color: Hsla) -> gpui::Div {
    div().flex_none().size(px(6.0)).rounded_full().bg(color)
}

/// A pill with a dot ("● Active", "● Run failed").
pub fn chip(label: impl Into<SharedString>, color: Hsla) -> gpui::Div {
    div()
        .flex_none()
        .h(px(22.0))
        .px(px(8.0))
        .rounded_full()
        .flex()
        .items_center()
        .gap(px(6.0))
        .bg(color.opacity(0.12))
        .text_size(crate::typography::ui_rems(11.5))
        .text_color(color)
        .child(dot(color))
        .child(label.into())
}

pub fn muted(text: impl Into<SharedString>, theme: &Theme) -> gpui::Div {
    div()
        .whitespace_normal()
        .text_size(crate::typography::ui_rems(12.0))
        .text_color(theme.text_muted)
        .child(text.into())
}

/// A bordered input box holding `field`; `tall` for the prompt fields.
pub fn input(field: &Field, tall: bool, theme: &Theme) -> gpui::Div {
    div()
        .w_full()
        .when(tall, |el| el.min_h(px(96.0)).py(px(8.0)))
        .when(!tall, |el| el.h(px(34.0)).flex().items_center())
        .px(px(10.0))
        .rounded(px(8.0))
        .border_1()
        .border_color(theme.border)
        .bg(theme.input_glass_bg())
        .text_size(crate::typography::ui_rems(13.0))
        .cursor_text()
        .child(field.input.clone())
}

/// A labelled field: label, input, then a helper line.
pub fn labelled(
    label: &'static str,
    field: &Field,
    tall: bool,
    help: Option<SharedString>,
    error: Option<&'static str>,
    theme: &Theme,
) -> gpui::Div {
    div()
        .flex()
        .flex_col()
        .gap(px(6.0))
        .child(self::label(label, theme))
        .child(input(field, tall, theme).when(error.is_some(), |el| el.border_color(theme.danger)))
        .children(help.map(|help| muted(help, theme)))
        .children(error.map(|error| {
            div()
                .text_size(crate::typography::ui_rems(12.0))
                .text_color(theme.danger)
                .child(error)
        }))
}

/// A card with a border, the page's grouping surface.
pub fn card(theme: &Theme) -> gpui::Div {
    div()
        .rounded(px(12.0))
        .border_1()
        .border_color(theme.border)
        .bg(crate::theme::ink(0.02))
}

/// The model choices: Default, then Droid's models.
pub fn model_choices(models: &[zeron_proto::Model]) -> Vec<Choice> {
    std::iter::once(Choice { value: None, label: "Default".into() })
        .chain(choices::orchestrator_models(models))
        .collect()
}

/// The reasoning choices for `model`: Default, then what it offers.
pub fn reasoning_choices(models: &[zeron_proto::Model], model: Option<&str>) -> Vec<Choice> {
    std::iter::once(Choice { value: None, label: "Default".into() })
        .chain(choices::orchestrator_reasoning(models, model))
        .collect()
}

impl AutomationsPage {
    /// A picker for the edit form or the wizard: `which` names it,
    /// `on_pick` stores the choice.
    pub(super) fn picker(
        &self,
        id: &'static str,
        which: Select,
        open: bool,
        options: Vec<Choice>,
        value: Option<String>,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let shown = options
            .iter()
            .find(|c| c.value == value)
            .map(|c| c.label.clone())
            .unwrap_or_else(|| value.clone().unwrap_or_else(|| "Default".into()));
        let trigger = div()
            .id(SharedString::from(format!("{id}-trigger")))
            .h(px(30.0))
            .px(px(10.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .rounded(px(8.0))
            .border_1()
            .border_color(theme.border)
            .cursor_pointer()
            .hover(|style| style.bg(theme.glass_hover()))
            .text_size(crate::typography::ui_rems(12.5))
            .child(div().min_w_0().truncate().child(SharedString::from(shown)))
            .child(icon(icons::ALT_ARROW_DOWN).size(px(12.0)).text_color(theme.text_muted))
            .on_click(cx.listener(move |page, _, _, cx| {
                page.toggle_select(which, cx);
            }));
        let mut root = div().flex().flex_col().gap(px(4.0)).child(trigger);
        if open {
            root = root.child(
                div()
                    .id(SharedString::from(format!("{id}-list")))
                    .max_h(px(220.0))
                    .min_w(px(220.0))
                    .overflow_y_scroll()
                    .rounded(px(8.0))
                    .border_1()
                    .border_color(theme.border)
                    .bg(theme.glass())
                    .py(px(4.0))
                    .children(options.into_iter().enumerate().map(|(ix, choice)| {
                        let picked = choice.value == value;
                        let pick = choice.value.clone();
                        div()
                            .id(SharedString::from(format!("{id}-{ix}")))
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
                            .child(div().min_w_0().truncate().child(SharedString::from(choice.label)))
                            .when(picked, |el| el.child(icon(icons::CHECK).size(px(12.0)).text_color(theme.text_muted)))
                            .on_click(cx.listener(move |page, _, _, cx| page.pick(which, pick.clone(), cx)))
                    })),
            );
        }
        root.into_any_element()
    }

    fn toggle_select(&mut self, which: Select, cx: &mut Context<Self>) {
        let open = |slot: &mut Option<Select>| *slot = if *slot == Some(which) { None } else { Some(which) };
        if let Some(form) = self.edit.as_mut() {
            open(&mut form.open_select);
        } else if let Some(wizard) = self.wizard.as_mut() {
            open(&mut wizard.open_select);
        }
        cx.notify();
    }

    fn pick(&mut self, which: Select, value: Option<String>, cx: &mut Context<Self>) {
        let apply = |model: &mut Option<String>, reasoning: &mut Option<String>, slot: &mut Option<Select>| {
            match which {
                Select::Model => {
                    if *model != value {
                        *reasoning = None;
                    }
                    *model = value.clone();
                }
                Select::Reasoning => *reasoning = value.clone(),
            }
            *slot = None;
        };
        if let Some(form) = self.edit.as_mut() {
            apply(&mut form.model, &mut form.reasoning, &mut form.open_select);
        } else if let Some(wizard) = self.wizard.as_mut() {
            apply(&mut wizard.model, &mut wizard.reasoning, &mut wizard.open_select);
        }
        cx.notify();
    }
}
