//! A workstream's PRs tab in the right pane
//! (decided in [`crate::harness::workstream_prs`]): every pull request the
//! workstream's sessions recorded, in Factory's groups. Each one's state is
//! read once from the provider through Zeron's change request; a row opens
//! the pull request in the session's pane.
use super::*;
use std::collections::HashMap;

use super::workstream_listeners::FilterTarget;
use crate::harness::listener_mark;
use crate::harness::listeners::{UNTITLED, agent_of_pull_request};
use crate::harness::workstream_prs::{self as prs, Kind, Metadata};

/// `missionV2PullRequestList.noAutomationPullRequests`.
const NO_AUTOMATION_PULL_REQUESTS: &str = "No pull requests from this automation";

#[derive(Default)]
pub(super) struct PrsView {
    /// What the provider said of each pull request (`None`: unreadable).
    metadata: HashMap<String, Option<Metadata>>,
    /// Groups the person opened or folded, over [`Kind::folded_at_first`].
    folded: HashMap<Kind, bool>,
    /// The tab's automation filter: one listener's pull requests
    /// (`filter.listenerId`, R:899847).
    pub(super) listener_filter: Option<String>,
    _reads: Vec<Task<()>>,
}

impl Shell {
    /// Read what the provider says of the pull requests not read yet.
    fn read_workstream_prs(&mut self, cx: &mut Context<Self>) {
        let Some(view) = self.mission_v2.as_ref() else {
            return;
        };
        let chat_id = view.chat_id.clone();
        let unread: Vec<String> = view
            .listing
            .as_ref()
            .map(|l| l.pull_requests.iter().map(|pr| pr.url.clone()).collect::<Vec<_>>())
            .unwrap_or_default()
            .into_iter()
            .filter(|url| !view.prs.metadata.contains_key(url))
            .collect();
        if unread.is_empty() {
            return;
        }
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let target = self.mission_v2_target(&chat_id, cx);
        let Some(view) = self.mission_v2.as_mut() else {
            return;
        };
        for url in unread {
            view.prs.metadata.insert(url.clone(), None);
            let mut params = serde_json::json!({ "url": url, "refresh": false });
            if let Some(target) = &target {
                params["targetDeviceId"] = serde_json::json!(target);
            }
            let engine = engine.clone();
            let chat = chat_id.clone();
            view.prs._reads.push(cx.spawn(async move |this, cx| {
                let detail = engine
                    .client()
                    .call(methods::GET_CHANGE_REQUEST, params)
                    .await
                    .ok()
                    .and_then(|v| serde_json::from_value::<zeron_proto::ChangeRequestDetail>(v).ok());
                this.update(cx, |shell, cx| {
                    if let Some(view) = shell.mission_v2.as_mut().filter(|v| v.chat_id == chat) {
                        view.prs.metadata.insert(
                            url,
                            detail.map(|d| Metadata { state: d.state, is_draft: d.is_draft, title: d.title }),
                        );
                        cx.notify();
                    }
                })
                .ok();
            }));
        }
    }

