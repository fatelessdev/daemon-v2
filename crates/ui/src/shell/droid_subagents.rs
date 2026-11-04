//! A Droid chat's Subagents panel, in the right pane's Mission tab when the
//! chat is neither a mission nor a workstream, as the Factory desktop app's
//! session panel lists them (decided in [`crate::harness::subagents`]). A row
//! opens the subagent as its own session, a child chat (docs/adr/0004), and
//! the panel stays on show beside it listing its parent's subagents, as
//! Factory keeps the Subagents tab open (shot `27`).
use super::*;
use crate::harness::subagents::{self as panel, Group};
use zeron_proto::droid_session::{DroidSessionState, Subagent};

/// The Subagents tab ([`crate::harness::tabs`]).
const SUBAGENTS: RightSurface = RightSurface::Harness(crate::harness::tabs::HarnessTab::Subagents);

/// The parent's subagents while one of them is the chat on show: the
/// parent's session, watched for its list.
pub(super) struct SubagentHost {
    pub(super) chat_id: String,
    pub(super) subagents: Vec<Subagent>,
    _watch: Task<()>,
}

impl Shell {
    /// The selected chat is a plain Droid chat, or one of its subagents,
    /// whose Mission tab is its Subagents panel.
    pub(super) fn droid_subagents_tab(&self, cx: &App) -> bool {
        let subagent = self
            .selected_droid_child(cx)
            .is_some_and(|(kind, _)| kind == crate::harness::children::Kind::Subagent);
        (subagent || self.droid_session_state().is_some())
            && self.mission_v2_chat(cx).is_none()
            && self.mission_chat(cx).is_none()
            && !self.mission_tabs.contains_key(&self.panel_key(cx))
    }

    /// The chat whose subagents the panel lists, with the subagent on show:
    /// the selected chat, or its parent while a subagent of it is selected.
    fn subagent_host(&self, cx: &App) -> Option<(String, Option<String>)> {
        match self.selected_droid_child(cx) {
            Some((crate::harness::children::Kind::Subagent, chat)) => {
                Some((chat.parent_chat_id.clone()?, chat.harness_session_id.clone()))
            }
            _ => Some((self.state.read(cx).selected_chat.clone()?, None)),
        }
    }

    /// Watch the parent's session while one of its subagents is on show.
    /// A mission worker on show watches its orchestrator too, for the
    /// orchestrator's subagents in the mission sidebar (Factory's `rft`).
    pub(super) fn prepare_subagent_host(&mut self, cx: &mut Context<Self>) {
        let worker_parent = self
            .selected_droid_child(cx)
            .filter(|(kind, _)| *kind == crate::harness::children::Kind::Worker)
            .and_then(|(_, chat)| chat.parent_chat_id);
        let host = match (self.subagent_host(cx), worker_parent) {
            (_, Some(parent)) => parent,
            (Some((host, Some(_))), None) => host,
            _ => {
                self.droid_subagent_host = None;
                return;
            }
        };
        if self.droid_subagent_host.as_ref().is_some_and(|h| h.chat_id == host) {
            return;
        }
        let (session, device) = {
            let state = self.state.read(cx);
            let Some(chat) = state.chats.iter().find(|c| c.id == host) else {
                return;
            };
            let device = (state.local_device_id.as_deref() != Some(chat.device_id.as_str()))
                .then(|| chat.device_id.clone());
            (chat.harness_session_id.clone().unwrap_or_default(), device)
        };
        if session.is_empty() {
            return;
        }
        let state = self.state.clone();
        let watched = host.clone();
        let watch = cx.spawn(async move |this, cx| {
            let Some(engine) = state.read_with(cx, |state, _| state.engine().cloned()) else {
                return;
            };
            let mut params = serde_json::json!({ "sessionId": session });
            if let Some(device) = &device {
                params["targetDeviceId"] = serde_json::json!(device);
            }
            let Ok(mut rx) = engine.client().subscribe_checked(methods::WATCH_DROID_SESSION, params).await else {
                return;
            };
            while let Some(value) = rx.recv().await {
                let Ok(next) = serde_json::from_value::<DroidSessionState>(value) else {
                    continue;
                };
                let alive = this
                    .update(cx, |shell, cx| {
                        let Some(host) = shell.droid_subagent_host.as_mut().filter(|h| h.chat_id == watched) else {
                            return false;
                        };
                        host.subagents = next.subagents;
                        cx.notify();
                        true
                    })
                    .unwrap_or(false);
                if !alive {
                    return;
                }
            }
        });
        self.droid_subagent_host = Some(SubagentHost {
            chat_id: host,
            subagents: Vec::new(),
            _watch: watch,
        });
    }

    /// Once the chat has started a subagent, its Subagents tab is there.
    pub(super) fn offer_droid_subagents(&mut self, cx: &mut Context<Self>) {
        if !self.droid_subagents_tab(cx) {
            return;
        }
        // A subagent opens with its parent's panel on show, as Factory keeps
        // the Subagents tab open beside it.
        let on_show = self.subagent_host(cx).is_some_and(|(_, on_show)| on_show.is_some());
        if on_show && self.missions_opened.insert(self.active_chat.clone()) {
            self.set_surfaces_open(true, cx);
            let key = self.panel_key(cx);
            push_unique_right_surface(self.right_tabs.entry(key).or_default(), SUBAGENTS);
            self.set_right_active(SUBAGENTS, cx);
            return;
        }
        let started = on_show || self.droid_session_state().is_some_and(|s| !s.subagents.is_empty());
        if !started {
            return;
        }
        let key = self.panel_key(cx);
        let tabs = self.right_tabs.entry(key).or_default();
        if !tabs.contains(&SUBAGENTS) {
            push_unique_right_surface(tabs, SUBAGENTS);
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
        let Some((host, _)) = self.subagent_host(cx) else {
            return;
        };
        self.open_droid_child(
            super::droid_children::DroidChild {
                parent_chat_id: host,
                session_id: session,
                kind: zeron_proto::ChildKind::Subagent,
                title: Some(title),
                cwd: None,
            },
            cx,
        );
    }

    pub(super) fn render_droid_subagents(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.droid_subagents_tab(cx) {
            return None;
        }
        let on_show = self.subagent_host(cx).and_then(|(_, on_show)| on_show);
        let subagents = match (&on_show, &self.droid_subagent_host) {
            (Some(_), Some(host)) => host.subagents.clone(),
            (Some(_), None) => Vec::new(),
            (None, _) => self.droid_session_state().map(|s| s.subagents.clone()).unwrap_or_default(),
        };
        let folded = self
            .droid_session
            .as_ref()
            .map(|w| w.subagent_groups_folded.clone())
            .unwrap_or_default();
        let theme = Theme::of(cx).clone();
        let now = Utc::now().timestamp_millis();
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
                    let selected = on_show.as_deref() == Some(session.as_str());
                    let activity = panel::activity(subagent);
                    let time = panel::time(subagent, now);
                    let title = panel::session_title(subagent);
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
