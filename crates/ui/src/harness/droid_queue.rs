//! Messages waiting in Droid's own queue, above a Droid chat's composer, as
//! the Factory desktop app's queued messages panel shows them (`J0a`, `qDn`,
//! R:345793-346050; words `chat.queuedMessagesPanel`):
//!
//! - Two groups: "Steering messages" join the running turn at its next
//!   boundary (`end_of_turn`), "Queued messages" wait for it to end
//!   (`end_of_loop`). The first group that has rows highlights its first and
//!   carries "Clear all".
//! - Each row has Remove from queue and Edit message; a queued one also has
//!   Send now (`bC`): while Droid works it steers (`update_queue`,
//!   `end_of_turn`, or sent again if a stop paused it), and while idle it moves
//!   to the composer.
//! - Editing takes it out of the queue and puts it back in the composer, images
//!   and all (`sI`, `k3`).
//! - A stop hands steering text back to the composer (`Qn`) and leaves the rest
//!   here, paused, under "Queued messages" (`ZGt`).
use gpui::{
    AnyElement, Context, InteractiveElement, IntoElement, ParentElement, SharedString,
    StatefulInteractiveElement, Styled, div, prelude::FluentBuilder, px,
};
use zeron_proto::droid_session::{DroidSessionAction, QueuedMessage};
use zeron_rpc::methods;

use crate::{
    composer::Composer,
    icons::{self, icon},
    theme::Theme,
};

const SEND_NOW: &str = "Send now";
const REMOVE: &str = "Remove from queue";
const EDIT: &str = "Edit message";
const CLEAR_ALL: &str = "Clear all";
const STEERING: &str = "Steering messages";
const QUEUED: &str = "Queued messages";

/// Droid's placement for a message waiting for the turn to end.
pub const END_OF_LOOP: &str = "end_of_loop";

/// `zYi`: the group a message shows in.
fn is_queued(message: &QueuedMessage) -> bool {
    message.paused || message.placement == END_OF_LOOP
}

/// A row's one line (`W0a`): its text, or what it carries instead.
fn preview(message: &QueuedMessage) -> String {
    let shown = typed_text(message);
    let text = shown.split_whitespace().collect::<Vec<_>>().join(" ");
    match (text.is_empty(), message.image_paths.len()) {
        (false, _) => text,
        (true, 1) => "1 image queued".to_owned(),
        (true, count) => format!("{count} images queued"),
    }
}

/// What the person typed: a queued message's text also carries its images'
/// paths, for Droid.
fn typed_text(message: &QueuedMessage) -> String {
    let text = crate::queue::queue_visible_text(&message.text, &message.image_paths);
    if !message.image_paths.is_empty() && crate::attachments::is_attachment_only_text(&text) {
        String::new()
    } else {
        text
    }
}

/// `text` above what's already drafted (`Qn`).
fn above_draft(text: &str, draft: &str) -> String {
    if draft.is_empty() { text.to_owned() } else { format!("{text}\n\n{draft}") }
}

impl Composer {
    /// The selected Droid chat's queue, when anything waits in it.
    pub(crate) fn render_droid_queue(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let messages = {
            let state = self.state.read(cx);
            let chat = state.selected_chat.as_deref()?;
            state.droid_queue_of(chat).to_vec()
        };
        if messages.is_empty() {
            return None;
        }
        let theme = Theme::of(cx).clone();
        let (queued, steering): (Vec<_>, Vec<_>) = messages.iter().cloned().partition(is_queued);
        let clear = self.droid_queue_clear(&messages, &theme, cx);
        let mut clear = Some(clear);
        let mut panel = crate::queue::queue_panel_surface(&theme, false).flex().flex_col().gap(px(6.0));
        for (label, rows, send_now) in [(STEERING, steering, false), (QUEUED, queued, true)] {
            if rows.is_empty() {
                continue;
            }
            let header = div()
                .flex()
                .items_center()
                .justify_between()
                .px(px(8.0))
                .pt(px(2.0))
                .child(
                    div()
                        .text_size(crate::typography::ui_rems(12.0))
                        .text_color(theme.text_muted)
                        .child(label),
                )
                .children(clear.take());
            let first_group = panel_is_empty(&messages, send_now);
            let rows = rows.into_iter().enumerate().map(|(ix, message)| {
                self.droid_queue_row(message, send_now, first_group && ix == 0, &theme, cx)
            });
            panel = panel.child(div().flex().flex_col().gap(px(2.0)).child(header).children(rows.collect::<Vec<_>>()));
        }
        Some(crate::frost::frosted(crate::queue::PANEL_RADIUS, crate::frost::MENU_BLUR, panel).into_any_element())
    }

