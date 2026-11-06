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
//! - Droid's daemon also broadcasts every session's working state to every
//!   connection; the roster takes its listed agents' from there too, as the
//!   desktop app's roster does (`_cu` subscribes `subscribeToBroadcastWorkingStates`
//!   for `pYd(listedAgents)`), so an agent the lead doesn't relay still shows
//!   live (`WatchDroidWorkingStates`).
//! - The team as Droid's files list it (titles, last words) is read when the
//!   chat opens, when an agent the files don't list yet shows up live, when
//!   the window comes back to the front, and every 15 seconds
//!   (`ListMissionsV2`).
//! - Picking an agent opens its own session as a child chat of the lead
//!   (docs/adr/0004): its transcript, composer and questions are its own,
//!   and the roster stays on show beside it. Rename an agent by
//!   double-clicking its row; stop or archive it as any chat.
use super::*;
use crate::harness::roster::{self, Status};
use zeron_proto::mission::{MissionSnapshot, MissionV2Listing};

/// Factory's roster words (`missionV2AgentsPanel`, I:3211-3219).
const SEARCH_AGENTS: &str = "Search agents…";
const NO_MATCHING_AGENTS: &str = "No agents match your search";
const NO_AGENTS_YET: &str = "No agents yet";
const LOADING_AGENTS: &str = "Loading agents…";
/// `missionV2AgentsPanel.couldNotLoadAgents`: the team's read failed (R:896978).
const COULD_NOT_LOAD_AGENTS: &str = "Could not load agents";
const AGENTS_SHOW_UP: &str = "Agents show up here as the orchestrator delegates work.";

/// How often the team is read from Droid's files besides the live triggers:
/// the roster's agents query refetches every 15 seconds (`C1.agents`,
/// `refetchInterval: M4e`, `M4e = 15e3`, R:855594).
const LISTING_REFRESH: std::time::Duration = std::time::Duration::from_secs(15);
/// After a rename, when the files are read again for the new title.
const RENAME_REREAD: std::time::Duration = std::time::Duration::from_secs(2);
/// How long a rename's title stands in for the files' before they have it.
const RENAME_HOLD: std::time::Duration = std::time::Duration::from_secs(10);

pub(super) struct MissionV2View {
    pub(super) chat_id: String,
    /// The lead chat's mission state, live.
    snapshot: Option<MissionSnapshot>,
    /// The listed agents' working states as Droid's daemon last broadcast
    /// them, while the stream of them lasts (the desktop app's
    /// `lastBroadcast` while `isCurrent`).
    broadcast: std::collections::HashMap<String, zeron_proto::mission::WorkerActivity>,
    /// The team as Droid's files list it.
    pub(super) listing: Option<MissionV2Listing>,
    /// A read of the files in flight.
    reading: bool,
    /// The last read of the team failed (Factory's query `isError`).
    read_failed: bool,
    /// Droid's models, for the workstream settings' model choices.
    pub(super) models: Vec<zeron_proto::Model>,
    /// The workstream settings dialog, while open.
    pub(super) settings: Option<super::workstream_settings::SettingsDialog>,
    /// Groups the person folded or opened, over [`roster::folded_by_default`].
    folded: std::collections::HashMap<Status, bool>,
    /// The Idle group's "Last activity" window, and whether its choices show.
    idle_window: roster::LastActivity,
    idle_window_open: bool,
    /// The rows on show in key order, and the roster's focus.
    order: Vec<String>,
    list_focus: gpui::FocusHandle,
    /// When the working lines' shimmer started.
    shimmer_epoch: std::time::Instant,
    /// The Agents tab's search ("Search agents…").
    search: Entity<ComposerInput>,
    _search_edits: gpui::Subscription,
    /// The PRs tab's provider reads and folds ([`super::workstream_prs`]).
    pub(super) prs: super::workstream_prs::PrsView,
    /// The Files tab: the workstream's shared folder.
    pub(super) files: Entity<crate::harness::shared_files_view::SharedFilesView>,
    /// The Migration tab: the Ledger's report, read from that folder.
    pub(super) progress: Entity<crate::harness::progress_view::ProgressView>,
    /// New listener configs rename the listeners' badges.
    _files_events: gpui::Subscription,
    /// The roster's automation filter: one listener's agents (`filter.listenerId`).
    pub(super) listener_filter: Option<String>,
    /// Titles the person just gave agents, shown until the files have them
    /// (or [`RENAME_HOLD`] passes, so a rename Droid refused falls back).
    renamed: std::collections::HashMap<String, (String, std::time::Instant)>,
    /// When the person last opened each agent (the unread dot).
    seen: std::collections::HashMap<String, i64>,
    /// When the lead's spawns were first seen returned ([`roster::stamp_returned`]).
    returned: std::cell::RefCell<std::collections::HashMap<String, i64>>,
    _watch: Task<()>,
    _broadcast: Task<()>,
    _refresh: Task<()>,
    _models: Task<()>,
    _listing: Option<Task<()>>,
}

