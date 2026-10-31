//! Droid's `/missions` (`MissionsList`, v1): begin a new mission, exit the
//! current one, or open one — Zeron's mission chats and the missions on the
//! device's disk, newest first. A mission no chat holds yet (started in
//! Droid's own TUI) resumes in a new chat bound to its orchestrator session.
use gpui::{
    Context, Entity, EventEmitter, FocusHandle, Focusable, InteractiveElement, IntoElement,
    KeyDownEvent, ParentElement, Render, SharedString, StatefulInteractiveElement, Styled, Task,
    Window, div, prelude::FluentBuilder as _, px,
};
use zeron_proto::mission::{self, MissionListing, MissionState};
use zeron_rpc::methods;

use super::Palette;
use crate::{state::AppState, theme::Theme};

/// What a pick asks of the shell.
pub enum MissionsEvent {
    Close,
    /// "Begin new mission": the selected chat (or the draft) enters Mission mode.
    Begin,
    /// "Exit current mission": the selected chat leaves Mission mode.
    Exit,
    /// Open this mission chat.
    Open(String),
    /// Resume a mission no chat holds: a new chat on its session.
    Resume(MissionListing),
}

#[derive(Clone)]
enum Row {
    Begin,
    Exit,
    Mission {
        listing: MissionListing,
        chat: Option<String>,
    },
}

pub struct MissionsPicker {
    state: Entity<AppState>,
    focus: FocusHandle,
    listings: Option<Vec<MissionListing>>,
    error: Option<SharedString>,
    query: String,
    selected: usize,
    _load: Task<()>,
}

impl EventEmitter<MissionsEvent> for MissionsPicker {}

impl Focusable for MissionsPicker {
    fn focus_handle(&self, _: &gpui::App) -> FocusHandle {
        self.focus.clone()
    }
}

/// `missions.states.*`.
fn state_label(state: MissionState) -> &'static str {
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

impl MissionsPicker {
    /// `device`: whose disk to list (the selected chat's, else this one).
    pub fn new(state: Entity<AppState>, device: Option<String>, cx: &mut Context<Self>) -> Self {
        let engine = state.read(cx).engine().cloned();
        let load = cx.spawn(async move |this, cx| {
            let Some(engine) = engine else {
                return;
            };
            let mut params = serde_json::json!({});
            if let Some(device) = device {
                params["targetDeviceId"] = serde_json::Value::String(device);
            }
            let result = engine.client().call(methods::LIST_MISSIONS, params).await;
            this.update(cx, |picker, cx| {
                match result {
                    Ok(value) => {
                        picker.listings = Some(serde_json::from_value(value).unwrap_or_default())
                    }
                    Err(err) => {
                        picker.listings = Some(Vec::new());
                        picker.error = Some(format!("Error reading missions: {err}").into());
                    }
                }
                cx.notify();
            })
            .ok();
        });
        Self {
            state,
            focus: cx.focus_handle(),
            listings: None,
            error: None,
            query: String::new(),
            selected: 0,
            _load: load,
        }
    }

    fn rows(&self, cx: &gpui::App) -> Vec<Row> {
        let state = self.state.read(cx);
        let selected = state.selected_chat.clone();
        let current_mission = selected
            .as_deref()
            .is_some_and(|id| super::is_mission_chat(state, id));
        let mut rows = Vec::new();
        if self.query.is_empty() {
            rows.push(Row::Begin);
            if current_mission {
                rows.push(Row::Exit);
            }
        }
        let query = self.query.to_lowercase();
        // Zeron's mission chats by the Droid session they run.
        let chat_for = |session: &str| {
            state
                .chats
                .iter()
                .find(|c| c.harness_session_id.as_deref() == Some(session))
                .map(|c| c.id.clone())
        };
        for listing in self.listings.iter().flatten() {
            let haystack = format!(
                "{} {} {}",
                listing.title.as_deref().unwrap_or_default(),
                listing.working_directory.as_deref().unwrap_or_default(),
                listing.session_id
            )
            .to_lowercase();
            if !query.is_empty() && !haystack.contains(&query) {
                continue;
            }
            rows.push(Row::Mission {
                listing: listing.clone(),
                chat: chat_for(&listing.session_id),
            });
        }
        rows
    }

    fn pick(&mut self, row: Row, cx: &mut Context<Self>) {
        cx.emit(match row {
            Row::Begin => MissionsEvent::Begin,
            Row::Exit => MissionsEvent::Exit,
            Row::Mission {
                chat: Some(chat), ..
            } => MissionsEvent::Open(chat),
            Row::Mission {
                listing,
                chat: None,
            } => MissionsEvent::Resume(listing),
        });
    }

    fn on_key(&mut self, event: &KeyDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        let key = event.keystroke.key.as_str();
        let rows = self.rows(cx);
        cx.stop_propagation();
        match key {
            "escape" => cx.emit(MissionsEvent::Close),
            "up" => self.selected = self.selected.saturating_sub(1),
            "down" => self.selected = (self.selected + 1).min(rows.len().saturating_sub(1)),
            "enter" => {
                if let Some(row) = rows.get(self.selected).cloned() {
                    self.pick(row, cx);
                }
            }
            "backspace" => {
                self.query.pop();
                self.selected = 0;
            }
            _ => {
                if let Some(text) = event.keystroke.key_char.as_deref()
                    && !event.keystroke.modifiers.control
                    && !event.keystroke.modifiers.platform
                {
                    self.query.push_str(text);
                    self.selected = 0;
                }
            }
        }
        cx.notify();
    }
}

