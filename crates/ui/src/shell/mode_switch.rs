//! Switching between Zeron's screens and harness mode (Droid), see
//! `crate::harness_mode`. Each mode keeps its own place: the open chat (or
//! the new-session canvas), the sidebar's project filter and the back/forward
//! history. Leaving a mode parks them; coming back puts them back.
use super::*;
use crate::harness_mode::Mode;

/// What the mode not on screen was showing.
pub(super) struct ParkedMode {
    chat: Option<String>,
    space_filter: Option<String>,
    nav: NavHistory,
}

impl Shell {
    /// Titlebar toggle and its shortcut: show the other mode where it was
    /// left, else its most recent session, else its new-session canvas.
    pub(super) fn toggle_mode(&mut self, cx: &mut Context<Self>) {
        let target = self.state.read(cx).mode.other();
        let parked = self.enter_mode(target, cx);
        let land = {
            let state = self.state.read(cx);
            parked
                .flatten()
                .filter(|id| {
                    state
                        .chats
                        .iter()
                        .any(|chat| &chat.id == id && !chat.archived && state.listed(chat))
                })
                .or_else(|| {
                    state
                        .overview_chats(Utc::now())
                        .first()
                        .map(|(_, chat)| chat.id.clone())
                })
        };
        match land {
            Some(chat) => self.open_chat(chat, cx),
            None => self.open_new_session(None, cx),
        }
    }

    /// Opening a chat of the other mode (a link, a notification, a search
    /// in the other mode's own palette) switches to that mode first.
    pub(super) fn enter_mode_of(&mut self, chat_id: &str, cx: &mut Context<Self>) {
        let mode = {
            let state = self.state.read(cx);
            match state.chats.iter().find(|chat| chat.id == chat_id) {
                Some(chat) if !state.mode.admits(chat) => Mode::of_chat(chat),
                _ => return,
            }
        };
        self.enter_mode(mode, cx);
    }

    /// Park the current mode's place and restore `mode`'s. Returns the chat
    /// `mode` had open when it was parked (`Some(None)` = its canvas), or
    /// `None` on a first visit. Landing is the caller's.
    fn enter_mode(&mut self, mode: Mode, cx: &mut Context<Self>) -> Option<Option<String>> {
        if self.state.read(cx).mode == mode {
            return None;
        }
        self.command_palette = None;
        self.close_spaces_menu(cx);
        let leaving = ParkedMode {
            chat: (!self.active_chat.is_empty()).then(|| self.active_chat.clone()),
            space_filter: self.settings.space_filter.clone(),
            nav: std::mem::replace(
                &mut self.nav,
                NavHistory::new(NavEntry::Chat(String::new())),
            ),
        };
        let returning = self.parked_mode.replace(leaving);
        self.state.update(cx, |state, cx| {
            state.mode = mode;
            cx.notify();
        });
        self.settings.harness_mode = mode.is_harness();
        let landing = returning.map(|parked| {
            self.nav = parked.nav;
            let filter = parked
                .space_filter
                .filter(|id| self.state.read(cx).space_row(id).is_some());
            self.set_space_filter(filter, cx);
            parked.chat
        });
        self.schedule_save(cx);
        cx.notify();
        landing
    }

    /// The titlebar's mode toggle, beside back/forward: the current mode's
    /// mark; a click shows the other mode.
    pub(super) fn render_mode_toggle(&self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let (glyph, label) = if self.state.read(cx).mode.is_harness() {
            (icons::DROID_MARK, "Droid mode · switch to Zeron")
        } else {
            (icons::ZERON_LOGO, "Zeron mode · switch to Droid")
        };
        window_control_button(
            "titlebar-mode-toggle",
            glyph,
            label,
            theme,
            cx.listener(|this, _, _, cx| this.toggle_mode(cx)),
        )
        .into_any_element()
    }
}
