//! Escape stopping a Droid session, as the Factory desktop app stops one
//! from the keyboard (R:876840-876900, words `activeSession`, I:2955-2957,
//! 3082, 12420): "Stop agent?" asks first, "The current turn will end.
//! Changes already made will be kept.", with Continue, Stop agent and
//! "Don't ask again", which Escape then honours. The Stop button stops at
//! once, as Factory's does.
use super::*;

pub(super) struct StopConfirm {
    chat_id: String,
    dont_ask: bool,
}

impl Shell {
    /// Escape's stop for `chat_id`: a Droid chat in harness mode asks first,
    /// unless the person said not to.
    pub(super) fn escape_stop(&mut self, chat_id: String, cx: &mut Context<Self>) {
        let droid = {
            let state = self.state.read(cx);
            state.mode.is_harness()
                && state
                    .chats
                    .iter()
                    .find(|c| c.id == chat_id)
                    .and_then(|c| c.config.as_ref())
                    .is_some_and(|c| c.harness == zeron_proto::HarnessId::Droid)
        };
        if !droid || self.settings.droid_escape_stop_confirmed {
            self.composer.update(cx, |composer, cx| composer.interrupt_chat(chat_id, cx));
            return;
        }
        self.droid_stop_confirm = Some(StopConfirm { chat_id, dont_ask: false });
        cx.notify();
    }

    fn confirm_droid_stop(&mut self, cx: &mut Context<Self>) {
        let Some(confirm) = self.droid_stop_confirm.take() else {
            return;
        };
        if confirm.dont_ask {
            self.settings.droid_escape_stop_confirmed = true;
            self.schedule_save(cx);
        }
        let chat_id = confirm.chat_id;
        self.composer.update(cx, |composer, cx| composer.interrupt_chat(chat_id, cx));
        cx.notify();
    }

    fn cancel_droid_stop(&mut self, cx: &mut Context<Self>) {
        self.droid_stop_confirm = None;
        cx.notify();
    }

    pub(super) fn droid_stop_overlay(&self, viewport: gpui::Size<Pixels>, cx: &mut Context<Self>) -> Option<AnyElement> {
        let confirm = self.droid_stop_confirm.as_ref()?;
        let theme = Theme::of(cx).for_popup();
        let checked = confirm.dont_ask;
        let card = popover::popover_card(&theme)
            .id("droid-stop-confirm")
            .w(px(420.0))
            .p(px(20.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                div()
                    .text_size(crate::typography::ui_rems(15.0))
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .child("Stop agent?"),
            )
            .child(
                div()
                    .text_size(crate::typography::ui_rems(13.0))
                    .text_color(theme.text_muted)
                    .child("The current turn will end. Changes already made will be kept."),
            )
            .child(
                div()
                    .id("droid-stop-dont-ask")
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .cursor_pointer()
                    .on_click(cx.listener(|this, _, _, cx| {
                        if let Some(confirm) = this.droid_stop_confirm.as_mut() {
                            confirm.dont_ask = !confirm.dont_ask;
                        }
                        cx.notify();
                    }))
                    .child(
                        div()
                            .size(px(16.0))
                            .rounded(px(4.0))
                            .border_1()
                            .border_color(theme.border)
                            .flex()
                            .items_center()
                            .justify_center()
                            .when(checked, |el| {
                                el.bg(theme.accent).child(icon(icons::CHECK).size(px(11.0)).text_color(theme.on_accent))
                            }),
                    )
                    .child(div().text_size(crate::typography::ui_rems(13.0)).child("Don't ask again")),
            )
            .child(
                div()
                    .pt(px(4.0))
                    .flex()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        popover::btn_ghost(&theme, "Continue", "droid-stop-continue")
                            .id("droid-stop-continue")
                            .on_click(cx.listener(|this, _, _, cx| this.cancel_droid_stop(cx))),
                    )
                    .child(
                        popover::btn_danger(&theme, "Stop agent")
                            .id("droid-stop-confirm-button")
                            .on_click(cx.listener(|this, _, _, cx| this.confirm_droid_stop(cx))),
                    ),
            )
            .on_key_down(cx.listener(|this, event: &gpui::KeyDownEvent, window, cx| {
                match event.keystroke.key.as_str() {
                    "escape" => this.cancel_droid_stop(cx),
                    "enter" => this.confirm_droid_stop(cx),
                    _ => return,
                }
                window.prevent_default();
                cx.stop_propagation();
            }))
            .on_mouse_down_out(cx.listener(|this, _, _, cx| this.cancel_droid_stop(cx)));
        Some(popover::modal("droid-stop-overlay", viewport, card.into_any_element()))
    }
}
