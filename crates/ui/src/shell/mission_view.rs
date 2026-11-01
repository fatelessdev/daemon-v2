//! Harness mode's mission workspace, after Factory's desktop app: with a
//! mission chat open, the sidebar lists the mission's sessions (the
//! orchestrator, then each worker and validator under its milestone) and the
//! conversation column shows the one picked — the orchestrator's chat, or a
//! worker's own transcript with its assignment pinned above it. The Mission
//! tab in the right pane carries the mission itself.
use super::*;
use crate::mission_control::{MissionControl, MissionControlEvent, panel};
use zeron_proto::mission::{self, MissionCommand, MissionSnapshot, WorkerStatus};

/// The worker shown in the conversation column instead of the orchestrator.
pub(super) struct MissionWorkerView {
    chat_id: String,
    worker: String,
    doc_id: String,
    transcript: Entity<Transcript>,
}

/// One session row in the mission sidebar.
struct WorkerRow {
    session: String,
    label: String,
    age: String,
    status: WorkerStatus,
}

impl Shell {
    /// The selected chat when it is a mission's orchestrator in harness mode.
    pub(super) fn mission_chat(&self, cx: &App) -> Option<String> {
        let state = self.state.read(cx);
        if !state.mode.is_harness() || !matches!(self.route, Route::Chat) {
            return None;
        }
        let chat = state.selected_chat_row()?;
        crate::harness_mode::is_mission(chat).then(|| chat.id.clone())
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
                .filter(|surface| *surface != RightSurface::Mission),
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
        push_unique_right_surface(self.right_tabs.entry(key).or_default(), RightSurface::Mission);
        self.set_right_active(RightSurface::Mission, cx);
    }

    fn mission_snapshot(&self, chat_id: &str, cx: &App) -> Option<MissionSnapshot> {
        self.mission_tabs
            .get(chat_id)
            .and_then(|(mc, _, _)| mc.read(cx).snapshot().cloned())
    }

