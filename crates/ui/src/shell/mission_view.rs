//! Harness mode's mission workspace, after Factory's desktop app: with a
//! mission's orchestrator or one of its workers open, the sidebar lists the
//! mission's sessions (the orchestrator, then each worker and validator
//! under its milestone). A worker opens as its own session, a child chat of
//! the orchestrator's (docs/adr/0004), its assignment the first message. The
//! Mission tab in the right pane carries the mission itself.
use super::*;
use crate::mission_control::{MissionControl, MissionControlEvent, panel};
use zeron_proto::mission::{self, MissionSnapshot, WorkerStatus};

/// One session row in the mission sidebar.
struct WorkerRow {
    session: String,
    label: String,
    age: String,
    status: WorkerStatus,
    validator: bool,
}

/// The mission sidebar's filter, Factory's (`MZu`, words
/// `missionSessionsSidebar.filter.*`): All shows the orchestrator and every
/// worker; Workers and Validators show only those, by milestone, dropping
/// the milestones left empty (`UZu`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum SessionFilter {
    #[default]
    All,
    Workers,
    Validators,
}

impl SessionFilter {
    const ALL: [SessionFilter; 3] = [SessionFilter::All, SessionFilter::Workers, SessionFilter::Validators];

    fn label(self) -> &'static str {
        match self {
            SessionFilter::All => "All",
            SessionFilter::Workers => "Workers",
            SessionFilter::Validators => "Validators",
        }
    }

    fn keeps(self, row: &WorkerRow) -> bool {
        match self {
            SessionFilter::All => true,
            SessionFilter::Workers => !row.validator,
            SessionFilter::Validators => row.validator,
        }
    }
}

/// `J8e`: a feature run by one of Droid's validator skills.
fn is_validator(feature: Option<&mission::MissionFeature>) -> bool {
    feature.is_some_and(|f| mission::VALIDATION_SKILL_NAMES.contains(&f.skill_name.as_str()))
}

impl Shell {
    /// The mission orchestrator of the selected chat in harness mode: the
    /// chat itself, or the orchestrator of the worker on show.
    pub(super) fn mission_chat(&self, cx: &App) -> Option<String> {
        let state = self.state.read(cx);
        if !state.mode.is_harness() || !matches!(self.route, Route::Chat) {
            return None;
        }
        let chat = state.selected_chat_row()?;
        if crate::harness_mode::is_mission_v1(chat) {
            return Some(chat.id.clone());
        }
        let parent = chat.parent_chat_id.as_deref()?;
        let orchestrator = state.chats.iter().find(|c| c.id == parent)?;
        (crate::harness::children::kind(chat) == Some(crate::harness::children::Kind::Worker)
            && crate::harness_mode::is_mission_v1(orchestrator))
        .then(|| orchestrator.id.clone())
    }

    /// The worker session on show, when the selected chat is one of a
    /// mission's workers.
    pub(super) fn mission_worker_on_show(&self, cx: &App) -> Option<String> {
        let (kind, chat) = self.selected_droid_child(cx)?;
        (kind == crate::harness::children::Kind::Worker)
            .then_some(chat.harness_session_id)
            .flatten()
    }

