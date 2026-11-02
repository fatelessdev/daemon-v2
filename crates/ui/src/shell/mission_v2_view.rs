//! Harness mode's workstream (Missions 2.0) workspace. The lead is an
//! ordinary chat in the sessions list; its team lives in the right pane's
//! Workstream tab, Factory's roster: the lead, then its agents grouped as
//! needing you, working or ready, with the agents' model under Settings.
//!
//! - Live state: our Droid relays each agent's session notifications through
//!   its lead (`relayWorkstreamAgentPrompts`), and the driver folds them into
//!   the lead chat's mission state like a mission worker's: activity per
//!   agent, plus what an agent needs from you (`agent_attention`). The roster
//!   watches that state (`WatchMission`).
//! - The team as Droid's files list it (titles, last words) is read when the
//!   chat opens, when an agent the files don't list yet shows up live, and
//!   every half minute (`ListMissionsV2`).
//! - Picking an agent shows its transcript in the conversation column with
//!   Zeron's own transcript view over its worker doc, which the relay streams
//!   into live; what it said before the chat watched it is written there first
//!   (`LoadWorkerHistory`). While it is on show, the composer talks to it.
//! - Stop and rename an agent as Factory's roster does: Stop (with its
//!   confirmation) on the agent on show, rename by double-clicking its row or
//!   Rename on the agent on show. Both go through the lead's live run.
use super::*;
use crate::composer::AgentTarget;
use zeron_proto::mission::{
    AgentAttention, MissionSnapshot, MissionV2Agent, MissionV2AgentStatus, MissionV2Listing,
};

/// How often the team is read from Droid's files besides the live triggers.
const LISTING_REFRESH: std::time::Duration = std::time::Duration::from_secs(30);
/// After a rename, when the files are read again for the new title.
const RENAME_REREAD: std::time::Duration = std::time::Duration::from_secs(2);
/// How long a rename's title stands in for the files' before they have it.
const RENAME_HOLD: std::time::Duration = std::time::Duration::from_secs(10);

pub(super) struct MissionV2View {
    chat_id: String,
    /// The lead chat's mission state, live.
    snapshot: Option<MissionSnapshot>,
    /// The team as Droid's files list it.
    listing: Option<MissionV2Listing>,
    /// A read of the files in flight.
    reading: bool,
    /// The agent the conversation column shows instead of the lead.
    agent: Option<AgentView>,
    /// Droid's models, for the agents' model choice.
    models: Vec<zeron_proto::Model>,
    /// The agents' model list is open.
    picking_model: bool,
    /// Titles the person just gave agents, shown until the files have them
    /// (or [`RENAME_HOLD`] passes, so a rename Droid refused falls back).
    renamed: std::collections::HashMap<String, (String, std::time::Instant)>,
    _watch: Task<()>,
    _refresh: Task<()>,
    _models: Task<()>,
    _listing: Option<Task<()>>,
}

/// An agent on show: its worker doc and the transcript drawn over it.
struct AgentView {
    session: String,
    doc_id: String,
    transcript: Entity<Transcript>,
    /// Factory's Stop confirmation is up.
    confirm_stop: bool,
}

impl MissionV2View {
    /// The roster's members, with titles the person just gave them.
    fn team(&self) -> Vec<Member> {
        let mut team = members(self.snapshot.as_ref(), self.listing.as_ref());
        for member in &mut team {
            if let Some((title, _)) = self.renamed.get(&member.session) {
                member.title = title.clone();
            }
        }
        team
    }
}

/// Where an agent stands, from the live state when there is any, else from
/// its files (an agent of a lead that no longer runs here).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Standing {
    NeedsYou(AgentAttention),
    Working,
    Ready,
}

impl Standing {
    fn label(self) -> &'static str {
        match self {
            Standing::NeedsYou(AgentAttention::Question) => "Asked you a question",
            Standing::NeedsYou(AgentAttention::Permission) => "Waits for your approval",
            Standing::NeedsYou(AgentAttention::Failed) => "Its last turn failed",
            Standing::Working => "Working",
            Standing::Ready => "Ready",
        }
    }
}

