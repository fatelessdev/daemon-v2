//! Templates (`automationMarketplace*`, R:547655-547957) and the wizard
//! (`createAutomationCoreV2`, R:775060-777363): the hero with Create with
//! Droid and How automations work, the search, Popular use cases and Start
//! from scratch; a card opens the five steps, ending in Create with session.
use gpui::{
    AnyElement, Context, InteractiveElement, IntoElement, ParentElement, SharedString,
    StatefulInteractiveElement, Styled, div, prelude::FluentBuilder as _, px,
};

use super::page::{AutomationsPage, Dialog, Select, Step};
use super::templates::{self, Template};
use super::{parts, schedule};
use crate::icons::{self, icon};
use crate::popover;
use crate::theme::Theme;

impl AutomationsPage {
    pub(super) fn render_templates(&mut self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let query = self.template_search.text(cx);
        let use_cases: Vec<Template> = templates::USE_CASES.into_iter().filter(|t| templates::matches(t, &query)).collect();
        let scratch: Vec<Template> = templates::FROM_SCRATCH.into_iter().filter(|t| templates::matches(t, &query)).collect();
        let hero = parts::card(theme)
            .p(px(28.0))
            .bg(theme.accent.opacity(0.08))
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(
                div()
                    .max_w(px(520.0))
                    .text_size(crate::typography::ui_rems(26.0))
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .child("Automate the work that keeps coming back"),
            )
            .child(
                div()
                    .max_w(px(620.0))
                    .whitespace_normal()
                    .text_size(crate::typography::ui_rems(13.5))
                    .text_color(theme.text_muted)
                    .child("Start from a proven use case or describe your own. Droid sets it up with you, then runs it every time its trigger fires."),
            )
            .child(
                div()
                    .mt(px(8.0))
                    .flex()
                    .gap(px(8.0))
                    .child(
                        popover::btn_primary(theme, "Create with Droid")
                            .id("templates-create-with-droid")
                            .on_click(cx.listener(|page, _, _, cx| page.open_create_with_droid(cx))),
                    )
                    .child(
                        popover::btn_ghost(theme, "How automations work", "templates-how")
                            .id("templates-how")
                            .on_click(cx.listener(|page, _, _, cx| {
                                page.dialog = Some(Dialog::Welcome(0));
                                cx.notify();
                            })),
                    ),
            );
        let card = |template: Template, glyph: &'static str, cx: &mut Context<Self>| {
            parts::card(theme)
                .id(SharedString::from(format!("template-{}", template.id)))
                .flex_1()
                .min_w_0()
                .p(px(18.0))
                .flex()
                .flex_col()
                .gap(px(6.0))
                .cursor_pointer()
                .hover(|style| style.bg(theme.glass_hover()))
                .on_click(cx.listener(move |page, _, _, cx| page.start_wizard(template, cx)))
                .child(icon(glyph).size(px(16.0)).text_color(theme.text_muted))
                .child(
                    div()
                        .mt(px(10.0))
                        .text_size(crate::typography::ui_rems(13.5))
                        .font_weight(gpui::FontWeight::MEDIUM)
                        .child(template.name),
                )
                .child(parts::muted(template.description, theme))
        };
        let section = |title: String, about: &'static str| {
            div()
                .mt(px(26.0))
                .flex()
                .flex_col()
                .gap(px(4.0))
                .child(
                    div()
                        .font_family(theme.font_mono.clone())
                        .text_size(crate::typography::ui_rems(12.0))
                        .text_color(theme.text)
                        .child(SharedString::from(title)),
                )
                .child(parts::muted(about, theme))
        };
        let grid = |cards: Vec<AnyElement>| {
            let mut row = div().mt(px(14.0)).flex().gap(px(14.0)).items_stretch();
            let count = cards.len();
            row = row.children(cards);
            for _ in count..3 {
                row = row.child(div().flex_1());
            }
            row
        };
        let use_case_cards: Vec<AnyElement> = use_cases.into_iter().map(|t| card(t, icons::REFRESH, cx).into_any_element()).collect();
        let scratch_cards: Vec<AnyElement> = scratch.into_iter().map(|t| card(t, icons::CALENDAR, cx).into_any_element()).collect();
        let none = use_case_cards.is_empty() && scratch_cards.is_empty();
        div()
            .child(self.render_crumbs(&[("Automations", true)], "Templates", theme, cx))
            .child(div().mt(px(20.0)).max_w(px(1000.0)).child(hero))
            .child(
                div()
                    .mt(px(22.0))
                    .w(px(340.0))
                    .h(px(34.0))
                    .px(px(10.0))
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .rounded(px(8.0))
                    .border_1()
                    .border_color(theme.border)
                    .bg(theme.input_glass_bg())
                    .child(icon(icons::MAGNIFER).size(px(13.0)).text_color(theme.text_faint))
                    .child(div().flex_1().min_w_0().text_size(crate::typography::ui_rems(13.0)).child(self.template_search.input.clone())),
            )
            .when(none, |el| {
                el.child(
                    div()
                        .mt(px(24.0))
                        .flex()
                        .flex_col()
                        .gap(px(10.0))
                        .child(parts::muted(format!("No templates match “{}”.", query.trim()), theme))
                        .child(parts::muted("Describe it to Droid instead, and it sets the automation up with you.", theme))
                        .child(
                            popover::btn_ghost(theme, "Describe it to Droid", "templates-describe")
                                .id("templates-describe")
                                .on_click(cx.listener(|page, _, _, cx| page.open_create_with_droid(cx))),
                        ),
                )
            })
            .when(!use_case_cards.is_empty(), |el| {
                let count = use_case_cards.len();
                el.child(section(
                    format!("Popular use cases · {count}"),
                    "Jobs teams automate most, with the prompt and trigger filled in. Point one at your repositories and channels, then turn it on.",
                ))
                .child(grid(use_case_cards))
            })
            .when(!scratch_cards.is_empty(), |el| {
                el.child(section("Start from scratch".into(), "Pick a trigger and write the prompt yourself."))
                    .child(grid(scratch_cards))
            })
            .into_any_element()
    }

    /// The wizard: a stepper, the step's form (about 850px), then Cancel ·
    /// Back · Next / Create with session.
    pub(super) fn render_wizard(&mut self, template: Template, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let Some(wizard) = self.wizard.as_ref() else {
            return div().into_any_element();
        };
        let step = wizard.step;
        let creating = wizard.creating;
        let tried = wizard.tried;
        let error = tried.then(|| self.step_error(step, cx)).flatten();
        let stepper = div()
            .mt(px(20.0))
            .pb(px(16.0))
            .border_b_1()
            .border_color(theme.border)
            .flex()
            .items_center()
            .justify_center()
            .gap(px(12.0))
            .children(Step::ALL.into_iter().enumerate().flat_map(|(ix, s)| {
                let on = s == step;
                let done = s < step;
                let number = div()
                    .size(px(18.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(5.0))
                    .font_family(theme.font_mono.clone())
                    .text_size(crate::typography::ui_rems(11.0))
                    .bg(if on { theme.accent } else { theme.glass_hover() })
                    .text_color(if on { theme.on_accent } else if done { theme.text } else { theme.text_muted })
                    .child(SharedString::from((ix + 1).to_string()));
                let item = div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .text_size(crate::typography::ui_rems(12.5))
                    .text_color(if on { theme.text } else { theme.text_muted })
                    .child(number)
                    .child(s.label())
                    .into_any_element();
                let rule = (ix + 1 < Step::ALL.len()).then(|| div().w(px(40.0)).h(px(1.0)).bg(theme.border).into_any_element());
                std::iter::once(item).chain(rule)
            }));
        let body = self.render_step(step, error, theme, cx);
        let last = step == Step::Additional;
        let footer = div()
            .mt(px(32.0))
            .pt(px(16.0))
            .border_t_1()
            .border_color(theme.border)
            .flex()
            .items_center()
            .justify_between()
            .child(
                popover::btn_ghost(theme, "Cancel", "wizard-cancel")
                    .id("wizard-cancel")
                    .on_click(cx.listener(|page, _, _, cx| {
                        page.wizard = None;
                        page.show(super::page::Screen::Templates, cx);
                    })),
            )
            .child(
                div()
                    .flex()
                    .gap(px(8.0))
                    .when(step != Step::Name, |el| {
                        el.child(
                            popover::btn_ghost(theme, "Back", "wizard-back")
                                .id("wizard-back")
                                .on_click(cx.listener(|page, _, _, cx| page.wizard_back(cx))),
                        )
                    })
                    .child(
                        popover::btn_primary(
                            theme,
                            if creating {
                                "Creating..."
                            } else if last {
                                "Create with session"
                            } else {
                                "Next"
                            },
                        )
                        .id("wizard-next")
                        .when(creating, |el| el.opacity(0.5))
                        .when(!creating, |el| el.on_click(cx.listener(|page, _, _, cx| page.wizard_next(cx)))),
                    ),
            );
        div()
            .child(self.render_crumbs(&[("Automations", true), ("Templates", true)], template.wizard_title, theme, cx))
            .child(stepper)
            .child(div().mt(px(40.0)).mx_auto().w(px(850.0)).max_w_full().child(body).child(footer))
            .into_any_element()
    }

    fn render_step(&mut self, step: Step, error: Option<&'static str>, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        // Each step's heading and its line (`createAutomationCoreV2`; the
        // Name and Where steps have none).
        let heading = |title: &'static str, about: Option<&'static str>| {
            div()
                .mb(px(18.0))
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(div().text_size(crate::typography::ui_rems(18.0)).font_weight(gpui::FontWeight::MEDIUM).child(title))
                .children(about.map(|about| parts::muted(about, theme)))
        };
        let (model, reasoning, open) = match self.wizard.as_ref() {
            Some(w) => (w.model.clone(), w.reasoning.clone(), w.open_select),
            None => return div().into_any_element(),
        };
        let models = self.models.clone();
        let pickers = (step == Step::Instructions).then(|| {
            let model_picker = self.picker("wizard-model", Select::Model, open == Some(Select::Model), parts::model_choices(&models), model.clone(), theme, cx);
            let reasoning_picker = self.picker(
                "wizard-reasoning",
                Select::Reasoning,
                open == Some(Select::Reasoning),
                parts::reasoning_choices(&models, model.as_deref()),
                reasoning,
                theme,
                cx,
            );
            (model_picker, reasoning_picker)
        });
        let Some(wizard) = self.wizard.as_ref() else {
            return div().into_any_element();
        };
        let column = div().flex().flex_col().gap(px(18.0));
        match step {
            Step::Name => column
                .child(heading("Name your automation", None))
                .child(parts::labelled("NAME", &wizard.name, false, None, error.filter(|e| e.starts_with("Add")), theme))
                .child(parts::labelled(
                    "DESCRIPTION",
                    &wizard.description,
                    false,
                    Some("Short summary shown in the automation list".into()),
                    error.filter(|e| e.starts_with("Description")),
                    theme,
                ))
                .into_any_element(),
            Step::Schedule => {
                let text = wizard.schedule.text(cx);
                let preview = schedule::preview(&text);
                let shown_error = error.or_else(|| (!text.trim().is_empty() && preview.is_none()).then_some(schedule::INPUT_ERROR));
                column
                    .child(heading("When should this run?", Some("Use plain words or a cron expression.")))
                    .child(parts::labelled("FREQUENCY", &wizard.schedule, false, preview.map(SharedString::from), shown_error, theme))
                    .into_any_element()
            }
            Step::Where => column
                .child(heading("Where should it run?", None))
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        .child(parts::caps("RUN ON", theme))
                        .child(
                            div()
                                .h(px(34.0))
                                .px(px(10.0))
                                .flex()
                                .items_center()
                                .gap(px(8.0))
                                .rounded(px(8.0))
                                .border_1()
                                .border_color(theme.border)
                                .text_size(crate::typography::ui_rems(13.0))
                                .child(parts::dot(theme.success))
                                .child("This machine"),
                        ),
                )
                .into_any_element(),
            Step::Instructions => {
                let (model_picker, reasoning_picker) = pickers.expect("instructions step");
                column
                    .child(heading("What should Droid do each run?", None))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(6.0))
                            .child(parts::caps("INSTRUCTIONS", theme))
                            .child(parts::input(&wizard.prompt, true, theme).when(error.is_some(), |el| el.border_color(theme.danger)))
                            .children(error.map(|e| div().text_size(crate::typography::ui_rems(12.0)).text_color(theme.danger).child(e))),
                    )
                    .child(
                        div()
                            .flex()
                            .items_start()
                            .gap(px(16.0))
                            .child(div().flex().flex_col().gap(px(6.0)).child(parts::caps("MODEL", theme)).child(model_picker))
                            .child(div().flex().flex_col().gap(px(6.0)).child(parts::caps("REASONING", theme)).child(reasoning_picker)),
                    )
                    .into_any_element()
            }
            Step::Additional => column
                .child(heading("Additional settings", Some("Fine-tune how this automation runs. Everything here has a sensible default.")))
                .child(parts::labelled(
                    "WORKING DIRECTORY",
                    &wizard.working_directory,
                    false,
                    Some("When set, scheduled runs execute from this directory so they can use that project's skills, repo, and relative paths. Leave blank to run from Droid's default automation folder.".into()),
                    None,
                    theme,
                ))
                .child(parts::labelled(
                    "VISUALIZATION",
                    &wizard.visualization,
                    true,
                    Some("Droid builds a dashboard for each run from this description.".into()),
                    None,
                    theme,
                ))
                .child(parts::labelled("MEMORY & EVOLUTION", &wizard.memory, true, None, None, theme))
                .into_any_element(),
        }
    }
}