    /// Why the mission's composer is locked, as Factory's `dYd` says it:
    /// the orchestrator while the mission runs, a worker once it is done.
    pub(super) fn mission_composer_lock(&self, cx: &App) -> Option<&'static str> {
        use crate::harness::children::{Role, composer_lock};
        let chat_id = self.mission_chat(cx)?;
        let snapshot = self.mission_snapshot(&chat_id, cx)?;
        let running = snapshot.state == zeron_proto::mission::MissionState::Running;
        let Some(worker) = self.mission_worker_on_show(cx) else {
            return composer_lock(Role::Orchestrator, running, false);
        };
        let session = mission::worker_sessions(&snapshot, mission::now_ms())
            .into_iter()
            .find(|w| w.session_id == worker)?;
        let feature = session
            .feature_id
            .as_deref()
            .and_then(|id| snapshot.features.iter().find(|f| f.id == id));
        let role = if is_validator(feature) {
            Role::Validator
        } else {
            Role::Worker
        };
        // `lYd`: the worker's state says it completed, or its feature did.
        let completed = !session.status.is_active()
            || feature.is_some_and(|f| {
                matches!(f.status, mission::FeatureStatus::Completed | mission::FeatureStatus::Cancelled)
            });
        composer_lock(role, running, completed)
    }

    /// The chat's Mission Control, made on first use (it watches the
    /// mission for the sidebar, the worker view and the Mission tab).
    pub(super) fn ensure_mission_tab(&mut self, chat_id: &str, cx: &mut Context<Self>) {
        if self.mission_tabs.contains_key(chat_id) {
            return;
        }
        let state = self.state.clone();
        let chat = chat_id.to_owned();
        let mc = cx.new(|cx| MissionControl::new(state, chat, cx));
        let subscription = cx.subscribe(&mc, |this, mc, event, cx| {
            let chat_id = mc.read(cx).chat_id().to_owned();
            match event {
                MissionControlEvent::Close => this.leave_mission_tab(cx),
                MissionControlEvent::Pause => this
                    .composer
                    .update(cx, |composer, cx| composer.interrupt_chat(chat_id, cx)),
                MissionControlEvent::Resume => this.composer.update(cx, |composer, cx| {
                    composer.send_prompt(crate::mission_control::RESUME_PROMPT.into(), cx)
                }),
                MissionControlEvent::OpenWorker(worker) => {
                    this.show_mission_worker(&chat_id, Some(worker.clone()), cx)
                }
                MissionControlEvent::OpenFeature(feature) => {
                    this.show_mission_worker(&chat_id, None, cx);
                    this.mission_feature = Some((chat_id.clone(), feature.clone()));
                    cx.notify();
                }
            }
            cx.notify();
        });
        // Re-render the sidebar and worker view as the mission moves.
        let observe = cx.observe(&mc, |_, _, cx| cx.notify());
        self.mission_tabs
            .insert(chat_id.to_owned(), (mc, subscription, observe));
    }

    /// Show the conversation again in place of the Mission tab.
    pub(super) fn leave_mission_tab(&mut self, cx: &mut Context<Self>) {
        let key = self.panel_key(cx);
        let fallback = self.panels.right_surface_fallback(
            &key,
            self.right_tabs
                .get(&key)
                .into_iter()
                .flatten()
                .copied()
                .filter(|surface| !matches!(surface, RightSurface::Harness(_))),
        );
        if fallback == RightSurface::Picker {
            self.set_surfaces_open(false, cx);
        } else {
            self.set_right_active(fallback, cx);
        }
        self.composer.update(cx, |composer, cx| {
            composer.focus_pending = true;
            cx.notify();
        });
    }

    /// A mission chat opens with its Mission tab on show, as Factory's
    /// mission page always shows its panel.
    pub(super) fn open_mission_workspace(&mut self, chat_id: &str, cx: &mut Context<Self>) {
        self.ensure_mission_tab(chat_id, cx);
        self.set_surfaces_open(true, cx);
        let key = self.panel_key(cx);
        let mission = RightSurface::Harness(crate::harness::tabs::HarnessTab::Mission);
        push_unique_right_surface(self.right_tabs.entry(key).or_default(), mission);
        self.set_right_active(mission, cx);
    }

    fn mission_snapshot(&self, chat_id: &str, cx: &App) -> Option<MissionSnapshot> {
        self.mission_tabs
            .get(chat_id)
            .and_then(|(mc, _, _)| mc.read(cx).snapshot().cloned())
    }

    /// Open a worker as its own session (`None`: the orchestrator's chat).
    fn show_mission_worker(&mut self, chat_id: &str, worker: Option<String>, cx: &mut Context<Self>) {
        self.mission_feature = None;
        let Some(worker) = worker else {
            if self.active_chat != chat_id {
                self.open_chat(chat_id.to_owned(), cx);
            }
            cx.notify();
            return;
        };
        let title = self.mission_snapshot(chat_id, cx).and_then(|snapshot| {
            let (loose, milestones) = Self::worker_rows(&snapshot);
            loose
                .into_iter()
                .chain(milestones.into_iter().flat_map(|(_, rows)| rows))
                .find(|row| row.session == worker)
                .map(|row| row.label)
        });
        self.open_droid_child(
            super::droid_children::DroidChild {
                parent_chat_id: chat_id.to_owned(),
                session_id: worker,
                kind: zeron_proto::ChildKind::Worker,
                title,
                cwd: None,
            },
            cx,
        );
    }

    fn worker_rows(snapshot: &MissionSnapshot) -> (Vec<WorkerRow>, Vec<(String, Vec<WorkerRow>)>) {
        let now = mission::now_ms();
        let feature = |id: Option<&str>| {
            id.and_then(|id| snapshot.features.iter().find(|f| f.id == id))
        };
        let mut loose = Vec::new();
        let mut by_milestone: Vec<(String, Vec<WorkerRow>)> = panel::milestones(&snapshot.features)
            .into_iter()
            .map(|(name, _)| (name, Vec::new()))
            .collect();
        for worker in mission::worker_sessions(snapshot, now) {
            let feature = feature(worker.feature_id.as_deref());
            let validator = is_validator(feature);
            let title = worker
                .feature_id
                .as_deref()
                .map(panel::humanize)
                .or_else(|| worker.feature_description.clone())
                .unwrap_or_else(|| worker.short_id.clone());
            let at = worker.ended_at_ms.or(worker.started_at_ms);
            let row = WorkerRow {
                session: worker.session_id.clone(),
                label: format!(
                    "{} #{}: {title}",
                    if validator { "Validator" } else { "Worker" },
                    worker.worker_number
                ),
                age: at
                    .and_then(chrono::DateTime::from_timestamp_millis)
                    .map(|at| crate::pull_requests::relative_time(at, Utc::now()))
                    .map(|age| compact_age(&age))
                    .unwrap_or_default(),
                status: worker.status,
                validator,
            };
            match feature
                .and_then(|f| f.milestone.clone())
                .and_then(|m| by_milestone.iter_mut().find(|(name, _)| *name == m))
            {
                Some((_, rows)) => rows.push(row),
                None => loose.push(row),
            }
        }
        (loose, by_milestone)
    }

    /// The sidebar while a mission chat is open: back to the app, then the
    /// mission's sessions.
    pub(super) fn render_mission_sidebar(
        &mut self,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let chat_id = self.mission_chat(cx)?;
        self.ensure_mission_tab(&chat_id, cx);
        // Its first open in this run puts the Mission tab on show.
        if !self.active_chat.is_empty() && self.missions_opened.insert(self.active_chat.clone()) {
            self.open_mission_workspace(&chat_id, cx);
        }
        let snapshot = self.mission_snapshot(&chat_id, cx);
        let selected = self.mission_worker_on_show(cx);
        let orchestrator_age = self
            .state
            .read(cx)
            .chats
            .iter()
            .find(|chat| chat.id == chat_id)
            .map(|chat| {
                compact_age(&crate::pull_requests::relative_time(
                    chat.last_message_at.unwrap_or(chat.created_at),
                    Utc::now(),
                ))
            })
            .unwrap_or_default();
        let text_row = |id: SharedString, active: bool, theme: &Theme| {
            div()
                .id(id)
                .h(px(30.0))
                .flex()
                .items_center()
                .gap(px(Theme::SPACE_SM))
                .px(px(Theme::SPACE_SM))
                .rounded(px(8.0))
                .cursor_pointer()
                .text_size(crate::typography::ui_rems(13.0))
                .when(active, |el| el.bg(theme.glass_hover()))
                .hover(|style| style.bg(theme.glass_hover()))
        };
        let heading = |text: String, faint: bool, theme: &Theme| {
            div()
                .mt(px(10.0))
                .px(px(Theme::SPACE_SM))
                .h(px(24.0))
                .flex()
                .items_center()
                .text_size(crate::typography::ui_rems(12.0))
                .text_color(if faint { theme.text_faint } else { theme.text_muted })
                .child(text)
        };
        let worker_row = |row: WorkerRow, chat: String, cx: &mut Context<Self>| {
            let active = selected.as_deref() == Some(row.session.as_str());
            let dot = match row.status {
                WorkerStatus::Running => Some(theme.accent),
                WorkerStatus::Failed | WorkerStatus::Partial => Some(theme.warning),
                _ => None,
            };
            let session = row.session.clone();
            text_row(format!("mission-worker-{}", row.session).into(), active, theme)
                .pl(px(Theme::SPACE_SM + 12.0))
                .relative()
                .children(dot.map(|color| {
                    div()
                        .absolute()
                        .left(px(Theme::SPACE_SM))
                        .size(px(6.0))
                        .rounded_full()
                        .bg(color)
                }))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .text_color(if active { theme.text } else { theme.text.opacity(0.85) })
                        .child(row.label),
                )
                .child(
                    div()
                        .flex_none()
                        .text_size(crate::typography::ui_rems(11.5))
                        .text_color(theme.text_faint)
                        .child(row.age),
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.show_mission_worker(&chat, Some(session.clone()), cx)
                }))
        };
        let mut list = div()
            .id("mission-sidebar-list")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .px(px(Theme::SPACE_SM))
            .pb(px(Theme::SPACE_SM));
        list = list.child(
            text_row("mission-back".into(), false, theme)
                .text_color(theme.text_muted)
                .child(icon(icons::ARROW_LEFT).size(px(14.0)).text_color(theme.text_muted))
                // `missionSessionsSidebar.backToApp`: out of the mission to
                // the app's home (Factory's goes to All Sessions).
                .child("Back to App")
                .on_click(cx.listener(|this, _, _, cx| {
                    let chat = this.mission_chat(cx);
                    if let Some(chat) = chat {
                        this.show_mission_worker(&chat, None, cx);
                    }
                    this.open_new_session(None, cx);
                })),
        );
        let filter = self.mission_filter;
        list = list.child(
            heading("Sessions".into(), false, theme)
                .justify_between()
                .child(self.render_mission_filter(theme, cx)),
        );
        if filter == SessionFilter::All {
            let chat = chat_id.clone();
            list = list.child(
                text_row("mission-orchestrator".into(), selected.is_none(), theme)
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_color(theme.text)
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .child("Orchestrator"),
                    )
                    .child(
                        div()
                            .flex_none()
                            .text_size(crate::typography::ui_rems(11.5))
                            .text_color(theme.text_faint)
                            .child(orchestrator_age),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.show_mission_worker(&chat, None, cx)
                    })),
            );
        }
        let mut shown = 0;
        if let Some(snapshot) = snapshot {
            let (loose, milestones) = Self::worker_rows(&snapshot);
            for row in loose.into_iter().filter(|row| filter.keeps(row)) {
                shown += 1;
                list = list.child(worker_row(row, chat_id.clone(), cx));
            }
            for (ix, (milestone, rows)) in milestones.into_iter().enumerate() {
                let rows: Vec<WorkerRow> = rows.into_iter().filter(|row| filter.keeps(row)).collect();
                if (milestone.is_empty() || filter != SessionFilter::All) && rows.is_empty() {
                    continue;
                }
                list = list.child(heading(
                    panel::milestone_title(ix, &milestone),
                    rows.is_empty(),
                    theme,
                ));
                for row in rows {
                    shown += 1;
                    list = list.child(worker_row(row, chat_id.clone(), cx));
                }
            }
        }
        if filter != SessionFilter::All && shown == 0 {
            list = list.child(
                div()
                    .py(px(Theme::SPACE_LG))
                    .px(px(Theme::SPACE_SM))
                    .flex()
                    .justify_center()
                    .text_size(crate::typography::ui_rems(12.5))
                    .text_color(theme.text_muted)
                    .child("No sessions match this filter."),
            );
        }
        Some(
            div()
                .flex_1()
                .min_h_0()
                .flex()
                .flex_col()
                .pt(px(8.0))
                .child(list)
                .into_any_element(),
        )
    }

    /// The conversation column while a feature's page is open (a worker
    /// opens as its own chat).
    pub(super) fn render_mission_feature_column(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let chat_id = self.mission_chat(cx)?;
        self.render_mission_feature(&chat_id, cx)
    }
}

