//! Harness mode's workstream (Missions 2.0) workspace: the lead is an
//! ordinary chat in the sessions list, and its team lives in the right
//! pane's Workstream tab (Factory's roster: the lead, then its agents
//! grouped needs attention / working / ready). Picking an agent shows its
//! transcript in the conversation column. Agents are sessions of their own
//! that only the lead talks to, so a transcript is read from Droid's files,
//! read-only (`MissionV2Transcript`); opening one as a chat would load a
//! second copy of a live session.
use super::*;
use zeron_proto::mission::{
    MissionV2AgentStatus, MissionV2Listing, MissionV2TranscriptEntry,
};

/// How often an open mission's roster and agent transcript are read again.
const POLL: std::time::Duration = std::time::Duration::from_secs(3);

pub(super) struct MissionV2View {
    chat_id: String,
    listing: Option<MissionV2Listing>,
    /// The agent the conversation column shows instead of the lead.
    agent: Option<String>,
    transcript: Vec<MissionV2TranscriptEntry>,
    /// Droid's models, for the agents' model choice.
    models: Vec<zeron_proto::Model>,
    /// The agents' model list is open.
    picking_model: bool,
    _poll: Task<()>,
    _models: Task<()>,
}

impl Shell {
    /// The selected chat when it is a Missions 2.0 lead in harness mode.
    pub(super) fn mission_v2_chat(&self, cx: &App) -> Option<String> {
        let state = self.state.read(cx);
        if !state.mode.is_harness() || !matches!(self.route, Route::Chat) {
            return None;
        }
        let chat = state.selected_chat_row()?;
        crate::harness_mode::is_mission_v2(chat).then(|| chat.id.clone())
    }

    /// Read the lead's mission (and the picked agent's transcript) now and
    /// every [`POLL`] while its chat is open.
    fn ensure_mission_v2(&mut self, chat_id: &str, cx: &mut Context<Self>) {
        if self.mission_v2.as_ref().is_some_and(|view| view.chat_id == chat_id) {
            return;
        }
        let chat = chat_id.to_owned();
        let poll = cx.spawn(async move |this, cx| {
            loop {
                let request = this
                    .update(cx, |shell, cx| shell.mission_v2_request(&chat, cx))
                    .ok()
                    .flatten();
                let Some((engine, target, lead, agent)) = request else {
                    break;
                };
                let mut params = serde_json::json!({});
                if let Some(target) = &target {
                    params["targetDeviceId"] = serde_json::Value::String(target.clone());
                }
                let listing: Option<MissionV2Listing> = engine
                    .client()
                    .call(methods::LIST_MISSIONS_V2, params.clone())
                    .await
                    .ok()
                    .and_then(|v| serde_json::from_value::<Vec<MissionV2Listing>>(v).ok())
                    .and_then(|all| all.into_iter().find(|m| Some(&m.session_id) == lead.as_ref()));
                let transcript = match &agent {
                    Some(agent) => {
                        params["sessionId"] = serde_json::Value::String(agent.clone());
                        engine
                            .client()
                            .call(methods::MISSION_V2_TRANSCRIPT, params)
                            .await
                            .ok()
                            .and_then(|v| serde_json::from_value(v).ok())
                            .unwrap_or_default()
                    }
                    None => Vec::new(),
                };
                let alive = this
                    .update(cx, |shell, cx| {
                        let Some(view) = shell.mission_v2.as_mut().filter(|v| v.chat_id == chat)
                        else {
                            return false;
                        };
                        view.listing = listing;
                        if view.agent == agent {
                            view.transcript = transcript;
                        }
                        cx.notify();
                        true
                    })
                    .unwrap_or(false);
                if !alive {
                    break;
                }
                cx.background_executor().timer(POLL).await;
            }
        });
        let chat = chat_id.to_owned();
        let models = cx.spawn(async move |this, cx| {
            let Some((engine, target, _, _)) = this
                .update(cx, |shell, cx| shell.mission_v2_request(&chat, cx))
                .ok()
                .flatten()
            else {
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
        });
        self.mission_v2 = Some(MissionV2View {
            chat_id: chat_id.to_owned(),
            listing: None,
            agent: None,
            transcript: Vec::new(),
            models: Vec::new(),
            picking_model: false,
            _poll: poll,
            _models: models,
        });
    }

    /// What one poll reads: the engine, the chat's device when it is not
    /// this one, its lead session and the picked agent. None once the chat
    /// is no longer the open mission.
    #[allow(clippy::type_complexity)]
    fn mission_v2_request(
        &self,
        chat_id: &str,
        cx: &App,
    ) -> Option<(
        crate::state::EngineHandle,
        Option<String>,
        Option<String>,
        Option<String>,
    )> {
        let view = self.mission_v2.as_ref().filter(|v| v.chat_id == chat_id)?;
        let state = self.state.read(cx);
        let chat = state.chats.iter().find(|c| c.id == chat_id)?;
        let target = (state.local_device_id.as_deref() != Some(chat.device_id.as_str()))
            .then(|| chat.device_id.clone());
        Some((
            state.engine().cloned()?,
            target,
            chat.harness_session_id.clone().filter(|s| !s.is_empty()),
            view.agent.clone(),
        ))
    }

    /// Show `agent` (None: the lead). The poll restarts so its transcript
    /// comes at once; the roster already read stays.
    fn show_mission_v2_agent(&mut self, agent: Option<String>, cx: &mut Context<Self>) {
        let Some(view) = self.mission_v2.take() else {
            return;
        };
        self.ensure_mission_v2(&view.chat_id, cx);
        if let Some(fresh) = self.mission_v2.as_mut() {
            fresh.agent = agent;
            fresh.listing = view.listing;
            fresh.models = view.models;
        }
        cx.notify();
    }

    /// The tab's name in the right pane: Mission Control for a mission, the
    /// roster for a workstream.
    pub(super) fn mission_tab_label(&self, cx: &App) -> &'static str {
        if self.mission_v2_chat(cx).is_some() {
            "Workstream"
        } else {
            "Mission"
        }
    }

