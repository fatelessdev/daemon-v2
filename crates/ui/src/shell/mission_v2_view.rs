//! Harness mode's workstream (Missions 2.0) workspace. The lead is an
//! ordinary chat in the sessions list; its team lives in the right pane's
//! Workstream tab, Factory's roster: the lead, then its agents grouped as the
//! desktop app groups them (Waiting on you, Working, Idle, Archived; see
//! [`crate::harness::roster`]), with the agents' model under Settings.
//!
//! - Live state: our Droid relays each agent's session notifications through
//!   its lead (`relayWorkstreamAgentPrompts`), and the driver folds them into
//!   the lead chat's mission state like a mission worker's: activity per
//!   agent, plus what an agent needs from you (`agent_attention`). The roster
//!   watches that state (`WatchMission`).
//! - The team as Droid's files list it (titles, last words) is read when the
//!   chat opens, when an agent the files don't list yet shows up live, and
//!   every half minute (`ListMissionsV2`).
//! - Picking an agent opens its own session as a child chat of the lead
//!   (docs/adr/0004): its transcript, composer and questions are its own,
//!   and the roster stays on show beside it. Rename an agent by
//!   double-clicking its row; stop or archive it as any chat.
use super::*;
use crate::harness::roster::{self, Status};
use zeron_proto::mission::{MissionSnapshot, MissionV2Listing};

/// How often the team is read from Droid's files besides the live triggers.
const LISTING_REFRESH: std::time::Duration = std::time::Duration::from_secs(30);
/// After a rename, when the files are read again for the new title.
const RENAME_REREAD: std::time::Duration = std::time::Duration::from_secs(2);
/// How long a rename's title stands in for the files' before they have it.
const RENAME_HOLD: std::time::Duration = std::time::Duration::from_secs(10);

pub(super) struct MissionV2View {
    pub(super) chat_id: String,
    /// The lead chat's mission state, live.
    snapshot: Option<MissionSnapshot>,
    /// The team as Droid's files list it.
    pub(super) listing: Option<MissionV2Listing>,
    /// A read of the files in flight.
    reading: bool,
    /// Droid's models, for the workstream settings' model choices.
    pub(super) models: Vec<zeron_proto::Model>,
    /// The workstream settings dialog, while open.
    pub(super) settings: Option<super::workstream_settings::SettingsDialog>,
    /// The PRs tab is on show instead of the agents.
    pub(super) prs_tab: bool,
    /// The PRs tab's provider reads and folds ([`super::workstream_prs`]).
    pub(super) prs: super::workstream_prs::PrsView,
    /// Titles the person just gave agents, shown until the files have them
    /// (or [`RENAME_HOLD`] passes, so a rename Droid refused falls back).
    renamed: std::collections::HashMap<String, (String, std::time::Instant)>,
    /// When the person last opened each agent (the unread dot).
    seen: std::collections::HashMap<String, i64>,
    _watch: Task<()>,
    _refresh: Task<()>,
    _models: Task<()>,
    _listing: Option<Task<()>>,
}

impl MissionV2View {
    /// The roster's agents (`lead` adds its pending spawns), with titles the
    /// person just gave them.
    pub(super) fn roster(&self, lead: &[zeron_doc::SessionMessageEntry], lead_working: bool) -> Vec<roster::Agent> {
        let mut team = roster::agents(&roster::Inputs {
            listing: self.listing.as_ref(),
            snapshot: self.snapshot.as_ref(),
            lead,
            lead_working,
            seen: &self.seen,
            now_ms: Utc::now().timestamp_millis(),
        });
        for agent in &mut team {
            if let Some((title, _)) = self.renamed.get(&agent.session) {
                agent.name = title.clone();
            }
        }
        team
    }

    fn team(&self) -> Vec<roster::Agent> {
        self.roster(&[], false)
    }

    fn name_of(&self, session: &str) -> String {
        self.team()
            .into_iter()
            .find(|a| a.session == session)
            .map_or_else(|| roster::fallback_name(session), |a| a.name)
    }
}

