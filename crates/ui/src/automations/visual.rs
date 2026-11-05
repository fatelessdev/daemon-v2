//! The run's page on the Dashboard (`automationVisualViewerV2`): the
//! automation's `VISUAL.html`, drawn inline as Factory draws it in an iframe
//! (brief §7, user 2026-11-05). Factory's Fullscreen isn't built (deviation 68).
use gpui::{AnyElement, Context, IntoElement, ParentElement, Styled, div, px};

use super::page::AutomationsPage;
use super::parts;
use crate::theme::Theme;

impl AutomationsPage {
    pub(super) fn render_visual(&mut self, theme: &Theme, _cx: &mut Context<Self>) -> AnyElement {
        let body = match &self.runs.visual {
            None => parts::muted("Loading…", theme).into_any_element(),
            Some(Err(_)) | Some(Ok(zeron_proto::automation::AutomationVisual { exists: false, .. })) => {
                parts::muted("Run the automation to generate a visual first", theme).into_any_element()
            }
            Some(Ok(_)) => match &self.runs.visual_page {
                Some(page) => page.clone().into_any_element(),
                None => parts::muted("Loading…", theme).into_any_element(),
            },
        };
        parts::card(theme)
            .overflow_hidden()
            .child(
                div()
                    .px(px(14.0))
                    .py(px(10.0))
                    .border_b_1()
                    .border_color(theme.border)
                    .child(parts::label("Automation visual output", theme)),
            )
            .child(div().h(px(480.0)).child(body))
            .into_any_element()
    }
}