/// One roster row.
#[derive(Debug, Clone)]
struct Member {
    session: String,
    title: String,
    preview: Option<String>,
    updated_at: Option<String>,
    standing: Standing,
}

/// The team: every agent the files list or the live state names.
fn members(snapshot: Option<&MissionSnapshot>, listing: Option<&MissionV2Listing>) -> Vec<Member> {
    let listed: Vec<MissionV2Agent> = listing.map(|l| l.agents.clone()).unwrap_or_default();
    let mut members: Vec<Member> = listed
        .iter()
        .map(|agent| Member {
            session: agent.session_id.clone(),
            title: agent.title.clone().unwrap_or_else(|| short_title(&agent.session_id)),
            preview: agent.last_text.clone(),
            updated_at: agent.updated_at.clone(),
            standing: standing(snapshot, &agent.session_id, Some(agent.status)),
        })
        .collect();
    if let Some(snapshot) = snapshot {
        let live = snapshot
            .worker_activity
            .keys()
            .chain(snapshot.agent_attention.keys());
        for session in live {
            if members.iter().any(|m| &m.session == session) {
                continue;
            }
            members.push(Member {
                session: session.clone(),
                title: short_title(session),
                preview: None,
                updated_at: None,
                standing: standing(Some(snapshot), session, None),
            });
        }
    }
    members
}

fn short_title(session: &str) -> String {
    format!("Agent {}", session.chars().take(8).collect::<String>())
}