impl MissionV2View {
    /// The roster's agents (`lead` adds its pending spawns), with titles the
    /// person just gave them.
    pub(super) fn roster(&self, lead: &[zeron_doc::SessionMessageEntry], lead_working: bool) -> Vec<roster::Agent> {
        let now_ms = Utc::now().timestamp_millis();
        let mut returned = self.returned.borrow_mut();
        roster::stamp_returned(lead, lead_working, &mut returned, now_ms);
        let mut team = roster::agents(&roster::Inputs {
            listing: self.listing.as_ref(),
            snapshot: self.snapshot.as_ref(),
            broadcast: &self.broadcast,
            lead,
            lead_working,
            seen: &self.seen,
            returned: &returned,
            now_ms,
        });
        drop(returned);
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

    /// The sessions of the workstream's agents (the lead's is its chat's).
    pub(super) fn agent_sessions(&self) -> Vec<String> {
        self.team().into_iter().map(|a| a.session).collect()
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
    pub(super) fn ensure_mission_v2(&mut self, chat_id: &str, cx: &mut Context<Self>) {
        if self.mission_v2.as_ref().is_some_and(|view| view.chat_id == chat_id) {
            return;
        }
        self.mission_v2 = None;
        let state = self.state.clone();
        let state_for_files = self.state.clone();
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
        let broadcast = self.watch_mission_v2_broadcasts(chat_id, cx);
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
        let search = cx.new(|cx| ComposerInput::with_context(SEARCH_AGENTS, "PaletteSearch", cx));
        let files = cx.new(|cx| crate::harness::shared_files_view::SharedFilesView::new(state_for_files, cx));
        let progress = self.new_workstream_progress(files.clone(), cx);
        let search_edits = cx.subscribe(&search, |_, _, event, cx| {
            if matches!(event, ComposerInputEvent::Edited) {
                cx.notify();
            }
        });
        let files_events = cx.subscribe(&files, |_, _, _: &crate::harness::shared_files_view::ListenerConfigsChanged, cx| {
            cx.notify();
        });
        // The marks name a listener by the automation aimed at it, whichever
        // tab is on show.
        let automations = crate::automations::store::AutomationsStore::global(&self.state, cx);
        automations.update(cx, |store, cx| store.refresh(cx));
        self.mission_v2 = Some(MissionV2View {
            chat_id: chat_id.to_owned(),
            snapshot: None,
            broadcast: Default::default(),
            listing: None,
            reading: false,
            read_failed: false,
            models: Vec::new(),
            settings: None,
            search,
            _search_edits: search_edits,
            folded: Default::default(),
            idle_window: Default::default(),
            idle_window_open: false,
            shimmer_epoch: std::time::Instant::now(),
            order: Vec::new(),
            list_focus: cx.focus_handle(),
            prs: Default::default(),
            files,
            progress,
            _files_events: files_events,
            listener_filter: None,
            renamed: Default::default(),
            seen: Default::default(),
            returned: Default::default(),
            _watch: watch,
            _broadcast: broadcast,
            _refresh: refresh,
            _models: models,
            _listing: None,
        });
    }

    /// Follow the working states the lead's device's Droid daemon
    /// broadcasts (`WatchDroidWorkingStates`), keeping the listed agents'
    /// (`bindBroadcasts`). When the stream ends the connection to the daemon
    /// dropped, and what it said is no longer current
    /// (`markBroadcastWorkingStatesStale`); the stream opens again.
    fn watch_mission_v2_broadcasts(&self, chat_id: &str, cx: &mut Context<Self>) -> Task<()> {
        let state = self.state.clone();
        let chat = chat_id.to_owned();
        cx.spawn(async move |this, cx| {
            const RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(2);
            loop {
                let Some(engine) = state.read_with(cx, |state, _| state.engine().cloned()) else {
                    return;
                };
                let Ok(target) = this.update(cx, |shell, cx| shell.mission_v2_target(&chat, cx)) else {
                    return;
                };
                let mut params = serde_json::json!({});
                if let Some(target) = target {
                    params["targetDeviceId"] = serde_json::Value::String(target);
                }
                if let Ok(mut rx) = engine
                    .client()
                    .subscribe_checked(methods::WATCH_DROID_WORKING_STATES, params)
                    .await
                {
                    while let Some(value) = rx.recv().await {
                        let Ok(change) = serde_json::from_value::<zeron_proto::mission::WorkingStateBroadcast>(value)
                        else {
                            continue;
                        };
                        let alive = this
                            .update(cx, |shell, cx| {
                                let Some(view) = shell.mission_v2.as_mut().filter(|v| v.chat_id == chat) else {
                                    return false;
                                };
                                let listed = view
                                    .listing
                                    .as_ref()
                                    .is_some_and(|l| l.agents.iter().any(|a| a.session_id == change.session_id));
                                if listed {
                                    view.broadcast.insert(change.session_id, change.activity);
                                    cx.notify();
                                }
                                true
                            })
                            .unwrap_or(false);
                        if !alive {
                            return;
                        }
                    }
                }
                let alive = this
                    .update(cx, |shell, cx| {
                        let Some(view) = shell.mission_v2.as_mut().filter(|v| v.chat_id == chat) else {
                            return false;
                        };
                        if !view.broadcast.is_empty() {
                            view.broadcast.clear();
                            cx.notify();
                        }
                        true
                    })
                    .unwrap_or(false);
                if !alive {
                    return;
                }
                cx.background_executor().timer(RETRY_DELAY).await;
            }
        })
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
    pub(super) fn read_mission_v2_listing(&mut self, cx: &mut Context<Self>) {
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
            let read = engine
                .client()
                .call(methods::LIST_MISSIONS_V2, params)
                .await
                .ok()
                .and_then(|v| serde_json::from_value::<Vec<MissionV2Listing>>(v).ok());
            let read_failed = read.is_none();
            let listing = read.and_then(|all| all.into_iter().find(|m| m.session_id == lead));
            this.update(cx, |shell, cx| {
                let target = shell.mission_v2_target(&chat_id, cx);
                let mut ledger_turned_on = false;
                if let Some(view) = shell.mission_v2.as_mut().filter(|v| v.chat_id == chat_id) {
                    view.reading = false;
                    view.read_failed = read_failed;
                    if listing.is_some() {
                        // `ledgerTurnedOn`: seen off, now on (R:903089).
                        ledger_turned_on = view.listing.as_ref().is_some_and(|l| !l.ledger)
                            && listing.as_ref().is_some_and(|l| l.ledger);
                        view.listing = listing;
                    }
                    // The Files tab reads the folder the lead recorded (`U7r`).
                    let space = view.listing.as_ref().and_then(|l| l.space_id.clone());
                    let files = view.files.clone();
                    files.update(cx, |files, cx| files.set_space(space, target, cx));
                    let listed = view.listing.as_ref();
                    // An agent no longer listed is no longer subscribed.
                    view.broadcast
                        .retain(|session, _| listed.is_some_and(|l| l.agents.iter().any(|a| &a.session_id == session)));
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
                // The Migration tab opens as the Ledger turns on (`Ixt`, R:907467).
                if ledger_turned_on {
                    shell.show_workstream_tab(crate::harness::tabs::HarnessTab::Progress, cx);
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

    /// Each render of the main column: keep the lead's team watched, and put
    /// the Workstream tab on show the first time the lead or one of its
    /// agents opens in this run (as a mission's first open shows Mission
    /// Control).
    pub(super) fn prepare_mission_v2(&mut self, cx: &mut Context<Self>) {
        let chat_id = self.mission_v2_chat(cx);
        if let Some(chat_id) = &chat_id {
            self.ensure_mission_v2(chat_id, cx);
            if !self.active_chat.is_empty() && self.missions_opened.insert(self.active_chat.clone()) {
                self.open_workstream_roster(cx);
            }
        }
        self.publish_workstream_peers(chat_id.as_deref(), cx);
        self.prepare_harness_prompt(cx);
        self.offer_droid_subagents(cx);
        self.sync_spec_review(cx);
        // `abandon`: a download lasts while its tab shows.
        if self.resolved_right_active(cx) != RightSurface::Harness(crate::harness::tabs::HarnessTab::Files)
            && let Some(files) = self.mission_v2.as_ref().map(|view| view.files.clone())
        {
            files.update(cx, |files, cx| files.abandon_download(cx));
        }
    }

    /// The names the transcript's agent rows give the workstream's agents
    /// (`missionPeerNames`, R:875031): the roster's titles, and the lead's.
    fn publish_workstream_peers(&mut self, chat_id: Option<&str>, cx: &mut Context<Self>) {
        use crate::harness::agent_group::Peers;
        let peers = chat_id
            .and_then(|chat_id| {
                let view = self.mission_v2.as_ref().filter(|v| v.chat_id == chat_id)?;
                let state = self.state.read(cx);
                let lead = state.chats.iter().find(|c| c.id == chat_id)?;
                let session = lead.harness_session_id.clone().filter(|s| !s.is_empty())?;
                Some(Peers::new(
                    view.team().into_iter().map(|agent| (agent.session, agent.name)),
                    Some((session, lead.title.clone().filter(|t| !t.trim().is_empty()))),
                ))
            })
            .unwrap_or_default();
        if cx.try_global::<Peers>() != Some(&peers) {
            cx.set_global(peers);
        }
    }

    /// Show the workstream's Agents tab in the right pane (Ctrl+T), with its
    /// PRs tab beside it, in Factory's launcher order.
    pub(super) fn open_workstream_roster(&mut self, cx: &mut Context<Self>) {
        use crate::harness::tabs::HarnessTab;
        if let Some(chat_id) = self.mission_v2_chat(cx) {
            self.ensure_mission_v2(&chat_id, cx);
        }
        self.set_surfaces_open(true, cx);
        let key = self.panel_key(cx);
        let tabs = self.right_tabs.entry(key).or_default();
        for tab in HarnessTab::WORKSTREAM {
            push_unique_right_surface(tabs, RightSurface::Harness(tab));
        }
        self.set_right_active(RightSurface::Harness(HarnessTab::Agents), cx);
        cx.notify();
    }

    /// After an agent opens from the roster, the roster keeps the keys, as
    /// Factory's row keeps focus; typing moves to the composer
    /// ([`Self::roster_key`]).
    fn keep_roster_focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(focus) = self.mission_v2.as_ref().map(|v| v.list_focus.clone()) else {
            return;
        };
        self.composer.update(cx, |composer, _| composer.focus_pending = false);
        window.focus(&focus, cx);
    }

    /// A key on the roster (`zru`'s `onKeyDown`): arrows, Home and End open
    /// the next agent; a letter goes to the chat's composer.
    fn roster_key(&mut self, event: &gpui::KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let keystroke = &event.keystroke;
        let modifiers = keystroke.modifiers;
        if modifiers.alt || modifiers.control || modifiers.platform {
            return;
        }
        let key = keystroke.key.as_str();
        let typed = keystroke.key_char.clone().filter(|c| c.chars().count() == 1 && c != " ");
        if let Some(typed) = typed.filter(|_| !matches!(key, "up" | "down" | "home" | "end")) {
            // Factory's `onTypeToChat`: the letter starts a message.
            let input = self.composer.read(cx).input.clone();
            input.update(cx, |input, cx| {
                let text = format!("{}{typed}", input.text());
                input.set_text(text, cx);
            });
            window.focus(&input.focus_handle(cx), cx);
            cx.stop_propagation();
            return;
        }
        let Some(view) = self.mission_v2.as_ref() else {
            return;
        };
        let current = self.mission_v2_agent_on_show(cx);
        let Some(next) = roster::step_selection(&view.order, current.as_deref(), key) else {
            return;
        };
        cx.stop_propagation();
        window.prevent_default();
        if current.as_deref() != Some(next.as_str()) {
            self.open_mission_v2_agent(next, cx);
        }
        self.keep_roster_focus(window, cx);
    }

    /// The workstream's PRs tab.
    /// The Files tab: the workstream's shared folder.
    pub(super) fn render_workstream_files(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let chat_id = self.mission_v2_chat(cx)?;
        let view = self.mission_v2.as_ref().filter(|v| v.chat_id == chat_id)?;
        Some(view.files.clone().into_any_element())
    }

    pub(super) fn render_workstream_prs_tab(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let chat_id = self.mission_v2_chat(cx)?;
        self.mission_v2.as_ref().filter(|v| v.chat_id == chat_id)?;
        let theme = Theme::of(cx).clone();
        Some(self.render_workstream_prs(&theme, cx))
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
        let listeners = self.workstream_listeners(cx);
        let view = self.mission_v2.as_ref().filter(|v| v.chat_id == chat_id)?;
        let theme = Theme::of(cx).clone();
        let selected = self.mission_v2_agent_on_show(cx);
        let team = {
            let state = self.state.read(cx);
            let lead_working = state
                .session_for(&chat_id)
                .is_some_and(|s| s.status == zeron_proto::SessionStatus::Working);
            let lead: &[zeron_doc::SessionMessageEntry] =
                if state.selected_chat.as_deref() == Some(chat_id.as_str()) { &state.transcript } else { &[] };
            view.roster(lead, lead_working)
        };
        // A row's time is since its state last changed (`RYd`), else its
        // last update.
        let age = |changed_ms: i64, at: Option<&str>| {
            let at = (changed_ms > 0)
                .then(|| chrono::DateTime::from_timestamp_millis(changed_ms))
                .flatten()
                .or_else(|| at.and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()).map(|t| t.to_utc()));
            at.map(|at| mission_view::compact_age(&crate::pull_requests::relative_time(at, Utc::now())))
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
        // A group's header: its chevron on the rows' dot edge, its label on
        // their name edge (chevron 10 + gap 4 = dot 6 + gap 8).
        let heading = || {
            div()
                .mt(px(12.0))
                .px(px(10.0))
                .h(px(22.0))
                .flex()
                .items_center()
                .text_size(crate::typography::ui_rems(12.0))
                .text_color(theme.text_muted)
        };
        // Factory's search (`zru`): by name or session id; the Idle group
        // also keeps to its "Last activity" window.
        let query = view.search.read(cx).text().to_owned();
        let empty = team.is_empty();
        let now_ms = Utc::now().timestamp_millis();
        let window = view.idle_window;
        // The automation filter, and the name on its chip (`d1o`: the
        // badge's, else "Untitled automation", R:896819).
        let listener_filter = view.listener_filter.clone();
        let filter_name = listener_filter.as_ref().map(|id| {
            listeners.badges.get(id).map_or_else(|| crate::harness::listeners::UNTITLED.to_owned(), |b| b.name.clone())
        });
        // Each row's mark (`Agn`), from what the listing says of the agent.
        let marks: std::collections::HashMap<String, crate::harness::listeners::Mark> = view
            .listing
            .iter()
            .flat_map(|l| &l.agents)
            .filter_map(|agent| Some((agent.session_id.clone(), listeners.mark_of(agent)?)))
            .collect();
        let team: Vec<roster::Agent> = team
            .into_iter()
            .filter(|agent| roster::matches_listener(agent, listener_filter.as_deref()))
            .filter(|agent| roster::matches_search(agent, &query))
            .filter(|agent| agent.status != Status::Idle || window.admits(agent.changed_at_ms, now_ms))
            .collect();
        let folded = view.folded.clone();
        let shimmer_epoch = view.shimmer_epoch;
        let reduced_motion = self.reduced_motion;
        if !reduced_motion && team.iter().any(|a| roster::activity_line(a).is_some_and(|(_, s)| s)) {
            crate::motion::pulse_lease(cx.entity_id(), cx);
        }
        let window_open = view.idle_window_open;
        let search = view.search.clone();
        let pr_device = self.mission_v2_target(&chat_id, cx);
        // The rows the keys move through: open groups, listed agents.
        let order: Vec<String> = roster::groups(team.clone())
            .into_iter()
            .filter(|(status, _)| !folded.get(status).copied().unwrap_or_else(|| roster::folded_by_default(*status)))
            .flat_map(|(_, group)| group.into_iter().filter(|a| a.pending_spawn.is_none()).map(|a| a.session))
            .collect();
        let list_focus = view.list_focus.clone();
        let mut list = div()
            .id("workstream-roster")
            .track_focus(&list_focus)
            .on_key_down(cx.listener(|this, event: &gpui::KeyDownEvent, window, cx| {
                this.roster_key(event, window, cx)
            }))
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .px(px(8.0))
            .pb(px(12.0));
        if team.is_empty() {
            let loading = view.listing.is_none() && view.reading;
            let (title, detail) = if loading {
                (LOADING_AGENTS, None)
            } else if view.read_failed {
                (COULD_NOT_LOAD_AGENTS, None)
            } else if empty {
                (NO_AGENTS_YET, Some(AGENTS_SHOW_UP))
            } else {
                (NO_MATCHING_AGENTS, None)
            };
            list = list.child(
                div()
                    .pt(px(48.0))
                    .px(px(24.0))
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(4.0))
                    .text_center()
                    .child(
                        div()
                            .text_size(crate::typography::ui_rems(13.0))
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .child(title),
                    )
                    .children(detail.map(|detail| {
                        div()
                            .text_size(crate::typography::ui_rems(12.0))
                            .text_color(theme.text_muted)
                            .child(detail)
                    })),
            );
        }
        for (status, group) in roster::groups(team) {
            let dot = match status {
                Status::WaitingOnYou => theme.warning,
                Status::Working => theme.accent,
                Status::Idle | Status::Archived => theme.text_faint,
            };
            let is_folded = folded.get(&status).copied().unwrap_or_else(|| roster::folded_by_default(status));
            // A group's header folds it (Factory's `Dsn`); Idle's carries
            // the last-activity window.
            list = list.child(
                heading()
                    .id(SharedString::from(format!("workstream-group-{status:?}")))
                    .gap(px(4.0))
                    .cursor_pointer()
                    .rounded(px(6.0))
                    .hover(|el| el.bg(theme.glass_hover()))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(view) = this.mission_v2.as_mut() {
                            view.folded.insert(status, !is_folded);
                        }
                        cx.notify();
                    }))
                    .child(
                        icon(if is_folded { icons::ALT_ARROW_RIGHT } else { icons::ALT_ARROW_DOWN })
                            .size(px(10.0))
                            .text_color(theme.text_faint),
                    )
                    .child(status.label())
                    .child(div().ml(px(2.0)).text_color(theme.text_faint).child(SharedString::from(group.len().to_string())))
                    .when(status == Status::Idle, |el| {
                        el.child(div().flex_1()).child(
                            div()
                                .id("workstream-idle-window")
                                .px(px(6.0))
                                .rounded(px(4.0))
                                .text_size(crate::typography::ui_rems(11.0))
                                .text_color(theme.text_faint)
                                .hover(|el| el.bg(theme.glass_hover()).text_color(theme.text))
                                .on_click(cx.listener(|this, _, _, cx| {
                                    cx.stop_propagation();
                                    if let Some(view) = this.mission_v2.as_mut() {
                                        view.idle_window_open = !view.idle_window_open;
                                    }
                                    cx.notify();
                                }))
                                .child(SharedString::from(format!("Last activity: {}", window.label()))),
                        )
                    }),
            );
            if status == Status::Idle && window_open {
                list = list.child(
                    div()
                        .ml(px(10.0))
                        .flex()
                        .flex_wrap()
                        .gap(px(4.0))
                        .children(roster::LastActivity::ALL.into_iter().map(|option| {
                            div()
                                .id(SharedString::from(format!("workstream-idle-window-{option:?}")))
                                .h(px(22.0))
                                .px(px(8.0))
                                .flex()
                                .items_center()
                                .rounded(px(11.0))
                                .cursor_pointer()
                                .text_size(crate::typography::ui_rems(11.0))
                                .text_color(if option == window { theme.text } else { theme.text_muted })
                                .when(option == window, |el| el.bg(theme.glass_hover()))
                                .hover(|el| el.bg(theme.glass_hover()))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    if let Some(view) = this.mission_v2.as_mut() {
                                        view.idle_window = option;
                                        view.idle_window_open = false;
                                    }
                                    cx.notify();
                                }))
                                .child(option.label())
                        })),
                );
            }
            if is_folded {
                continue;
            }
            for member in group {
                let active = selected.as_deref() == Some(member.session.as_str());
                let session = member.session.clone();
                let pending = member.pending_spawn.is_some();
                let editor = (!pending)
                    .then(|| self.rename_input_for(&member.session, ChatRenameSurface::WorkstreamAgent))
                    .flatten();
                let waiting = member.attention.is_some();
                let detail = roster::activity_line(&member);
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
                                // Which listener it came from (`s1o`).
                                .when_some(marks.get(&member.session).cloned(), |el, mark| {
                                    let actions = self.listener_mark_actions(
                                        &mark,
                                        Some(super::workstream_listeners::FilterTarget::Agents),
                                        cx,
                                    );
                                    el.child(crate::harness::listener_mark::row_mark(
                                        format!("workstream-agent-origin-{}", member.session),
                                        mark,
                                        actions,
                                        &theme,
                                    ))
                                })
                                // Its newest pull request (Factory's row badge),
                                // opening in the pane.
                                .when_some(member.pull_request.clone(), |el, (url, label)| {
                                    let device = pr_device.clone();
                                    el.child(
                                        div()
                                            .id(SharedString::from(format!("workstream-agent-pr-{}", member.session)))
                                            .flex_none()
                                            .h(px(18.0))
                                            .px(px(6.0))
                                            .flex()
                                            .items_center()
                                            .gap(px(4.0))
                                            .rounded(px(4.0))
                                            .bg(theme.glass_hover())
                                            .text_size(crate::typography::ui_rems(11.0))
                                            .text_color(theme.text_muted)
                                            .hover(|el| el.text_color(theme.text))
                                            .child(icon(icons::PULL_REQUEST).size(px(11.0)))
                                            .child(SharedString::from(label))
                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                cx.stop_propagation();
                                                this.open_chat_pull_request(url.clone(), device.clone(), window, cx)
                                            })),
                                    )
                                })
                                .child(
                                    div()
                                        .flex_none()
                                        .text_size(crate::typography::ui_rems(11.5))
                                        .text_color(theme.text_faint)
                                        .child(age(member.changed_at_ms, member.updated_at.as_deref())),
                                ),
                        )
                        .when_some(detail, |el, (text, shimmer)| {
                            // A working line shimmers as Factory's does, in
                            // Zeron's working-tool sweep.
                            let phase = (shimmer && !reduced_motion).then(|| {
                                crate::transcript::tool_title_shimmer_phase(shimmer_epoch, std::time::Instant::now())
                            });
                            el.child(
                                div()
                                    .pl(px(14.0))
                                    .truncate()
                                    .text_size(crate::typography::ui_rems(12.0))
                                    .text_color(if waiting { theme.warning } else { theme.text_muted })
                                    .child(crate::transcript::tool_group_title(SharedString::from(text), phase, &theme)),
                            )
                        })
                        .when(!pending, |el| {
                            el.on_click(cx.listener(move |this, event: &gpui::ClickEvent, window, cx| {
                                this.open_mission_v2_agent(session.clone(), cx);
                                this.keep_roster_focus(window, cx);
                                // A double-click edits the title in place, as on a chat's row.
                                if event.click_count() >= 2 {
                                    this.open_rename_agent(session.clone(), cx);
                                }
                            }))
                        }),
                );
            }
        }
        let field = div()
            .mx(px(16.0))
            .mt(px(10.0))
            .mb(px(2.0))
            .h(px(32.0))
            .px(px(10.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .rounded(px(Theme::CONTROL_RADIUS))
            .border_1()
            .border_color(theme.border)
            .text_size(crate::typography::ui_rems(12.5))
            .child(icon(icons::MAGNIFER).size(px(13.0)).text_color(theme.text_faint))
            .child(div().flex_1().min_w_0().child(search));
        if let Some(view) = self.mission_v2.as_mut() {
            view.order = order;
        }
        // The automation filter's chip (`vju.clear`).
        let chip = filter_name.map(|name| {
            self.listener_filter_chip(super::workstream_listeners::FilterTarget::Agents, name, &theme, cx)
        });
        Some(div().size_full().flex().flex_col().child(field).children(chip).child(list).into_any_element())
    }
}
