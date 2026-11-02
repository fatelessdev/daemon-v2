//! Harness mode's Workstreams page in the shell: its route and what its rows
//! ask for. Its sidebar entry sits between Missions and Automations
//! (`render_harness_nav`).
use super::*;
use crate::workstreams_page::{WorkstreamsPage, WorkstreamsPageEvent};

impl Shell {
    /// The sidebar's Workstreams entry: from elsewhere, show the page; on it
    /// already, read the workstreams again.
    pub(super) fn open_workstreams(&mut self, cx: &mut Context<Self>) {
        if matches!(self.route, Route::Workstreams) {
            if let Some((page, _)) = &self.workstreams_page {
                page.update(cx, |page, cx| page.refresh(cx));
            }
            return;
        }
        self.enter_workstreams_route(cx);
        if self.nav.current() != &NavEntry::Workstreams {
            self.nav.push(NavEntry::Workstreams);
        }
    }

    /// Show the page without recording a navigation.
    pub(super) fn enter_workstreams_route(&mut self, cx: &mut Context<Self>) {
        if matches!(self.route, Route::Workstreams) {
            return;
        }
        self.command_palette = None;
        self.set_voice_stage_open(false, cx);
        self.set_route(Route::Workstreams, cx);
        self.close_user_menu(cx);
        self.close_chat_menu(cx);
        self.close_spaces_menu(cx);
        // A page made earlier shows what changed since.
        if let Some((page, _)) = &self.workstreams_page {
            page.update(cx, |page, cx| page.refresh(cx));
        }
        cx.notify();
    }

    pub(super) fn render_workstreams_page(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if self.workstreams_page.is_none() {
            let page = cx.new(|cx| WorkstreamsPage::new(self.state.clone(), cx));
            let subscription =
                cx.subscribe_in(&page, window, |this, _, event, _, cx| match event {
                    WorkstreamsPageEvent::New => {
                        this.open_new_session(None, cx);
                        this.composer.update(cx, |composer, cx| {
                            composer
                                .pickers()
                                .update(cx, |pickers, cx| pickers.start_workstream(cx))
                        });
                    }
                    WorkstreamsPageEvent::Open(chat) => this.open_chat(chat.clone(), cx),
                    WorkstreamsPageEvent::Resume { listing, device } => {
                        this.resume_mission(listing.as_listing(), Some(device.clone()), cx)
                    }
                });
            self.workstreams_page = Some((page, subscription));
        }
        if let Some((page, _)) = &self.workstreams_page {
            let scope = self.settings.space_filter.clone();
            page.update(cx, |page, cx| page.set_scope(scope, cx));
        }
        let page = self
            .workstreams_page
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
