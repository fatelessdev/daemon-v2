//! Harness mode's Missions page in the shell: its route, its sidebar
//! entry (a row under the project switcher) and what its rows ask for.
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

    /// Fill a mission chat that is still empty (one opened before missions
    /// loaded their history) from Droid's files: `ResumeMission` binds the
    /// chat to its session again and writes what the doc lacks.
    pub(crate) fn load_mission_history(&mut self, chat_id: &str, cx: &mut Context<Self>) {
        let (engine, bind) = {
            let state = self.state.read(cx);
            let Some(chat) = state.chats.iter().find(|chat| chat.id == chat_id) else {
                return;
            };
            let Some(session) = chat.harness_session_id.clone().filter(|s| !s.is_empty()) else {
                return;
            };
            if !crate::harness_mode::is_mission(chat) {
                return;
            }
            let mut bind = serde_json::json!({
                "chatId": chat.id,
                "sessionId": session,
                "cwd": chat.harness_session_cwd.clone().or_else(|| chat.cwd.clone()).unwrap_or_default(),
            });
            if state.local_device_id.as_deref() != Some(chat.device_id.as_str()) {
                bind["targetDeviceId"] = serde_json::Value::String(chat.device_id.clone());
            }
            (state.engine().cloned(), bind)
        };
        let Some(engine) = engine else {
            return;
        };
        cx.background_executor()
            .spawn(async move {
                if let Err(err) = engine.client().call(methods::RESUME_MISSION, bind).await {
                    tracing::warn!(error = %err, "mission history load failed");
                }
            })
            .detach();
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
        if let Some((page, _)) = &self.missions_page {
            let scope = self.settings.space_filter.clone();
            page.update(cx, |page, cx| page.set_scope(scope, cx));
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

    /// Harness mode's pages, listed under the project switcher and drawn
    /// like it: Missions now, Workstreams and Automations as they land. Each
    /// page follows the switcher's project.
    pub(super) fn render_harness_nav(
        &mut self,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.state.read(cx).mode.is_harness() {
            return None;
        }
        let active = matches!(self.route, Route::Missions);
        let row = div()
            .id("harness-nav-missions")
            .role(gpui::Role::Button)
            .aria_label("Missions")
            .tab_index(0)
            .focus_visible(|style| style.border_2().border_color(theme.accent))
            .flex_1()
            .min_w_0()
            .h(px(29.0))
            .flex()
            .items_center()
            .gap(px(Theme::SPACE_SM))
            .rounded(px(8.0))
            .px(px(Theme::SPACE_SM))
            .text_size(crate::typography::ui_rems(13.0))
            .font_weight(gpui::FontWeight::MEDIUM)
            .text_color(if active {
                theme.text
            } else {
                motion::hover_blend("harness-nav-missions", theme.text.opacity(0.8), theme.text)
            })
            .bg(if active {
                theme.glass_hover()
            } else {
                motion::hover_blend(
                    "harness-nav-missions",
                    theme.glass_hover().opacity(0.0),
                    theme.glass_hover(),
                )
            })
            .on_hover(motion::hover_listener("harness-nav-missions"))
            .cursor_pointer()
            .on_click(cx.listener(|this, _, _, cx| {
                this.settings_focus_pending = false;
                this.open_missions(cx);
            }))
            .child(popover::picker_icon_slot(
                icon(icons::CHECKLIST)
                    .size(px(16.0))
                    .text_color(theme.text_muted)
                    .into_any_element(),
            ))
            .child("Missions");
        Some(
            div()
                .flex_none()
                .flex()
                .flex_col()
                .px(px(Theme::SPACE_SM))
                .pb(px(4.0))
                .child(row)
                .into_any_element(),
        )
    }
}