fn standing(
    snapshot: Option<&MissionSnapshot>,
    session: &str,
    files: Option<MissionV2AgentStatus>,
) -> Standing {
    if let Some(snapshot) = snapshot {
        if let Some(attention) = snapshot.agent_attention.get(session) {
            return Standing::NeedsYou(*attention);
        }
        if let Some(activity) = snapshot.worker_activity.get(session) {
            return if activity.state == "idle" {
                Standing::Ready
            } else {
                Standing::Working
            };
        }
    }
    // No live word: the agent does not run here now. Its files can still
    // tell a failed last turn.
    match files {
        Some(MissionV2AgentStatus::Failed) => Standing::NeedsYou(AgentAttention::Failed),
        _ => Standing::Ready,
    }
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

    /// The chat's device when it is not this one.
    fn mission_v2_target(&self, chat_id: &str, cx: &App) -> Option<String> {
        let state = self.state.read(cx);
        let chat = state.chats.iter().find(|c| c.id == chat_id)?;
        (state.local_device_id.as_deref() != Some(chat.device_id.as_str())).then(|| chat.device_id.clone())
    }

    /// Start watching the lead chat's team (no-op when it is the one watched).
    fn ensure_mission_v2(&mut self, chat_id: &str, cx: &mut Context<Self>) {
        if self.mission_v2.as_ref().is_some_and(|view| view.chat_id == chat_id) {
            return;
        }
        if let Some(old) = self.mission_v2.take()
            && let Some(agent) = old.agent
        {
            self.state
                .update(cx, |state, _| state.unwatch_subagent_doc(&agent.doc_id));
        }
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
            agent: None,
            models: Vec::new(),
            picking_model: false,
            renamed: Default::default(),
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
    fn show_mission_v2_agent(&mut self, agent: Option<String>, cx: &mut Context<Self>) {
        let Some(view) = self.mission_v2.as_mut() else {
            return;
        };
        if view.agent.as_ref().map(|a| &a.session) == agent.as_ref() {
            return;
        }
        let chat_id = view.chat_id.clone();
        if let Some(old) = view.agent.take() {
            self.state
                .update(cx, |state, _| state.unwatch_subagent_doc(&old.doc_id));
        }
        if let Some(session) = agent {
            let doc_id = zeron_proto::mission::worker_doc_id(&chat_id, &session);
            let transcript =
                cx.new(|cx| Transcript::for_doc(self.state.clone(), doc_id.clone(), true, cx));
            self.state
                .update(cx, |state, cx| state.watch_subagent_doc(doc_id.clone(), cx));
            // What it said before this chat watched it, written once.
            if let Some(engine) = self.state.read(cx).engine().cloned() {
                let mut params = serde_json::json!({ "chatId": chat_id, "workerSessionId": session });
                if let Some(target) = self.mission_v2_target(&chat_id, cx) {
                    params["targetDeviceId"] = serde_json::Value::String(target);
                }
                cx.background_executor()
                    .spawn(async move {
                        if let Err(err) = engine.client().call(methods::LOAD_WORKER_HISTORY, params).await {
                            tracing::warn!(error = %err, "agent history load failed");
                        }
                    })
                    .detach();
            }
            if let Some(view) = self.mission_v2.as_mut() {
                view.agent = Some(AgentView {
                    session,
                    doc_id,
                    transcript,
                    confirm_stop: false,
                });
            }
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

    /// Each render of the main column: keep the lead chat's team watched, put
    /// the Workstream tab on show on its first open in this run (as a
    /// mission's first open shows Mission Control), and point the composer at
    /// the agent on show, or back at the chat.
    pub(super) fn prepare_mission_v2(&mut self, cx: &mut Context<Self>) {
        let chat_id = self.mission_v2_chat(cx);
        if let Some(chat_id) = &chat_id {
            self.ensure_mission_v2(chat_id, cx);
            if self.active_chat == *chat_id && self.missions_opened.insert(chat_id.clone()) {
                self.open_workstream_roster(cx);
            }
        }
        let target = chat_id.and_then(|chat_id| {
            let view = self.mission_v2.as_ref().filter(|v| v.chat_id == chat_id)?;
            let agent = view.agent.as_ref()?;
            let title = view.team()
                .into_iter()
                .find(|m| m.session == agent.session)
                .map(|m| m.title)
                .unwrap_or_else(|| short_title(&agent.session));
            Some(AgentTarget {
                chat_id,
                session_id: agent.session.clone(),
                title,
            })
        });
        self.composer
            .update(cx, |composer, cx| composer.set_agent_target(target, cx));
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
        let current = view
            .team()
            .into_iter()
            .find(|m| m.session == session)
            .map_or_else(|| short_title(&session), |m| m.title);
        self.open_workstream_roster(cx);
        self.start_inline_rename(session, ChatRenameSurface::WorkstreamAgent, current, None, cx);
    }

    /// Save an agent's new title (the inline editor's commit): an empty or
    /// unchanged one is dropped, as Factory's roster drops it.
    pub(super) fn rename_mission_v2_agent(&mut self, session: String, title: String, cx: &mut Context<Self>) {
        let Some(view) = self.mission_v2.as_mut() else {
            return;
        };
        let current = view.team().into_iter().find(|m| m.session == session).map(|m| m.title);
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

    /// Show or put away the Stop confirmation for the agent on show.
    fn confirm_stop_mission_v2_agent(&mut self, open: bool, cx: &mut Context<Self>) {
        if let Some(agent) = self.mission_v2.as_mut().and_then(|v| v.agent.as_mut()) {
            agent.confirm_stop = open;
        }
        cx.notify();
    }

    /// The confirmed Stop: the agent's turn and its subagents end.
    fn stop_mission_v2_agent(&mut self, session: String, cx: &mut Context<Self>) {
        self.confirm_stop_mission_v2_agent(false, cx);
        self.command_mission_v2_agent(
            zeron_proto::mission::MissionCommand::StopAgent {
                agent_session_id: session,
            },
            cx,
        );
    }

    /// The Workstream tab: the lead, then its agents grouped as Factory's
    /// roster groups them. Picking one shows it in the conversation column.
    pub(super) fn render_workstream_roster(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let chat_id = self.mission_v2_chat(cx)?;
        let view = self.mission_v2.as_ref().filter(|v| v.chat_id == chat_id)?;
        let theme = Theme::of(cx).clone();
        let selected = view.agent.as_ref().map(|a| a.session.clone());
        let lead_updated = view.listing.as_ref().and_then(|l| l.updated_at.clone());
        let team = view.team();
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
                    .on_click(cx.listener(|this, _, _, cx| this.show_mission_v2_agent(None, cx))),
            );
        let groups: [(&str, fn(Standing) -> bool, gpui::Hsla); 3] = [
            ("Needs you", |s| matches!(s, Standing::NeedsYou(_)), theme.warning),
            ("Working", |s| s == Standing::Working, theme.accent),
            ("Ready", |s| s == Standing::Ready, theme.text_faint),
        ];
        for (label, admits, dot) in groups {
            let group: Vec<&Member> = team.iter().filter(|m| admits(m.standing)).collect();
            if group.is_empty() {
                continue;
            }
            list = list.child(heading(format!("{label} · {}", group.len())));
            for member in group {
                let active = selected.as_deref() == Some(member.session.as_str());
                let session = member.session.clone();
                let editor = self.rename_input_for(&member.session, ChatRenameSurface::WorkstreamAgent);
                let needs_you = matches!(member.standing, Standing::NeedsYou(_));
                let detail = if needs_you {
                    Some(member.standing.label().to_owned())
                } else {
                    member
                        .preview
                        .as_deref()
                        .and_then(|text| text.lines().find(|l| !l.trim().is_empty()))
                        .map(str::to_owned)
                };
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
                                        .text_color(theme.text)
                                        .child(SharedString::from(member.title.clone()))
                                        .into_any_element(),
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
                                    .text_color(if needs_you { theme.warning } else { theme.text_muted })
                                    .child(SharedString::from(text)),
                            )
                        })
                        .on_click(cx.listener(move |this, event: &gpui::ClickEvent, _, cx| {
                            this.show_mission_v2_agent(Some(session.clone()), cx);
                            // A double-click edits the title in place, as on a chat's row.
                            if event.click_count() >= 2 {
                                this.open_rename_agent(session.clone(), cx);
                            }
                        })),
                );
            }
        }
        list = list
            .child(heading("Settings".into()))
            .children(self.render_agent_model(&theme, cx));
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
                            el.child(icon(icons::CHECK).size(px(14.0)).text_color(theme.text_muted))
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
    /// live, and where it stands; the composer below talks to it.
    pub(super) fn render_mission_v2_agent(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let chat_id = self.mission_v2_chat(cx)?;
        let view = self.mission_v2.as_ref().filter(|v| v.chat_id == chat_id)?;
        let agent = view.agent.as_ref()?;
        let theme = Theme::of(cx).clone();
        let member = view.team()
            .into_iter()
            .find(|m| m.session == agent.session);
        let standing = member.as_ref().map_or(Standing::Ready, |m| m.standing);
        let title = member
            .as_ref()
            .map_or_else(|| short_title(&agent.session), |m| m.title.clone());
        let transcript = agent.transcript.clone();
        let session = agent.session.clone();
        let confirm_stop = agent.confirm_stop;
        let note = match standing {
            _ if confirm_stop => format!(
                "Stop \u{2018}{title}\u{2019}? This cancels its current run and queued messages. Its conversation and file changes stay."
            ),
            Standing::NeedsYou(AgentAttention::Question) => {
                format!("{title} asked you a question: answer it in the card in the lead's chat.")
            }
            Standing::NeedsYou(AgentAttention::Permission) => {
                format!("{title} waits for your approval in the lead's chat.")
            }
            Standing::NeedsYou(AgentAttention::Failed) => {
                format!("{title}'s last turn failed. Message it below to try again.")
            }
            Standing::Working => format!("{title} is working. Its progress streams here."),
            Standing::Ready => format!("{title} is ready. Message it below, or go back to the lead."),
        };
        let footer = div()
            .rounded(px(10.0))
            .border_1()
            .border_color(theme.border)
            .bg(theme.surface_raised)
            .px(px(14.0))
            .py(px(10.0))
            .text_size(crate::typography::ui_rems(13.0))
            .flex()
            .items_center()
            .gap(px(12.0))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .text_color(theme.text_muted)
                    .child(SharedString::from(note)),
            )
            .when(confirm_stop, |el| {
                let session = session.clone();
                el.child(
                    popover::btn_ghost(&theme, "Cancel", "workstream-agent-stop-cancel")
                        .id("workstream-agent-stop-cancel")
                        .on_click(cx.listener(|this, _, _, cx| this.confirm_stop_mission_v2_agent(false, cx))),
                )
                .child(
                    popover::btn_danger(&theme, "Stop")
                        .id("workstream-agent-stop-confirm")
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.stop_mission_v2_agent(session.clone(), cx)
                        })),
                )
            })
            .when(!confirm_stop, |el| {
                let rename = session.clone();
                el.when(standing != Standing::Ready, |el| {
                    el.child(
                        popover::btn_ghost(&theme, "Stop", "workstream-agent-stop")
                            .id("workstream-agent-stop")
                            .on_click(cx.listener(|this, _, _, cx| this.confirm_stop_mission_v2_agent(true, cx))),
                    )
                })
                .child(
                    popover::btn_ghost(&theme, "Rename", "workstream-agent-rename")
                        .id("workstream-agent-rename")
                        .on_click(cx.listener(move |this, _, _, cx| this.open_rename_agent(rename.clone(), cx))),
                )
                .child(
                    popover::btn_primary(&theme, "Back to the lead")
                        .id("workstream-agent-back")
                        .on_click(cx.listener(|this, _, _, cx| this.show_mission_v2_agent(None, cx))),
                )
            });
        Some(
            div()
                .flex_1()
                .min_w_0()
                .h_full()
                .flex()
                .flex_col()
                .pt(px(Theme::TITLEBAR_HEIGHT))
                .child(div().flex_1().min_h_0().child(transcript))
                .child(div().px(px(24.0)).pb(px(16.0)).pt(px(8.0)).child(footer))
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeron_proto::mission::WorkerActivity;

    fn listed(session: &str, status: MissionV2AgentStatus) -> MissionV2Agent {
        MissionV2Agent {
            session_id: session.into(),
            title: Some(session.to_uppercase()),
            status,
            updated_at: None,
            last_text: None,
        }
    }

    #[test]
    fn the_roster_reads_live_state_first_and_files_after() {
        let listing = MissionV2Listing {
            session_id: "lead".into(),
            title: None,
            cwd: None,
            updated_at: None,
            agents: vec![
                listed("asker", MissionV2AgentStatus::Working),
                listed("keeper", MissionV2AgentStatus::Failed),
                listed("idle", MissionV2AgentStatus::Working),
            ],
        };
        let mut snapshot = MissionSnapshot::default();
        snapshot
            .agent_attention
            .insert("asker".into(), AgentAttention::Question);
        snapshot.worker_activity.insert(
            "fresh".into(),
            WorkerActivity {
                state: "executing_tool".into(),
                changed_at_ms: 1,
            },
        );
        let team = members(Some(&snapshot), Some(&listing));
        let of = |session: &str| team.iter().find(|m| m.session == session).unwrap().standing;
        assert_eq!(of("asker"), Standing::NeedsYou(AgentAttention::Question));
        // No live word: the files' failure stands, "working" in a file does not.
        assert_eq!(of("keeper"), Standing::NeedsYou(AgentAttention::Failed));
        assert_eq!(of("idle"), Standing::Ready);
        // Live before the files list it.
        assert_eq!(of("fresh"), Standing::Working);
        assert_eq!(team.iter().find(|m| m.session == "fresh").unwrap().title, "Agent fresh");
    }
}
