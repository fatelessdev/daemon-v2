//! A Droid chat's Subagents panel, in the right pane's Mission tab when the
//! chat is neither a mission nor a workstream, as the Factory desktop app's
//! session panel lists them (decided in [`crate::harness::subagents`]). A row
//! opens the subagent's own session from Droid's daemon, in a subagent tab.
use super::*;
use crate::harness::subagents::{self as panel, Group};

impl Shell {
    /// The selected chat is a plain Droid chat whose Mission tab is its
    /// Subagents panel.
    pub(super) fn droid_subagents_tab(&self, cx: &App) -> bool {
        self.droid_session_state().is_some()
            && self.mission_v2_chat(cx).is_none()
            && !self.mission_tabs.contains_key(&self.panel_key(cx))
    }

    /// Once the chat has started a subagent, its Subagents tab is there.
    pub(super) fn offer_droid_subagents(&mut self, cx: &mut Context<Self>) {
        let started = self.droid_session_state().is_some_and(|s| !s.subagents.is_empty());
        if !started || !self.droid_subagents_tab(cx) {
            return;
        }
        let key = self.panel_key(cx);
        let tabs = self.right_tabs.entry(key).or_default();
        if !tabs.contains(&RightSurface::Mission) {
            push_unique_right_surface(tabs, RightSurface::Mission);
            cx.notify();
        }
    }

    fn toggle_subagent_group(&mut self, group: Group, cx: &mut Context<Self>) {
        if let Some(watch) = self.droid_session.as_mut() {
            let folded = &mut watch.subagent_groups_folded;
            if !folded.remove(&group) {
                folded.insert(group);
            }
        }
        cx.notify();
    }

    fn open_droid_subagent(&mut self, session: String, title: String, cx: &mut Context<Self>) {
        let chat_id = self.active_chat.clone();
        let doc_id = zeron_proto::droid_session::session_transcript_id(&session);
        self.add_subagent_surface(chat_id, doc_id, title, false, cx);
    }

    pub(super) fn render_droid_subagents(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.droid_subagents_tab(cx) {
            return None;
        }
        let watch = self.droid_session.as_ref()?;
        let subagents = watch.state.as_ref().map(|s| s.subagents.clone()).unwrap_or_default();
        let folded = watch.subagent_groups_folded.clone();
        let theme = Theme::of(cx).clone();
        let now = Utc::now().timestamp_millis();
        let open: Vec<String> = self.subagent_tabs.values().map(|tab| tab.doc_id.clone()).collect();
        if subagents.is_empty() {
            return Some(
                div()
                    .size_full()
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .gap(px(4.0))
                    .p(px(24.0))
                    .child(
                        div()
                            .text_size(crate::typography::ui_rems(13.0))
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .child(panel::EMPTY_TITLE),
                    )
                    .child(
                        div()
                            .text_size(crate::typography::ui_rems(12.0))
                            .text_color(theme.text_muted)
                            .child(panel::EMPTY_DESCRIPTION),
                    )
                    .into_any_element(),
            );
        }
        let mut list = div()
            .id("droid-subagents")
            .size_full()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap(px(12.0))
            .p(px(12.0));
        for (group, members) in panel::groups(&subagents) {
            let is_folded = folded.contains(&group);
            let dot = match group {
                Group::WaitingOnYou => theme.warning,
                Group::Working => theme.accent,
                Group::Done => theme.text_faint,
            };
            let header = div()
                .id(SharedString::from(format!("droid-subagent-group-{group:?}")))
                .h(px(22.0))
                .px(px(6.0))
                .flex()
                .items_center()
                .gap(px(6.0))
                .rounded(px(6.0))
                .cursor_pointer()
                .hover(|style| style.bg(theme.glass_hover()))
                .text_size(crate::typography::ui_rems(12.0))
                .text_color(theme.text_muted)
                .child(
                    icon(if is_folded { icons::ALT_ARROW_RIGHT } else { icons::ALT_ARROW_DOWN })
                        .size(px(10.0))
                        .text_color(theme.text_faint),
                )
                .child(group.label())
                .child(div().text_color(theme.text_faint).child(SharedString::from(members.len().to_string())))
                .on_click(cx.listener(move |this, _, _, cx| this.toggle_subagent_group(group, cx)));
            let mut section = div().flex().flex_col().gap(px(4.0)).child(header);
            if !is_folded {
                for (_, subagent) in members {
                    let name = panel::name(subagent);
                    let session = subagent.session_id.clone();
                    let selected = open.contains(&zeron_proto::droid_session::session_transcript_id(&session));
                    let activity = panel::activity(subagent);
                    let time = panel::time(subagent, now);
                    let title = name.clone();
                    section = section.child(
                        div()
                            .id(SharedString::from(format!("droid-subagent-{session}")))
                            .flex()
                            .flex_col()
                            .gap(px(2.0))
                            .px(px(10.0))
                            .py(px(8.0))
                            .rounded(px(8.0))
                            .cursor_pointer()
                            .when(selected, |el| el.bg(theme.glass_hover()))
                            .hover(|style| style.bg(theme.glass_hover()))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.0))
                                    .child(div().flex_none().size(px(6.0)).rounded_full().bg(dot))
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w_0()
                                            .truncate()
                                            .text_size(crate::typography::ui_rems(13.0))
                                            .text_color(theme.text)
                                            .child(SharedString::from(name)),
                                    )
                                    .when_some(time, |el, time| {
                                        el.child(
                                            div()
                                                .flex_none()
                                                .text_size(crate::typography::ui_rems(11.5))
                                                .text_color(theme.text_faint)
                                                .child(SharedString::from(time)),
                                        )
                                    }),
                            )
                            .when_some(activity, |el, activity| {
                                el.child(
                                    div()
                                        .pl(px(14.0))
                                        .truncate()
                                        .text_size(crate::typography::ui_rems(12.0))
                                        .text_color(theme.text_muted)
                                        .child(SharedString::from(activity)),
                                )
                            })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_droid_subagent(session.clone(), title.clone(), cx)
                            })),
                    );
                }
            }
            list = list.child(section);
        }
        Some(list.into_any_element())
    }
}