    /// Each render while a lead chat is open: keep its team read, and on its
    /// first open in this run put the Workstream tab on show (as a mission's
    /// first open shows Mission Control).
    pub(super) fn prepare_mission_v2(&mut self, cx: &mut Context<Self>) {
        let Some(chat_id) = self.mission_v2_chat(cx) else {
            return;
        };
        self.ensure_mission_v2(&chat_id, cx);
        if self.active_chat == chat_id && self.missions_opened.insert(chat_id) {
            self.open_workstream_roster(cx);
        }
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

    /// The Workstream tab: the lead, then its agents grouped as Factory's
    /// roster groups them (needs attention, working, ready). Picking one
    /// shows it in the conversation column.
    pub(super) fn render_workstream_roster(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let chat_id = self.mission_v2_chat(cx)?;
        let view = self.mission_v2.as_ref().filter(|v| v.chat_id == chat_id)?;
        let theme = Theme::of(cx).clone();
        let selected = view.agent.clone();
        let listing = view.listing.clone();
        let agents = listing.as_ref().map(|l| l.agents.clone()).unwrap_or_default();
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
        let summary = match agents.len() {
            0 => "No agents yet: the lead spawns them as it goes.".to_string(),
            1 => "1 agent · only the lead talks to it".to_string(),
            n => format!("{n} agents · only the lead talks to them"),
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
                                    .child(age(listing.as_ref().and_then(|l| l.updated_at.as_deref()))),
                            ),
                    )
                    .on_click(cx.listener(|this, _, _, cx| this.show_mission_v2_agent(None, cx))),
            );
        let groups = [
            ("Needs attention", MissionV2AgentStatus::Failed, theme.warning),
            ("Working", MissionV2AgentStatus::Working, theme.accent),
            ("Ready", MissionV2AgentStatus::Idle, theme.text_faint),
        ];
        for (label, status, dot) in groups {
            let members: Vec<_> = agents.iter().filter(|a| a.status == status).cloned().collect();
            if members.is_empty() {
                continue;
            }
            list = list.child(heading(format!("{label} · {}", members.len())));
            for agent in members {
                let active = selected.as_deref() == Some(agent.session_id.as_str());
                let session = agent.session_id.clone();
                let preview = agent
                    .last_text
                    .as_deref()
                    .and_then(|text| text.lines().next())
                    .map(str::to_owned);
                list = list.child(
                    row(format!("workstream-roster-{}", agent.session_id).into(), active)
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.0))
                                .child(div().flex_none().size(px(6.0)).rounded_full().bg(dot))
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .truncate()
                                        .text_size(crate::typography::ui_rems(13.0))
                                        .text_color(theme.text)
                                        .child(SharedString::from(
                                            agent.title.clone().unwrap_or_else(|| "Agent".into()),
                                        )),
                                )
                                .child(
                                    div()
                                        .flex_none()
                                        .text_size(crate::typography::ui_rems(11.5))
                                        .text_color(theme.text_faint)
                                        .child(age(agent.updated_at.as_deref())),
                                ),
                        )
                        .when_some(preview, |el, text| {
                            el.child(
                                div()
                                    .pl(px(14.0))
                                    .truncate()
                                    .text_size(crate::typography::ui_rems(12.0))
                                    .text_color(theme.text_muted)
                                    .child(SharedString::from(text)),
                            )
                        })
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.show_mission_v2_agent(Some(session.clone()), cx)
                        })),
                );
            }
        }
        list = list.child(heading("Settings".into())).children(self.render_agent_model(&theme, cx));
        Some(div().size_full().flex().flex_col().child(list).into_any_element())
    }

    /// Factory's roster Settings: the model the lead's agents spawn on. It
    /// reaches the agents spawned after the pick.
    fn render_agent_model(&self, theme: &Theme, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let Some(view) = self.mission_v2.as_ref() else {
            return Vec::new();
        };
        let (chosen, own) = {
            let state = self.state.read(cx);
            let config = state
                .chats
                .iter()
                .find(|c| c.id == view.chat_id)
                .and_then(|c| c.config.as_ref());
            (
                config.and_then(|c| {
                    zeron_proto::mission::workstream_agent_model(&c.model_options).map(str::to_owned)
                }),
                config.and_then(|c| c.model.clone()),
            )
        };
        let label_of = |id: &str| {
            view.models
                .iter()
                .find(|m| m.id == id)
                .map_or_else(|| id.to_owned(), |m| m.label.clone())
        };
        let current = match (&chosen, &own) {
            (Some(id), _) => label_of(id),
            (None, Some(id)) => format!("{} (the lead's)", label_of(id)),
            (None, None) => "The lead's model".to_owned(),
        };
        let mut rows = vec![div()
            .id("workstream-agent-model")
            .flex()
            .items_center()
            .gap(px(8.0))
            .px(px(10.0))
            .py(px(8.0))
            .rounded(px(8.0))
            .cursor_pointer()
            .hover(|style| style.bg(theme.glass_hover()))
            .child(
                div()
                    .flex_none()
                    .text_size(crate::typography::ui_rems(13.0))
                    .text_color(theme.text)
                    .child("Agents' model"),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_right()
                    .text_size(crate::typography::ui_rems(12.5))
                    .text_color(theme.text_muted)
                    .child(SharedString::from(current)),
            )
            .on_click(cx.listener(|this, _, _, cx| {
                if let Some(view) = this.mission_v2.as_mut() {
                    view.picking_model = !view.picking_model;
                }
                cx.notify();
            }))
            .into_any_element()];
        if view.picking_model {
            rows.push(
                div()
                    .px(px(10.0))
                    .pb(px(4.0))
                    .text_size(crate::typography::ui_rems(11.5))
                    .text_color(theme.text_faint)
                    .child("For agents the lead spawns from now on.")
                    .into_any_element(),
            );
            let choices = std::iter::once((None, "The lead's model".to_owned())).chain(
                view.models.iter().map(|m| (Some(m.id.clone()), m.label.clone())),
            );
            for (ix, (id, label)) in choices.enumerate() {
                let selected = id == chosen;
                rows.push(
                    div()
                        .id(("workstream-agent-model-choice", ix))
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .pl(px(20.0))
                        .pr(px(10.0))
                        .py(px(6.0))
                        .rounded(px(8.0))
                        .cursor_pointer()
                        .hover(|style| style.bg(theme.glass_hover()))
                        .text_size(crate::typography::ui_rems(12.5))
                        .text_color(if selected { theme.text } else { theme.text_muted })
                        .child(div().flex_1().min_w_0().truncate().child(SharedString::from(label)))
                        .when(selected, |el| {
                            el.child(
                                icon(icons::CHECK).size(px(14.0)).text_color(theme.text_muted),
                            )
                        })
                        .on_click(cx.listener(move |this, _, _, cx| {
                            let model = id.clone();
                            this.composer.update(cx, |composer, cx| {
                                composer.pickers().update(cx, |pickers, cx| {
                                    pickers.set_workstream_agent_model(model, cx)
                                })
                            });
                            if let Some(view) = this.mission_v2.as_mut() {
                                view.picking_model = false;
                            }
                            cx.notify();
                        }))
                        .into_any_element(),
                );
            }
        }
        rows
    }

    /// The conversation column while an agent is picked: its transcript,
    /// read-only, and where it stands.
    pub(super) fn render_mission_v2_agent(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let chat_id = self.mission_v2_chat(cx)?;
        let view = self.mission_v2.as_ref().filter(|v| v.chat_id == chat_id)?;
        let agent_id = view.agent.clone()?;
        let theme = Theme::of(cx).clone();
        let agent = view
            .listing
            .as_ref()
            .and_then(|l| l.agents.iter().find(|a| a.session_id == agent_id))
            .cloned();
        let title = agent
            .as_ref()
            .and_then(|a| a.title.clone())
            .unwrap_or_else(|| "Agent".into());
        let status = match agent.as_ref().map(|a| a.status) {
            Some(MissionV2AgentStatus::Working) => "Working",
            Some(MissionV2AgentStatus::Failed) => "Its last turn failed",
            Some(MissionV2AgentStatus::Idle) => "Waiting for the lead",
            None => "",
        };
        let entries = view.transcript.iter().enumerate().map(|(ix, entry)| {
            let (label, color) = match entry.role.as_str() {
                "user" => (
                    entry.sender.clone().unwrap_or_else(|| "Lead".into()),
                    theme.text_muted,
                ),
                "assistant" => (title.clone(), theme.accent),
                _ => (String::new(), theme.text_faint),
            };
            if entry.role == "tool" {
                return div()
                    .id(("mission-v2-entry", ix))
                    .pl(px(12.0))
                    .text_size(crate::typography::ui_rems(12.0))
                    .text_color(theme.text_faint)
                    .child(SharedString::from(format!("· {}", entry.text)))
                    .into_any_element();
            }
            div()
                .id(("mission-v2-entry", ix))
                .flex()
                .flex_col()
                .gap(px(4.0))
                .p(px(12.0))
                .rounded(px(10.0))
                .bg(crate::theme::ink(if entry.role == "user" { 0.04 } else { 0.0 }))
                .child(
                    div()
                        .text_size(crate::typography::ui_rems(11.5))
                        .font_weight(gpui::FontWeight::MEDIUM)
                        .text_color(color)
                        .child(SharedString::from(label)),
                )
                .child(
                    div()
                        .text_size(crate::typography::ui_rems(13.5))
                        .text_color(theme.text)
                        .whitespace_normal()
                        .child(SharedString::from(entry.text.clone())),
                )
                .into_any_element()
        });
        Some(
            div()
                .flex_1()
                .min_w_0()
                .h_full()
                .flex()
                .flex_col()
                .child(
                    div()
                        .flex_none()
                        .px(px(24.0))
                        .pt(px(56.0))
                        .pb(px(12.0))
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .child(
                            div()
                                .text_size(crate::typography::ui_rems(16.0))
                                .font_weight(gpui::FontWeight::SEMIBOLD)
                                .text_color(theme.text)
                                .child(SharedString::from(title.clone())),
                        )
                        .child(
                            div()
                                .text_size(crate::typography::ui_rems(12.0))
                                .text_color(theme.text_muted)
                                .child(SharedString::from(format!(
                                    "{status} · read-only: only the lead talks to its agents"
                                ))),
                        ),
                )
                .child(
                    div()
                        .id("mission-v2-transcript")
                        .flex_1()
                        .min_h_0()
                        .overflow_y_scroll()
                        .px(px(24.0))
                        .pb(px(24.0))
                        .flex()
                        .flex_col()
                        .gap(px(8.0))
                        .children(entries)
                        .when(view.transcript.is_empty(), |el| {
                            el.child(
                                div()
                                    .text_size(crate::typography::ui_rems(13.0))
                                    .text_color(theme.text_muted)
                                    .child("Reading the agent's transcript…"),
                            )
                        }),
                )
                .into_any_element(),
        )
    }
}