    pub(super) fn render_workstream_prs(&mut self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        self.read_workstream_prs(cx);
        let listeners = self.workstream_listeners(cx);
        let Some(view) = self.mission_v2.as_ref() else {
            return div().into_any_element();
        };
        let device = self.mission_v2_target(&view.chat_id, cx);
        let groups = view
            .listing
            .as_ref()
            .map(|l| prs::groups(&l.pull_requests, |url| view.prs.metadata.get(url).cloned().flatten()))
            .unwrap_or_default();
        let agents: Vec<zeron_proto::mission::MissionV2Agent> =
            view.listing.as_ref().map(|l| l.agents.clone()).unwrap_or_default();
        let filter = view.prs.listener_filter.clone();
        let has_any = !groups.is_empty();
        // Only the filtered listener's rows, in the groups left (R:899856).
        let groups: Vec<_> = groups
            .into_iter()
            .filter_map(|(kind, rows)| {
                let rows: Vec<_> = rows
                    .into_iter()
                    .filter(|row| {
                        filter.as_deref().is_none_or(|id| {
                            agent_of_pull_request(&agents, &row.url)
                                .and_then(|agent| agent.listener_id.as_deref())
                                == Some(id)
                        })
                    })
                    .collect();
                (!rows.is_empty()).then_some((kind, rows))
            })
            .collect();
        let chip = filter.filter(|_| has_any).map(|id| {
            let name = listeners.badges.get(&id).map_or_else(|| UNTITLED.to_owned(), |b| b.name.clone());
            self.listener_filter_chip(FilterTarget::PullRequests, name, theme, cx)
        });
        // What each listener's mark does here.
        let marks: HashMap<String, listener_mark::MarkActions> = agents
            .iter()
            .filter_map(|agent| listeners.mark_of(agent))
            .map(|mark| {
                let actions = self.listener_mark_actions(&mark, Some(FilterTarget::PullRequests), cx);
                (mark.listener.clone(), actions)
            })
            .collect();
        let Some(view) = self.mission_v2.as_ref() else {
            return div().into_any_element();
        };
        let mut list = div()
            .id("workstream-prs")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .px(px(8.0))
            .pb(px(12.0));
        if has_any && groups.is_empty() {
            list = list.child(
                div()
                    .pt(px(48.0))
                    .px(px(24.0))
                    .text_center()
                    .text_size(crate::typography::ui_rems(13.0))
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .child(NO_AUTOMATION_PULL_REQUESTS),
            );
        } else if groups.is_empty() {
            return list
                .child(
                    div()
                        .px(px(10.0))
                        .pt(px(16.0))
                        .flex()
                        .flex_col()
                        .gap(px(4.0))
                        .child(div().text_size(crate::typography::ui_rems(13.0)).text_color(theme.text).child(prs::EMPTY_TITLE))
                        .child(
                            div()
                                .text_size(crate::typography::ui_rems(12.0))
                                .text_color(theme.text_muted)
                                .child(prs::EMPTY_DESCRIPTION),
                        ),
                )
                .into_any_element();
        }
        for (kind, rows) in groups {
            let folded = view.prs.folded.get(&kind).copied().unwrap_or(kind.folded_at_first());
            list = list.child(
                div()
                    .id(SharedString::from(format!("workstream-prs-group-{}", kind.label())))
                    .mt(px(12.0))
                    .px(px(10.0))
                    .h(px(22.0))
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .cursor_pointer()
                    .text_size(crate::typography::ui_rems(12.0))
                    .text_color(theme.text_muted)
                    .child(
                        icon(if folded { icons::ALT_ARROW_RIGHT } else { icons::ALT_ARROW_DOWN })
                            .size(px(10.0))
                            .text_color(theme.text_faint),
                    )
                    .child(SharedString::from(format!("{} \u{b7} {}", kind.label(), rows.len())))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(view) = this.mission_v2.as_mut() {
                            view.prs.folded.insert(kind, !folded);
                        }
                        cx.notify();
                    })),
            );
            if folded {
                continue;
            }
            for row in rows {
                let url = row.url.clone();
                let device = device.clone();
                // Which listener it came from (`se`, R:899952).
                let mark = agent_of_pull_request(&agents, &row.url).and_then(|agent| listeners.mark_of(agent)).map(|mark| {
                    let actions = marks.get(&mark.listener).cloned().unwrap_or_default();
                    listener_mark::row_mark(format!("workstream-pr-automation-{}", row.url), mark, actions, theme)
                });
                list = list.child(
                    div()
                        .id(SharedString::from(format!("workstream-pr-{}", row.url)))
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .px(px(10.0))
                        .py(px(8.0))
                        .rounded(px(8.0))
                        .cursor_pointer()
                        .hover(|style| style.bg(theme.glass_hover()))
                        .child(icon(icons::PULL_REQUEST).size(px(14.0)).text_color(theme.text_muted))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_size(crate::typography::ui_rems(13.0))
                                .text_color(theme.text)
                                .child(SharedString::from(row.title.clone())),
                        )
                        .children(mark)
                        .child(
                            div()
                                .flex_none()
                                .text_size(crate::typography::ui_rems(11.5))
                                .text_color(theme.text_faint)
                                .child(SharedString::from(format!("#{}", row.number))),
                        )
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.open_chat_pull_request(url.clone(), device.clone(), window, cx)
                        })),
                );
            }
        }
        div().flex_1().min_h_0().size_full().flex().flex_col().children(chip).child(list).into_any_element()
    }
}
