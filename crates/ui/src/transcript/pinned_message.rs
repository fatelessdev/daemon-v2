//! A Droid chat's pinned message, as the Factory desktop app's session chat
//! pins it (`renderer-index.js` R:447100-447390, styles R:446953-447012):
//! the latest message the person sent (`Wvl`: a user message with no
//! sender) whose bubble has scrolled under the top edge stays there as one
//! line (`Uvl`: nowrap, ellipsis); the next such message pushes it out as it
//! arrives (`--pinned-message-next-top`); clicking it scrolls back to it
//! ("Scroll to pinned message"). A mission worker's messages come from its
//! orchestrator (Factory's carry no sender there), so in a worker chat the
//! orchestrator's message is the one that pins.
use gpui::{AnyElement, Context, ListOffset, SharedString, div, prelude::*, px};
use zeron_proto::droid_session::DroidSender;

use super::{RowKind, Transcript};
use crate::theme::Theme;

/// `vvl`: the pinned bubble's height before it has laid out once.
const HEIGHT: f32 = 41.0;
/// `chat.droidSessionChat.scrollToPinnedMessage`.
const LABEL: &str = "Scroll to pinned message";

/// The pinned row: the last pinnable row whose bottom is less than a
/// bubble's height below `line` (`bvl`), and how far the next pinnable row,
/// arriving under it, pushes it up. `rows` gives each pinnable row's index
/// and its top and bottom on screen (`None` above the list's scroll top).
pub(super) fn pick(rows: &[(usize, Option<(f32, f32)>)], line: f32) -> Option<(usize, f32)> {
    let at = rows
        .iter()
        .rposition(|(_, b)| b.is_none_or(|(_, bottom)| bottom - HEIGHT <= line))?;
    let push = rows
        .get(at + 1)
        .and_then(|(_, b)| *b)
        .map_or(0.0, |(top, _)| (top - line - HEIGHT).min(0.0).max(-HEIGHT));
    Some((rows[at].0, push))
}

impl Transcript {
    /// The rows that can pin in this chat, or none outside a Droid chat.
    fn pinnable_rows(&self, cx: &Context<Self>) -> Vec<usize> {
        let state = self.state.read(cx);
        let Some(chat) = state.selected_chat_row() else {
            return Vec::new();
        };
        if !chat.config.as_ref().is_some_and(|c| c.harness == zeron_proto::HarnessId::Droid) {
            return Vec::new();
        }
        let worker = crate::harness::children::kind(chat) == Some(crate::harness::children::Kind::Worker);
        self.rows
            .iter()
            .enumerate()
            .filter(|(_, row)| match &row.kind {
                RowKind::User { sender: None, text, .. } => !text.is_empty(),
                RowKind::User { sender: Some(sender), .. } => {
                    worker
                        && matches!(
                            DroidSender::from_chat_key(&sender.chat_id, &sender.title),
                            Some(DroidSender::Orchestrator { .. })
                        )
                }
                _ => false,
            })
            .map(|(ix, _)| ix)
            .collect()
    }

    /// The pinned message over the transcript's top edge, if one has
    /// scrolled under it.
    pub(super) fn render_pinned_message(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if self.doc_override.is_some() {
            return None;
        }
        let pinnable = self.pinnable_rows(cx);
        if pinnable.is_empty() {
            return None;
        }
        let top = Theme::TITLEBAR_HEIGHT + self.top_extra;
        let line = f32::from(self.list.viewport_bounds().top()) + top;
        let scroll_top = self.list.logical_scroll_top().item_ix;
        let rows: Vec<(usize, Option<(f32, f32)>)> = pinnable
            .into_iter()
            .filter_map(|ix| {
                if ix < scroll_top {
                    return Some((ix, None));
                }
                let bounds = self.list.bounds_for_item(ix)?;
                Some((ix, Some((f32::from(bounds.top()), f32::from(bounds.bottom())))))
            })
            .collect();
        let (ix, push) = pick(&rows, line)?;
        let RowKind::User { text, .. } = &self.rows.get(ix)?.kind else {
            return None;
        };
        let first_line: SharedString =
            text.lines().find(|l| !l.trim().is_empty()).unwrap_or_default().to_owned().into();
        // Zeron's floating glass (the "Scroll to bottom" pill's), so it reads
        // over the transcript scrolling under it.
        let theme = Theme::of(cx).for_popup();
        let glass = theme.is_frost();
        let bubble = div()
            .id("pinned-message")
            .w_full()
            .min_w_0()
            .h(px(HEIGHT - 6.0))
            .flex()
            .items_center()
            .px(px(16.0))
            .rounded(px(Theme::BUBBLE_RADIUS))
            .border_1()
            .border_color(theme.border)
            .when(!glass, |el| el.shadow_md())
            .bg(if glass { crate::popover::surface_bg(&theme) } else { theme.surface_raised })
            .cursor_pointer()
            .tooltip(crate::settings::widgets::text_tooltip(LABEL))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.scroll_to_pinned(ix, cx);
            }))
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .text_size(crate::typography::ui_rems(14.0))
                    .text_color(theme.text)
                    .child(first_line),
            );
        let bubble = crate::frost::frosted(Theme::BUBBLE_RADIUS, crate::frost::MENU_BLUR, bubble);
        Some(
            div()
                .absolute()
                .top(px(top))
                .left_0()
                .right_0()
                .overflow_hidden()
                .child(
                    div()
                        .w_full()
                        .flex()
                        .justify_center()
                        .pl(px(48.0))
                        .pr(px(48.0 + self.right_reserve))
                        .mt(px(push))
                        .child(div().w_full().max_w(px(self.content_width)).min_w_0().pt(px(6.0)).child(bubble)),
                )
                .into_any_element(),
        )
    }

    /// Scroll the pinned message's bubble back to the top (`N`).
    fn scroll_to_pinned(&mut self, ix: usize, cx: &mut Context<Self>) {
        self.user_collapse_scroll = None;
        self.cancel_user_hold();
        self.discard_pending_viewport();
        self.stop_automatic_scrolling();
        self.list.scroll_to(ListOffset { item_ix: ix, offset_in_item: px(0.0) });
        self.list.scroll_by(px(-(Theme::TITLEBAR_HEIGHT + self.top_extra)));
        cx.notify();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_latest_message_under_the_edge_pins() {
        // Nothing has scrolled under the line yet.
        assert_eq!(pick(&[(2, Some((200.0, 260.0)))], 100.0), None);
        // A message above the scroll top pins; the next one, well below,
        // leaves it in place.
        assert_eq!(pick(&[(1, None), (5, Some((400.0, 440.0)))], 100.0), Some((1, 0.0)));
        // The next one arriving under it pushes it up.
        assert_eq!(pick(&[(1, None), (5, Some((120.0, 160.0)))], 100.0), Some((1, -21.0)));
        // Once the next one has scrolled under, it pins instead.
        assert_eq!(pick(&[(1, None), (5, Some((40.0, 120.0)))], 100.0), Some((5, 0.0)));
    }
}
