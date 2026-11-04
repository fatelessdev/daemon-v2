//! Above a workstream lead's composer: Factory's attention card for the
//! agent that has waited on you longest, and its "N agents working" line
//! (`renderer-index.js` R:880100-880125; decided in
//! [`crate::harness::lead_cards`]). Both show while the lead is on show,
//! not an agent.
use super::*;
use crate::harness::lead_cards::{self, ActivityLine, AttentionCard, LineInputs};

impl Shell {
    /// The lead's banners, in Factory's order: the card, then the line.
    pub(super) fn workstream_lead_banners(&mut self, theme: &Theme, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let Some(chat_id) = self.mission_v2_chat(cx) else {
            return Vec::new();
        };
        // Only on the lead itself: an agent's own chat has its own questions.
        if self.active_chat != chat_id {
            return Vec::new();
        }
        let Some(view) = self.mission_v2.as_ref().filter(|v| v.chat_id == chat_id) else {
            return Vec::new();
        };
        let (team, archived, lead_asks) = {
            let state = self.state.read(cx);
            let lead_working = state
                .session_for(&chat_id)
                .is_some_and(|s| s.status == zeron_proto::SessionStatus::Working);
            let lead: &[zeron_doc::SessionMessageEntry] =
                if state.selected_chat.as_deref() == Some(chat_id.as_str()) { &state.transcript } else { &[] };
            let archived = state.chats.iter().any(|c| c.id == chat_id && c.archived);
            let asks = state.indicator_for(&chat_id, Utc::now()) == zeron_proto::view::Indicator::AwaitingInput;
            (view.roster(lead, lead_working), archived, asks)
        };
        let lead_state = self
            .droid_session_state()
            .map_or("idle", |s| s.working_state.as_str())
            .to_owned();
        let focused = self.right_pane_open(cx) && self.resolved_right_active(cx)
            == RightSurface::Harness(crate::harness::tabs::HarnessTab::Agents);
        let card = AttentionCard::of(&team);
        let line = ActivityLine::of(
            &team,
            LineInputs {
                lead_state: &lead_state,
                lead_asks,
                archived,
                read_only: false,
                agents_view_focused: focused,
            },
        );
        card.map(|card| self.render_attention_card(card, theme, cx))
            .into_iter()
            .chain(line.map(|line| self.render_activity_line(line, theme, cx)))
            .collect()
    }

    fn render_attention_card(&self, card: AttentionCard, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let session = card.session.clone();
        div()
            .id("mission-v2-agent-attention-card")
            .flex()
            .gap(px(8.0))
            .px(px(12.0))
            .py(px(10.0))
            .rounded(px(10.0))
            .border_1()
            .border_color(theme.border)
            .bg(theme.surface_raised)
            .child(
                div()
                    .flex_none()
                    .pt(px(2.0))
                    .child(icon(icons::INFO_CIRCLE).size(px(14.0)).text_color(theme.warning)),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(crate::typography::ui_rems(12.0))
                                    .text_color(theme.text)
                                    .child(SharedString::from(card.name.clone())),
                            )
                            .children(card.count_label().map(|count| {
                                div()
                                    .flex_none()
                                    .px(px(8.0))
                                    .py(px(2.0))
                                    .rounded_full()
                                    .bg(theme.glass_hover())
                                    .text_size(crate::typography::ui_rems(12.0))
                                    .text_color(theme.text_muted)
                                    .child(SharedString::from(count))
                            })),
                    )
                    .child(
                        div()
                            .text_size(crate::typography::ui_rems(12.5))
                            .text_color(theme.text_muted)
                            .child(SharedString::from(card.summary.clone())),
                    )
                    .child(
                        div().pt(px(4.0)).child(
                            popover::btn_ghost(theme, lead_cards::VIEW_AGENT, "mission-v2-view-agent")
                                .id("mission-v2-view-agent")
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.open_mission_v2_agent(session.clone(), cx)
                                })),
                        ),
                    ),
            )
            .into_any_element()
    }

    fn render_activity_line(&self, line: ActivityLine, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let text = div()
            .id("mission-v2-agents-activity-line-count")
            .text_size(crate::typography::ui_rems(12.5))
            .text_color(theme.text_muted)
            .whitespace_nowrap()
            .child(SharedString::from(line.text()))
            .when(!line.live, |el| {
                el.tooltip(crate::settings::widgets::text_tooltip_above(lead_cards::AS_OF_LAST_CHECK))
            });
        // Factory's indicator: a spinner while live, its still "⠿" otherwise.
        let indicator = if line.live {
            crate::loaders::gradient_spinner("mission-v2-agents-working", theme, 2.5, cx.entity_id(), cx)
                .into_any_element()
        } else {
            div()
                .w(px(12.0))
                .flex()
                .justify_center()
                .text_size(crate::typography::ui_rems(12.0))
                .text_color(theme.text_faint)
                .child("⠿")
                .into_any_element()
        };
        div()
            .id("mission-v2-agents-activity-line")
            .h(px(24.0))
            .px(px(4.0))
            .flex()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .child(div().flex().items_center().gap(px(8.0)).min_w_0().child(indicator).child(text))
            .child(
                div()
                    .id("mission-v2-agents-activity-line-view-agents")
                    .flex_none()
                    .cursor_pointer()
                    .text_size(crate::typography::ui_rems(12.5))
                    .text_color(theme.accent)
                    .child(lead_cards::VIEW_AGENTS)
                    .on_click(cx.listener(|this, _, _, cx| this.open_workstream_roster(cx))),
            )
            .into_any_element()
    }
}
