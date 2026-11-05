//! A workstream's Automations tab (rank 44): Factory's pane (`automationsPane*`,
//! R:562799-567000). It lists the automations aimed at the workstream's lead
//! or agents (`targetSessionId`, `iiu` R:883084), with search and an Active /
//! Paused filter; a row opens Factory's pane detail ("Back to automations",
//! Overview with Run now / Pause / Delete and an edit form, Dashboard with
//! the last 14 days' runs).
use std::collections::{BTreeMap, HashSet};

use gpui::{
    AnyElement, App, Context, Entity, EventEmitter, InteractiveElement, IntoElement,
    ParentElement, Render, SharedString, StatefulInteractiveElement, Styled, Task, Window, div,
    prelude::FluentBuilder as _, px,
};
use zeron_proto::automation::{AutomationHistory, AutomationUpdate};
use zeron_rpc::methods;

use super::model::{self, PaneStatus, Row, RunStats};
use super::page::{AutomationsPage, AutomationsPageEvent, Field, ListenerAction};
use super::{parts, schedule};
use crate::harness::listener_mark::source_glyph;
use crate::harness::listeners::{self, Badge, Stage};
use crate::harness::roster::Source;
use crate::icons::{self, icon};
use crate::popover;
use crate::settings::widgets;
use crate::state::AppState;
use crate::theme::Theme;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Tab {
    Overview,
    Dashboard,
}

struct PaneEdit {
    name: Field,
    description: Field,
    schedule: Field,
    saving: bool,
}

pub struct AutomationsPane {
    state: Entity<AppState>,
    /// The lead's and agents' sessions.
    sessions: HashSet<String>,
    /// The workstream's listeners, by listener id (`n.badges`).
    listeners: BTreeMap<String, Badge>,
    rows: Option<Result<Vec<Row>, String>>,
    search: Field,
    statuses: HashSet<PaneStatus>,
    filter_menu: popover::Popup<()>,
    selected: Option<String>,
    tab: Tab,
    runs: Vec<zeron_proto::automation::AutomationRun>,
    edit: Option<PaneEdit>,
    confirm_delete: bool,
    error: Option<String>,
    /// The app's automations, shared with the Automations page; `rows`
    /// holds this device's.
    store: Entity<super::store::AutomationsStore>,
    _store: gpui::Subscription,
    _poll: Task<()>,
    _runs: Option<Task<()>>,
    _action: Option<Task<()>>,
}

impl EventEmitter<AutomationsPageEvent> for AutomationsPane {}

impl AutomationsPane {
    pub fn new(state: Entity<AppState>, cx: &mut Context<Self>) -> Self {
        let search = AutomationsPage::field_for(cx, "Search automations");
        let store = super::store::AutomationsStore::global(&state, cx);
        let observe = cx.observe(&store, |pane: &mut Self, _, cx| {
            pane.rows = pane.local_rows(cx);
            cx.notify();
        });
        let mut pane = Self {
            state,
            sessions: HashSet::new(),
            listeners: BTreeMap::new(),
            rows: None,
            search,
            statuses: HashSet::new(),
            filter_menu: Default::default(),
            selected: None,
            tab: Tab::Overview,
            runs: Vec::new(),
            edit: None,
            confirm_delete: false,
            error: None,
            store,
            _store: observe,
            _poll: Self::poll(cx),
            _runs: None,
            _action: None,
        };
        pane.rows = pane.local_rows(cx);
        pane.refresh(cx);
        pane
    }

    /// The workstream's sessions, each render. The list is the app's, so a
    /// change only filters it again (Factory's list query has no session in
    /// its key, `Rh.list()`).
    pub fn set_sessions(&mut self, sessions: HashSet<String>, cx: &mut Context<Self>) {
        if sessions != self.sessions {
            self.sessions = sessions;
            cx.notify();
        }
    }

    /// The workstream's listeners, each render.
    pub fn set_listeners(&mut self, listeners: BTreeMap<String, Badge>, cx: &mut Context<Self>) {
        if listeners != self.listeners {
            self.listeners = listeners;
            cx.notify();
        }
    }

    /// Open one automation here (`onOpenAutomation`: `ct(id)` then the tab).
    pub fn open(&mut self, id: String, cx: &mut Context<Self>) {
        self.select(Some(id), cx);
    }

