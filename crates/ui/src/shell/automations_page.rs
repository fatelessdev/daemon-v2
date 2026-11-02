//! Harness mode's Automations page in the shell: its route and what its rows
//! ask for. Its sidebar entry sits under Missions (`render_harness_nav`).
use super::*;
use crate::automations_page::{AutomationsPage, AutomationsPageEvent};

impl Shell {
    /// The sidebar's Automations entry: from elsewhere, show the page; on it
    /// already, read the automations again.
    pub(super) fn open_automations(&mut self, cx: &mut Context<Self>) {
        if matches!(self.route, Route::Automations) {
            if let Some((page, _)) = &self.automations_page {
                page.update(cx, |page, cx| page.refresh(cx));
            }
            return;
        }
        self.enter_automations_route(cx);
        if self.nav.current() != &NavEntry::Automations {
            self.nav.push(NavEntry::Automations);
        }
    }

    /// Show the page without recording a navigation.
    pub(super) fn enter_automations_route(&mut self, cx: &mut Context<Self>) {
        if matches!(self.route, Route::Automations) {
            return;
        }
        self.command_palette = None;
        self.set_voice_stage_open(false, cx);
        self.set_route(Route::Automations, cx);
        self.close_user_menu(cx);
        self.close_chat_menu(cx);
        self.close_spaces_menu(cx);
        // A page made earlier shows what changed since.
        if let Some((page, _)) = &self.automations_page {
            page.update(cx, |page, cx| page.refresh(cx));
        }
        cx.notify();
    }

    pub(super) fn render_automations_page(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if self.automations_page.is_none() {
            let page = cx.new(|cx| AutomationsPage::new(self.state.clone(), cx));
            let subscription =
                cx.subscribe_in(&page, window, |this, _, event, _, cx| match event {
                    AutomationsPageEvent::Open(chat) => this.open_chat(chat.clone(), cx),
                });
            self.automations_page = Some((page, subscription));
        }
        let page = self
            .automations_page
            .as_ref()
            .map(|(page, _)| page.clone().into_any_element())
            .unwrap_or_else(|| Empty.into_any_element());
        div()
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .flex_col()
            .child(div().flex_1().min_h_0().child(page))
            .into_any_element()
    }
}
