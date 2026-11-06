//! The sidebar's Workstreams section (brief §3, rank 38; decided in
//! [`crate::harness::workstreams`]): above Sessions, every workstream's lead
//! as one of Zeron's session rows, its corner saying what the team most
//! needs; about five, then "Show N more"; the header's + starts a new one.
//! Leads leave the Sessions list for it (`AppState::overview_chats`), and
//! agents never get rows. It replaces the Workstreams page.
use std::collections::HashMap;

use super::*;
use crate::harness::workstreams::{self as section, Corner, Row};
use zeron_proto::mission::MissionV2Listing;

/// How often the section reads the workstreams again; the window coming
/// back to the front reads them too ([`super::harness_refocus`]).
const REFRESH: std::time::Duration = std::time::Duration::from_secs(30);

pub(super) struct WorkstreamsSection {
    /// Each device's workstreams, as last read.
    listings: HashMap<String, Vec<MissionV2Listing>>,
    open: bool,
    show_all: bool,
    _refresh: Task<()>,
}

impl WorkstreamsSection {
    /// The listing of the workstream `session` leads, on any device.
    pub(super) fn lead_listing(&self, session: &str) -> Option<&MissionV2Listing> {
        self.listings.values().flatten().find(|l| l.session_id == session)
    }

    /// Show a symbol ahead of the next read.
    pub(super) fn set_symbol(&mut self, session: &str, symbol: Option<String>) {
        if let Some(listing) = self.listings.values_mut().flatten().find(|l| l.session_id == session) {
            listing.symbol = symbol;
        }
    }
}

impl Shell {
    /// Start reading the workstreams in harness mode (once).
    fn ensure_workstreams_section(&mut self, cx: &mut Context<Self>) {
        if self.workstreams_section.is_some() {
            return;
        }
        let refresh = cx.spawn(async move |this, cx| {
            loop {
                let read = this.update(cx, |shell, cx| shell.read_workstreams(cx)).ok().flatten();
                let Some(read) = read else {
                    return;
                };
                read.await;
                cx.background_executor().timer(REFRESH).await;
            }
        });
        self.workstreams_section = Some(WorkstreamsSection {
            listings: HashMap::new(),
            open: true,
            show_all: false,
            _refresh: refresh,
        });
    }

    /// Read every device's workstreams (`ListMissionsV2`): this one and each
    /// device with a project.
    pub(super) fn read_workstreams(&mut self, cx: &mut Context<Self>) -> Option<Task<()>> {
        let state = self.state.read(cx);
        let engine = state.engine().cloned()?;
        let local = state.local_device_id.clone();
        let mut devices: Vec<String> = local.iter().cloned().collect();
        for space in &state.spaces {
            if !devices.contains(&space.device_id) {
                devices.push(space.device_id.clone());
            }
        }
        Some(cx.spawn(async move |this, cx| {
            let reads = devices.into_iter().map(|device| {
                let engine = engine.clone();
                let local = local.clone();
                async move {
                    let mut params = serde_json::json!({});
                    if local.as_deref() != Some(device.as_str()) {
                        params["targetDeviceId"] = serde_json::Value::String(device.clone());
                    }
                    let listings = engine
                        .client()
                        .call(methods::LIST_MISSIONS_V2, params)
                        .await
                        .ok()
                        .and_then(|value| serde_json::from_value::<Vec<MissionV2Listing>>(value).ok());
                    (device, listings)
                }
            });
            let results = futures::future::join_all(reads).await;
            this.update(cx, |shell, cx| {
                if let Some(section) = shell.workstreams_section.as_mut() {
                    // A device that didn't answer keeps what it last listed.
                    for (device, listings) in results {
                        if let Some(listings) = listings {
                            section.listings.insert(device, listings);
                        }
                    }
                    cx.notify();
                }
            })
            .ok();
        }))
    }

