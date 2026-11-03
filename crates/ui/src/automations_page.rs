//! Harness mode's Automations page, beside Missions: every Droid automation
//! on every device that has projects, read from Droid's automation folders
//! (`ListAutomations`). Droid's daemon runs them on their cron schedules; a
//! row shows what each is and how its last run went, and opens its last
//! run's chat when one holds that session. Its buttons run it now, pause or
//! resume it, or delete it (`AutomationAction`), as Droid's `/automations`
//! does.
use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use gpui::{
    Context, Entity, EventEmitter, InteractiveElement, IntoElement, ParentElement, Render,
    SharedString, StatefulInteractiveElement, Styled, Task, Window, div,
    prelude::FluentBuilder as _, px,
};
use zeron_proto::automation::AutomationListing;
use zeron_rpc::methods;

use crate::{popover, settings::widgets, state::AppState, theme::Theme};

pub enum AutomationsPageEvent {
    /// Open this chat (it holds the automation's last run).
    Open(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tab {
    All,
    Active,
    Paused,
}

impl Tab {
    const ALL: [(Tab, &'static str, &'static str); 3] = [
        (Tab::All, "All", "automations-tab-all"),
        (Tab::Active, "Active", "automations-tab-active"),
        (Tab::Paused, "Paused", "automations-tab-paused"),
    ];

    pub fn admits(self, listing: &AutomationListing) -> bool {
        match self {
            Tab::All => true,
            Tab::Active => !listing.paused,
            Tab::Paused => listing.paused,
        }
    }
}

/// One automation and where it lives.
#[derive(Debug, Clone)]
pub struct Row {
    pub listing: AutomationListing,
    pub device: String,
    /// The Zeron chat bound to its last run's session, if any.
    pub chat: Option<String>,
}

pub struct AutomationsPage {
    state: Entity<AppState>,
    scroll: widgets::PageScroll,
    tab: Tab,
    /// Per device: its automations, or why they couldn't be read.
    listings: HashMap<String, Result<Vec<AutomationListing>, String>>,
    loading: bool,
    _load: Option<Task<()>>,
    /// Automations (device, id) with an action in flight.
    busy: HashSet<(String, String)>,
    /// The automation the delete confirmation asks about.
    delete_confirm: Option<Row>,
    error: Option<String>,
    _actions: Vec<Task<()>>,
}

/// What a row's buttons ask Droid to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Action {
    Run,
    Pause,
    Resume,
    Delete,
}

impl Action {
    fn wire(self) -> &'static str {
        match self {
            Action::Run => "run",
            Action::Pause => "pause",
            Action::Resume => "resume",
            Action::Delete => "delete",
        }
    }

    fn done(self, name: &str) -> String {
        match self {
            Action::Run => format!("Started a run of {name}."),
            Action::Pause => format!("Paused {name}."),
            Action::Resume => format!("Resumed {name}."),
            Action::Delete => format!("Deleted {name}."),
        }
    }
}

impl EventEmitter<AutomationsPageEvent> for AutomationsPage {}