    fn droid_queue_clear(&mut self, messages: &[QueuedMessage], theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let ids: Vec<String> = messages.iter().map(|m| m.request_id.clone()).collect();
        div()
            .id("droid-queue-clear")
            .px(px(6.0))
            .rounded(px(6.0))
            .cursor_pointer()
            .text_size(crate::typography::ui_rems(11.5))
            .text_color(theme.text_muted)
            .hover(|style| style.bg(theme.glass_hover()))
            .child(CLEAR_ALL)
            .on_click(cx.listener(move |this, _, _, cx| {
                for request_id in ids.clone() {
                    this.droid_queue_act(DroidSessionAction::RemoveQueued { request_id }, cx);
                }
            }))
            .into_any_element()
    }

    fn droid_queue_row(
        &mut self,
        message: QueuedMessage,
        send_now: bool,
        active: bool,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let button = |key: String, glyph, tooltip: &'static str| {
            div()
                .id(SharedString::from(key))
                .size(px(24.0))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(6.0))
                .cursor_pointer()
                .hover(|style| style.bg(theme.glass_hover()))
                .tooltip(crate::settings::widgets::text_tooltip_above(tooltip))
                .child(icon(glyph).size(px(13.0)).text_color(theme.text_muted))
        };
        let id = message.request_id.clone();
        let send = send_now.then(|| {
            let held = message.clone();
            button(format!("droid-queue-send-{id}"), icons::ALT_ARROW_UP, SEND_NOW).on_click(cx.listener(
                move |this, _, _, cx| {
                    if this.state.read(cx).droid_working {
                        let request_id = held.request_id.clone();
                        this.droid_queue_act(DroidSessionAction::SendQueuedNow { request_id }, cx);
                    } else {
                        this.droid_queue_to_composer(held.clone(), cx);
                    }
                },
            ))
        });
        let request_id = id.clone();
        let remove = button(format!("droid-queue-remove-{id}"), icons::TRASH_BIN_MINIMALISTIC, REMOVE).on_click(
            cx.listener(move |this, _, _, cx| {
                this.droid_queue_act(DroidSessionAction::RemoveQueued { request_id: request_id.clone() }, cx);
            }),
        );
        let held = message.clone();
        let edit = button(format!("droid-queue-edit-{id}"), icons::PEN, EDIT).on_click(cx.listener(
            move |this, _, _, cx| this.droid_queue_to_composer(held.clone(), cx),
        ));
        div()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .min_h(px(28.0))
            .px(px(8.0))
            .rounded(px(crate::queue::ROW_RADIUS))
            .when(active, |el| el.bg(theme.glass_hover()))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(crate::typography::ui_rems(12.5))
                    .text_color(if active { theme.text } else { theme.text_muted })
                    .child(SharedString::from(preview(&message))),
            )
            .child(div().flex_none().flex().gap(px(2.0)).children(send).child(remove).child(edit))
            .into_any_element()
    }

    /// Take a message out of the queue and put it in the composer, with its
    /// images (`k3`). If they can't be read, it stays in the queue.
    fn droid_queue_to_composer(&mut self, message: QueuedMessage, cx: &mut Context<Self>) {
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let device = self.droid_session(cx).and_then(|(_, device)| device);
        cx.spawn(async move |this, cx| {
            let mut images = Vec::new();
            for path in &message.image_paths {
                let loaded = crate::attachments::read_attachment_image(
                    &engine,
                    cx.background_executor(),
                    device.as_deref(),
                    path,
                    None,
                )
                .await;
                match loaded {
                    Some(loaded) => images.push(crate::attachments::StagedAttachment {
                        id: uuid::Uuid::new_v4().to_string(),
                        mention: None,
                        name: loaded.name,
                        content: crate::attachments::AttachmentContent::Image(loaded.image),
                    }),
                    None => {
                        cx.update(|cx| crate::toast::error(cx, "Couldn't read the queued images."));
                        return;
                    }
                }
            }
            this.update(cx, |composer, cx| {
                let request_id = message.request_id.clone();
                composer.droid_queue_act(DroidSessionAction::RemoveQueued { request_id }, cx);
                composer.droid_return_text(&typed_text(&message), cx);
                composer.droid_stage_images(images, cx);
            })
            .ok();
        })
        .detach();
    }

    /// Put `text` in the composer above what's drafted, and focus it (`Qn`).
    pub(crate) fn droid_return_text(&mut self, text: &str, cx: &mut Context<Self>) {
        if text.is_empty() {
            return;
        }
        let draft = self.input.read(cx).text().to_string();
        let merged = above_draft(text, &draft);
        self.focus_pending = true;
        self.input.update(cx, |input, cx| input.set_text(merged, cx));
        cx.notify();
    }

    /// Do something to the selected chat's queue on Droid's daemon.
    pub(crate) fn droid_queue_act(&mut self, action: DroidSessionAction, cx: &mut Context<Self>) {
        let Some((session, device)) = self.droid_session(cx) else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let mut params = serde_json::json!({ "sessionId": session, "action": action });
        if let Some(device) = device {
            params["targetDeviceId"] = serde_json::json!(device);
        }
        cx.spawn(async move |_, cx| {
            if let Err(error) = engine.client().call(methods::DROID_SESSION_ACTION, params).await {
                cx.update(|cx| crate::toast::error(cx, format!("Droid: {error}")));
            }
        })
        .detach();
    }

    /// The selected chat's Droid session, and the device hosting it when
    /// that isn't this one.
    pub(crate) fn droid_session(&self, cx: &gpui::App) -> Option<(String, Option<String>)> {
        let state = self.state.read(cx);
        if !state.mode.is_harness() {
            return None;
        }
        let chat = state.selected_chat_row()?;
        let droid = chat.config.as_ref().is_some_and(|c| c.harness == zeron_proto::HarnessId::Droid);
        let session = chat.harness_session_id.clone().filter(|s| droid && !s.is_empty())?;
        let device = (state.local_device_id.as_deref() != Some(chat.device_id.as_str())).then(|| chat.device_id.clone());
        Some((session, device))
    }
}

