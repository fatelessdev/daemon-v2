//! Harness mode's Automations, the Factory desktop app's area rebuilt in
//! Zeron's look (brief §7; Factory's behaviour, screen by screen, in
//! `references/ui-map/automations-factory.md`): the list, an automation's
//! Overview / Dashboard / Edit, the templates, the wizard, Create with
//! Droid, Review & Improve and the welcome cards.
mod data_flow;
mod detail;
mod dialogs;
mod gallery;
mod list;
pub mod model;
pub mod page;
mod pane;
mod parts;
pub mod schedule;
pub mod store;
pub mod templates;
mod visual;
mod welcome;

use gpui::{
    Context, InteractiveElement, IntoElement, ParentElement, Render, StatefulInteractiveElement, Styled,
    Window, div, prelude::FluentBuilder as _,
};

pub use page::{AutomationsPage, AutomationsPageEvent};
pub use pane::AutomationsPane;
use page::Screen;

use crate::settings::widgets;
use crate::theme::Theme;

impl Render for AutomationsPage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        crate::toast::take_error(&mut self.error, cx);
        let theme = Theme::of(cx).for_settings_surface();
        self.ensure_visual_page(window, cx);
        let dialog = self.render_dialog(window.viewport_size(), cx);
        let screen = self.screen.clone();
        let content = match screen {
            Screen::List => self.render_list(&theme, cx),
            Screen::Detail { device, id, tab } => self.render_detail(&device, &id, tab, &theme, cx),
            Screen::Templates => self.render_templates(&theme, cx),
            Screen::New(template) => self.render_wizard(template, &theme, cx),
        };
        let scrollbar = crate::popover::rail(self, "automations-page-scrollbar", &theme, cx);
        div()
            .id("automations-page-host")
            .relative()
            .size_full()
            .on_hover(cx.listener(AutomationsPage::on_scroll_hovered))
            .child(
                crate::edge_fade::edge_faded(
                    16.0,
                    true,
                    true,
                    div()
                        .id("automations-page")
                        .size_full()
                        .overflow_y_scroll()
                        .track_scroll(&self.scroll.scroll)
                        .child(widgets::page_column().max_w_full().child(content)),
                )
                .fade_overflow_y(&self.scroll.scroll),
            )
            .children(scrollbar)
            .when_some(dialog, |el, dialog| el.child(dialog))
    }
}