    /// Show a worker's transcript in the conversation column (`None`: the
    /// orchestrator's chat).
    fn show_mission_worker(&mut self, chat_id: &str, worker: Option<String>, cx: &mut Context<Self>) {
        self.mission_feature = None;
        if let Some(old) = self.mission_worker.take() {
            self.state
                .update(cx, |state, _| state.unwatch_subagent_doc(&old.doc_id));
        }
        if let Some(worker) = worker {
            let doc_id = mission::worker_doc_id(chat_id, &worker);
            let transcript =
                cx.new(|cx| Transcript::for_doc(self.state.clone(), doc_id.clone(), true, cx));
            self.state
                .update(cx, |state, cx| state.watch_subagent_doc(doc_id.clone(), cx));
            self.mission_worker = Some(MissionWorkerView {
                chat_id: chat_id.to_owned(),
                worker,
                doc_id,
                transcript,
            });
        }
        cx.notify();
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
            let validator = feature.is_some_and(|f| f.skill_name.contains("validator"));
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

    /// The sidebar while a mission chat is open: back to Missions, then the
    /// mission's sessions.
    pub(super) fn render_mission_sidebar(
        &mut self,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let chat_id = self.mission_chat(cx)?;
        self.ensure_mission_tab(&chat_id, cx);
        // Its first open in this run puts the Mission tab on show.
        if self.active_chat == chat_id && self.missions_opened.insert(chat_id.clone()) {
            self.open_mission_workspace(&chat_id, cx);
        }
        let snapshot = self.mission_snapshot(&chat_id, cx);
        let selected = self
            .mission_worker
            .as_ref()
            .filter(|view| view.chat_id == chat_id)
            .map(|view| view.worker.clone());
        let orchestrator_age = self
            .state
            .read(cx)
            .selected_chat_row()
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
                .child("Back to Missions")
                .on_click(cx.listener(|this, _, _, cx| {
                    let chat = this.mission_chat(cx);
                    if let Some(chat) = chat {
                        this.show_mission_worker(&chat, None, cx);
                    }
                    this.open_missions(cx);
                })),
        );
        list = list.child(heading("Sessions".into(), false, theme)).child({
            let chat = chat_id.clone();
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
                }))
        });
        if let Some(snapshot) = snapshot {
            let (loose, milestones) = Self::worker_rows(&snapshot);
            for row in loose {
                list = list.child(worker_row(row, chat_id.clone(), cx));
            }
            for (ix, (milestone, rows)) in milestones.into_iter().enumerate() {
                if milestone.is_empty() && rows.is_empty() {
                    continue;
                }
                list = list.child(heading(
                    panel::milestone_title(ix, &milestone),
                    rows.is_empty(),
                    theme,
                ));
                for row in rows {
                    list = list.child(worker_row(row, chat_id.clone(), cx));
                }
            }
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

    /// The conversation column while a worker is picked: its assignment
    /// pinned on top, its transcript, and where it stands at the bottom.
    pub(super) fn render_mission_worker(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let chat_id = self.mission_chat(cx)?;
        if let Some(page) = self.render_mission_feature(&chat_id, cx) {
            return Some(page);
        }
        let view = self.mission_worker.as_ref().filter(|v| v.chat_id == chat_id)?;
        let theme = Theme::of(cx).clone();
        let worker = view.worker.clone();
        let transcript = view.transcript.clone();
        let assignment = self
            .state
            .read(cx)
            .sub_transcript(&view.doc_id)
            .iter()
            .find(|entry| entry.role == zeron_doc::MessageRole::User)
            .map(|entry| {
                entry
                    .parts
                    .iter()
                    .filter_map(|part| match part {
                        zeron_doc::MessagePart::Text { text, .. } => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .map(|text| text.split_whitespace().collect::<Vec<_>>().join(" "));
        let status = self
            .mission_snapshot(&chat_id, cx)
            .and_then(|snapshot| {
                mission::worker_sessions(&snapshot, mission::now_ms())
                    .into_iter()
                    .find(|w| w.session_id == worker)
                    .map(|w| w.status)
            });
        let running = status.is_some_and(WorkerStatus::is_active);
        let card = |theme: &Theme| {
            div()
                .rounded(px(10.0))
                .border_1()
                .border_color(theme.border)
                .bg(theme.surface_raised)
                .px(px(14.0))
                .py(px(10.0))
                .text_size(crate::typography::ui_rems(13.0))
        };
        let back_chat = chat_id.clone();
        let interrupt_chat = chat_id.clone();
        let footer = card(&theme)
            .flex()
            .items_center()
            .gap(px(12.0))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .text_color(theme.text_muted)
                    .child(if running {
                        "Worker is running. Its progress streams here."
                    } else {
                        "Worker has completed. Return to the orchestrator to continue."
                    }),
            )
            .when(running, |el| {
                el.child(
                    popover::btn_ghost(&theme, "Interrupt", "mission-worker-interrupt")
                        .id("mission-worker-interrupt")
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if let Some((mc, _, _)) = this.mission_tabs.get(&interrupt_chat) {
                                let command = MissionCommand::InterruptWorker {
                                    worker_session_id: worker.clone(),
                                };
                                mc.update(cx, |mc, cx| mc.command(command, cx));
                            }
                        })),
                )
            })
            .child(
                popover::btn_primary(&theme, "Back to orchestrator")
                    .id("mission-worker-back")
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.show_mission_worker(&back_chat, None, cx)
                    })),
            );
        Some(
            div()
                .flex_1()
                .min_w_0()
                .h_full()
                .flex()
                .flex_col()
                .pt(px(Theme::TITLEBAR_HEIGHT))
                .children(assignment.map(|text| {
                    div().px(px(24.0)).pt(px(8.0)).child(
                        card(&theme)
                            .text_color(theme.text)
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .truncate()
                            .child(text),
                    )
                }))
                .child(div().flex_1().min_h_0().child(transcript))
                .child(div().px(px(24.0)).pb(px(16.0)).pt(px(8.0)).child(footer))
                .into_any_element(),
        )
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
                .pt(px(Theme::TITLEBAR_HEIGHT))
                .child(page)
                .into_any_element(),
        )
    }
}

/// `5 hours ago` → `5h`, `just now` → `now` (the sidebar's ages).
fn compact_age(age: &str) -> String {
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
