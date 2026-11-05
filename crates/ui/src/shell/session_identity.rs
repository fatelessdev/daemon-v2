//! Who the open Droid session is, in the titlebar (docs/adr/0004): a
//! breadcrumb up to the chat that started it ("Landing page refresh ›
//! Question Asker"), the session's state as Factory's roster names it, and
//! the chat's menu. Every Droid session shows it, a lead or a plain chat as
//! much as an agent, a subagent or a worker; each crumb opens its chat.
use super::*;
use crate::harness::children::{self, Status};

impl Shell {
    /// The titlebar's identity for the selected Droid chat in harness mode;
    /// `None` keeps Zeron's plain title.
    pub(super) fn render_session_identity(&mut self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (chat, ancestors, asked) = {
            let state = self.state.read(cx);
            if !state.mode.is_harness() {
                return None;
            }
            let chat = state.selected_chat_row()?.clone();
            if !chat.config.as_ref().is_some_and(|c| c.harness == zeron_proto::HarnessId::Droid) {
                return None;
            }
            let ancestors: Vec<(String, String)> = children::ancestors(&state.chats, &chat.id)
                .into_iter()
                .map(|c| (c.id.clone(), crumb_title(c)))
                .collect();
            let asked = crate::composer::pending_input_request(&state.transcript).is_some();
            (chat, ancestors, asked)
        };
        let kind = children::kind(&chat);
        let status = self
            .droid_session_state()
            .filter(|s| s.loaded)
            .map(|s| children::status(kind, &s.working_state, asked));
        let crumb_size = crate::typography::ui_rems(12.0);
        let mut row = div()
            .id("session-identity")
            .min_w_0()
            .overflow_hidden()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(6.0));
        for (id, title) in ancestors {
            row = row
                .child(
                    div()
                        .id(SharedString::from(format!("session-crumb-{id}")))
                        .flex_shrink(1.0)
                        .min_w(px(24.0))
                        .max_w(px(220.0))
                        .truncate()
                        .px(px(4.0))
                        .rounded(px(Theme::CONTROL_RADIUS))
                        .cursor_pointer()
                        .text_size(crumb_size)
                        .text_color(theme.text_muted)
                        .hover(|style| style.bg(theme.glass_hover()).text_color(theme.text))
                        .child(SharedString::from(title))
                        // The crumb sits in the titlebar's drag strip: carve it
                        // out as `header_icon_button` does, or Windows takes
                        // the press as a window drag and the click never lands.
                        .occlude()
                        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                        .on_click(cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            this.open_chat(id.clone(), cx)
                        })),
                )
                .child(
                    icon(icons::ALT_ARROW_RIGHT)
                        .size(px(10.0))
                        .flex_none()
                        .text_color(theme.text_faint),
                );
        }
        // A subagent wears Factory's bot; every other session Droid's mark.
        let (path, tint) = match kind {
            Some(children::Kind::Subagent) => (icons::BOT, None),
            _ => crate::pickers::harness_brand_icon(zeron_proto::HarnessId::Droid),
        };
        row = row
            .child(icon(path).size(px(14.0)).flex_none().text_color(tint.unwrap_or(theme.text_muted)))
            .child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_size(crumb_size)
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .text_color(theme.text.opacity(0.85))
                    .child(SharedString::from(transcript::single_line(&crumb_title(&chat)))),
            );
        if let Some(status) = status {
            let color = match status {
                Status::WaitingOnYou => theme.warning,
                Status::Working => theme.accent,
                Status::Idle | Status::Done => theme.text_muted,
            };
            row = row.child(
                div()
                    .flex_none()
                    .h(px(20.0))
                    .px(px(8.0))
                    .rounded_full()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .bg(color.opacity(0.12))
                    .text_size(crate::typography::ui_rems(11.0))
                    .text_color(color)
                    .child(div().size(px(6.0)).rounded_full().bg(color))
                    .child(status.label()),
            );
        }
        let menu_id = chat.id.clone();
        row = row.child(
            header_icon_button(
                "session-identity-menu",
                icons::MORE_HORIZONTAL,
                "Session menu",
                theme,
                cx.listener(move |this, event: &gpui::ClickEvent, _, cx| {
                    this.chat_menu.open(ChatMenuState {
                        chat_id: menu_id.clone(),
                        tab: None,
                        position: event.position(),
                        page: ChatMenuPage::Root,
                    });
                    cx.notify();
                }),
            )
            .flex_none(),
        );
        Some(row.into_any_element())
    }
}

/// A crumb's words: the chat's title, else Zeron's "New session".
fn crumb_title(chat: &zeron_proto::Chat) -> String {
    chat.title.clone().unwrap_or_else(|| "New session".into())
}
