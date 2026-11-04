//! A `/handoff` chat's note while it's still empty, as the Factory desktop
//! app's empty session reads (`activeSession.thisSessionIsAContinuationFrom`,
//! R:880201): "This session is a continuation from a compressed session:"
//! and the chat it continues, which opens on a click. Factory carries the
//! source in the route's state (`compressedFromSessionId`, R:876222); Daemon
//! keeps it for the chats its handoff opened.
use super::*;

const NOTE: &str = "This session is a continuation from a compressed session:";

impl Shell {
    pub(super) fn droid_handoff_note(&mut self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let state = self.state.read(cx);
        let chat_id = state.selected_chat.clone()?;
        let source = self.droid_handoffs.get(&chat_id)?.clone();
        if !state.transcript.is_empty() {
            return None;
        }
        let title = state
            .chats
            .iter()
            .find(|c| c.id == source)
            .and_then(|c| c.title.clone())
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| source.clone());
        Some(
            div()
                .w_full()
                .flex()
                .flex_wrap()
                .justify_center()
                .gap(px(4.0))
                .text_size(crate::typography::ui_rems(13.0))
                .text_color(theme.text_muted)
                .child(NOTE)
                .child(
                    div()
                        .id("droid-handoff-source")
                        .text_color(theme.text)
                        .underline()
                        .cursor_pointer()
                        .child(SharedString::from(title))
                        .on_click(cx.listener(move |this, _, _, cx| this.open_chat(source.clone(), cx))),
                )
                .into_any_element(),
        )
    }
}
