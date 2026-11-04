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
                        .call(methods::LIST_MISSIONS, params)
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

/// Factory's Mission Control words (`missionControl`, I:1809-1835).
const TITLE: &str = "Mission Control";
const DESCRIPTION: &str = "Plan and ship long-horizon projects with a team of Droids working in parallel. Reach for a Mission when the work spans hours or days, multiple features, or more than one session can handle.";
const NEW_MISSION: &str = "New Mission";
const COLUMNS: [&str; 5] = ["Title", "Repository", "Computer", "Progress", "Created"];
/// The progress bar's ticks (`Wfu`).
const TICKS: usize = 24;

/// Each filter's empty line (`missionControl.empty`).
fn empty_line(tab: Tab) -> &'static str {
    match tab {
        Tab::All => "No missions yet",
        Tab::Running => "No running missions",
        Tab::Paused => "No paused missions",
        Tab::Completed => "No completed missions",
    }
}

/// Ticks filled for `done` of `total` features (`Wfu`: round(done / total
/// × 24)), and the count beside them ("4/11", "—").
pub(crate) fn progress(done: usize, total: usize) -> (usize, String) {
    if total == 0 {
        return (0, "—".into());
    }
    let filled = ((done as f64 / total as f64) * TICKS as f64).round() as usize;
    (filled.min(TICKS), format!("{done}/{total}"))
}

/// "Nov 4, 2026 at 10:24 PM" (`fhu`), in local time.
pub(crate) fn created_label(at: DateTime<Utc>) -> String {
    at.with_timezone(&chrono::Local).format("%b %-d, %Y at %-I:%M %p").to_string()
}

fn state_color(state: MissionState, theme: &Theme) -> gpui::Hsla {
    match state {
        MissionState::Completed => theme.success,
        MissionState::Paused => theme.warning,
        MissionState::AwaitingInput => theme.warning,
        _ => theme.accent,
    }
}

/// Column widths after the title (Repository, Computer, Progress, Created).
const WIDTHS: [f32; 4] = [220.0, 110.0, 170.0, 170.0];

/// Factory's table header (`mhu`).
fn render_header(theme: &Theme) -> gpui::Div {
    let label = |text: &'static str| {
        div()
            .text_size(crate::typography::ui_rems(12.0))
            .font_weight(gpui::FontWeight::MEDIUM)
            .text_color(theme.text_muted)
            .child(text)
    };
    div()
        .px(px(16.0))
        .h(px(36.0))
        .flex()
        .items_center()
        .gap(px(Theme::SPACE_LG))
        .child(label(COLUMNS[0]).flex_1().min_w_0())
        .children(COLUMNS[1..].iter().zip(WIDTHS).map(|(column, width)| label(column).w(px(width)).flex_none()))
}

/// One mission (`Kfu`): its title, repository, computer, progress and
/// when it was made.
fn render_row(
    row: &Row,
    ix: usize,
    _first: bool,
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
            .text_size(crate::typography::ui_rems(12.5))
            .text_color(color)
            .child(text)
    };
    let folder = listing.working_directory.clone().unwrap_or_else(|| "—".into());
    // Factory's computer: this machine is "Local".
    let device = if state.local_device_id.as_deref() == Some(row.device.as_str()) {
        "Local".to_string()
    } else {
        state.device_name(&row.device).unwrap_or(row.device.as_str()).to_string()
    };
    let (filled, count) = progress(
        listing.completed_features.unwrap_or(0) as usize,
        listing.total_features.unwrap_or(0) as usize,
    );
    let tone = state_color(listing.state, theme);
    let created = timestamp(listing).map(created_label).unwrap_or_else(|| "—".into());
    div()
        .id(("mission-row", ix))
        .px(px(16.0))
        .h(px(40.0))
        .border_t_1()
        .border_color(widgets::row_divider(theme))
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
                .truncate()
                .text_size(crate::typography::ui_rems(13.0))
                .font_weight(gpui::FontWeight::MEDIUM)
                .text_color(theme.text)
                .child(SharedString::from(listing.title.clone().unwrap_or_else(|| "-".into()))),
        )
        .child(
            cell(SharedString::from(folder.clone()), WIDTHS[0], theme.text_muted)
                .id(("mission-folder", ix))
                .tooltip(widgets::text_tooltip(SharedString::from(folder))),
        )
        .child(cell(device.into(), WIDTHS[1], theme.text_muted))
        .child(
            div()
                .w(px(WIDTHS[2]))
                .flex_none()
                .flex()
                .items_center()
                .gap(px(8.0))
                .child(div().flex().items_center().gap(px(2.0)).children((0..TICKS).map(|tick| {
                    div()
                        .w(px(3.0))
                        .h(px(8.0))
                        .rounded(px(1.0))
                        .bg(if tick < filled { tone } else { crate::theme::wash(0.10) })
                })))
                .child(
                    div()
                        .flex_none()
                        .text_size(crate::typography::ui_rems(12.0))
                        .text_color(theme.text_muted)
                        .child(SharedString::from(count)),
                ),
        )
        .child(cell(created.into(), WIDTHS[3], theme.text_muted))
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
                crate::surface_chrome::tab_frame(id, chosen, &theme)
                    .role(gpui::Role::Tab)
                    .when(chosen, |el| {
                        el.shadow(crate::theme::card_selected_shadows())
                    })
                    .hover(|style| style.bg(crate::theme::wash(0.06)))
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .px(px(12.0))
                    .child(SharedString::from(label))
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
                    } else {
                        empty_line(self.tab)
                    },
                ))
                .into_any_element()
        } else {
            widgets::section_card(&theme)
                .child(render_header(&theme))
                .children(rows.iter().enumerate().map(|(ix, row)| {
                    let picked = row.clone();
                    render_row(row, ix, false, ix + 1 == rows.len(), &theme, state)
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
                    "Failed to load missions on {}.",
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
                popover::btn_primary(&theme, NEW_MISSION)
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
                                                .child(widgets::page_header(&theme, TITLE, None))
                                                .child(widgets::page_subtitle(&theme, DESCRIPTION)),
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

    #[test]
    fn progress_and_dates_read_as_factorys() {
        assert_eq!(progress(4, 11), (9, "4/11".into()));
        assert_eq!(progress(10, 10), (24, "10/10".into()));
        assert_eq!(progress(0, 0), (0, "—".into()));
        let at: DateTime<Utc> = "2026-11-04T22:24:00Z".parse().unwrap();
        let label = created_label(at);
        assert!(label.contains(", 2026 at ") && (label.ends_with(" AM") || label.ends_with(" PM")), "{label}");
        assert_eq!(empty_line(Tab::Paused), "No paused missions");
    }
}

