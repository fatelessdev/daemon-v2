//! A mission's header across its content, as the Factory desktop app draws
//! it (shot `07`): under the titlebar, over the chat and the right pane
//! alike, so it shows whichever of the mission's sessions is open and
//! whether or not the Mission tab is. Mission Control draws it
//! ([`crate::mission_control::MissionControl::render_header`]); the chat and
//! the right pane clear its height.
use super::*;

/// The header's height under the titlebar.
pub(super) const MISSION_HEADER_HEIGHT: f32 = 112.0;

impl Shell {
    /// The open mission's Mission Control. Factory draws the header as soon
    /// as the session is a mission, its data loaded or not (`sy`, R:875737).
    fn mission_header_source(&self, cx: &App) -> Option<(Entity<crate::mission_control::MissionControl>, String)> {
        if !matches!(self.route, Route::Chat) {
            return None;
        }
        let chat = self.mission_chat(cx)?;
        let (mc, _, _) = self.mission_tabs.get(&chat)?;
        Some((mc.clone(), chat))
    }

    /// How much the header takes under the titlebar (0 without one).
    pub(super) fn mission_header_height(&self, cx: &App) -> f32 {
        if self.mission_header_source(cx).is_some() { MISSION_HEADER_HEIGHT } else { 0.0 }
    }

    /// The header, placed under the titlebar from the sidebar's edge to the
    /// window's.
    pub(super) fn render_mission_header(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (mc, chat) = self.mission_header_source(cx)?;
        // Factory's loading title: the session's own (`Sm`), else "Mission".
        let title = self
            .state
            .read(cx)
            .chats
            .iter()
            .find(|c| c.id == chat)
            .and_then(|c| c.title.clone())
            .filter(|t| !t.trim().is_empty());
        let header = mc.update(cx, |mc, cx| mc.render_header(title, cx))?;
        let theme = Theme::of(cx).clone();
        Some(
            div()
                .id("mission-header")
                .absolute()
                .top(px(Theme::TITLEBAR_HEIGHT))
                .left(px(self.sidebar_now()))
                .right_0()
                .h(px(MISSION_HEADER_HEIGHT))
                .overflow_hidden()
                .bg(theme.glass())
                .border_b_1()
                .border_color(theme.border)
                .child(header)
                .into_any_element(),
        )
    }
}
