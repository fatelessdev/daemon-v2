//! Harness mode's Workstreams page, beside Missions and Automations: every
//! Droid workstream (Factory's name for Missions 2.0: a lead session whose
//! agents are sessions of their own) on every device that has projects
//! (`ListMissionsV2`). As in Factory's `/missions` Workstreams view, a row
//! shows the team, not a plan: no states or progress, its agents and what
//! they are doing. A row opens the lead's chat, or resumes a workstream no
//! chat holds yet (started in Droid's own TUI) into a new one.
use std::collections::HashMap;

use chrono::{DateTime, Utc};
use gpui::{
    Context, Entity, EventEmitter, InteractiveElement, IntoElement, ParentElement, Render,
    SharedString, StatefulInteractiveElement, Styled, Task, Window, div,
    prelude::FluentBuilder as _, px,
};
use zeron_proto::mission::{MissionV2AgentStatus, MissionV2Listing};
use zeron_rpc::methods;

use crate::{popover, settings::widgets, state::AppState, theme::Theme};

pub enum WorkstreamsPageEvent {
    /// "New workstream": the new-session canvas set to Workstream.
    New,
    /// Open this lead chat.
    Open(String),
    /// Resume a workstream no chat holds, on the device that has it.
    Resume {
        listing: MissionV2Listing,
        device: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tab {
    All,
    Working,
    Waiting,
}

impl Tab {
    const ALL: [(Tab, &'static str, &'static str); 3] = [
        (Tab::All, "All", "workstreams-tab-all"),
        (Tab::Working, "Working", "workstreams-tab-working"),
        (Tab::Waiting, "Waiting", "workstreams-tab-waiting"),
    ];

    /// Working: an agent is mid-turn. Waiting: every agent has ended its
    /// turn, so the team waits on its lead (or on you).
    pub fn admits(self, listing: &MissionV2Listing) -> bool {
        match self {
            Tab::All => true,
            Tab::Working => working(listing) > 0,
            Tab::Waiting => working(listing) == 0,
        }
    }
}

fn working(listing: &MissionV2Listing) -> usize {
    listing
        .agents
        .iter()
        .filter(|agent| agent.status == MissionV2AgentStatus::Working)
        .count()
}

/// One workstream and where it lives.
#[derive(Debug, Clone)]
pub struct Row {
    pub listing: MissionV2Listing,
    pub device: String,
    /// The Zeron chat bound to its lead session, if any.
    pub chat: Option<String>,
}

pub struct WorkstreamsPage {
    state: Entity<AppState>,
    scroll: widgets::PageScroll,
    tab: Tab,
    /// The sidebar's project filter: only that folder's workstreams.
    scope: Option<String>,
    /// Per device: its workstreams, or why they couldn't be read.
    listings: HashMap<String, Result<Vec<MissionV2Listing>, String>>,
    loading: bool,
    _load: Option<Task<()>>,
}

impl EventEmitter<WorkstreamsPageEvent> for WorkstreamsPage {}

impl WorkstreamsPage {
    pub fn new(state: Entity<AppState>, cx: &mut Context<Self>) -> Self {
        let mut page = Self {
            state,
            scroll: widgets::PageScroll::default(),
            tab: Tab::All,
            scope: None,
            listings: HashMap::new(),
            loading: false,
            _load: None,
        };
        page.refresh(cx);
        page
    }

    /// The devices to read: this one and every device with a project.
    fn devices(state: &AppState) -> Vec<String> {
        let mut devices: Vec<String> = state.local_device_id.iter().cloned().collect();
        for space in &state.spaces {
            if !devices.contains(&space.device_id) {
                devices.push(space.device_id.clone());
            }
        }
        devices
    }

    /// Re-read every device's workstreams.
    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        let state = self.state.read(cx);
        let Some(engine) = state.engine().cloned() else {
            return;
        };
        let local = state.local_device_id.clone();
        let devices = Self::devices(state);
        self.loading = true;
        self._load = Some(cx.spawn(async move |this, cx| {
            let reads = devices.into_iter().map(|device| {
                let engine = engine.clone();
                let local = local.clone();
                async move {
                    let mut params = serde_json::json!({});
                    if local.as_deref() != Some(device.as_str()) {
                        params["targetDeviceId"] = serde_json::Value::String(device.clone());
                    }
                    let result = engine
                        .client()
                        .call(methods::LIST_MISSIONS_V2, params)
                        .await
                        .map_err(|err| err.to_string())
                        .map(|value| serde_json::from_value(value).unwrap_or_default());
                    (device, result)
                }
            });
            let results = futures::future::join_all(reads).await;
            this.update(cx, |page, cx| {
                page.listings = results.into_iter().collect();
                page.loading = false;
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    /// Follow the sidebar's project filter (`None` = All projects).
    pub fn set_scope(&mut self, scope: Option<String>, cx: &mut Context<Self>) {
        if self.scope != scope {
            self.scope = scope;
            cx.notify();
        }
    }

    fn select_tab(&mut self, tab: Tab, cx: &mut Context<Self>) {
        self.tab = tab;
        cx.notify();
    }

    /// Every workstream found, most recently active first, with its chat.
    pub fn rows(&self, cx: &gpui::App) -> Vec<Row> {
        let state = self.state.read(cx);
        let mut rows = rows(&self.listings, state);
        if let Some(space) = self.scope.as_deref().and_then(|id| state.space_row(id)) {
            let folder = normalize(&space.path);
            rows.retain(|row| {
                row.device == space.device_id
                    && row.listing.cwd.as_deref().map(normalize).as_deref() == Some(folder.as_str())
            });
        }
        rows
    }

    fn open(&mut self, row: Row, cx: &mut Context<Self>) {
        cx.emit(match row.chat {
            Some(chat) => WorkstreamsPageEvent::Open(chat),
            None => WorkstreamsPageEvent::Resume {
                listing: row.listing,
                device: row.device,
            },
        });
    }

    fn on_scroll_hovered(&mut self, hovered: &bool, _: &mut Window, cx: &mut Context<Self>) {
        if self.scroll.set_list_hovered(*hovered) {
            cx.notify();
        }
    }
}

fn normalize(path: &str) -> String {
    path.trim_end_matches(['/', '\\']).to_lowercase()
}

pub fn rows(
    listings: &HashMap<String, Result<Vec<MissionV2Listing>, String>>,
    state: &AppState,
) -> Vec<Row> {
    let mut rows: Vec<Row> = listings
        .iter()
        .filter_map(|(device, result)| Some((device, result.as_ref().ok()?)))
        .flat_map(|(device, listings)| {
            listings.iter().map(|listing| Row {
                chat: state
                    .chats
                    .iter()
                    .find(|chat| {
                        chat.device_id == *device
                            && chat.harness_session_id.as_deref() == Some(&listing.session_id)
                    })
                    .map(|chat| chat.id.clone()),
                listing: listing.clone(),
                device: device.clone(),
            })
        })
        .collect();
    rows.sort_by(|a, b| b.listing.updated_at.cmp(&a.listing.updated_at));
    rows
}

impl popover::ScrollRailHost for WorkstreamsPage {
    fn rail_bar(&mut self) -> &mut popover::MenuScrollbarState {
        self.scroll.rail_bar()
    }

    fn rail_scroll(&self) -> Option<gpui::ScrollHandle> {
        self.scroll.rail_scroll()
    }
}

/// The lead chat's team lines in Factory's words (`fju` "{{count}}
/// waiting", `hju` "{{count}} agents working"), else "Waiting on the lead"
/// or "No agents yet".
fn team_status(listing: &MissionV2Listing) -> (String, bool) {
    let waiting = listing
        .agents
        .iter()
        .filter(|agent| agent.status == MissionV2AgentStatus::WaitingOnYou)
        .count();
    let working = working(listing);
    let mut parts = Vec::new();
    if waiting > 0 {
        parts.push(format!("{waiting} waiting"));
    }
    match working {
        0 => {}
        1 => parts.push("1 agent working".into()),
        n => parts.push(format!("{n} agents working")),
    }
    if parts.is_empty() {
        let text = if listing.agents.is_empty() {
            "No agents yet"
        } else {
            "Waiting on the lead"
        };
        return (text.into(), false);
    }
    (parts.join(" · "), working > 0)
}

fn render_row(
    row: &Row,
    ix: usize,
    first: bool,
    last: bool,
    theme: &Theme,
    state: &AppState,
) -> gpui::Stateful<gpui::Div> {
    let listing = &row.listing;
    let cell = |text: SharedString, width: f32, color| {
        div()
            .w(px(width))
            .flex_none()
            .min_w_0()
            .truncate()
            .text_size(crate::typography::ui_rems(12.0))
            .text_color(color)
            .child(text)
    };
    let folder = listing.cwd.clone().unwrap_or_default();
    let folder_name = folder
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .to_string();
    let device = state
        .device_name(&row.device)
        .unwrap_or(row.device.as_str())
        .to_string();
    let updated = listing
        .updated_at
        .as_deref()
        .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
        .map(|at| crate::pull_requests::relative_time(at.to_utc(), Utc::now()))
        .unwrap_or_else(|| "-".into());
    let (status, active) = team_status(listing);
    div()
        .id(("workstream-row", ix))
        .px(px(16.0))
        .py(px(12.0))
        .min_h(px(60.0))
        .when(!first, |el| {
            el.border_t_1().border_color(widgets::row_divider(theme))
        })
        .when(first, |row| row.rounded_t(px(12.0)))
        .when(last, |row| row.rounded_b(px(12.0)))
        .flex()
        .items_center()
        .flex_nowrap()
        .gap(px(Theme::SPACE_LG))
        .cursor_pointer()
        .hover(|style| style.bg(theme.glass_hover()))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .gap(px(2.0))
                .child(
                    div()
                        .truncate()
                        .text_size(crate::typography::ui_rems(13.0))
                        .font_weight(gpui::FontWeight::MEDIUM)
                        .text_color(theme.text)
                        .child(SharedString::from(
                            listing.title.clone().unwrap_or_else(|| "Untitled workstream".into()),
                        )),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .text_size(crate::typography::ui_rems(11.5))
                        .child(
                            div()
                                .text_color(if active { theme.accent } else { theme.text_muted })
                                .child(SharedString::from(status)),
                        )
                        .when(row.chat.is_none(), |el| {
                            el.child(div().text_color(theme.text_faint).child("· not opened here"))
                        }),
                ),
        )
        .child(
            cell(folder_name.into(), 140.0, theme.text_muted)
                .id(("workstream-folder", ix))
                .tooltip(widgets::text_tooltip(SharedString::from(folder.clone()))),
        )
        .child(cell(device.into(), 110.0, theme.text_muted))
        .child(cell(
            match listing.agents.len() {
                1 => "1 agent".to_string(),
                n => format!("{n} agents"),
            }
            .into(),
            72.0,
            theme.text_muted,
        ))
        .child(cell(updated.into(), 72.0, theme.text_faint).text_right())
}

impl Render for WorkstreamsPage {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::of(cx).for_settings_surface();
        let all = self.rows(cx);
        let rows: Vec<Row> = all
            .iter()
            .filter(|row| self.tab.admits(&row.listing))
            .cloned()
            .collect();
        let failed: Vec<String> = {
            let state = self.state.read(cx);
            self.listings
                .iter()
                .filter(|(_, result)| result.is_err())
                .map(|(device, _)| state.device_name(device).unwrap_or(device).to_string())
                .collect()
        };
        let tabs = div()
            .id("workstreams-tabs")
            .role(gpui::Role::TabList)
            .aria_label("Workstreams to show")
            .mt(px(16.0))
            .ml(px(4.0))
            .p(px(2.0))
            .flex_none()
            .self_start()
            .rounded(px(8.0))
            .bg(crate::theme::ink(0.035))
            .flex()
            .items_center()
            .gap(px(2.0))
            .children(Tab::ALL.into_iter().map(|(tab, label, id)| {
                let chosen = self.tab == tab;
                let count = all.iter().filter(|row| tab.admits(&row.listing)).count();
                crate::surface_chrome::tab_frame(id, chosen, &theme)
                    .role(gpui::Role::Tab)
                    .when(chosen, |el| el.shadow(crate::theme::card_selected_shadows()))
                    .hover(|style| style.bg(crate::theme::wash(0.06)))
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .px(px(12.0))
                    .child(SharedString::from(if count > 0 && tab != Tab::All {
                        format!("{label} {count}")
                    } else {
                        label.to_string()
                    }))
                    .on_click(cx.listener(move |page, _, _, cx| page.select_tab(tab, cx)))
            }));
        let state = self.state.read(cx);
        let body = if rows.is_empty() {
            div()
                .mt(px(24.0))
                .px(px(8.0))
                .text_size(crate::typography::ui_rems(13.0))
                .text_color(theme.text_muted)
                .child(SharedString::from(if self.loading && self.listings.is_empty() {
                    "Loading workstreams…"
                } else if all.is_empty() {
                    "No workstreams yet. Start one with New workstream: a lead that \
                     spawns agents, each in its own session."
                } else {
                    "No workstreams here."
                }))
                .into_any_element()
        } else {
            widgets::section_card(&theme)
                .children(rows.iter().enumerate().map(|(ix, row)| {
                    let open = row.clone();
                    render_row(row, ix, ix == 0, ix + 1 == rows.len(), &theme, state)
                        .on_click(cx.listener(move |page, _, _, cx| page.open(open.clone(), cx)))
                }))
                .into_any_element()
        };
        let notice = (!failed.is_empty()).then(|| {
            div()
                .mt(px(12.0))
                .px(px(8.0))
                .text_size(crate::typography::ui_rems(12.0))
                .text_color(theme.text_faint)
                .child(SharedString::from(format!(
                    "Couldn't read workstreams on {}.",
                    failed.join(", ")
                )))
        });
        let refresh = div()
            .id("workstreams-refresh")
            .size(px(28.0))
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(6.0))
            .cursor_pointer()
            .hover(|style| style.bg(crate::theme::ink(0.04)))
            .when(self.loading, |el| el.opacity(0.5))
            .on_click(cx.listener(|page, _, _, cx| page.refresh(cx)))
            .tooltip(widgets::text_tooltip("Refresh workstreams"))
            .child(
                crate::icons::icon(crate::icons::REFRESH)
                    .size(px(16.0))
                    .text_color(theme.text_muted),
            );
        let new = div()
            .id("workstreams-new")
            .h(px(28.0))
            .px(px(12.0))
            .flex()
            .items_center()
            .rounded(px(8.0))
            .cursor_pointer()
            .border_1()
            .border_color(theme.border)
            .text_size(crate::typography::ui_rems(12.5))
            .font_weight(gpui::FontWeight::MEDIUM)
            .text_color(theme.text)
            .hover(|style| style.bg(crate::theme::ink(0.04)))
            .on_click(cx.listener(|_, _, _, cx| cx.emit(WorkstreamsPageEvent::New)))
            .child("New workstream");
        let scrollbar = popover::rail(self, "workstreams-page-scrollbar", &theme, cx);
        div()
            .id("workstreams-page-host")
            .relative()
            .size_full()
            .on_hover(cx.listener(Self::on_scroll_hovered))
            .child(
                crate::edge_fade::edge_faded(
                    16.0,
                    true,
                    true,
                    div()
                        .id("workstreams-page")
                        .size_full()
                        .overflow_y_scroll()
                        .track_scroll(&self.scroll.scroll)
                        .child(
                            widgets::page_column()
                                .child(
                                    div()
                                        .flex()
                                        .flex_row()
                                        .items_end()
                                        .gap(px(12.0))
                                        .child(
                                            div()
                                                .flex_1()
                                                .min_w_0()
                                                .child(widgets::page_header(
                                                    &theme,
                                                    "Workstreams",
                                                    (!all.is_empty()).then_some(all.len()),
                                                ))
                                                .child(widgets::page_subtitle(
                                                    &theme,
                                                    "A lead that spawns agents, each in its own \
                                                     session, and talks to them for you.",
                                                )),
                                        )
                                        .child(refresh)
                                        .child(new),
                                )
                                .child(tabs)
                                .child(body)
                                .children(notice),
                        ),
                )
                .fade_overflow_y(&self.scroll.scroll),
            )
            .children(scrollbar)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeron_proto::mission::MissionV2Agent;

    fn listing(statuses: &[MissionV2AgentStatus]) -> MissionV2Listing {
        MissionV2Listing {
            pull_requests: Vec::new(),
            session_id: "lead".into(),
            title: Some("Ship it".into()),
            cwd: Some(r"C:\work\app".into()),
            updated_at: None,
            agents: statuses
                .iter()
                .enumerate()
                .map(|(ix, status)| MissionV2Agent {
                    session_id: format!("a{ix}"),
                    title: None,
                    status: *status,
                    updated_at: None,
                    last_text: None,
                    pending_questions: 0,
                    pending_permissions: 0,
                })
                .collect(),
        }
    }

    #[test]
    fn tabs_and_status_follow_the_team() {
        use MissionV2AgentStatus::*;
        let busy = listing(&[Working, Idle, WaitingOnYou]);
        let quiet = listing(&[Idle]);
        assert!(Tab::Working.admits(&busy) && !Tab::Waiting.admits(&busy));
        assert!(Tab::Waiting.admits(&quiet) && Tab::All.admits(&quiet));
        assert_eq!(team_status(&busy).0, "1 waiting · 1 agent working");
        assert_eq!(team_status(&quiet).0, "Waiting on the lead");
        assert_eq!(team_status(&listing(&[])).0, "No agents yet");
    }
}