    pub(super) fn render_workstreams_section(&mut self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.state.read(cx).mode.is_harness() {
            return None;
        }
        self.ensure_workstreams_section(cx);
        let section_state = self.workstreams_section.as_ref()?;
        let (open, show_all) = (section_state.open, section_state.show_all);
        // Every workstream under All projects; under a project, only its own.
        let rows: Vec<Row> = {
            let state = self.state.read(cx);
            let mut rows = section::rows(&section_state.listings, &state.chats);
            if let Some(filter) = self.settings.space_filter.as_deref() {
                let members = state.space_row(filter).map(|space| state.project_members(space)).unwrap_or_default();
                let checkouts: Vec<(&str, &str)> =
                    members.iter().map(|space| (space.device_id.as_str(), space.path.as_str())).collect();
                let in_filter = state.project_filter(Some(filter));
                rows.retain(|row| section::in_project(row, &state.chats, &in_filter, &checkouts));
            }
            rows
        };
        let lead_on_show = self.mission_v2_chat(cx);
        let plus = div()
            .id("workstreams-new")
            .size(px(20.0))
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(4.0))
            .hover(|el| el.bg(theme.glass_hover()))
            .tooltip(crate::settings::widgets::text_tooltip(section::NEW))
            .on_click(cx.listener(|this, _, window, cx| {
                cx.stop_propagation();
                this.open_new_workstream(window, cx);
            }))
            .child(icon(icons::PLUS).size(px(14.0)).text_color(spaces::sidebar_header_glyph(theme)))
            .into_any_element();
        let chevron = self.sidebar_disclosure_chevron("workstreams", open, theme);
        let header = spaces::sidebar_disclosure_header(
            theme,
            None,
            section::TITLE.into(),
            (!open).then_some(rows.len()),
            Some(plus),
            chevron,
        )
        .id("workstreams-header")
        .on_click(cx.listener(|this, _, _, cx| {
            if let Some(section) = this.workstreams_section.as_mut() {
                section.open = !section.open;
            }
            cx.notify();
        }));
        let mut body = div().w_full().flex().flex_col().gap(px(SIDEBAR_LIST_GAP));
        if open {
            if rows.is_empty() {
                body = body.child(
                    div()
                        .h(px(29.0))
                        .px(px(Theme::SPACE_SM))
                        .flex()
                        .items_center()
                        .text_size(crate::typography::ui_rems(12.0))
                        .text_color(theme.text_muted.opacity(0.5))
                        .child(section::EMPTY),
                );
            }
            let hidden = rows.len().saturating_sub(section::SHOWN);
            let shown = if show_all { rows.len() } else { section::SHOWN };
            for row in rows.iter().take(shown) {
                body = body.child(self.render_workstream_row(row, lead_on_show.as_deref(), theme, cx));
            }
            if hidden > 0 {
                let label = if show_all { "Show less".to_owned() } else { format!("Show {hidden} more") };
                body = body.child(
                    div()
                        .id("workstreams-more")
                        .h(px(26.0))
                        .px(px(Theme::SPACE_SM))
                        .flex()
                        .items_center()
                        .rounded(px(Theme::CONTROL_RADIUS))
                        .cursor_pointer()
                        .text_size(crate::typography::ui_rems(12.0))
                        .text_color(theme.text_muted)
                        .hover(|el| el.bg(theme.glass_hover()))
                        .on_click(cx.listener(|this, _, _, cx| {
                            if let Some(section) = this.workstreams_section.as_mut() {
                                section.show_all = !section.show_all;
                            }
                            cx.notify();
                        }))
                        .child(SharedString::from(label)),
                );
            }
        }
        Some(
            div()
                .w_full()
                .flex()
                .flex_col()
                .pt(px(4.0))
                .pb(px(Theme::SPACE_SM))
                .child(header)
                .child(body.pt(px(spaces::SIDEBAR_DISCLOSURE_BODY_INSET)))
                .into_any_element(),
        )
    }

    /// One workstream: its lead's session row, with the team's state in
    /// the corner; one no chat holds yet resumes into a new chat.
    fn render_workstream_row(&mut self, row: &Row, lead_on_show: Option<&str>, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let (name, chat) = {
            let state = self.state.read(cx);
            let chat = row.chat.as_ref().and_then(|id| state.chats.iter().find(|c| &c.id == id)).cloned();
            (section::name(row, &state.chats), chat)
        };
        let status = match section::corner(&row.listing) {
            Corner::Question | Corner::Approval => zeron_proto::ChatIndicator::AwaitingInput,
            Corner::Working => zeron_proto::ChatIndicator::Working,
            Corner::Age => zeron_proto::ChatIndicator::Idle,
        };
        let now = Utc::now();
        match chat {
            Some(chat) => {
                let time_ago = zeron_proto::view::format_time_ago(chat.last_message_at.unwrap_or(chat.created_at), now);
                // The lead and its agents keep the row selected.
                let selected = lead_on_show == Some(chat.id.as_str());
                self.render_chat_row(
                    chat.id.clone(),
                    transcript::single_line(&name).into(),
                    time_ago.into(),
                    SharedString::default(),
                    chat.branch.clone().map(SharedString::from),
                    None,
                    Some(zeron_proto::HarnessId::Droid),
                    status,
                    selected,
                    false,
                    false,
                    None,
                    None,
                    false,
                    None,
                    theme,
                    cx,
                )
            }
            None => {
                let (listing, device) = (row.listing.clone(), row.device.clone());
                div()
                    .id(SharedString::from(format!("workstream-resume-{}", row.listing.session_id)))
                    .h(px(29.0))
                    .px(px(Theme::SPACE_SM))
                    .flex()
                    .items_center()
                    .gap(px(Theme::SPACE_SM))
                    .rounded(px(Theme::CONTROL_RADIUS))
                    .cursor_pointer()
                    .text_size(crate::typography::ui_rems(13.0))
                    .text_color(theme.text_muted)
                    .hover(|el| el.bg(theme.glass_hover()).text_color(theme.text))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.resume_mission(listing.as_listing(), Some(device.clone()), cx)
                    }))
                    .child(
                        icon(crate::harness::workstream_symbol::of(row.listing.symbol.as_deref()).glyph)
                            .size(px(14.0))
                            .flex_none()
                            .text_color(theme.text_muted),
                    )
                    .child(div().flex_1().min_w_0().truncate().child(SharedString::from(name)))
                    .into_any_element()
            }
        }
    }
}