impl Shell {
    /// A feature's page in the conversation column (Factory's): milestone,
    /// title and state, then its description, preconditions, expected
    /// behaviour, what it fulfills and the sessions that worked on it.
    fn render_mission_feature(&mut self, chat_id: &str, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (chat, feature_id) = self.mission_feature.clone()?;
        if chat != chat_id {
            return None;
        }
        let snapshot = self.mission_snapshot(chat_id, cx)?;
        let feature = snapshot.features.iter().find(|f| f.id == feature_id)?.clone();
        let theme = Theme::of(cx).clone();
        let (status, color) = match feature.status {
            mission::FeatureStatus::Completed => ("Completed", theme.success),
            mission::FeatureStatus::InProgress => ("In progress", theme.accent),
            mission::FeatureStatus::Cancelled => ("Cancelled", theme.text_faint),
            _ => ("Pending", theme.text_muted),
        };
        let heading = |text: &'static str| {
            div()
                .mt(px(28.0))
                .mb(px(8.0))
                .text_size(crate::typography::ui_rems(13.0))
                .font_weight(gpui::FontWeight::MEDIUM)
                .text_color(theme.text)
                .child(text)
        };
        let bullets = |items: &[String]| {
            div().flex().flex_col().gap(px(4.0)).children(items.iter().map(|item| {
                div()
                    .flex()
                    .gap(px(6.0))
                    .text_size(crate::typography::ui_rems(13.0))
                    .text_color(theme.text)
                    .child(div().flex_none().text_color(theme.text_muted).child("•"))
                    .child(div().flex_1().min_w_0().child(item.clone()))
            }))
        };
        let workers = mission::worker_sessions(&snapshot, mission::now_ms());
        let sessions: Vec<(String, String)> = feature
            .worker_session_ids
            .iter()
            .flatten()
            .filter_map(|id| {
                let w = workers.iter().find(|w| &w.session_id == id)?;
                Some((id.clone(), format!("Worker #{} · {}", w.worker_number, w.duration)))
            })
            .collect();
        let back_chat = chat_id.to_owned();
        let page = div()
            .w_full()
            .max_w(px(760.0))
            .mx_auto()
            .px(px(24.0))
            .pb(px(48.0))
            .flex()
            .flex_col()
            .child(
                div()
                    .id("mission-feature-back")
                    .mt(px(8.0))
                    .mb(px(24.0))
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .cursor_pointer()
                    .text_size(crate::typography::ui_rems(13.0))
                    .text_color(theme.text_muted)
                    .hover(|s| s.text_color(theme.text))
                    .child(icon(icons::ARROW_LEFT).size(px(14.0)).text_color(theme.text_muted))
                    .child("Back to chat")
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.show_mission_worker(&back_chat, None, cx)
                    })),
            )
            .children(feature.milestone.clone().map(|m| {
                div()
                    .text_size(crate::typography::ui_rems(12.0))
                    .text_color(theme.text_muted)
                    .child(format!("Milestone: {m}"))
            }))
            .child(
                div()
                    .mt(px(4.0))
                    .text_size(crate::typography::ui_rems(22.0))
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .text_color(theme.text)
                    .child(panel::humanize(&feature.id)),
            )
            .child(
                div()
                    .mt(px(2.0))
                    .text_size(crate::typography::ui_rems(13.0))
                    .text_color(color)
                    .child(status),
            )
            .child(heading("Description"))
            .child(
                div()
                    .text_size(crate::typography::ui_rems(13.0))
                    .text_color(theme.text)
                    .child(feature.description.clone()),
            )
            .when(!feature.preconditions.is_empty(), |el| {
                el.child(heading("Preconditions")).child(bullets(&feature.preconditions))
            })
            .when(!feature.expected_behavior.is_empty(), |el| {
                el.child(heading("Expected Behavior"))
                    .child(bullets(&feature.expected_behavior))
            })
            .when_some(feature.fulfills.clone().filter(|f| !f.is_empty()), |el, f| {
                el.child(heading("Fulfills")).child(bullets(&f))
            })
            .when(!sessions.is_empty(), |el| {
                el.child(heading("Sessions")).children(sessions.into_iter().map(|(id, label)| {
                    let chat = chat_id.to_owned();
                    div()
                        .id(SharedString::from(format!("mission-feature-session-{id}")))
                        .cursor_pointer()
                        .text_size(crate::typography::ui_rems(13.0))
                        .text_color(theme.accent)
                        .hover(|s| s.underline())
                        .child(label)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.show_mission_worker(&chat, Some(id.clone()), cx)
                        }))
                }))
            });
        Some(
            div()
                .id("mission-feature-page")
                .flex_1()
                .min_w_0()
                .h_full()
                .overflow_y_scroll()
                .pt(px(Theme::TITLEBAR_HEIGHT + self.mission_header_height(cx)))
                .child(page)
                .into_any_element(),
        )
    }
}