/// Whether the group being drawn is the first with rows: it's the one whose
/// first row is highlighted (`highlightFirstRow`).
fn panel_is_empty(messages: &[QueuedMessage], queued_group: bool) -> bool {
    !queued_group || !messages.iter().any(|m| !is_queued(m))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(placement: &str, text: &str, images: usize) -> QueuedMessage {
        QueuedMessage {
            request_id: "r".into(),
            text: text.into(),
            image_paths: vec!["a.png".into(); images],
            placement: placement.into(),
            paused: false,
        }
    }

    #[test]
    fn a_message_waiting_for_the_turn_to_end_is_queued_and_any_other_steers() {
        assert!(is_queued(&message(END_OF_LOOP, "x", 0)));
        assert!(!is_queued(&message("end_of_turn", "x", 0)));
        assert!(!is_queued(&message("", "x", 0)));
    }

    #[test]
    fn a_paused_message_shows_under_queued_whatever_its_placement() {
        let mut steer = message("end_of_turn", "x", 0);
        steer.paused = true;
        assert!(is_queued(&steer));
    }

    #[test]
    fn returned_text_goes_above_the_draft() {
        assert_eq!(above_draft("back", ""), "back");
        assert_eq!(above_draft("back", "typing"), "back\n\ntyping");
    }

    #[test]
    fn a_row_reads_its_text_or_what_it_carries() {
        assert_eq!(preview(&message("", "two\n  lines", 0)), "two lines");
        assert_eq!(preview(&message("", "", 1)), "1 image queued");
        assert_eq!(preview(&message("", "", 3)), "3 images queued");
    }

    #[test]
    fn the_first_group_with_rows_highlights_its_first() {
        let steer = message("", "s", 0);
        let wait = message(END_OF_LOOP, "w", 0);
        assert!(panel_is_empty(&[steer.clone(), wait.clone()], false));
        assert!(!panel_is_empty(&[steer, wait.clone()], true));
        assert!(panel_is_empty(&[wait], true));
    }
}