impl Shell {
    /// The workstream lead of the selected chat in harness mode: the chat
    /// itself, or the lead of the agent on show.
    pub(super) fn mission_v2_chat(&self, cx: &App) -> Option<String> {
        let state = self.state.read(cx);
        if !state.mode.is_harness() || !matches!(self.route, Route::Chat) {
            return None;
        }
        let chat = state.selected_chat_row()?;
        if crate::harness_mode::is_mission_v2(chat) {
            return Some(chat.id.clone());
        }
        let parent = chat.parent_chat_id.as_deref()?;
        let lead = state.chats.iter().find(|c| c.id == parent)?;
        (crate::harness::children::kind(chat) == Some(crate::harness::children::Kind::Agent)
            && crate::harness_mode::is_mission_v2(lead))
        .then(|| lead.id.clone())
    }

    /// The agent session on show, when the selected chat is one of the
    /// lead's agents.
    pub(super) fn mission_v2_agent_on_show(&self, cx: &App) -> Option<String> {
        let (kind, chat) = self.selected_droid_child(cx)?;
        (kind == crate::harness::children::Kind::Agent)
            .then_some(chat.harness_session_id)
            .flatten()
    }

    /// Open one of the lead's agents as its own session.
    pub(super) fn open_mission_v2_agent(&mut self, session: String, cx: &mut Context<Self>) {
        let Some(view) = self.mission_v2.as_mut() else {
            return;
        };
        view.seen.insert(session.clone(), Utc::now().timestamp_millis());
        let lead = view.chat_id.clone();
        let title = view.name_of(&session);
        // Agents on the lead's machine start in its folder (Factory's New
        // Workstream note); the child chat takes the lead's.
        self.open_droid_child(
            super::droid_children::DroidChild {
                parent_chat_id: lead,
                session_id: session,
                kind: zeron_proto::ChildKind::Agent,
                title: Some(title),
                cwd: None,
            },
            cx,
        );
    }

    /// The chat's device when it is not this one.
    pub(super) fn mission_v2_target(&self, chat_id: &str, cx: &App) -> Option<String> {
        let state = self.state.read(cx);
        let chat = state.chats.iter().find(|c| c.id == chat_id)?;
        (state.local_device_id.as_deref() != Some(chat.device_id.as_str())).then(|| chat.device_id.clone())
    }

    /// Start watching the lead chat's team (no-op when it is the one watched).
    fn ensure_mission_v2(&mut self, chat_id: &str, cx: &mut Context<Self>) {
        if self.mission_v2.as_ref().is_some_and(|view| view.chat_id == chat_id) {
            return;
        }
        self.mission_v2 = None;
        let state = self.state.clone();
        let chat = chat_id.to_owned();
        let watch = cx.spawn(async move |this, cx| {
            const RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(2);
            loop {
                let Some(engine) = state.read_with(cx, |state, _| state.engine().cloned()) else {
                    return;
                };
                let params = serde_json::json!({ "chatId": chat });
                if let Ok(mut rx) = engine
                    .client()
                    .subscribe_checked(methods::WATCH_MISSION, params)
                    .await
                {
                    while let Some(value) = rx.recv().await {
                        let Ok(snapshot) = serde_json::from_value::<Option<MissionSnapshot>>(value) else {
                            continue;
                        };
                        let alive = this
                            .update(cx, |shell, cx| shell.set_mission_v2_snapshot(&chat, snapshot, cx))
                            .unwrap_or(false);
                        if !alive {
                            return;
                        }
                    }
                }
                let alive = this
                    .update(cx, |shell, _| shell.mission_v2.as_ref().is_some_and(|v| v.chat_id == chat))
                    .unwrap_or(false);
                if !alive {
                    return;
                }
                cx.background_executor().timer(RETRY_DELAY).await;
            }
        });
        let chat = chat_id.to_owned();
        let refresh = cx.spawn(async move |this, cx| {
            loop {
                let alive = this
                    .update(cx, |shell, cx| {
                        let watched = shell.mission_v2.as_ref().is_some_and(|v| v.chat_id == chat);
                        if watched {
                            shell.read_mission_v2_listing(cx);
                        }
                        watched
                    })
                    .unwrap_or(false);
                if !alive {
                    return;
                }
                cx.background_executor().timer(LISTING_REFRESH).await;
            }
        });
        let models = self.load_mission_v2_models(chat_id, cx);
        self.mission_v2 = Some(MissionV2View {
            chat_id: chat_id.to_owned(),
            snapshot: None,
            listing: None,
            reading: false,
            models: Vec::new(),
            settings: None,
            prs_tab: false,
            prs: Default::default(),
            renamed: Default::default(),
            seen: Default::default(),
            _watch: watch,
            _refresh: refresh,
            _models: models,
            _listing: None,
        });
    }

