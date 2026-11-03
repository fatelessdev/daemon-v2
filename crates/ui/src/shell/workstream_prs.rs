//! The Workstream tab's Agents and PRs tabs, and the PRs tab itself
//! (decided in [`crate::harness::workstream_prs`]): every pull request the
//! workstream's sessions recorded, in Factory's groups. Each one's state is
//! read once from the provider through Zeron's change request; a row opens
//! the pull request in the session's pane.
use super::*;
use std::collections::HashMap;

use crate::harness::workstream_prs::{self as prs, Kind, Metadata};

#[derive(Default)]
pub(super) struct PrsView {
    /// What the provider said of each pull request (`None`: unreadable).
    metadata: HashMap<String, Option<Metadata>>,
    /// Groups the person opened or folded, over [`Kind::folded_at_first`].
    folded: HashMap<Kind, bool>,
    _reads: Vec<Task<()>>,
}

impl Shell {
    pub(super) fn render_workstream_tabs(&self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let Some(view) = self.mission_v2.as_ref() else {
            return div().into_any_element();
        };
        let open = view
            .listing
            .as_ref()
            .map(|l| {
                prs::open_count(&prs::groups(&l.pull_requests, |url| {
                    view.prs.metadata.get(url).cloned().flatten()
                }))
            })
            .unwrap_or_default();
        let tab = |id: &'static str, label: String, active: bool, show_prs: bool| {
            div()
                .id(id)
                .px(px(10.0))
                .h(px(26.0))
                .flex()
                .items_center()
                .rounded(px(8.0))
                .cursor_pointer()
                .text_size(crate::typography::ui_rems(12.5))
                .text_color(if active { theme.text } else { theme.text_muted })
                .when(active, |el| el.bg(theme.glass_hover()))
                .hover(|style| style.bg(theme.glass_hover()))
                .child(SharedString::from(label))
                .on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(view) = this.mission_v2.as_mut() {
                        view.prs_tab = show_prs;
                    }
                    cx.notify();
                }))
        };
        let prs_label = if open > 0 { format!("{} {open}", prs::TAB) } else { prs::TAB.to_owned() };
        div()
            .flex()
            .gap(px(4.0))
            .px(px(16.0))
            .pt(px(8.0))
            .child(tab("workstream-tab-agents", prs::AGENTS_TAB.to_owned(), !view.prs_tab, false))
            .child(tab("workstream-tab-prs", prs_label, view.prs_tab, true))
            .into_any_element()
    }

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
        let Some(view) = self.mission_v2.as_ref() else {
            return div().into_any_element();
        };
        let device = self.mission_v2_target(&view.chat_id, cx);
        let groups = view
            .listing
            .as_ref()
            .map(|l| prs::groups(&l.pull_requests, |url| view.prs.metadata.get(url).cloned().flatten()))
            .unwrap_or_default();
        let mut list = div()
            .id("workstream-prs")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .px(px(8.0))
            .pb(px(12.0));
        if groups.is_empty() {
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
        list.into_any_element()
    }
}
