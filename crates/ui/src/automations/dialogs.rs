//! The dialogs over the Automations page, in Factory's words: Delete
//! (`automationsListModalsV2`), the setup's Attention, Create with Droid
//! (`createWithDroidModal`, R:560209), Review & Improve
//! (`improveAutomationModalCoreV2`) and the welcome cards.
use gpui::{
    AnyElement, Context, InteractiveElement, IntoElement, ParentElement,
    StatefulInteractiveElement, Styled, div, prelude::FluentBuilder as _, px,
};

use super::page::{AutomationsPage, Dialog, Screen};
use super::{parts, welcome};
use crate::popover;
use crate::theme::Theme;

/// Create with Droid's examples (`iSd`, `constants.createWithDroidSuggestions`).
const SUGGESTIONS: [&str; 3] = [
    "Every weekday at 9am, summarize the pull requests merged yesterday and post the digest to #eng-updates.",
    "When Sentry reports a new error, find the likely cause and open a draft pull request with a fix.",
    "Every Monday, check our dependencies for security advisories and open pull requests to upgrade the affected ones.",
];

/// The new session's draft (`v6d`, `constants.createWithDroidPrompt`).
pub fn create_with_droid_draft(name: &str, description: &str) -> String {
    let opening = if name.is_empty() {
        "Create an automation with Factory.".to_owned()
    } else {
        format!("Create an automation with Factory named \"{name}\".")
    };
    [
        opening,
        format!("What it should do: {description}"),
        "Before you create it, ask me for anything you still need, including what should trigger it: a schedule runs the prompt on a cadence, and a webhook runs it whenever an external service POSTs to a receiver URL that is minted for the automation.".to_owned(),
    ]
    .join("\n\n")
}

impl AutomationsPage {
    pub(super) fn render_dialog(&mut self, viewport: gpui::Size<gpui::Pixels>, cx: &mut Context<Self>) -> Option<AnyElement> {
        let dialog = self.dialog.clone()?;
        let theme = Theme::of(cx).for_popup();
        let card = match dialog {
            Dialog::Delete(row) => {
                let name = row.name.clone();
                popover::dialog_card(&theme)
                    .child(popover::dialog_title(&theme, "Delete automation"))
                    .child(div().mt(px(6.0)).child(popover::dialog_body(
                        &theme,
                        format!("Are you sure you want to delete \"{name}\"? This will permanently remove the automation and all its files."),
                    )))
                    .child(self.dialog_buttons(
                        "Cancel",
                        popover::btn_danger(&theme, "Delete")
                            .id("automation-delete-confirm")
                            .on_click(cx.listener(move |page, _, _, cx| page.delete(&row, cx)))
                            .into_any_element(),
                        &theme,
                        cx,
                    ))
                    .into_any_element()
            }
            Dialog::Attention(row) => {
                let session = row.pending.as_ref().and_then(|p| p.session_id.clone());
                popover::dialog_card(&theme)
                    .child(popover::dialog_title(&theme, "Attention"))
                    .child(div().mt(px(6.0)).child(popover::dialog_body(&theme, "The setup session requires your response to proceed.")))
                    .child(self.dialog_buttons(
                        "Dismiss",
                        popover::btn_primary(&theme, "Go to session")
                            .id("automation-attention-go")
                            .when_some(session, |el, session| {
                                el.on_click(cx.listener(move |page, _, _, cx| {
                                    page.dialog = None;
                                    page.go_to_session(session.clone(), None, cx)
                                }))
                            })
                            .into_any_element(),
                        &theme,
                        cx,
                    ))
                    .into_any_element()
            }
            Dialog::CreateWithDroid => self.render_create_with_droid(&theme, cx)?,
            Dialog::Improve(row) => self.render_improve(row, &theme, cx)?,
            Dialog::Welcome(step) => self.render_welcome(step, &theme, cx),
        };
        let card = div()
            .on_key_down(cx.listener(|page, event: &gpui::KeyDownEvent, window, cx| {
                if event.keystroke.key == "escape" {
                    page.close_dialog(cx);
                    window.prevent_default();
                    cx.stop_propagation();
                }
            }))
            .on_mouse_down_out(cx.listener(|page, _, _, cx| page.close_dialog(cx)))
            .child(card);
        Some(popover::modal("automations-dialog", viewport, card.into_any_element()))
    }

    fn dialog_buttons(&self, cancel: &'static str, primary: AnyElement, theme: &Theme, cx: &mut Context<Self>) -> gpui::Div {
        div()
            .mt(px(16.0))
            .flex()
            .justify_end()
            .gap(px(8.0))
            .child(
                popover::btn_ghost(theme, cancel, "automations-dialog-cancel")
                    .id("automations-dialog-cancel")
                    .on_click(cx.listener(|page, _, _, cx| page.close_dialog(cx))),
            )
            .child(primary)
    }