    /// A new mission state for `chat_id`; false once that chat is no longer
    /// watched. An agent the files don't list yet sends for a read of them.
    fn set_mission_v2_snapshot(
        &mut self,
        chat_id: &str,
        snapshot: Option<MissionSnapshot>,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(view) = self.mission_v2.as_mut().filter(|v| v.chat_id == chat_id) else {
            return false;
        };
        let unknown = snapshot.as_ref().is_some_and(|snapshot| {
            snapshot
                .worker_activity
                .keys()
                .chain(snapshot.agent_attention.keys())
                .any(|session| {
                    !view
                        .listing
                        .as_ref()
                        .is_some_and(|l| l.agents.iter().any(|a| &a.session_id == session))
                })
        });
        view.snapshot = snapshot;
        if unknown {
            self.read_mission_v2_listing(cx);
        }
        cx.notify();
        true
    }

    /// Read the team from Droid's files (one read at a time).
    fn read_mission_v2_listing(&mut self, cx: &mut Context<Self>) {
        let Some(view) = self.mission_v2.as_ref() else {
            return;
        };
        if view.reading {
            return;
        }
        let chat_id = view.chat_id.clone();
        let (engine, lead) = {
            let state = self.state.read(cx);
            let Some(chat) = state.chats.iter().find(|c| c.id == chat_id) else {
                return;
            };
            (
                state.engine().cloned(),
                chat.harness_session_id.clone().filter(|s| !s.is_empty()),
            )
        };
        let (Some(engine), Some(lead)) = (engine, lead) else {
            return;
        };
        let mut params = serde_json::json!({});
        if let Some(target) = self.mission_v2_target(&chat_id, cx) {
            params["targetDeviceId"] = serde_json::Value::String(target);
        }
        let task = cx.spawn(async move |this, cx| {
            let listing = engine
                .client()
                .call(methods::LIST_MISSIONS_V2, params)
                .await
                .ok()
                .and_then(|v| serde_json::from_value::<Vec<MissionV2Listing>>(v).ok())
                .and_then(|all| all.into_iter().find(|m| m.session_id == lead));
            this.update(cx, |shell, cx| {
                if let Some(view) = shell.mission_v2.as_mut().filter(|v| v.chat_id == chat_id) {
                    view.reading = false;
                    if listing.is_some() {
                        view.listing = listing;
                    }
                    let listed = view.listing.as_ref();
                    view.renamed.retain(|session, (title, at)| {
                        let landed = listed.is_some_and(|l| {
                            l.agents
                                .iter()
                                .any(|a| &a.session_id == session && a.title.as_ref() == Some(title))
                        });
                        !landed && at.elapsed() < RENAME_HOLD
                    });
                    cx.notify();
                }
            })
            .ok();
        });
        if let Some(view) = self.mission_v2.as_mut() {
            view.reading = true;
            view._listing = Some(task);
        }
    }

