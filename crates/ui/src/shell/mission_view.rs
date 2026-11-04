//! Harness mode's mission workspace, after Factory's desktop app: with a
//! mission's orchestrator or one of its workers open, the sidebar lists the
//! mission's sessions (the orchestrator, then each worker and validator
//! under its milestone). A worker opens as its own session, a child chat of
//! the orchestrator's (docs/adr/0004), its assignment the first message. The
//! Mission tab in the right pane carries the mission itself.
use super::*;
use crate::mission_control::{MissionControl, MissionControlEvent, panel};
use zeron_proto::mission::{self, MissionSnapshot};

/// One session row in the mission sidebar.
struct WorkerRow {
    session: String,
    /// `QHo`: "Worker #3", "Validator #4".
    role: String,
    /// `UHo`: its feature, humanized, else `Session <id>`.
    name: String,
    /// What it's doing while it works, else how long since it changed.
    line: String,
    working: bool,
    validator: bool,
}

/// One row of the mission sidebar, in its keyboard order.
#[derive(Clone)]
pub(super) enum SidebarTarget {
    Orchestrator,
    Worker(String),
    Subagent { session: String, title: String },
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
                .map(|row| format!("{}: {}", row.role, row.name))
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
        use crate::harness::mission_sidebar as rules;
        let now = mission::now_ms();
        let feature = |id: Option<&str>| {
            id.and_then(|id| snapshot.features.iter().find(|f| f.id == id))
        };
        let paused = rules::paused(&snapshot.progress_log);
        let updated = rules::worker_updated(&snapshot.progress_log);
        let mut loose = Vec::new();
        // The sidebar's milestones (`FZu`): "Unassigned" sessions lead
        // without a heading.
        let mut by_milestone: Vec<(String, Vec<WorkerRow>)> = panel::milestones(&snapshot.features)
            .into_iter()
            .map(|(name, _)| (name, Vec::new()))
            .collect();
        for worker in mission::worker_sessions(snapshot, now) {
            let feature = feature(worker.feature_id.as_deref());
            let validator = is_validator(feature);
            let name = worker.feature_id.as_deref().map(panel::humanize).unwrap_or_else(|| {
                format!("Session {}", worker.session_id.chars().take(8).collect::<String>())
            });
            let working = rules::worker_works(snapshot, &worker, &paused);
            let at = updated
                .get(&worker.session_id)
                .copied()
                .or(worker.ended_at_ms)
                .or(worker.started_at_ms);
            let line = working
                .then(|| rules::compact_phase(snapshot.worker_activity.get(&worker.session_id), now))
                .flatten()
                .or_else(|| at.map(|at| rules::age(at, now)))
                .unwrap_or_default();
            let row = WorkerRow {
                session: worker.session_id.clone(),
                role: format!("{} #{}", if validator { "Validator" } else { "Worker" }, worker.worker_number),
                name,
                line,
                working,
                validator,
            };
            match feature
                .and_then(|f| f.milestone.clone())
                .filter(|m| !m.is_empty())
                .and_then(|m| by_milestone.iter_mut().find(|(name, _)| *name == m))
            {
                Some((_, rows)) => rows.push(row),
                None => loose.push(row),
            }
        }
        (loose, by_milestone)
    }

    /// The sidebar while a mission chat is open, as Factory's (`VZu`): back
    /// to the app, then the mission's sessions — the orchestrator and its
    /// subagents, the "Unassigned" workers, then each milestone's — under
    /// the type filter. Up and Down move through the rows (`$Zu`).
    pub(super) fn render_mission_sidebar(
        &mut self,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        use crate::harness::mission_sidebar as rules;
        let chat_id = self.mission_chat(cx)?;
        self.ensure_mission_tab(&chat_id, cx);
        // Its first open in this run puts the Mission tab on show.
        if !self.active_chat.is_empty() && self.missions_opened.insert(self.active_chat.clone()) {
            self.open_mission_workspace(&chat_id, cx);
        }
        let snapshot = self.mission_snapshot(&chat_id, cx);
        let on_show = self
            .selected_droid_child(cx)
            .and_then(|(_, chat)| chat.harness_session_id);
        if let Some(snapshot) = &snapshot {
            self.note_mission_unread(&chat_id, snapshot, on_show.as_deref());
        }
        let now = mission::now_ms();
        let awaiting = snapshot.as_ref().is_some_and(|s| rules::awaiting_input(s));
        let orchestrator_line = if awaiting {
            rules::AWAITING_INPUT.to_owned()
        } else {
            snapshot
                .as_ref()
                .and_then(|s| rules::orchestrator_updated(&s.progress_log))
                .map(|at| rules::age(at, now))
                .unwrap_or_default()
        };
        let filter = self.mission_filter;
        let subagents: Vec<zeron_proto::droid_session::Subagent> = if filter != SessionFilter::All {
            Vec::new()
        } else if on_show.is_none() {
            self.droid_session_state().map(|s| s.subagents.clone()).unwrap_or_default()
        } else {
            self.droid_subagent_host_of(&chat_id).unwrap_or_default()
        };
        let mut targets: Vec<SidebarTarget> = Vec::new();
        let nav = self.mission_nav;
        let unread = self.mission_unread.clone();
        // `ilt`: the slot (a spinner while it works, else the unread dot),
        // "<role>:" and the name, then the line.
        let row = |id: SharedString,
                   target: SidebarTarget,
                   targets: &mut Vec<SidebarTarget>,
                   active: bool,
                   working: bool,
                   unread: bool,
                   role: String,
                   name: Option<String>,
                   line: String,
                   cx: &mut Context<Self>| {
            let keyed = nav == Some(targets.len());
            targets.push(target.clone());
            let chat = chat_id.clone();
            div()
                .id(id.clone())
                .h(px(30.0))
                .flex()
                .items_center()
                .gap(px(Theme::SPACE_SM))
                .px(px(Theme::SPACE_SM))
                .rounded(px(8.0))
                .cursor_pointer()
                .text_size(crate::typography::ui_rems(13.0))
                .when(active, |el| el.bg(theme.glass_hover()))
                .when(keyed, |el| el.border_1().border_color(theme.accent.opacity(0.6)))
                .hover(|style| style.bg(theme.glass_hover()))
                .child(
                    div()
                        .flex_none()
                        .size(px(12.0))
                        .flex()
                        .items_center()
                        .justify_center()
                        .map(|el| {
                            if working {
                                el.child(crate::loaders::ring_spinner(
                                    SharedString::from(format!("{id}-working")),
                                    10.0,
                                    theme.text_muted,
                                ))
                            } else if unread {
                                el.child(div().size(px(6.0)).rounded_full().bg(theme.accent))
                            } else {
                                el
                            }
                        }),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .child(
                            div()
                                .flex_none()
                                .text_color(if active || name.is_none() { theme.text } else { theme.text.opacity(0.85) })
                                .when(name.is_none(), |el| el.font_weight(gpui::FontWeight::MEDIUM))
                                .child(match &name {
                                    Some(_) => format!("{role}:"),
                                    None => role,
                                }),
                        )
                        .children(name.map(|name| {
                            div().flex_1().min_w_0().truncate().text_color(theme.text_muted).child(name)
                        })),
                )
                .child(
                    div()
                        .flex_none()
                        .text_size(crate::typography::ui_rems(11.5))
                        .text_color(theme.text_faint)
                        .child(line),
                )
                .on_click(cx.listener(move |this, _, window, cx| {
                    // A click leaves the keyboard's row behind.
                    this.mission_nav = None;
                    this.open_mission_target(&chat, target.clone(), cx);
                    window.focus(&this.mission_nav_focus, cx);
                }))
        };
        let heading = |text: String, theme: &Theme| {
            div()
                .mt(px(10.0))
                .px(px(Theme::SPACE_SM))
                .h(px(24.0))
                .flex()
                .items_center()
                .text_size(crate::typography::ui_rems(12.0))
                .text_color(theme.text_muted)
                .child(text)
        };
        let mut list = div()
            .id("mission-sidebar-list")
            .track_focus(&self.mission_nav_focus)
            .on_key_down(cx.listener(Self::mission_sidebar_key))
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .px(px(Theme::SPACE_SM))
            .pb(px(Theme::SPACE_SM));
        list = list.child(
            div()
                .id("mission-back")
                .h(px(30.0))
                .flex()
                .items_center()
                .gap(px(Theme::SPACE_SM))
                .px(px(Theme::SPACE_SM))
                .rounded(px(8.0))
                .cursor_pointer()
                .text_size(crate::typography::ui_rems(13.0))
                .hover(|style| style.bg(theme.glass_hover()))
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
        list = list.child(
            heading("Sessions".into(), theme)
                .justify_between()
                .child(self.render_mission_filter(theme, cx)),
        );
        if filter == SessionFilter::All {
            list = list.child(row(
                "mission-orchestrator".into(),
                SidebarTarget::Orchestrator,
                &mut targets,
                on_show.is_none(),
                false,
                awaiting,
                "Orchestrator".into(),
                None,
                orchestrator_line,
                cx,
            ));
        }
        for (ix, subagent) in subagents.iter().enumerate() {
            let activity = zeron_proto::mission::WorkerActivity {
                state: subagent.working_state.clone().unwrap_or_default(),
                changed_at_ms: subagent.changed_at_ms,
            };
            let idle = subagent.working_state.as_deref().is_none_or(|w| w == "idle");
            let name = rules::subagent_name(subagent, None);
            list = list.child(row(
                format!("mission-subagent-{}", subagent.session_id).into(),
                SidebarTarget::Subagent {
                    session: subagent.session_id.clone(),
                    title: crate::harness::subagents::session_title(subagent),
                },
                &mut targets,
                on_show.as_deref() == Some(subagent.session_id.as_str()),
                rules::subagent_works(subagent),
                unread.contains(&subagent.session_id),
                rules::subagent_role(subagent, ix + 1),
                Some(name),
                (!idle).then(|| rules::compact_phase(Some(&activity), now)).flatten().unwrap_or_default(),
                cx,
            ));
        }
        let mut shown = 0;
        if let Some(snapshot) = snapshot {
            let (loose, milestones) = Self::worker_rows(&snapshot);
            let worker = |r: WorkerRow, targets: &mut Vec<SidebarTarget>, cx: &mut Context<Self>| {
                row(
                    format!("mission-worker-{}", r.session).into(),
                    SidebarTarget::Worker(r.session.clone()),
                    targets,
                    on_show.as_deref() == Some(r.session.as_str()),
                    r.working,
                    unread.contains(&r.session),
                    r.role,
                    Some(r.name),
                    r.line,
                    cx,
                )
            };
            for r in loose.into_iter().filter(|r| filter.keeps(r)) {
                shown += 1;
                list = list.child(worker(r, &mut targets, cx));
            }
            for (ix, (milestone, rows)) in milestones.into_iter().enumerate() {
                let rows: Vec<WorkerRow> = rows.into_iter().filter(|r| filter.keeps(r)).collect();
                if milestone == "Unassigned" || (filter != SessionFilter::All && rows.is_empty()) {
                    continue;
                }
                list = list.child(heading(panel::milestone_title(ix, &milestone), theme));
                for r in rows {
                    shown += 1;
                    list = list.child(worker(r, &mut targets, cx));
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
        self.mission_nav_targets = targets;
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
            // `missionFeatureDetail.status.notStarted`.
            _ => ("Not started", theme.text_muted),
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
            .child(
                div()
                    .text_size(crate::typography::ui_rems(12.0))
                    .text_color(theme.text_muted)
                    .child(match feature.milestone.as_deref().filter(|m| !m.is_empty()) {
                        Some(m) => format!("Milestone: {m}"),
                        None => "Unassigned milestone".to_owned(),
                    }),
            )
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

impl Shell {
    /// `Gni`: a worker whose run ended while it wasn't on show turns unread,
    /// for entries that arrive after the mission's first look; opening it
    /// reads it.
    fn note_mission_unread(&mut self, chat_id: &str, snapshot: &MissionSnapshot, on_show: Option<&str>) {
        let entries = crate::harness::mission_sidebar::unread_entries(&snapshot.progress_log);
        match self.mission_log_seen.get_mut(chat_id) {
            None => {
                self.mission_log_seen
                    .insert(chat_id.to_owned(), entries.into_iter().map(|(key, _)| key).collect());
            }
            Some(seen) => {
                for (key, worker) in entries {
                    if seen.insert(key) && on_show != Some(worker.as_str()) {
                        self.mission_unread.insert(worker);
                    }
                }
            }
        }
        if let Some(on_show) = on_show {
            self.mission_unread.remove(on_show);
        }
    }

    /// The orchestrator's subagents while one of its children is on show.
    fn droid_subagent_host_of(&self, chat_id: &str) -> Option<Vec<zeron_proto::droid_session::Subagent>> {
        self.droid_subagent_host
            .as_ref()
            .filter(|host| host.chat_id == chat_id)
            .map(|host| host.subagents.clone())
    }

    fn open_mission_target(&mut self, chat_id: &str, target: SidebarTarget, cx: &mut Context<Self>) {
        match target {
            SidebarTarget::Orchestrator => self.show_mission_worker(chat_id, None, cx),
            SidebarTarget::Worker(session) => {
                self.mission_unread.remove(&session);
                self.show_mission_worker(chat_id, Some(session), cx);
            }
            SidebarTarget::Subagent { session, title } => {
                self.mission_feature = None;
                self.open_droid_child(
                    super::droid_children::DroidChild {
                        parent_chat_id: chat_id.to_owned(),
                        session_id: session,
                        kind: zeron_proto::ChildKind::Subagent,
                        title: Some(title),
                        cwd: None,
                    },
                    cx,
                );
            }
        }
    }

    /// `$Zu`: Up and Down move through the rows, wrapping, from the first or
    /// last when none is; Enter or Space opens the row.
    fn mission_sidebar_key(&mut self, event: &gpui::KeyDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        let count = self.mission_nav_targets.len();
        if count == 0 {
            return;
        }
        let next = match event.keystroke.key.as_str() {
            "down" => Some(self.mission_nav.map_or(0, |ix| (ix + 1) % count)),
            "up" => Some(self.mission_nav.map_or(count - 1, |ix| (ix + count - 1) % count)),
            "enter" | "space" => {
                if let (Some(ix), Some(chat)) = (self.mission_nav, self.mission_chat(cx)) {
                    if let Some(target) = self.mission_nav_targets.get(ix).cloned() {
                        self.open_mission_target(&chat, target, cx);
                    }
                }
                cx.stop_propagation();
                return;
            }
            _ => None,
        };
        if let Some(next) = next {
            self.mission_nav = Some(next);
            cx.stop_propagation();
            cx.notify();
        }
    }
}