    fn render_create_with_droid(&mut self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let form = self.droid.as_ref()?;
        let ready = !form.description.text(cx).trim().is_empty();
        let examples = SUGGESTIONS.iter().enumerate().map(|(ix, text)| {
            div()
                .id(("create-with-droid-example", ix))
                .px(px(10.0))
                .py(px(6.0))
                .rounded(px(8.0))
                .border_1()
                .border_color(theme.border)
                .cursor_pointer()
                .hover(|style| style.bg(theme.glass_hover()))
                .whitespace_normal()
                .text_size(crate::typography::ui_rems(12.0))
                .text_color(theme.text_muted)
                .on_click(cx.listener(move |page, _, _, cx| page.fill_droid_example(text, cx)))
                .child(*text)
        });
        Some(
            popover::popover_card(theme)
                .id("create-with-droid")
                .w(px(560.0))
                .p(px(22.0))
                .flex()
                .flex_col()
                .gap(px(14.0))
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(4.0))
                        .child(parts::label("New automation", theme))
                        .child(div().text_size(crate::typography::ui_rems(17.0)).font_weight(gpui::FontWeight::MEDIUM).child("Create with Droid"))
                        .child(parts::muted(
                            "Describe the job in your own words. Droid asks what it needs, picks the trigger with you, and sets the automation up in chat.",
                            theme,
                        )),
                )
                .child(parts::labelled("Name", &form.name, false, Some("Optional. Droid suggests one if you leave it blank.".into()), None, theme))
                .child(parts::labelled(
                    "What should it do?",
                    &form.description,
                    true,
                    Some("Say what should start it and where the result should go, if you know. Droid asks about anything missing.".into()),
                    None,
                    theme,
                ))
                .child(div().flex().flex_col().gap(px(6.0)).child(parts::label("Or start from an example", theme)).children(examples))
                .child(self.dialog_buttons(
                    "Cancel",
                    popover::btn_primary(theme, "Continue in chat")
                        .id("create-with-droid-continue")
                        .when(!ready, |el| el.opacity(0.5))
                        .when(ready, |el| el.on_click(cx.listener(|page, _, _, cx| page.continue_in_chat(cx))))
                        .into_any_element(),
                    theme,
                    cx,
                ))
                .into_any_element(),
        )
    }

    fn render_improve(&mut self, row: super::model::Row, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let form = self.improve.as_ref()?;
        let starting = form.starting;
        let name = row.name.clone();
        Some(
            popover::popover_card(theme)
                .id("automation-improve")
                .w(px(540.0))
                .p(px(22.0))
                .flex()
                .flex_col()
                .gap(px(14.0))
                .child(div().text_size(crate::typography::ui_rems(17.0)).font_weight(gpui::FontWeight::MEDIUM).child("Review & Improve"))
                .child(parts::muted(
                    format!("This will start a Droid session that analyzes “{name}” and suggests optimizations to its prompt, memory, and outputs."),
                    theme,
                ))
                .child(parts::labelled("What should the review focus on? (optional)", &form.focus, true, None, None, theme))
                .child(self.dialog_buttons(
                    "Cancel",
                    popover::btn_primary(theme, if starting { "Starting..." } else { "Start session" })
                        .id("automation-improve-start")
                        .when(starting, |el| el.opacity(0.5))
                        .when(!starting, |el| el.on_click(cx.listener(move |page, _, _, cx| page.start_improve(row.clone(), cx))))
                        .into_any_element(),
                    theme,
                    cx,
                ))
                .into_any_element(),
        )
    }

    fn render_welcome(&mut self, step: usize, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let cards = welcome::cards();
        let card = &cards[step.min(2)];
        let last = step >= 2;
        // One paragraph, so it wraps as text; a term only changes its look.
        let (text, terms) = welcome::paragraph(&card.body);
        let emphasis = gpui::HighlightStyle {
            color: Some(theme.text),
            font_weight: Some(gpui::FontWeight::MEDIUM),
            ..Default::default()
        };
        let body = gpui::StyledText::new(text).with_highlights(terms.into_iter().map(|range| (range, emphasis)));
        popover::dialog_card(theme)
            .id("automations-welcome")
            .w(px(520.0))
            .p(px(22.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(parts::label(welcome::eyebrow(step), theme))
            .child(div().text_size(crate::typography::ui_rems(17.0)).font_weight(gpui::FontWeight::MEDIUM).child(card.title))
            .child(
                div()
                    .whitespace_normal()
                    .text_size(crate::typography::ui_rems(13.0))
                    .text_color(theme.text_muted)
                    .child(body),
            )
            .child(
                div()
                    .mt(px(8.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .flex()
                            .gap(px(6.0))
                            .children((0..3).map(|ix| {
                                div().size(px(6.0)).rounded_full().bg(if ix == step { theme.accent } else { theme.border })
                            })),
                    )
                    .child(
                        div()
                            .flex()
                            .gap(px(8.0))
                            .when(!last, |el| {
                                el.child(
                                    popover::btn_ghost(theme, "Skip", "automations-welcome-skip")
                                        .id("automations-welcome-skip")
                                        .on_click(cx.listener(|page, _, _, cx| page.close_dialog(cx))),
                                )
                            })
                            .child(
                                popover::btn_primary(theme, if last { "Browse templates" } else { "Next" })
                                    .id("automations-welcome-next")
                                    .on_click(cx.listener(move |page, _, _, cx| {
                                        if last {
                                            page.close_dialog(cx);
                                            page.show(Screen::Templates, cx);
                                        } else {
                                            page.dialog = Some(Dialog::Welcome(step + 1));
                                            cx.notify();
                                        }
                                    })),
                            ),
                    ),
            )
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_draft_is_factorys() {
        assert_eq!(
            create_with_droid_draft("Morning PR digest", "List my PRs."),
            "Create an automation with Factory named \"Morning PR digest\".\n\nWhat it should do: List my PRs.\n\nBefore you create it, ask me for anything you still need, including what should trigger it: a schedule runs the prompt on a cadence, and a webhook runs it whenever an external service POSTs to a receiver URL that is minted for the automation."
        );
        assert!(create_with_droid_draft("", "x").starts_with("Create an automation with Factory.\n\n"));
    }
}