    /// The listener an automation is aimed at, and its badge (R:883885).
    fn listener_of(&self, row: &Row) -> Option<(String, Badge)> {
        let session = row.listing.as_ref()?.target_session_id.clone()?;
        let badge = self.listeners.get(&session)?.clone();
        Some((session, badge))
    }

    /// The Listener card on an automation's Overview (`Ncc`).
    fn render_listener_card(&self, session: String, badge: Badge, theme: &Theme, cx: &mut Context<Self>) -> gpui::Div {
        let sources = listeners::distinct_sources(&badge.sources);
        let action = |id: &'static str, glyph: &'static str, label: &'static str, action: ListenerAction, cx: &mut Context<Self>| {
            popover::btn_ghost(theme, label, id)
                .id(id)
                .flex()
                .items_center()
                .gap(px(6.0))
                .on_click(cx.listener(move |_, _, _, cx| cx.emit(AutomationsPageEvent::Listener(action.clone()))))
                .child(icon(glyph).size(px(12.0)).text_color(theme.text_muted))
        };
        parts::card(theme)
            .p(px(12.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(12.0))
                    .min_w_0()
                    .child(div().flex_none().text_size(crate::typography::ui_rems(12.5)).child("Listener"))
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_size(crate::typography::ui_rems(12.5))
                            .text_color(theme.text_faint)
                            .child(SharedString::from(badge.name.clone())),
                    ),
            )
            .when_some(badge.description.clone(), |el, description| {
                el.child(
                    div()
                        .whitespace_normal()
                        .text_size(crate::typography::ui_rems(12.5))
                        .text_color(theme.text_muted)
                        .child(SharedString::from(description)),
                )
            })
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(parts::label("Data sources", theme))
                    .when(sources.is_empty(), |el| {
                        el.child(
                            div()
                                .text_size(crate::typography::ui_rems(12.5))
                                .text_color(theme.text_faint)
                                .child("No data sources configured"),
                        )
                    })
                    .children(sources.iter().map(|data| {
                        let source = Source::of(&data.kind);
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .min_w_0()
                            .text_size(crate::typography::ui_rems(12.5))
                            .child(source_glyph(&source.key).size(px(13.0)).text_color(theme.text_muted))
                            .child(div().flex_none().child(SharedString::from(source.label.clone())))
                            .children(data.label.clone().map(|label| {
                                div().min_w_0().truncate().text_color(theme.text_faint).child(SharedString::from(label))
                            }))
                    })),
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap(px(8.0))
                    .child(action(
                        "pane-open-listener-agent",
                        icons::BOT,
                        "Open listener agent",
                        ListenerAction::OpenAgent(session),
                        cx,
                    ))
                    .when_some(badge.folder_path.clone(), |el, folder| {
                        el.child(action("pane-open-skills", icons::FOLDER, "Open skills", ListenerAction::OpenSkills(folder), cx))
                    }),
            )
    }

    /// The data flow on a listener's Dashboard (`Occ`, `wcc`): Integrations →
    /// Triage → Signals → Agents → PRs; the listener, its agents and their
    /// pull requests open. Factory's is a diagonal diagram; this is the same
    /// stages in order, in the pane's narrow column.
    fn render_data_flow(&self, session: String, badge: &Badge, theme: &Theme, cx: &mut Context<Self>) -> gpui::Div {
        let sources: Vec<String> = badge.sources.iter().map(|s| Source::of(&s.kind).label).collect();
        let mut seen = HashSet::new();
        let sources: Vec<String> = sources.into_iter().filter(|s| seen.insert(s.clone())).collect();
        parts::card(theme)
            .p(px(10.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                div()
                    .text_size(crate::typography::ui_rems(12.5))
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .child(SharedString::from(format!("Data flow for {}", badge.name))),
            )
            .child(div().flex().flex_wrap().items_center().gap(px(4.0)).children(Stage::ALL.into_iter().enumerate().map(|(ix, stage)| {
                let opens = match stage {
                    Stage::Intake => Some(ListenerAction::OpenAgent(session.clone())),
                    Stage::Worker => Some(ListenerAction::ShowAgents(session.clone())),
                    Stage::Prs => Some(ListenerAction::ShowPullRequests(session.clone())),
                    Stage::Integrations | Stage::Signals => None,
                };
                let detail = match stage {
                    // `connectedIntegrations` and its list (R:565745, `Tcc`).
                    Stage::Integrations if !sources.is_empty() => format!(
                        "{}\n\nConnected integrations:\n{}",
                        stage.detail(),
                        sources.iter().map(|source| format!("\u{2022} {source}")).collect::<Vec<_>>().join("\n")
                    ),
                    _ => stage.detail().to_owned(),
                };
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .when(ix > 0, |el| el.child(icon(icons::ALT_ARROW_RIGHT).size(px(10.0)).text_color(theme.text_faint)))
                    .child(
                        div()
                            .id(SharedString::from(format!("pane-data-flow-{}", stage.label())))
                            .h(px(24.0))
                            .px(px(8.0))
                            .flex()
                            .items_center()
                            .rounded(px(6.0))
                            .border_1()
                            .border_color(theme.border)
                            .text_size(crate::typography::ui_rems(12.0))
                            .text_color(if opens.is_some() { theme.text } else { theme.text_muted })
                            .tooltip(widgets::text_tooltip(detail))
                            .when_some(opens, |el, action| {
                                el.cursor_pointer()
                                    .hover(|style| style.bg(theme.glass_hover()))
                                    .on_click(cx.listener(move |_, _, _, cx| {
                                        cx.emit(AutomationsPageEvent::Listener(action.clone()))
                                    }))
                            })
                            .child(stage.label()),
                    )
            })))
    }

    /// Factory refetches the automations list every 30 seconds (`m7o`, `U5d`),
    /// so one a session just made shows up without reopening the page.
    fn poll(cx: &mut Context<Self>) -> Task<()> {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(std::time::Duration::from_secs(30)).await;
                if this.update(cx, |page, cx| page.refresh(cx)).is_err() {
                    break;
                }
            }
        })
    }

    fn close_filter_menu(&mut self, cx: &mut Context<Self>) {
        if self.filter_menu.begin_close() {
            popover::reap_popup(cx, |pane: &mut Self| &mut pane.filter_menu);
        }
        cx.notify();
    }

    /// Read the automations again, for this tab and the Automations page
    /// alike.
    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        self.store.update(cx, |store, cx| store.refresh(cx));
    }

    /// This device's rows, from the store: none until it has been read.
    fn local_rows(&self, cx: &App) -> Option<Result<Vec<Row>, String>> {
        let device = self.state.read(cx).local_device_id.clone()?;
        let listed = self.store.read(cx).listed().get(&device)?.clone();
        Some(listed.map(|listed| {
            let map = std::collections::HashMap::from([(device, listed)]);
            model::rows(&map, map.keys().collect())
        }))
    }

    fn mine(&self) -> Vec<Row> {
        let Some(Ok(rows)) = &self.rows else {
            return Vec::new();
        };
        rows.iter()
            .filter(|row| {
                row.listing
                    .as_ref()
                    .and_then(|l| l.target_session_id.as_deref())
                    .is_some_and(|s| self.sessions.contains(s))
            })
            .cloned()
            .collect()
    }

    fn select(&mut self, id: Option<String>, cx: &mut Context<Self>) {
        self.selected = id.clone();
        self.tab = Tab::Overview;
        self.edit = None;
        self.confirm_delete = false;
        self.runs.clear();
        if let Some(id) = id {
            let Some(engine) = self.state.read(cx).engine().cloned() else {
                return;
            };
            self._runs = Some(cx.spawn(async move |this, cx| {
                let history = engine
                    .client()
                    .call(methods::AUTOMATION_HISTORY, serde_json::json!({"id": id, "limit": 200, "offset": 0}))
                    .await
                    .ok()
                    .and_then(|v| serde_json::from_value::<AutomationHistory>(v).ok());
                this.update(cx, |pane, cx| {
                    pane.runs = history.map(|h| h.runs).unwrap_or_default();
                    cx.notify();
                })
                .ok();
            }));
        }
        cx.notify();
    }

    fn act(&mut self, id: String, action: &'static str, cx: &mut Context<Self>) {
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        self._action = Some(cx.spawn(async move |this, cx| {
            let done = engine
                .client()
                .call(methods::AUTOMATION_ACTION, serde_json::json!({"id": id, "action": action}))
                .await;
            this.update(cx, |pane, cx| {
                if let Err(error) = done {
                    pane.error = Some(error.to_string());
                }
                if action == "delete" {
                    pane.select(None, cx);
                }
                pane.refresh(cx);
            })
            .ok();
        }));
    }

    fn run_now(&mut self, id: String, cx: &mut Context<Self>) {
        let state = self.state.read(cx);
        let (Some(engine), Some(host)) = (state.engine().cloned(), state.local_device_id.clone()) else {
            return;
        };
        self._action = Some(cx.spawn(async move |this, cx| {
            let opened = crate::harness::automation_run::run_now(&engine, &id, None, &host).await;
            this.update(cx, |pane, cx| match opened {
                Ok(chat) => cx.emit(AutomationsPageEvent::OpenChat(chat)),
                Err(error) => {
                    pane.error = Some(format!("Failed to run automation: {error}"));
                    cx.notify();
                }
            })
            .ok();
        }));
    }

    /// `fMu`: Name, Description, Schedule.
    fn start_edit(&mut self, row: &Row, cx: &mut Context<Self>) {
        let Some(listing) = &row.listing else {
            return;
        };
        self.edit = Some(PaneEdit {
            name: AutomationsPage::field_for_with(cx, "Name this automation", &listing.name),
            description: AutomationsPage::field_for_with(
                cx,
                "What does this automation do?",
                listing.description.as_deref().unwrap_or_default(),
            ),
            schedule: AutomationsPage::field_for_with(cx, schedule::INPUT_PLACEHOLDER, listing.schedule.as_deref().unwrap_or_default()),
            saving: false,
        });
        cx.notify();
    }

    fn save_edit(&mut self, row: &Row, cx: &mut Context<Self>) {
        let (Some(listing), Some(form)) = (row.listing.clone(), self.edit.as_mut()) else {
            return;
        };
        let name = form.name.text(cx).trim().to_owned();
        let Some(schedule) = schedule::to_cron(&form.schedule.text(cx)) else {
            return;
        };
        if name.is_empty() {
            return;
        }
        let description = form.description.text(cx).trim().to_owned();
        form.saving = true;
        let update = AutomationUpdate {
            name,
            description: (!description.is_empty()).then_some(description),
            schedule,
            model: listing.model.clone(),
            reasoning_effort: listing.reasoning_effort.clone(),
            prompt: listing.prompt.clone().unwrap_or_default(),
            working_directory: listing.working_directory.clone(),
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let id = row.id.clone();
        self._action = Some(cx.spawn(async move |this, cx| {
            let saved = engine
                .client()
                .call(methods::UPDATE_AUTOMATION, serde_json::json!({"id": id, "update": update}))
                .await;
            this.update(cx, |pane, cx| {
                match saved {
                    Ok(_) => pane.edit = None,
                    Err(error) => {
                        pane.error = Some(error.to_string());
                        if let Some(form) = pane.edit.as_mut() {
                            form.saving = false;
                        }
                    }
                }
                pane.refresh(cx);
            })
            .ok();
        }));
        cx.notify();
    }

    fn render_list(&mut self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let popup_theme = Theme::of(cx).for_popup();
        let query = self.search.text(cx);
        let mine = self.mine();
        let shown: Vec<Row> = mine
            .iter()
            .filter(|r| self.statuses.is_empty() || self.statuses.contains(&PaneStatus::of(r)))
            .filter(|r| model::matches_search(r, &query))
            .cloned()
            .collect();
        let applied = self.statuses.len();
        let toolbar = div()
            .px(px(12.0))
            .py(px(10.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(
                div()
                    .flex_1()
                    .h(px(32.0))
                    .px(px(10.0))
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .rounded(px(8.0))
                    .border_1()
                    .border_color(theme.border)
                    .bg(theme.input_glass_bg())
                    .child(icon(icons::MAGNIFER).size(px(13.0)).text_color(theme.text_faint))
                    .child(div().flex_1().min_w_0().text_size(crate::typography::ui_rems(12.5)).child(self.search.input.clone())),
            )
            .child(
                div()
                    .relative()
                    .child(
                        div()
                            .id("pane-automations-filter")
                            .size(px(32.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(8.0))
                            .border_1()
                            .border_color(theme.border)
                            .cursor_pointer()
                            .when(applied > 0, |el| el.bg(theme.glass_hover()))
                            .tooltip(widgets::text_tooltip(if applied > 0 {
                                format!("Filter by status, {applied} applied")
                            } else {
                                "Filter by status".to_owned()
                            }))
                            .on_mouse_down(
                                gpui::MouseButton::Left,
                                cx.listener(|pane, _, window, _| {
                                    window.prevent_default();
                                    pane.filter_menu.note_trigger_press();
                                }),
                            )
                            .on_click(cx.listener(|pane, _, _, cx| {
                                if pane.filter_menu.take_press_was_open() {
                                    pane.close_filter_menu(cx);
                                } else {
                                    pane.filter_menu.open(());
                                    cx.notify();
                                }
                            }))
                            .child(icon(icons::TUNING).size(px(14.0)).text_color(theme.text_muted)),
                    )
                    .when(self.filter_menu.get().is_some(), |el| {
                        let theme = &popup_theme;
                        el.child(popover::anchored_menu_below_end(
                            "pane-automations-filter-menu-layer",
                            popover::popover_card(theme)
                                .id("pane-automations-filter-menu")
                                .w(px(160.0))
                                .p(px(6.0))
                                .children(PaneStatus::ALL.into_iter().map(|status| {
                                    let on = self.statuses.contains(&status);
                                    popover::menu_row(theme, on, format!("pane-status-{status:?}"))
                                        .id(SharedString::from(format!("pane-status-{status:?}")))
                                        .gap(px(8.0))
                                        .child(div().flex_1().child(status.label()))
                                        .when(on, |el| el.child(icon(icons::CHECK).size(px(12.0)).text_color(theme.text_muted)))
                                        .on_click(cx.listener(move |pane, _, _, cx| {
                                            if !pane.statuses.remove(&status) {
                                                pane.statuses.insert(status);
                                            }
                                            cx.notify();
                                        }))
                                }))
                                .on_mouse_down_out(cx.listener(|pane, _, _, cx| pane.close_filter_menu(cx)))
                                .into_any_element(),
                            self.filter_menu.closing_since(),
                        ))
                    }),
            );
        let empty = |title: &'static str, detail: Option<&'static str>| {
            div()
                .pt(px(36.0))
                .px(px(24.0))
                .flex()
                .flex_col()
                .items_center()
                .gap(px(4.0))
                .text_center()
                .child(div().text_size(crate::typography::ui_rems(13.0)).font_weight(gpui::FontWeight::MEDIUM).child(title))
                .children(detail.map(|d| parts::muted(d, theme)))
        };
        let body = match &self.rows {
            None => empty("Loading automations…", None).into_any_element(),
            Some(Err(_)) => empty("Couldn't load automations", Some("Check your connection and try again."))
                .child(
                    popover::btn_ghost(theme, "Retry", "pane-automations-retry")
                        .id("pane-automations-retry")
                        .mt(px(8.0))
                        .on_click(cx.listener(|pane, _, _, cx| pane.refresh(cx))),
                )
                .into_any_element(),
            Some(Ok(_)) if mine.is_empty() => empty(
                "No automations yet",
                Some("Automations created for this workstream's orchestrator, agents, or linked Software Factory workstreams appear here."),
            )
            .into_any_element(),
            Some(Ok(_)) if shown.is_empty() => empty("No automations match your search or filters", None)
                .child(
                    popover::btn_ghost(theme, "Clear filters", "pane-automations-clear")
                        .id("pane-automations-clear")
                        .mt(px(8.0))
                        .on_click(cx.listener(|pane, _, _, cx| {
                            pane.statuses.clear();
                            pane.search.input.update(cx, |input, cx| input.set_text(String::new(), cx));
                            cx.notify();
                        })),
                )
                .into_any_element(),
            Some(Ok(_)) => div()
                .px(px(6.0))
                .children(shown.iter().enumerate().map(|(ix, row)| {
                    let status = model::Status::of(row);
                    let id = row.id.clone();
                    let when = row
                        .listing
                        .as_ref()
                        .and_then(|l| l.schedule.as_deref())
                        .map(|s| schedule::label(s).0)
                        .unwrap_or_default();
                    div()
                        .id(("pane-automation", ix))
                        .px(px(10.0))
                        .py(px(8.0))
                        .rounded(px(8.0))
                        .flex()
                        .items_center()
                        .gap(px(10.0))
                        .cursor_pointer()
                        .hover(|style| style.bg(theme.glass_hover()))
                        .on_click(cx.listener(move |pane, _, _, cx| pane.select(Some(id.clone()), cx)))
                        .child(parts::dot(parts::tone_color(status.tone(), theme)))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .flex()
                                .flex_col()
                                .child(div().truncate().text_size(crate::typography::ui_rems(13.0)).child(SharedString::from(row.name.clone())))
                                .child(div().truncate().text_size(crate::typography::ui_rems(11.5)).text_color(theme.text_faint).child(SharedString::from(when))),
                        )
                        .child(div().text_size(crate::typography::ui_rems(11.5)).text_color(theme.text_faint).child(PaneStatus::of(row).label()))
                }))
                .into_any_element(),
        };
        div().flex().flex_col().child(toolbar).child(body).into_any_element()
    }

    fn render_detail(&mut self, row: Row, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let id = row.id.clone();
        let paused = row.paused();
        let tab_button = |which: Tab, label: &'static str, on: bool, cx: &mut Context<Self>| {
            div()
                .id(SharedString::from(format!("pane-automation-tab-{label}")))
                .pb(px(8.0))
                .cursor_pointer()
                .text_size(crate::typography::ui_rems(12.5))
                .text_color(if on { theme.text } else { theme.text_muted })
                .when(on, |el| el.border_b_2().border_color(theme.accent))
                .on_click(cx.listener(move |pane, _, _, cx| {
                    pane.tab = which;
                    cx.notify();
                }))
                .child(label)
        };
        let header = div()
            .px(px(14.0))
            .pt(px(10.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .id("pane-automation-back")
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .cursor_pointer()
                            .text_size(crate::typography::ui_rems(12.0))
                            .text_color(theme.text_muted)
                            .hover(|style| style.text_color(theme.text))
                            .on_click(cx.listener(|pane, _, _, cx| pane.select(None, cx)))
                            .child(icon(icons::ALT_ARROW_LEFT).size(px(11.0)).text_color(theme.text_muted))
                            .child("Back to automations"),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(10.0))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .text_size(crate::typography::ui_rems(11.5))
                                    .text_color(theme.text_faint)
                                    .child(icon(icons::CALENDAR).size(px(12.0)).text_color(theme.text_faint))
                                    .child("Scheduled trigger"),
                            )
                            // Factory's header ExternalLink button (R:883450).
                            .child({
                                let (device, open_id) = (row.device.clone(), row.id.clone());
                                div()
                                    .id("pane-open-in-automations")
                                    .p(px(3.0))
                                    .rounded(px(4.0))
                                    .cursor_pointer()
                                    .hover(|style| style.bg(theme.glass_hover()))
                                    .tooltip(widgets::text_tooltip("Open in Automations"))
                                    .on_click(cx.listener(move |_, _, _, cx| {
                                        cx.emit(AutomationsPageEvent::OpenAutomation {
                                            device: device.clone(),
                                            id: open_id.clone(),
                                        })
                                    }))
                                    .child(icon(icons::ARROW_UP_RIGHT).size(px(12.0)).text_color(theme.text_muted))
                            }),
                    ),
            )
            .child(div().text_size(crate::typography::ui_rems(14.0)).font_weight(gpui::FontWeight::MEDIUM).child(SharedString::from(row.name.clone())))
            .child(
                div()
                    .flex()
                    .gap(px(16.0))
                    .border_b_1()
                    .border_color(theme.border)
                    .child(tab_button(Tab::Overview, "Overview", self.tab == Tab::Overview, cx))
                    .child(tab_button(Tab::Dashboard, "Dashboard", self.tab == Tab::Dashboard, cx)),
            );
        let body = match self.tab {
            Tab::Overview => self.render_overview(&row, id, paused, theme, cx),
            Tab::Dashboard => {
                let stats = self.render_stats(theme);
                match self.listener_of(&row) {
                    Some((session, badge)) => div()
                        .flex()
                        .flex_col()
                        .child(div().px(px(14.0)).pt(px(14.0)).child(self.render_data_flow(session, &badge, theme, cx)))
                        .child(stats)
                        .into_any_element(),
                    None => stats,
                }
            }
        };
        div().flex().flex_col().child(header).child(body).into_any_element()
    }

    fn render_overview(&mut self, row: &Row, id: String, paused: bool, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        if let Some(form) = self.edit.as_ref() {
            let text = form.schedule.text(cx);
            let preview = schedule::preview(&text);
            let name_error = form.name.text(cx).trim().is_empty().then_some("Enter a name");
            let schedule_error = (!text.trim().is_empty() && preview.is_none()).then_some(schedule::INPUT_ERROR);
            let saving = form.saving;
            let save_row = row.clone();
            return div()
                .p(px(14.0))
                .flex()
                .flex_col()
                .gap(px(12.0))
                .child(parts::labelled("Name", &form.name, false, None, name_error, theme))
                .child(parts::labelled("Description", &form.description, false, None, None, theme))
                .child(parts::labelled("Schedule", &form.schedule, false, preview.map(SharedString::from), schedule_error, theme))
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap(px(8.0))
                        .child(
                            popover::btn_ghost(theme, "Cancel", "pane-edit-cancel")
                                .id("pane-edit-cancel")
                                .on_click(cx.listener(|pane, _, _, cx| {
                                    pane.edit = None;
                                    cx.notify();
                                })),
                        )
                        .child(
                            popover::btn_primary(theme, if saving { "Saving…" } else { "Save" })
                                .id("pane-edit-save")
                                .when(saving || name_error.is_some() || schedule_error.is_some(), |el| el.opacity(0.5))
                                .when(!saving, |el| el.on_click(cx.listener(move |pane, _, _, cx| pane.save_edit(&save_row, cx)))),
                        ),
                )
                .into_any_element();
        }
        let schedule_label = row
            .listing
            .as_ref()
            .and_then(|l| l.schedule.as_deref())
            .map(|s| schedule::label(s).0)
            .unwrap_or_else(|| "Not configured".into());
        let edit_row = row.clone();
        let (run_id, pause_id) = (id.clone(), id);
        let button = |label: &'static str, key: &'static str| popover::btn_ghost(theme, label, key).id(key);
        let listener = self
            .listener_of(row)
            .map(|(session, badge)| self.render_listener_card(session, badge, theme, cx));
        div()
            .p(px(14.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            // The card comes first (`[qe, Ze, ze]`, R:883706).
            .children(listener)
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(parts::label("Schedule", theme))
                    .child(div().text_size(crate::typography::ui_rems(12.5)).child(SharedString::from(schedule_label))),
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap(px(6.0))
                    .child(match row.run_now_unavailable() {
                        // Disabled with Factory's tooltip (R:883372).
                        Some(why) => button("Run now", "pane-run-now").opacity(0.5).tooltip(widgets::text_tooltip(why)),
                        None => button("Run now", "pane-run-now")
                            .on_click(cx.listener(move |pane, _, _, cx| pane.run_now(run_id.clone(), cx))),
                    })
                    .child(
                        button(if paused { "Resume" } else { "Pause" }, "pane-pause")
                            .on_click(cx.listener(move |pane, _, _, cx| pane.act(pause_id.clone(), if paused { "resume" } else { "pause" }, cx))),
                    )
                    .child(button("Edit", "pane-edit").on_click(cx.listener(move |pane, _, _, cx| pane.start_edit(&edit_row, cx))))
                    .child(button("Delete", "pane-delete").on_click(cx.listener(|pane, _, _, cx| {
                        pane.confirm_delete = true;
                        cx.notify();
                    }))),
            )
            .into_any_element()
    }

    /// `i7o` (R:884080, R:753876): Delete asks in a dialog, as the Automations
    /// page does.
    fn render_delete_dialog(&self, row: &Row, viewport: gpui::Size<gpui::Pixels>, cx: &mut Context<Self>) -> AnyElement {
        let theme = Theme::of(cx).for_popup();
        let (id, name) = (row.id.clone(), row.name.clone());
        let card = popover::dialog_card(&theme)
            .child(popover::dialog_title(&theme, "Delete automation"))
            .child(div().mt(px(6.0)).child(popover::dialog_body(
                &theme,
                format!("Are you sure you want to delete \"{name}\"? This will permanently remove the automation and all its files."),
            )))
            .child(
                div()
                    .mt(px(16.0))
                    .flex()
                    .justify_end()
                    .gap(px(8.0))
                    .child(popover::btn_ghost(&theme, "Cancel", "pane-delete-cancel").id("pane-delete-cancel").on_click(
                        cx.listener(|pane, _, _, cx| {
                            pane.confirm_delete = false;
                            cx.notify();
                        }),
                    ))
                    .child(
                        popover::btn_danger(&theme, "Delete").id("pane-delete-confirm").on_click(cx.listener(
                            move |pane, _, _, cx| {
                                pane.confirm_delete = false;
                                pane.act(id.clone(), "delete", cx);
                            },
                        )),
                    ),
            );
        popover::modal("pane-delete-dialog", viewport, card.into_any_element())
    }

    /// `Ycc`: the last 14 days' runs.
    fn render_stats(&self, theme: &Theme) -> AnyElement {
        let stats = RunStats::of(&self.runs, chrono::Utc::now());
        let tile = |label: String, value: String| {
            parts::card(theme)
                .flex_1()
                .p(px(10.0))
                .flex()
                .flex_col()
                .gap(px(4.0))
                .child(parts::label(label, theme))
                .child(div().text_size(crate::typography::ui_rems(17.0)).child(SharedString::from(value)))
        };
        let peak = stats.days.iter().map(|d| d.succeeded + d.failed).max().unwrap_or(0).max(1) as f32;
        let bars = div().h(px(70.0)).flex().items_end().gap(px(3.0)).children(stats.days.iter().map(|day| {
            let scale = 66.0 / peak;
            div()
                .flex_1()
                .flex()
                .flex_col_reverse()
                .gap(px(1.0))
                .child(div().h(px(day.succeeded as f32 * scale)).rounded(px(2.0)).bg(theme.success.opacity(0.85)))
                .when(day.failed > 0, |el| el.child(div().h(px(day.failed as f32 * scale)).rounded(px(2.0)).bg(theme.danger)))
        }));
        div()
            .p(px(14.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                div()
                    .flex()
                    .gap(px(8.0))
                    .child(tile(format!("RUNS ({}D)", model::STATS_DAYS), stats.runs().to_string()))
                    .child(tile("Success rate".into(), model::success_rate_label(stats.success_rate()))),
            )
            .child(
                div()
                    .flex()
                    .gap(px(8.0))
                    .child(tile("Failed runs".into(), stats.failed().to_string()))
                    .child(tile(
                        "Avg duration".into(),
                        stats.average_duration_ms.map(model::duration_label).unwrap_or_else(|| "—".into()),
                    )),
            )
            .child(
                parts::card(theme)
                    .p(px(10.0))
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex()
                            .justify_between()
                            .child(div().text_size(crate::typography::ui_rems(12.5)).font_weight(gpui::FontWeight::MEDIUM).child("Runs per day"))
                            .child(
                                div()
                                    .flex()
                                    .gap(px(10.0))
                                    .text_size(crate::typography::ui_rems(11.0))
                                    .text_color(theme.text_muted)
                                    .child(div().flex().items_center().gap(px(5.0)).child(parts::dot(theme.success)).child("Succeeded"))
                                    .child(div().flex().items_center().gap(px(5.0)).child(parts::dot(theme.danger)).child("Failed")),
                            ),
                    )
                    .child(bars)
                    .child(parts::muted(stats.sample_label(), theme)),
            )
            .into_any_element()
    }
}

impl Render for AutomationsPane {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        crate::toast::take_error(&mut self.error, cx);
        let theme = Theme::of(cx).clone();
        let selected = self.selected.clone().and_then(|id| self.mine().into_iter().find(|r| r.id == id));
        let dialog = selected
            .as_ref()
            .filter(|_| self.confirm_delete)
            .map(|row| self.render_delete_dialog(row, window.viewport_size(), cx));
        let body = match selected {
            Some(row) => self.render_detail(row, &theme, cx),
            None => self.render_list(&theme, cx),
        };
        div().id("workstream-automations").size_full().overflow_y_scroll().child(body).children(dialog)
    }
}

impl AutomationsPage {
    /// A field owned by another view (the pane's).
    pub(super) fn field_for<V: 'static>(cx: &mut Context<V>, placeholder: &str) -> Field {
        Field::new(placeholder, cx)
    }

    pub(super) fn field_for_with<V: 'static>(cx: &mut Context<V>, placeholder: &str, text: &str) -> Field {
        let field = Field::new(placeholder, cx);
        let text = text.to_owned();
        field.input.update(cx, |input, cx| input.set_text(text, cx));
        field
    }
}