    /// Droid's models on the chat's device, for the agents' model choice.
    fn load_mission_v2_models(&self, chat_id: &str, cx: &mut Context<Self>) -> Task<()> {
        let engine = self.state.read(cx).engine().cloned();
        let target = self.mission_v2_target(chat_id, cx);
        let chat = chat_id.to_owned();
        cx.spawn(async move |this, cx| {
            let Some(engine) = engine else {
                return;
            };
            let mut params =
                serde_json::json!({ "harness": zeron_proto::HarnessId::Droid, "force": false });
            if let Some(target) = target {
                params["targetDeviceId"] = serde_json::Value::String(target);
            }
            let models: Vec<zeron_proto::Model> = engine
                .client()
                .call(methods::LIST_MODELS, params)
                .await
                .ok()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            this.update(cx, |shell, cx| {
                if let Some(view) = shell.mission_v2.as_mut().filter(|v| v.chat_id == chat) {
                    view.models = models;
                    cx.notify();
                }
            })
            .ok();
        })
    }

    /// Show `agent` in the conversation column (`None`: the lead's chat).
    /// The tab's name in the right pane: Mission Control for a mission, the
    /// roster for a workstream.
    pub(super) fn mission_tab_label(&self, cx: &App) -> &'static str {
        if self.mission_v2_chat(cx).is_some() {
            "Workstream"
        } else if self.droid_subagents_tab(cx) {
            crate::harness::subagents::TITLE
        } else {
            "Mission"
        }
    }

    /// Each render of the main column: keep the lead's team watched, and put
    /// the Workstream tab on show the first time the lead or one of its
    /// agents opens in this run (as a mission's first open shows Mission
    /// Control).
    pub(super) fn prepare_mission_v2(&mut self, cx: &mut Context<Self>) {
        if let Some(chat_id) = self.mission_v2_chat(cx) {
            self.ensure_mission_v2(&chat_id, cx);
            if !self.active_chat.is_empty() && self.missions_opened.insert(self.active_chat.clone()) {
                self.open_workstream_roster(cx);
            }
        }
        self.prepare_harness_prompt(cx);
        self.offer_droid_subagents(cx);
    }

    /// Show the lead chat's Workstream tab in the right pane (Ctrl+T).
    pub(super) fn open_workstream_roster(&mut self, cx: &mut Context<Self>) {
        if let Some(chat_id) = self.mission_v2_chat(cx) {
            self.ensure_mission_v2(&chat_id, cx);
        }
        self.set_surfaces_open(true, cx);
        let key = self.panel_key(cx);
        push_unique_right_surface(self.right_tabs.entry(key).or_default(), RightSurface::Mission);
        self.set_right_active(RightSurface::Mission, cx);
        cx.notify();
    }

    /// Ask the lead's live run to act on one of its agents.
    fn command_mission_v2_agent(&self, command: zeron_proto::mission::MissionCommand, cx: &mut Context<Self>) {
        let Some(view) = self.mission_v2.as_ref() else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let params = serde_json::json!({ "chatId": view.chat_id, "command": command });
        cx.spawn(async move |_, cx| {
            let sent = engine
                .client()
                .call(methods::MISSION_COMMAND, params)
                .await
                .ok()
                .and_then(|value| value["sent"].as_bool())
                .unwrap_or(false);
            if !sent {
                cx.update(|cx| {
                    crate::toast::error(cx, "The lead isn't running here: send it a message first.")
                });
            }
        })
        .detach();
    }

    /// Edit `session`'s title in place on its roster row, showing the tab.
    fn open_rename_agent(&mut self, session: String, cx: &mut Context<Self>) {
        let Some(view) = self.mission_v2.as_ref() else {
            return;
        };
        let current = view.name_of(&session);
        self.open_workstream_roster(cx);
        self.start_inline_rename(session, ChatRenameSurface::WorkstreamAgent, current, None, cx);
    }

    /// Save an agent's new title (the inline editor's commit): an empty or
    /// unchanged one is dropped, as Factory's roster drops it.
    pub(super) fn rename_mission_v2_agent(&mut self, session: String, title: String, cx: &mut Context<Self>) {
        let Some(view) = self.mission_v2.as_mut() else {
            return;
        };
        let current = view.team().into_iter().find(|m| m.session == session).map(|m| m.name);
        if title.is_empty() || current.as_deref() == Some(title.as_str()) {
            return;
        }
        view.renamed
            .insert(session.clone(), (title.clone(), std::time::Instant::now()));
        let chat = view.chat_id.clone();
        self.command_mission_v2_agent(
            zeron_proto::mission::MissionCommand::RenameAgent {
                agent_session_id: session,
                title,
            },
            cx,
        );
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(RENAME_REREAD).await;
            this.update(cx, |shell, cx| {
                if shell.mission_v2.as_ref().is_some_and(|v| v.chat_id == chat) {
                    shell.read_mission_v2_listing(cx);
                }
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    /// The Workstream tab: the lead, then its agents grouped as Factory's
    /// roster groups them. Picking one shows it in the conversation column.
    pub(super) fn render_workstream_roster(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let chat_id = self.mission_v2_chat(cx)?;
        let view = self.mission_v2.as_ref().filter(|v| v.chat_id == chat_id)?;
        let theme = Theme::of(cx).clone();
        let selected = self.mission_v2_agent_on_show(cx);
        let lead_updated = view.listing.as_ref().and_then(|l| l.updated_at.clone());
        let team = {
            let state = self.state.read(cx);
            let lead_working = state
                .session_for(&chat_id)
                .is_some_and(|s| s.status == zeron_proto::SessionStatus::Working);
            let lead: &[zeron_doc::SessionMessageEntry] =
                if state.selected_chat.as_deref() == Some(chat_id.as_str()) { &state.transcript } else { &[] };
            view.roster(lead, lead_working)
        };
        let age = |at: Option<&str>| {
            at.and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
                .map(|at| {
                    mission_view::compact_age(&crate::pull_requests::relative_time(
                        at.to_utc(),
                        Utc::now(),
                    ))
                })
                .unwrap_or_default()
        };
        let row = |id: SharedString, active: bool| {
            div()
                .id(id)
                .flex()
                .flex_col()
                .gap(px(2.0))
                .px(px(10.0))
                .py(px(8.0))
                .rounded(px(8.0))
                .cursor_pointer()
                .when(active, |el| el.bg(theme.glass_hover()))
                .hover(|style| style.bg(theme.glass_hover()))
        };
        let heading = |text: String| {
            div()
                .mt(px(12.0))
                .px(px(10.0))
                .h(px(22.0))
                .flex()
                .items_center()
                .text_size(crate::typography::ui_rems(12.0))
                .text_color(theme.text_muted)
                .child(text)
        };
        if view.prs_tab {
            let tabs = self.render_workstream_tabs(&theme, cx);
            return Some(
                div()
                    .size_full()
                    .flex()
                    .flex_col()
                    .child(tabs)
                    .child(self.render_workstream_prs(&theme, cx))
                    .into_any_element(),
            );
        }
        let summary = match team.len() {
            0 => "No agents yet: the lead spawns them as it goes.".to_string(),
            1 => "1 agent".to_string(),
            n => format!("{n} agents"),
        };
        let mut list = div()
            .id("workstream-roster")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .px(px(8.0))
            .pb(px(12.0))
            .child(
                div()
                    .px(px(10.0))
                    .pt(px(8.0))
                    .pb(px(4.0))
                    .text_size(crate::typography::ui_rems(12.0))
                    .text_color(theme.text_faint)
                    .child(SharedString::from(summary)),
            )
            .child(
                row("workstream-roster-lead".into(), selected.is_none())
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(crate::typography::ui_rems(13.0))
                                    .font_weight(gpui::FontWeight::MEDIUM)
                                    .text_color(theme.text)
                                    .child("Lead"),
                            )
                            .child(
                                div()
                                    .flex_none()
                                    .text_size(crate::typography::ui_rems(11.5))
                                    .text_color(theme.text_faint)
                                    .child(age(lead_updated.as_deref())),
                            ),
                    )
                    .on_click(cx.listener({
                        let lead = chat_id.clone();
                        move |this, _, _, cx| this.open_chat(lead.clone(), cx)
                    })),
            );
        for (status, group) in roster::groups(team) {
            let dot = match status {
                Status::WaitingOnYou => theme.warning,
                Status::Working => theme.accent,
                Status::Idle | Status::Archived => theme.text_faint,
            };
            list = list.child(heading(format!("{} · {}", status.label(), group.len())));
            for member in group {
                let active = selected.as_deref() == Some(member.session.as_str());
                let session = member.session.clone();
                let pending = member.pending_spawn.is_some();
                let editor = (!pending)
                    .then(|| self.rename_input_for(&member.session, ChatRenameSurface::WorkstreamAgent))
                    .flatten();
                let waiting = member.attention.is_some();
                let detail = member.attention.clone().or_else(|| pending.then(|| "Starting".to_owned()));
                list = list.child(
                    row(format!("workstream-roster-{}", member.session).into(), active)
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.0))
                                .child(div().flex_none().size(px(6.0)).rounded_full().bg(dot))
                                .child(match editor {
                                    Some(input) => div()
                                        .flex_1()
                                        .min_w_0()
                                        .child(chat_title_editor(
                                            format!("workstream-agent-title-editor-{}", member.session).into(),
                                            input,
                                            &theme,
                                        ))
                                        .into_any_element(),
                                    None => div()
                                        .flex_1()
                                        .min_w_0()
                                        .truncate()
                                        .text_size(crate::typography::ui_rems(13.0))
                                        .text_color(if pending { theme.text_muted } else { theme.text })
                                        .when(member.unread && !active, |el| el.font_weight(gpui::FontWeight::SEMIBOLD))
                                        .child(SharedString::from(member.name.clone()))
                                        .into_any_element(),
                                })
                                .when(member.unread && !active, |el| {
                                    el.child(div().flex_none().size(px(6.0)).rounded_full().bg(theme.accent))
                                })
                                .child(
                                    div()
                                        .flex_none()
                                        .text_size(crate::typography::ui_rems(11.5))
                                        .text_color(theme.text_faint)
                                        .child(age(member.updated_at.as_deref())),
                                ),
                        )
                        .when_some(detail, |el, text| {
                            el.child(
                                div()
                                    .pl(px(14.0))
                                    .truncate()
                                    .text_size(crate::typography::ui_rems(12.0))
                                    .text_color(if waiting { theme.warning } else { theme.text_muted })
                                    .child(SharedString::from(text)),
                            )
                        })
                        .when(!pending, |el| {
                            el.on_click(cx.listener(move |this, event: &gpui::ClickEvent, _, cx| {
                                this.open_mission_v2_agent(session.clone(), cx);
                                // A double-click edits the title in place, as on a chat's row.
                                if event.click_count() >= 2 {
                                    this.open_rename_agent(session.clone(), cx);
                                }
                            }))
                        }),
                );
            }
        }
        list = list.child(
            row("workstream-settings-open".into(), false)
                .mt(px(12.0))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .child(icon(icons::SETTINGS_MINIMALISTIC).size(px(14.0)).text_color(theme.text_muted))
                        .child(
                            div()
                                .text_size(crate::typography::ui_rems(13.0))
                                .text_color(theme.text)
                                .child(crate::harness::workstream_settings::TITLE),
                        ),
                )
                .on_click(cx.listener(|this, _, _, cx| this.open_workstream_settings(cx))),
        );
        let tabs = self.render_workstream_tabs(&theme, cx);
        Some(div().size_full().flex().flex_col().child(tabs).child(list).into_any_element())
    }
}