/// `5 hours ago` → `5h`, `just now` → `now` (the sidebar's ages).
pub(super) fn compact_age(age: &str) -> String {
    let mut parts = age.split_whitespace();
    match (parts.next(), parts.next()) {
        (Some(n), Some(unit)) if n.chars().all(|c| c.is_ascii_digit()) => {
            let unit = match unit.trim_end_matches('s') {
                "second" => "s",
                "minute" => "m",
                "hour" => "h",
                "day" => "d",
                "week" => "w",
                "month" => "mo",
                "year" => "y",
                _ => "",
            };
            format!("{n}{unit}")
        }
        _ => "now".into(),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn sidebar_ages_are_compact() {
        assert_eq!(super::compact_age("5 hours ago"), "5h");
        assert_eq!(super::compact_age("1 minute ago"), "1m");
        assert_eq!(super::compact_age("just now"), "now");
    }
}

impl Shell {
    /// The filter button beside "Sessions" (`filterMissionSessionsByType`)
    /// and its menu.
    fn render_mission_filter(&mut self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let label = "Filter mission sessions by type";
        let open = self.mission_filter_menu.is_open();
        let mut trigger = div()
            .id("mission-session-filter")
            .relative()
            .size(px(22.0))
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(6.0))
            .cursor_pointer()
            .when(open || self.mission_filter != SessionFilter::All, |el| el.bg(theme.glass_hover()))
            .hover(|style| style.bg(theme.glass_hover()))
            .aria_label(label)
            .tooltip(crate::settings::widgets::text_tooltip(label))
            .on_mouse_down(
                gpui::MouseButton::Left,
                cx.listener(|this, _, _, _| this.mission_filter_menu.note_trigger_press()),
            )
            .on_click(cx.listener(|this, _, _, cx| {
                cx.stop_propagation();
                if this.mission_filter_menu.take_press_was_open() {
                    this.close_mission_filter(cx);
                } else {
                    this.mission_filter_menu.open(());
                }
                cx.notify();
            }))
            .child(icon(icons::SORT).size(px(14.0)).text_color(theme.text_muted));
        if self.mission_filter_menu.get().is_some() {
            let current = self.mission_filter;
            let menu = popover::popover_card(theme)
                .w(px(160.0))
                .flex()
                .flex_col()
                .gap(px(2.0))
                .on_mouse_down_out(cx.listener(|this, _, _, cx| this.close_mission_filter(cx)))
                .children(SessionFilter::ALL.into_iter().map(|filter| {
                    let id = SharedString::from(format!("mission-filter-{}", filter.label()));
                    popover::menu_row(theme, filter == current, id.clone())
                        .id(id)
                        .child(filter.label())
                        .on_click(cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            this.mission_filter = filter;
                            this.close_mission_filter(cx);
                            cx.notify();
                        }))
                }));
            trigger = trigger.child(popover::anchored_menu_below_end(
                "mission-filter-menu",
                menu.into_any_element(),
                self.mission_filter_menu.closing_since(),
            ));
        }
        trigger.into_any_element()
    }

    fn close_mission_filter(&mut self, cx: &mut Context<Self>) {
        if self.mission_filter_menu.begin_close() {
            popover::reap_popup(cx, |this: &mut Self| &mut this.mission_filter_menu);
            cx.notify();
        }
    }
}
