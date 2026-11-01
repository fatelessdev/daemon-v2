//! Harness mode's Missions page in the shell: its route, its sidebar footer
//! entry (beside Pull requests, like it) and what its rows ask for.
use super::*;
use crate::mission_control::page::{MissionsPage, MissionsPageEvent};

impl Shell {
    /// The sidebar footer's Missions entry: from elsewhere, show the page;
    /// on it already, read the missions again.
    pub(super) fn open_missions(&mut self, cx: &mut Context<Self>) {
        if matches!(self.route, Route::Missions) {
            if let Some((page, _)) = &self.missions_page {
                page.update(cx, |page, cx| page.refresh(cx));
            }
            return;
        }
        self.enter_missions_route(cx);
        if self.nav.current() != &NavEntry::Missions {
            self.nav.push(NavEntry::Missions);
        }
    }

    /// Show the page without recording a navigation.
    pub(super) fn enter_missions_route(&mut self, cx: &mut Context<Self>) {
        if matches!(self.route, Route::Missions) {
            return;
        }
        self.command_palette = None;
        self.set_voice_stage_open(false, cx);
        self.set_route(Route::Missions, cx);
        self.close_user_menu(cx);
        self.close_chat_menu(cx);
        self.close_spaces_menu(cx);
        // A page made earlier shows what changed since.
        if let Some((page, _)) = &self.missions_page {
            page.update(cx, |page, cx| page.refresh(cx));
        }
        cx.notify();
    }

    pub(super) fn render_missions_page(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if self.missions_page.is_none() {
            let page = cx.new(|cx| MissionsPage::new(self.state.clone(), cx));
            let subscription =
                cx.subscribe_in(&page, window, |this, _, event, window, cx| match event {
                    MissionsPageEvent::New => {
                        this.open_new_session(None, cx);
                        this.request_mission(window, cx);
                    }
                    MissionsPageEvent::Open(chat) => this.open_chat(chat.clone(), cx),
                    MissionsPageEvent::Resume { listing, device } => {
                        this.resume_mission(listing.clone(), Some(device.clone()), cx)
                    }
                });
            self.missions_page = Some((page, subscription));
        }
        let page = self
            .missions_page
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

    /// Drawn like [`Self::render_pull_requests_button`], its neighbour.
    pub(super) fn render_missions_button(
        &mut self,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let active = matches!(self.route, Route::Missions);
        div()
            .id("open-missions")
            .role(gpui::Role::Button)
            .aria_label("Missions")
            .tab_index(0)
            .debug_selector(|| "open-missions".into())
            .focus_visible(|style| style.border_2().border_color(theme.accent))
            .size(px(SIDEBAR_FOOTER_ACTION_SIZE))
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(8.0))
            .bg(if active {
                theme.glass_hover()
            } else {
                motion::hover_blend(
                    "open-missions",
                    theme.glass_hover().opacity(0.0),
                    theme.glass_hover(),
                )
            })
            .on_hover(motion::hover_listener("open-missions"))
            .cursor_pointer()
            .on_click(cx.listener(|this, _, _, cx| {
                this.settings_focus_pending = false;
                this.open_missions(cx);
            }))
            .tooltip(crate::settings::widgets::text_tooltip("Missions"))
            .child(icon(icons::CHECKLIST).size(px(15.0)).text_color(if active {
                theme.text
            } else {
                motion::hover_blend("open-missions", theme.text_muted, theme.text)
            }))
            .into_any_element()
    }
}
