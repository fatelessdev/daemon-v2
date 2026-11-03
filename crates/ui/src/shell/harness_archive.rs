//! Archiving a Droid chat that is still working, as the Factory desktop app
//! archives one (`QMu`): "Session is still running" asks first, because
//! archiving hides a session without stopping it; "Stop and archive" stops
//! its turn and archives it in Droid's daemon too (`archive_session` with
//! `force`). An idle Droid chat, and every other chat, archives at once.
use super::*;

impl Shell {
    /// Whether archiving `chat_id` asks first: a Droid chat whose turn runs.
    pub(super) fn harness_archive_asks(&self, chat_id: &str, cx: &App) -> bool {
        let state = self.state.read(cx);
        let droid = state
            .chats
            .iter()
            .find(|c| c.id == chat_id)
            .and_then(|c| c.config.as_ref())
            .is_some_and(|c| c.harness == zeron_proto::HarnessId::Droid);
        droid
            && state
                .session_for(chat_id)
                .is_some_and(|s| s.status == zeron_proto::SessionStatus::Working)
    }

    /// The confirmed "Stop and archive": the turn stops, then the chat and
    /// its Droid session are archived.
    fn stop_and_archive(&mut self, chat_id: String, cx: &mut Context<Self>) {
        self.harness_archive_confirm = None;
        self.close_chat_menu(cx);
        self.composer.update(cx, |composer, cx| {
            composer.interrupt_chat(chat_id.clone(), cx)
        });
        self.mutate(
            serde_json::json!({ "op": "setChatArchived", "chatId": chat_id, "archived": true, "force": true }),
            cx,
        );
        cx.notify();
    }

    pub(super) fn render_harness_archive_overlay(
        &self,
        viewport: gpui::Size<Pixels>,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let chat_id = self.harness_archive_confirm.clone()?;
        let theme = Theme::of(cx).for_popup();
        let card = popover::dialog_card(&theme)
            .child(popover::dialog_title(&theme, "Session is still running"))
            .child(div().mt(px(6.0)).child(popover::dialog_body(
                &theme,
                "Archiving it will stop the agent where it is. Changes it has already made stay on disk, but the turn will not finish.",
            )))
            .child(
                div()
                    .mt(px(16.0))
                    .flex()
                    .flex_row()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        popover::btn_ghost(&theme, "Cancel", "harness-archive-cancel")
                            .id("harness-archive-cancel")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.harness_archive_confirm = None;
                                cx.notify();
                            })),
                    )
                    .child(
                        popover::btn_danger(&theme, "Stop and archive")
                            .id("harness-archive-confirm")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.stop_and_archive(chat_id.clone(), cx)
                            })),
                    ),
            )
            .into_any_element();
        Some(popover::modal("harness-archive-dialog", viewport, card))
    }
}
