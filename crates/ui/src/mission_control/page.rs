//! Harness mode's Missions page (docs/design/harness-mode.md, P2): Factory's
//! Mission Control page drawn as one of Zeron's pages. Every mission on every
//! device that has projects, read from Droid's mission store, filtered by
//! state. A row opens the mission's chat, or resumes a mission no chat holds
//! yet (started in Droid's own TUI) into a new one.
use std::collections::HashMap;

use chrono::{DateTime, Utc};
use gpui::{
    Context, Entity, EventEmitter, InteractiveElement, IntoElement, ParentElement, Render,
    SharedString, StatefulInteractiveElement, Styled, Task, Window, div,
    prelude::FluentBuilder as _, px,
};
use zeron_proto::mission::{MissionListing, MissionState};
use zeron_rpc::methods;

use crate::{popover, settings::widgets, state::AppState, theme::Theme};

pub enum MissionsPageEvent {
    /// "New mission": the new-session canvas in Mission mode.
    New,
    /// Open this mission chat.
    Open(String),
    /// Resume a mission no chat holds, on the device that has it.
    Resume {
        listing: MissionListing,
        device: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tab {
    All,
    Running,
    Paused,
    Completed,
}

impl Tab {
    const ALL: [(Tab, &'static str, &'static str); 4] = [
        (Tab::All, "All", "missions-tab-all"),
        (Tab::Running, "Running", "missions-tab-running"),
        (Tab::Paused, "Paused", "missions-tab-paused"),
        (Tab::Completed, "Completed", "missions-tab-completed"),
    ];

    /// Running holds every mission still under way, including the ones
    /// planning or waiting on the user; Paused and Completed are exact.
    pub fn admits(self, state: MissionState) -> bool {
        match self {
            Tab::All => true,
            Tab::Paused => state == MissionState::Paused,
            Tab::Completed => state == MissionState::Completed,
            Tab::Running => !matches!(state, MissionState::Paused | MissionState::Completed),
        }
    }
}

/// `missions.states.*`.
pub fn state_label(state: MissionState) -> &'static str {
    match state {
        MissionState::Running => "Running",
        MissionState::Paused => "Paused",
        MissionState::Completed => "Completed",
        MissionState::OrchestratorTurn => "Orch. Turn",
        MissionState::Planning => "Planning",
        MissionState::AwaitingInput => "Awaiting Input",
        MissionState::Initializing => "Initializing",
    }
}

/// One mission and where it lives.
#[derive(Debug, Clone)]
pub struct Row {
    pub listing: MissionListing,
    pub device: String,
    /// The Zeron chat bound to its orchestrator session, if any.
    pub chat: Option<String>,
}

pub struct MissionsPage {
    state: Entity<AppState>,
    scroll: widgets::PageScroll,
    tab: Tab,
    /// The sidebar's project filter: only that folder's missions.
    scope: Option<String>,
    /// Per device: its missions, or why they couldn't be read.
    listings: HashMap<String, Result<Vec<MissionListing>, String>>,
    loading: bool,
    _load: Option<Task<()>>,
}

impl EventEmitter<MissionsPageEvent> for MissionsPage {}

impl MissionsPage {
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

    /// Re-read every device's missions (the page shows; a mission changed).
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
                        .call(methods::LIST_MISSIONS, params.clone())
                        .await
                        .map_err(|err| err.to_string())
                        .map(|value| {
                            serde_json::from_value::<Vec<MissionListing>>(value).unwrap_or_default()
                        });
                    // Missions 2.0 beside them, each marked by its agents; a
                    // device that can't answer (an older engine) has none.
                    let v2: Vec<MissionListing> = engine
                        .client()
                        .call(methods::LIST_MISSIONS_V2, params)
                        .await
                        .ok()
                        .and_then(|value| {
                            serde_json::from_value::<Vec<zeron_proto::mission::MissionV2Listing>>(value).ok()
                        })
                        .unwrap_or_default()
                        .iter()
                        .map(|mission| mission.as_listing())
                        .collect();
                    let result = result.map(|mut listings| {
                        listings.extend(v2);
                        listings
                    });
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