impl Render for MissionsPicker {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::of(cx).for_popup();
        let p = Palette::of(&theme);
        let rows = self.rows(cx);
        self.selected = self.selected.min(rows.len().saturating_sub(1));
        let now = mission::now_ms();
        let text = |s: String, color| {
            div()
                .text_size(crate::typography::ui_rems(12.5))
                .text_color(color)
                .min_w_0()
                .truncate()
                .child(s)
        };
        let total = rows
            .iter()
            .filter(|r| matches!(r, Row::Mission { .. }))
            .count();
        let list = rows.into_iter().enumerate().map(|(ix, row)| {
            let selected = ix == self.selected;
            let picked = row.clone();
            let line = match &row {
                Row::Begin => div().child(text("+ Begin new mission".into(), p.active)),
                Row::Exit => div().child(text("Exit current mission".into(), p.paused)),
                Row::Mission { listing, chat } => {
                    let updated = listing
                        .updated_at
                        .as_deref()
                        .or(listing.created_at.as_deref())
                        .map(|t| mission::format_log_age(t, now))
                        .unwrap_or_else(|| "-".into());
                    let features = match (listing.completed_features, listing.total_features) {
                        (Some(done), Some(total)) => format!("{done}/{total}"),
                        _ => "-".into(),
                    };
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(10.0))
                        .child(
                            text(state_label(listing.state).into(), p.tertiary)
                                .w(px(96.0))
                                .flex_none(),
                        )
                        .child(text(updated, p.tertiary).w(px(72.0)).flex_none())
                        .child(
                            text(listing.session_id.chars().take(8).collect(), p.worker)
                                .w(px(70.0))
                                .flex_none(),
                        )
                        .child(
                            text(
                                listing.title.clone().unwrap_or_else(|| "Untitled".into()),
                                p.emphasis,
                            )
                            .flex_1(),
                        )
                        .child(
                            text(
                                listing.working_directory.clone().unwrap_or_default(),
                                p.ghost,
                            )
                            .w(px(180.0))
                            .flex_none(),
                        )
                        .child(text(features, p.tertiary).w(px(48.0)).flex_none())
                        .when(chat.is_none(), |r| {
                            r.child(text("resume".into(), p.ghost).flex_none())
                        })
                }
            };
            div()
                .id(("missions-row", ix))
                .px(px(10.0))
                .py(px(6.0))
                .rounded(px(crate::popover::MENU_ITEM_RADIUS))
                .cursor_pointer()
                .when(selected, |r| r.bg(theme.element_active))
                .hover(|s| s.bg(theme.element_hover))
                .on_click(cx.listener(move |picker, _, _, cx| picker.pick(picked.clone(), cx)))
                .child(line)
        });
        div()
            .id("missions-picker")
            .key_context("MissionsPicker")
            .track_focus(&self.focus)
            .on_key_down(cx.listener(Self::on_key))
            .w(px(860.0))
            .max_w_full()
            .max_h(px(560.0))
            .flex()
            .flex_col()
            .rounded(px(crate::popover::CARD_RADIUS))
            .border_1()
            .border_color(theme.border)
            .bg(crate::popover::surface_bg(&theme))
            .shadow_lg()
            .p(px(crate::popover::CARD_INSET))
            .child(
                div()
                    .flex()
                    .flex_row()
                    .justify_between()
                    .px(px(10.0))
                    .py(px(6.0))
                    .child(
                        text("Missions".into(), p.emphasis).font_weight(gpui::FontWeight::SEMIBOLD),
                    )
                    .child(text(
                        if self.query.is_empty() {
                            "Type to filter missions...".into()
                        } else {
                            self.query.clone()
                        },
                        if self.query.is_empty() {
                            p.ghost
                        } else {
                            p.emphasis
                        },
                    )),
            )
            .child(div().h(px(1.0)).bg(p.border).my(px(4.0)))
            .child(
                div()
                    .id("missions-list")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .children(list)
                    .when(self.listings.is_none(), |d| {
                        d.child(text("Loading…".into(), p.tertiary).px(px(10.0)))
                    })
                    .when_some(self.error.clone(), |d, e| {
                        d.child(text(e.to_string(), p.fail).px(px(10.0)))
                    })
                    .when(
                        self.listings.is_some() && total == 0 && self.query.is_empty(),
                        |d| {
                            d.child(
                                text(
                                    "No missions found. Select Begin new mission to start one."
                                        .into(),
                                    p.tertiary,
                                )
                                .px(px(10.0)),
                            )
                        },
                    )
                    .when(total == 0 && !self.query.is_empty(), |d| {
                        d.child(
                            text(format!("No missions match \"{}\"", self.query), p.tertiary)
                                .px(px(10.0)),
                        )
                    }),
            )
            .child(
                div()
                    .flex()
                    .flex_row()
                    .gap(px(10.0))
                    .px(px(10.0))
                    .pt(px(8.0))
                    .child(crate::popover::key_hint_text(&theme, "↑↓", "navigate"))
                    .child(crate::popover::key_hint_text(&theme, "Enter", "select"))
                    .child(crate::popover::key_hint_text(&theme, "Esc", "close")),
            )
    }
}
