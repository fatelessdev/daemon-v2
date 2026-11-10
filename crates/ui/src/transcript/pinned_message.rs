//! A Droid chat's pinned message, as the Factory desktop app's session chat
//! pins it (`renderer-index.js` R:447100-447390, styles R:446953-447012):
//! the latest message the person sent (`Wvl`: a user message with no
//! sender) whose bubble has scrolled under the top edge stays there as one
//! line (`Uvl`: nowrap, ellipsis); the next such message pushes it out as it
//! arrives (`--pinned-message-next-top`); clicking it scrolls back to it
//! ("Scroll to pinned message"). A mission worker's messages come from its
//! orchestrator (Factory's carry no sender there), so in a worker chat the
//! orchestrator's message is the one that pins.
//!
//! Factory measures the message's bubble, not its row (`yvl`,
//! `[data-user-message-bubble]`, R:447245), and draws the pin in the bubble's
//! own style (`_Zt`, R:446994), so a message sticks at the top as it leaves:
//! the pin takes over where the bubble's last line is. Here that's Zeron's
//! bubble: right-aligned, as wide as its text, one line tall.
use gpui::{AnyElement, Context, ListOffset, SharedString, div, prelude::*, px};
use zeron_proto::droid_session::DroidSender;

use super::{RowKind, Transcript};
use crate::theme::Theme;

/// The gap between the transcript's top edge and the pinned bubble.
const GAP: f32 = 6.0;
/// The pinned bubble: one line of a user bubble, with its padding.
const BUBBLE: f32 = super::USER_LINE_HEIGHT + 20.0;
/// What the pin takes under the top edge (Factory's `vvl`, its bubble's
/// height).
const HEIGHT: f32 = GAP + BUBBLE;
/// The lane under a message's bubble for its time and actions.
const STRIP: f32 = Theme::SPACE_SM + Theme::SPACE_MD * 2.0;
/// `chat.droidSessionChat.scrollToPinnedMessage`.
const LABEL: &str = "Scroll to pinned message";

/// The pinned row: the last pinnable row whose bottom is less than a
/// bubble's height below `line` (`bvl`), and how far the next pinnable row,
/// arriving under it, pushes it up. `rows` gives each pinnable row's index
/// and its bubble's top and bottom on screen.
pub(super) fn pick(rows: &[(usize, (f32, f32))], line: f32) -> Option<(usize, f32)> {
    let at = rows.iter().rposition(|(_, (_, bottom))| bottom - HEIGHT <= line)?;
    let push = rows
        .get(at + 1)
        .map_or(0.0, |(_, (top, _))| (top - line - HEIGHT).min(0.0).max(-HEIGHT));
    Some((rows[at].0, push))
}

impl Transcript {
    pub(super) fn is_droid_chat(&self, cx: &gpui::App) -> bool {
        self.state
            .read(cx)
            .selected_chat_row()
            .and_then(|chat| chat.config.as_ref())
            .is_some_and(|config| config.harness == zeron_proto::HarnessId::Droid)
    }

    /// The rows that can pin in this chat, or none outside a Droid chat.
    fn pinnable_rows(&self, cx: &Context<Self>) -> Vec<usize> {
        if !self.is_droid_chat(cx) {
            return Vec::new();
        }
        let state = self.state.read(cx);
        let Some(chat) = state.selected_chat_row() else {
            return Vec::new();
        };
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
        // Factory pins nothing at the top of the scroll (R:447169). Positions
        // come from the list's height tree: a list glued to its end reports
        // every row as above its scroll top, so `bounds_for_item` can't say.
        let scrolled = -f32::from(self.list.scroll_px_offset_for_scrollbar().y);
        if scrolled <= 0.0 {
            return None;
        }
        let viewport_top = f32::from(self.list.viewport_bounds().top());
        let line = viewport_top + top;
        let rows: Vec<(usize, (f32, f32))> = pinnable
            .into_iter()
            .map(|ix| {
                let at = viewport_top - scrolled;
                let row_top = f32::from(self.list.offset_for_item(ix));
                let row_bottom = f32::from(self.list.offset_for_item(ix + 1));
                // The bubble inside the row: under the row's gap, over its
                // time lane and the last row's clearance. A row not laid out
                // yet has no height, and is all above or all below the edge.
                let row = &self.rows[ix];
                let above = self.row_top_gap(ix, row);
                let below = self.row_bottom_pad(ix) + if row.timestamp.is_some() { STRIP } else { 0.0 };
                if row_bottom - row_top <= above + below {
                    return (ix, (at + row_top, at + row_bottom));
                }
                (ix, (at + row_top + above, at + row_bottom - below))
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
            .min_w_0()
            .max_w(px(self.content_width * 0.8))
            .h(px(BUBBLE))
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
                        .child(
                            div()
                                .w_full()
                                .max_w(px(self.content_width))
                                .min_w_0()
                                .pt(px(GAP))
                                .flex()
                                .justify_end()
                                .child(bubble),
                        ),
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
        assert_eq!(pick(&[(2, (200.0, 260.0))], 100.0), None);
        // A message above the line pins; the next one, well below, leaves it
        // in place.
        assert_eq!(pick(&[(1, (-90.0, -50.0)), (5, (400.0, 440.0))], 100.0), Some((1, 0.0)));
        // The next one arriving under it pushes it up.
        assert_eq!(pick(&[(1, (-90.0, -50.0)), (5, (120.0, 160.0))], 100.0), Some((1, 20.0 - HEIGHT)));
        // Once the next one has scrolled under, it pins instead.
        assert_eq!(pick(&[(1, (-90.0, -50.0)), (5, (40.0, 120.0))], 100.0), Some((5, 0.0)));
    }
}