    /// Every mission found, newest first, with its chat when one holds it.
    pub fn rows(&self, cx: &gpui::App) -> Vec<Row> {
        let state = self.state.read(cx);
        let mut rows = rows(&self.listings, state);
        if let Some(space) = self.scope.as_deref().and_then(|id| state.space_row(id)) {
            rows.retain(|row| in_folder(row, &space.device_id, &space.path));
        }
        rows
    }

    fn open(&mut self, row: Row, cx: &mut Context<Self>) {
        cx.emit(match row.chat {
            Some(chat) => MissionsPageEvent::Open(chat),
            None => MissionsPageEvent::Resume {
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

fn timestamp(listing: &MissionListing) -> Option<DateTime<Utc>> {
    listing
        .created_at
        .as_deref()
        .or(listing.updated_at.as_deref())
        .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
        .map(|t| t.to_utc())
}

pub fn rows(
    listings: &HashMap<String, Result<Vec<MissionListing>, String>>,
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
    rows.sort_by(|a, b| {
        let at = |row: &Row| {
            row.listing
                .updated_at
                .as_deref()
                .or(row.listing.created_at.as_deref())
                .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
                .map_or(0, |t| t.timestamp_millis())
        };
        at(b).cmp(&at(a))
    });
    rows
}

impl popover::ScrollRailHost for MissionsPage {
    fn rail_bar(&mut self) -> &mut popover::MenuScrollbarState {
        self.scroll.rail_bar()
    }

    fn rail_scroll(&self) -> Option<gpui::ScrollHandle> {
        self.scroll.rail_scroll()
    }
}

/// The mission runs in `path` on `device` (paths compared the way Windows
/// and macOS file systems do: case and trailing separators aside).
fn in_folder(row: &Row, device: &str, path: &str) -> bool {
    let norm = |p: &str| {
        p.trim_end_matches(['/', '\\'])
            .replace('\\', "/")
            .to_lowercase()
    };
    row.device == device
        && row
            .listing
            .working_directory
            .as_deref()
            .is_some_and(|dir| norm(dir) == norm(path))
}

/// Folder name, the full path in the tooltip.
fn folder_name(path: &str) -> &str {
    path.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .filter(|name| !name.is_empty())
        .unwrap_or(path)
}

fn state_color(state: MissionState, theme: &Theme) -> gpui::Hsla {
    match state {
        MissionState::Completed => theme.success,
        MissionState::Paused => theme.warning,
        MissionState::AwaitingInput => theme.warning,
        _ => theme.accent,
    }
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
    let folder = listing.working_directory.clone().unwrap_or_default();
    let device = state
        .device_name(&row.device)
        .unwrap_or(row.device.as_str())
        .to_string();
    let (done, total) = (
        listing.completed_features.unwrap_or(0),
        listing.total_features.unwrap_or(0),
    );
    let fraction = if total == 0 {
        0.0
    } else {
        done as f32 / total as f32
    };
    let created = timestamp(listing)
        .map(|at| crate::pull_requests::relative_time(at, Utc::now()))
        .unwrap_or_else(|| "-".into());
    // The Pull Requests table's row: edge to edge in its card, so the hover
    // fills it (the card's own corners on the first and last).
    div()
        .id(("mission-row", ix))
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
                            listing
                                .title
                                .clone()
                                .unwrap_or_else(|| "Untitled mission".into()),
                        )),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .text_size(crate::typography::ui_rems(11.5))
                        .when(listing.v2_agents.is_some(), |el| {
                            el.child(
                                div()
                                    .px(px(5.0))
                                    .rounded(px(4.0))
                                    .bg(crate::theme::wash(0.08))
                                    .text_color(theme.text_muted)
                                    .child("2.0"),
                            )
                        })
                        .child(
                            div()
                                .text_color(state_color(listing.state, theme))
                                .child(state_label(listing.state)),
                        )
                        .when(row.chat.is_none(), |el| {
                            el.child(
                                div()
                                    .text_color(theme.text_faint)
                                    .child("· not opened here"),
                            )
                        }),
                ),
        )
        .child(
            cell(
                folder_name(&folder).to_string().into(),
                140.0,
                theme.text_muted,
            )
            .id(("mission-folder", ix))
            .tooltip(widgets::text_tooltip(SharedString::from(folder.clone()))),
        )
        .child(cell(device.into(), 110.0, theme.text_muted))
        .when_some(listing.v2_agents, |el, agents| {
            el.child(cell(
                match agents {
                    1 => "1 agent".to_string(),
                    n => format!("{n} agents"),
                }
                .into(),
                120.0,
                theme.text_muted,
            ))
        })
        .when(listing.v2_agents.is_none(), |el| el.child(
            div()
                .w(px(120.0))
                .flex_none()
                .flex()
                .items_center()
                .gap(px(8.0))
                .child(
                    div()
                        .flex_1()
                        .h(px(4.0))
                        .rounded_full()
                        .bg(crate::theme::wash(0.10))
                        .child(
                            div()
                                .h_full()
                                .rounded_full()
                                .w(gpui::relative(fraction))
                                .bg(state_color(listing.state, theme)),
                        ),
                )
                .child(
                    div()
                        .flex_none()
                        .text_size(crate::typography::ui_rems(11.5))
                        .text_color(theme.text_muted)
                        .child(SharedString::from(if total == 0 {
                            "-".to_string()
                        } else {
                            format!("{done}/{total}")
                        })),
                ),
        ))
        .child(cell(created.into(), 72.0, theme.text_faint).text_right())
}

impl Render for MissionsPage {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::of(cx).for_settings_surface();
        let all = self.rows(cx);
        let rows: Vec<Row> = all
            .iter()
            .filter(|row| self.tab.admits(row.listing.state))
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
            .id("missions-tabs")
            .role(gpui::Role::TabList)
            .aria_label("Missions to show")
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
                let count = all
                    .iter()
                    .filter(|row| tab.admits(row.listing.state))
                    .count();
                crate::surface_chrome::tab_frame(id, chosen, &theme)
                    .role(gpui::Role::Tab)
                    .when(chosen, |el| {
                        el.shadow(crate::theme::card_selected_shadows())
                    })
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
                .child(SharedString::from(
                    if self.loading && self.listings.is_empty() {
                        "Loading missions…"
                    } else if all.is_empty() {
                        "No missions yet. Start one with New mission."
                    } else {
                        "No missions here."
                    },
                ))
                .into_any_element()
        } else {
            widgets::section_card(&theme)
                .children(rows.iter().enumerate().map(|(ix, row)| {
                    let picked = row.clone();
                    render_row(row, ix, ix == 0, ix + 1 == rows.len(), &theme, state)
                        .on_click(cx.listener(move |page, _, _, cx| page.open(picked.clone(), cx)))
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
                    "Couldn't read missions on {}.",
                    failed.join(", ")
                )))
        });
        let actions = div()
            .flex()
            .items_center()
            .gap(px(4.0))
            .child(
                div()
                    .id("missions-refresh")
                    .size(px(28.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(6.0))
                    .cursor_pointer()
                    .hover(|style| style.bg(crate::theme::ink(0.04)))
                    .when(self.loading, |el| el.opacity(0.5))
                    .on_click(cx.listener(|page, _, _, cx| page.refresh(cx)))
                    .tooltip(widgets::text_tooltip("Refresh missions"))
                    .child(
                        crate::icons::icon(crate::icons::REFRESH)
                            .size(px(16.0))
                            .text_color(theme.text_muted),
                    ),
            )
            .child(
                popover::btn_primary(&theme, "New mission")
                    .id("missions-new")
                    .on_click(cx.listener(|_, _, _, cx| cx.emit(MissionsPageEvent::New))),
            );
        let scrollbar = popover::rail(self, "missions-page-scrollbar", &theme, cx);
        div()
            .id("missions-page-host")
            .relative()
            .size_full()
            .on_hover(cx.listener(Self::on_scroll_hovered))
            .child(
                crate::edge_fade::edge_faded(
                    16.0,
                    true,
                    true,
                    div()
                        .id("missions-page")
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
                                        .gap(px(16.0))
                                        .child(
                                            div()
                                                .flex_1()
                                                .min_w_0()
                                                .child(widgets::page_header(
                                                    &theme,
                                                    "Missions",
                                                    (!all.is_empty()).then_some(all.len()),
                                                ))
                                                .child(widgets::page_subtitle(
                                                    &theme,
                                                    "Long-running work: an orchestrator plans \
                                                     features, workers build them, validators \
                                                     check each milestone.",
                                                )),
                                        )
                                        .child(actions),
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

    fn listing(session: &str, state: MissionState, updated: &str) -> MissionListing {
        MissionListing {
            session_id: session.into(),
            state,
            title: Some(format!("Mission {session}")),
            working_directory: Some(r"C:\work\calc\".into()),
            created_at: Some(updated.into()),
            updated_at: Some(updated.into()),
            elapsed_ms: None,
            completed_features: Some(2),
            total_features: Some(5),
            v2_agents: None,
        }
    }

    #[test]
    fn tabs_split_missions_like_factory() {
        assert!(Tab::Running.admits(MissionState::Running));
        assert!(Tab::Running.admits(MissionState::AwaitingInput));
        assert!(Tab::Running.admits(MissionState::Planning));
        assert!(!Tab::Running.admits(MissionState::Paused));
        assert!(Tab::Paused.admits(MissionState::Paused));
        assert!(Tab::Completed.admits(MissionState::Completed));
        assert!(!Tab::Completed.admits(MissionState::Running));
        assert!(Tab::All.admits(MissionState::Completed));
        assert_eq!(folder_name(r"C:\work\calc\"), "calc");
        assert_eq!(folder_name("/home/me/app"), "app");
    }

    /// Rows from every device, newest first; a chat holds a mission only on
    /// the device the mission lives on.
    #[test]
    fn rows_merge_devices_and_find_their_chats() {
        let mut state = AppState::new();
        let chat = |id: &str, device: &str, session: &str| -> zeron_proto::Chat {
            let mut chat: zeron_proto::Chat = serde_json::from_value(serde_json::json!({
                "id": id,
                "deviceId": device,
                "title": null,
                "archived": false,
                "cwd": null,
                "branch": null,
                "checkoutId": null,
                "config": null,
                "lastMessagePreview": null,
                "lastMessageAt": null,
                "createdAt": "2026-11-01T00:00:00Z",
            }))
            .unwrap();
            chat.harness_session_id = Some(session.into());
            chat
        };
        state.chats = vec![
            chat("chat-a", "laptop", "a"),
            chat("elsewhere", "laptop", "b"),
        ];
        let listings = HashMap::from([
            (
                "laptop".to_string(),
                Ok(vec![listing(
                    "a",
                    MissionState::Running,
                    "2026-11-01T10:00:00Z",
                )]),
            ),
            (
                "desktop".to_string(),
                Ok(vec![listing(
                    "b",
                    MissionState::Paused,
                    "2026-11-01T11:00:00Z",
                )]),
            ),
            ("offline".to_string(), Err("unreachable".to_string())),
        ]);
        let rows = rows(&listings, &state);
        let summary: Vec<(&str, &str, Option<&str>)> = rows
            .iter()
            .map(|row| {
                (
                    row.listing.session_id.as_str(),
                    row.device.as_str(),
                    row.chat.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            [("b", "desktop", None), ("a", "laptop", Some("chat-a"))]
        );
    }
}