impl AutomationsPage {
    pub fn new(state: Entity<AppState>, cx: &mut Context<Self>) -> Self {
        let mut page = Self {
            state,
            scroll: widgets::PageScroll::default(),
            tab: Tab::All,
            listings: HashMap::new(),
            loading: false,
            _load: None,
            busy: HashSet::new(),
            delete_confirm: None,
            error: None,
            _actions: Vec::new(),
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

    /// Re-read every device's automations.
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
                        .call(methods::LIST_AUTOMATIONS, params)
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

    /// Ask the row's device to act on the automation, then read again. Run
    /// now opens the run's chat, as the desktop app does.
    fn act(&mut self, row: &Row, action: Action, cx: &mut Context<Self>) {
        let key = (row.device.clone(), row.listing.id.clone());
        if self.busy.contains(&key) {
            return;
        }
        let state = self.state.read(cx);
        let Some(engine) = state.engine().cloned() else {
            return;
        };
        if action == Action::Run {
            let remote = (state.local_device_id.as_deref() != Some(row.device.as_str()))
                .then(|| row.device.clone());
            let (id, device, name) = (row.listing.id.clone(), row.device.clone(), row.listing.name.clone());
            self.busy.insert(key.clone());
            self._actions.retain(|task| !task.is_ready());
            self._actions.push(cx.spawn(async move |this, cx| {
                let result =
                    crate::harness::automation_run::run_now(&engine, &id, remote.as_deref(), &device).await;
                this.update(cx, |page, cx| {
                    page.busy.remove(&key);
                    match result {
                        Ok(chat) => cx.emit(AutomationsPageEvent::Open(chat)),
                        Err(err) => page.error = Some(format!("Couldn't run {name}: {err}")),
                    }
                    page.refresh(cx);
                })
                .ok();
            }));
            cx.notify();
            return;
        }
        let mut params = serde_json::json!({
            "id": row.listing.id,
            "action": action.wire(),
        });
        if state.local_device_id.as_deref() != Some(row.device.as_str()) {
            params["targetDeviceId"] = serde_json::Value::String(row.device.clone());
        }
        let name = row.listing.name.clone();
        self.busy.insert(key.clone());
        self._actions.retain(|task| !task.is_ready());
        self._actions.push(cx.spawn(async move |this, cx| {
            let result = engine
                .client()
                .call(methods::AUTOMATION_ACTION, params)
                .await;
            this.update(cx, |page, cx| {
                page.busy.remove(&key);
                match result {
                    Ok(_) => crate::toast::success(cx, action.done(&name)),
                    Err(err) => page.error = Some(format!("Couldn't {} {name}: {err}", action.wire())),
                }
                page.refresh(cx);
            })
            .ok();
        }));
        cx.notify();
    }

    fn select_tab(&mut self, tab: Tab, cx: &mut Context<Self>) {
        self.tab = tab;
        cx.notify();
    }

    pub fn rows(&self, cx: &gpui::App) -> Vec<Row> {
        rows(&self.listings, self.state.read(cx))
    }

    fn on_scroll_hovered(&mut self, hovered: &bool, _: &mut Window, cx: &mut Context<Self>) {
        if self.scroll.set_list_hovered(*hovered) {
            cx.notify();
        }
    }
}

/// Every automation found, by name, with the chat holding its last run.
pub fn rows(
    listings: &HashMap<String, Result<Vec<AutomationListing>, String>>,
    state: &AppState,
) -> Vec<Row> {
    let mut rows: Vec<Row> = listings
        .iter()
        .filter_map(|(device, result)| Some((device, result.as_ref().ok()?)))
        .flat_map(|(device, listings)| {
            listings.iter().map(|listing| Row {
                chat: listing.last_run_session_id.as_deref().and_then(|session| {
                    state
                        .chats
                        .iter()
                        .find(|chat| {
                            chat.device_id == *device
                                && chat.harness_session_id.as_deref() == Some(session)
                        })
                        .map(|chat| chat.id.clone())
                }),
                listing: listing.clone(),
                device: device.clone(),
            })
        })
        .collect();
    rows.sort_by(|a, b| {
        (a.listing.name.to_lowercase(), &a.device).cmp(&(b.listing.name.to_lowercase(), &b.device))
    });
    rows
}

impl popover::ScrollRailHost for AutomationsPage {
    fn rail_bar(&mut self) -> &mut popover::MenuScrollbarState {
        self.scroll.rail_bar()
    }

    fn rail_scroll(&self) -> Option<gpui::ScrollHandle> {
        self.scroll.rail_scroll()
    }
}

/// "Paused", or the last run's outcome.
fn status(listing: &AutomationListing) -> (&'static str, StatusTone) {
    if listing.paused {
        return ("Paused", StatusTone::Warning);
    }
    match listing.last_run_status.as_deref() {
        None => ("Not run yet", StatusTone::Muted),
        Some("success") => ("Last run succeeded", StatusTone::Success),
        Some("running" | "in_progress") => ("Running", StatusTone::Accent),
        Some(_) => ("Last run failed", StatusTone::Error),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StatusTone {
    Muted,
    Accent,
    Success,
    Warning,
    Error,
}

fn tone_color(tone: StatusTone, theme: &Theme) -> gpui::Hsla {
    match tone {
        StatusTone::Muted => theme.text_muted,
        StatusTone::Accent => theme.accent,
        StatusTone::Success => theme.success,
        StatusTone::Warning => theme.warning,
        StatusTone::Error => theme.danger,
    }
}

fn render_row(
    row: &Row,
    ix: usize,
    first: bool,
    last: bool,
    theme: &Theme,
    state: &AppState,
    actions: gpui::AnyElement,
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
    let device = state
        .device_name(&row.device)
        .unwrap_or(row.device.as_str())
        .to_string();
    let last_run = listing
        .last_run_at
        .as_deref()
        .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
        .map(|at| crate::pull_requests::relative_time(at.to_utc(), Utc::now()))
        .unwrap_or_else(|| "-".into());
    let (label, tone) = status(listing);
    div()
        .id(("automation-row", ix))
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
        .when(row.chat.is_some(), |el| {
            el.cursor_pointer().hover(|style| style.bg(theme.glass_hover()))
        })
        .tooltip(widgets::text_tooltip(SharedString::from(listing.path.clone())))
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
                        .child(SharedString::from(listing.name.clone())),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .text_size(crate::typography::ui_rems(11.5))
                        .child(div().text_color(tone_color(tone, theme)).child(label))
                        .when_some(listing.description.clone(), |el, description| {
                            el.child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_color(theme.text_faint)
                                    .child(SharedString::from(format!("· {description}"))),
                            )
                        }),
                ),
        )
        .child(cell(
            listing.schedule.clone().unwrap_or_else(|| "-".into()).into(),
            110.0,
            theme.text_muted,
        ))
        .child(cell(device.into(), 110.0, theme.text_muted))
        .child(cell(
            match listing.run_count {
                Some(1) => "1 run".to_string(),
                Some(n) => format!("{n} runs"),
                None => "-".to_string(),
            }
            .into(),
            64.0,
            theme.text_muted,
        ))
        .child(cell(last_run.into(), 72.0, theme.text_faint).text_right())
        .child(actions)
}

/// A row button; it acts on its own, not as a click on the row.
fn row_button(id: (&'static str, usize), tooltip: &'static str, theme: &Theme) -> gpui::Stateful<gpui::Div> {
    div()
        .id(id)
        .role(gpui::Role::Button)
        .aria_label(tooltip)
        .tab_index(0)
        .focus_visible(|style| style.border_2().border_color(theme.accent))
        .h(px(26.0))
        .min_w(px(26.0))
        .flex()
        .items_center()
        .justify_center()
        .rounded(px(6.0))
        .cursor_pointer()
        .text_size(crate::typography::ui_rems(12.0))
        .text_color(theme.text_muted)
        .hover(|style| style.bg(crate::theme::ink(0.05)).text_color(theme.text))
        .tooltip(widgets::text_tooltip(tooltip))
}

impl AutomationsPage {
    /// Run now, pause or resume, delete: what Droid's `/automations` offers
    /// for a local automation.
    fn row_actions(
        &self,
        row: &Row,
        ix: usize,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> gpui::AnyElement {
        let busy = self
            .busy
            .contains(&(row.device.clone(), row.listing.id.clone()));
        let pause = if row.listing.paused {
            Action::Resume
        } else {
            Action::Pause
        };
        let act = |action: Action, row: Row| {
            cx.listener(move |page: &mut Self, _: &gpui::ClickEvent, _, cx| {
                cx.stop_propagation();
                page.act(&row, action, cx);
            })
        };
        let confirm = {
            let row = row.clone();
            cx.listener(move |page: &mut Self, _: &gpui::ClickEvent, _, cx| {
                cx.stop_propagation();
                page.delete_confirm = Some(row.clone());
                cx.notify();
            })
        };
        div()
            .flex_none()
            .flex()
            .items_center()
            .gap(px(2.0))
            .when(busy, |el| el.opacity(0.4))
            .child(
                row_button(("automation-run", ix), "Run now", theme)
                    .on_click(act(Action::Run, row.clone()))
                    .child(
                        crate::icons::icon(crate::icons::ACTION_PLAY)
                            .size(px(14.0))
                            .text_color(theme.text_muted),
                    ),
            )
            .child(
                row_button(
                    ("automation-pause", ix),
                    if pause == Action::Resume {
                        "Resume its schedule"
                    } else {
                        "Pause its schedule"
                    },
                    theme,
                )
                .w(px(60.0))
                .on_click(act(pause, row.clone()))
                .child(if pause == Action::Resume { "Resume" } else { "Pause" }),
            )
            .child(
                row_button(("automation-delete", ix), "Delete", theme)
                    .on_click(confirm)
                    .child(
                        crate::icons::icon(crate::icons::TRASH_BIN_MINIMALISTIC)
                            .size(px(14.0))
                            .text_color(theme.text_muted),
                    ),
            )
            .into_any_element()
    }

    /// Delete is the one action that can't be taken back: asked first, as
    /// Settings → Archived asks before deleting sessions.
    fn render_delete_dialog(
        &self,
        viewport: gpui::Size<gpui::Pixels>,
        cx: &mut Context<Self>,
    ) -> Option<gpui::AnyElement> {
        let row = self.delete_confirm.clone()?;
        let theme = Theme::of(cx).for_popup();
        let card = popover::dialog_card(&theme)
            .child(popover::dialog_title(&theme, "Delete automation?"))
            .child(div().mt(px(6.0)).child(popover::dialog_body(
                &theme,
                format!(
                    "{} and its memory and reports are deleted from disk. Its past \
                     run sessions stay.",
                    row.listing.name
                ),
            )))
            .child(
                div()
                    .mt(px(16.0))
                    .flex()
                    .flex_row()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        popover::btn_ghost(&theme, "Cancel", "automation-delete-cancel")
                            .id("automation-delete-cancel")
                            .on_click(cx.listener(|page, _, _, cx| {
                                page.delete_confirm = None;
                                cx.notify();
                            })),
                    )
                    .child(
                        popover::btn_danger(&theme, "Delete")
                            .id("automation-delete-confirm")
                            .on_click(cx.listener(move |page, _, _, cx| {
                                page.delete_confirm = None;
                                page.act(&row, Action::Delete, cx);
                            })),
                    ),
            )
            .into_any_element();
        Some(popover::modal("automation-delete-dialog", viewport, card))
    }
}

impl Render for AutomationsPage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        crate::toast::take_error(&mut self.error, cx);
        let dialog = self.render_delete_dialog(window.viewport_size(), cx);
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
            .id("automations-tabs")
            .role(gpui::Role::TabList)
            .aria_label("Automations to show")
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
        let actions: Vec<gpui::AnyElement> = rows
            .iter()
            .enumerate()
            .map(|(ix, row)| self.row_actions(row, ix, &theme, cx))
            .collect();
        let state = self.state.read(cx);
        let body = if rows.is_empty() {
            div()
                .mt(px(24.0))
                .px(px(8.0))
                .text_size(crate::typography::ui_rems(13.0))
                .text_color(theme.text_muted)
                .child(SharedString::from(
                    if self.loading && self.listings.is_empty() {
                        "Loading automations…"
                    } else if all.is_empty() {
                        "No automations yet. Ask Droid in a chat to create one, for example \
                         \"every weekday at 9, summarize yesterday's commits\"."
                    } else {
                        "No automations here."
                    },
                ))
                .into_any_element()
        } else {
            widgets::section_card(&theme)
                .children(rows.iter().zip(actions).enumerate().map(|(ix, (row, actions))| {
                    let chat = row.chat.clone();
                    render_row(row, ix, ix == 0, ix + 1 == rows.len(), &theme, state, actions).on_click(
                        cx.listener(move |_, _, _, cx| {
                            if let Some(chat) = &chat {
                                cx.emit(AutomationsPageEvent::Open(chat.clone()));
                            }
                        }),
                    )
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
                    "Couldn't read automations on {}.",
                    failed.join(", ")
                )))
        });
        let refresh = div()
            .id("automations-refresh")
            .size(px(28.0))
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(6.0))
            .cursor_pointer()
            .hover(|style| style.bg(crate::theme::ink(0.04)))
            .when(self.loading, |el| el.opacity(0.5))
            .on_click(cx.listener(|page, _, _, cx| page.refresh(cx)))
            .tooltip(widgets::text_tooltip("Refresh automations"))
            .child(
                crate::icons::icon(crate::icons::REFRESH)
                    .size(px(16.0))
                    .text_color(theme.text_muted),
            );
        let scrollbar = popover::rail(self, "automations-page-scrollbar", &theme, cx);
        div()
            .id("automations-page-host")
            .relative()
            .size_full()
            .on_hover(cx.listener(Self::on_scroll_hovered))
            .child(
                crate::edge_fade::edge_faded(
                    16.0,
                    true,
                    true,
                    div()
                        .id("automations-page")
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
                                                    "Automations",
                                                    (!all.is_empty()).then_some(all.len()),
                                                ))
                                                .child(widgets::page_subtitle(
                                                    &theme,
                                                    "Prompts Droid runs on a schedule on this \
                                                     machine, each in its own session.",
                                                )),
                                        )
                                        .child(refresh),
                                )
                                .child(tabs)
                                .child(body)
                                .children(notice),
                        ),
                )
                .fade_overflow_y(&self.scroll.scroll),
            )
            .children(scrollbar)
            .children(dialog)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listing(id: &str, paused: bool, status: Option<&str>) -> AutomationListing {
        AutomationListing {
            id: id.into(),
            name: id.into(),
            description: None,
            schedule: Some("0 9 * * 1-5".into()),
            paused,
            model: None,
            last_run_at: None,
            last_run_status: status.map(str::to_owned),
            last_run_session_id: None,
            run_count: None,
            path: format!("C:/home/.factory/automations/{id}"),
            uuid: None,
            prompt: None,
            reasoning_effort: None,
            next_run_at: None,
            working_directory: None,
            status: None,
            valid: true,
        }
    }

    #[test]
    fn tabs_and_status_follow_pause_and_last_run() {
        let paused = listing("a", true, Some("success"));
        let failed = listing("b", false, Some("failed"));
        assert!(Tab::Paused.admits(&paused) && !Tab::Active.admits(&paused));
        assert!(Tab::Active.admits(&failed) && Tab::All.admits(&failed));
        assert_eq!(status(&paused).0, "Paused");
        assert_eq!(status(&failed).0, "Last run failed");
        assert_eq!(status(&listing("c", false, None)).0, "Not run yet");
    }
}
