//! What Droid's daemon sends the run: responses, notifications, and the
//! requests (permissions, questions) it asks of the person.
use super::*;

impl Runner {
    pub(super) async fn frame(&mut self, frame: Inbound) -> Result<(), HarnessError> {
        // A dialog goes with the session that asked, which isn't always this
        // run's: an orchestrator asks for its workers.
        if let Inbound::Notification { session, notification } = &frame {
            let asker = session.clone().unwrap_or_else(|| self.session.clone());
            self.settle_dialogs(&asker, notification);
        }
        match frame {
            Inbound::Response { id, result } => self.response(&id, result).await,
            Inbound::Request { id, method, params } => self.request(id, &method, &params),
            // A watched Task child's own traffic: into its chip's doc; its
            // turn's end settles the chip.
            Inbound::Notification {
                session: Some(session),
                notification,
            } if self.children.contains_key(&session) => {
                let child = self.children.get_mut(&session).expect("checked");
                let (events, ended) = child.notification(&notification);
                for event in events {
                    self.emit(event).await?;
                }
                if ended {
                    self.children.remove(&session);
                }
                Ok(())
            }
            // An agent's subagent: only its settling matters here.
            Inbound::Notification {
                session: Some(session),
                notification,
            } if self.agent_children.contains_key(&session) => {
                self.note_watched_frame(&session, &notification);
                self.settle_marks(&session, &notification).await;
                Ok(())
            }
            // A watched agent's or worker's own traffic reaches the mission
            // tagged with its session.
            Inbound::Notification {
                session: Some(session),
                notification,
            } if session != self.session && self.watched.contains_key(&session) => {
                self.note_watched_frame(&session, &notification);
                if self.agents.contains(&session) {
                    self.settle_marks(&session, &notification).await;
                    // A Task subagent of the agent: Droid sends its requests
                    // to no one until something loads it, as the desktop app
                    // loads each child it hears of (R:101843). This run
                    // follows it to mark the agent's row; the session store
                    // holds what it asks.
                    if string(&notification, "type") == "child_session_available"
                        && let Some(child) = notification["childSessionId"].as_str().filter(|c| !c.is_empty())
                    {
                        self.follow_agent_child(child, &session)?;
                    }
                }
                let relayed = json!({
                    "type": "mission_worker_notification",
                    "workerSessionId": session,
                    "notification": notification,
                });
                self.notification(&relayed).await
            }
            // Only this session's traffic (streamed tool calls name none).
            Inbound::Notification {
                session: Some(session),
                ..
            } if session != self.session => Ok(()),
            Inbound::Notification { notification, .. } => self.notification(&notification).await,
        }
    }

    pub(super) async fn response(&mut self, id: &str, result: Result<Value, Failure>) -> Result<(), HarnessError> {
        let Some(pending) = self.pending.remove(id) else {
            return Ok(());
        };
        match (pending, result) {
            (Pending::Prompt, Ok(_)) | (Pending::Other(_), Ok(_)) => {}
            (Pending::Prompt, Err(failure)) => {
                let message = format!("Droid could not take the message: {}", failure.message);
                self.deliveries.remove(id);
                if self.active && self.opener.as_deref() == Some(id) {
                    // The turn this prompt would have opened never began.
                    self.error = Some(message);
                    return self.end(DoneStatus::Errored).await;
                }
                self.emit(AgentEvent::Error { message }).await?;
                self.steer_lost().await?;
            }
            (Pending::Context, Ok(stats)) => self.usage(&stats).await?,
            (Pending::Context, Err(_)) => {}
            (Pending::Commands, Ok(listed)) => {
                self.commands = listed;
                self.advertise_commands().await?;
            }
            (Pending::Skills, Ok(listed)) => {
                self.skills = listed;
                self.advertise_commands().await?;
            }
            (Pending::Commands | Pending::Skills, Err(failure)) => {
                tracing::warn!(target: "zeron_harness::droid", code = failure.code, "listing commands: {}", failure.message);
                // The app's own rows stand without Droid's.
                self.advertise_commands().await?;
            }
            (Pending::AppCommand { seq, name, opened }, result) => {
                self.app_command_done(seq, name, opened, result).await?;
            }
            (Pending::Agents(sent), Ok(listing)) => {
                for (agent, title) in super::super::daemon_client::lead_agents(&listing, &self.session) {
                    self.watch(&agent, &title, true)?;
                }
                // A cursor that doesn't move would page forever (R:855503).
                if listing["hasMore"] == true
                    && !listing["nextCursor"].is_null()
                    && sent.as_ref() != Some(&listing["nextCursor"])
                {
                    self.list_agents(Some(listing["nextCursor"].clone()))?;
                }
            }
            (Pending::Child(child), Ok(loaded)) => {
                if let Some(state) = self.children.get_mut(&child) {
                    for event in state.loaded(&loaded) {
                        self.emit(event).await?;
                    }
                }
            }
            (Pending::Child(child), Err(failure)) => {
                tracing::warn!(target: "zeron_harness::droid", %child, code = failure.code, "loading a subagent: {}", failure.message);
            }
            (Pending::Watched { session, agent }, Ok(loaded)) => {
                self.watched_loaded(&session, agent, &loaded).await?;
            }
            (Pending::Watched { session, .. }, Err(failure)) => {
                self.watched_loading.remove(&session);
                tracing::warn!(target: "zeron_harness::droid", %session, code = failure.code, "loading a watched session: {}", failure.message);
            }
            (Pending::AgentChild { child, agent }, Ok(loaded)) => {
                self.agent_child_loaded(&child, &agent, &loaded);
            }
            (Pending::AgentChild { child, .. }, Err(failure)) => {
                self.watched_loading.remove(&child);
                tracing::warn!(target: "zeron_harness::droid", %child, code = failure.code, "loading an agent subagent: {}", failure.message);
            }
            (Pending::Agents(_), Err(failure)) => {
                tracing::warn!(target: "zeron_harness::droid", code = failure.code, "listing the lead's agents: {}", failure.message);
            }
            (Pending::Mission { surface, method }, result) => {
                if let Err(failure) = result {
                    tracing::warn!(target: "zeron_harness::droid", %method, code = failure.code, "{}", failure.message);
                    self.emit(AgentEvent::Error {
                        message: format!("{surface}: {method} failed: {}", failure.message),
                    })
                    .await?;
                }
                self.mission_inflight = false;
                self.next_mission_command()?;
            }
            (Pending::Other(method), Err(failure)) => {
                tracing::warn!(target: "zeron_harness::droid", %method, code = failure.code, "{}", failure.message);
                if method == "update_session_settings" {
                    self.emit(AgentEvent::Error {
                        message: format!("Droid kept its previous settings: {}", failure.message),
                    })
                    .await?;
                }
            }
        }
        Ok(())
    }

    /// Record live notifications that arrive for a watched session or agent
    /// child while its `load_session` is in flight so the delayed load payload
    /// never resurrects settled prompts or overwrites newer live state.
    fn note_watched_frame(&mut self, session: &str, n: &Value) {
        let Some(window) = self.watched_loading.get_mut(session) else {
            return;
        };
        match string(n, "type") {
            "permission_resolved" | "ask_user_resolved" => {
                window
                    .settled
                    .extend(super::super::stale_prompts::resolved_requests(n));
            }
            "droid_working_state_changed" => {
                window.work_moved = true;
            }
            "settings_updated" => {
                window.model_moved = true;
            }
            "session_token_usage_changed" => {
                window.usage_moved = true;
            }
            "session_inactivity" | "session_process_exited" => {
                window.went_inactive = true;
            }
            "agent_turn_completed" => {
                window.turn_ended = true;
                window.work_moved = true;
            }
            _ => {}
        }
    }

    /// Hydrate a watched agent's or worker's `load_session` response:
    /// runtime metadata (`WorkerActivity`, `WorkerModel`, `TokenUsage`),
    /// pending prompts, and active Task subagents for workstream agents.
    async fn watched_loaded(
        &mut self,
        session: &str,
        agent: bool,
        loaded: &Value,
    ) -> Result<(), HarnessError> {
        let window = self.watched_loading.remove(session).unwrap_or_default();
        if !window.went_inactive {
            if agent {
                self.marks.loaded(session);
            } else {
                self.asking.loaded(session);
            }
        }
        for event in Mission::worker_loaded(session, loaded) {
            let skip = match &event {
                AgentEvent::Mission {
                    update: MissionUpdate::WorkerActivity { .. },
                } => window.work_moved,
                AgentEvent::Mission {
                    update: MissionUpdate::WorkerModel { .. },
                } => window.model_moved,
                AgentEvent::Mission {
                    update: MissionUpdate::TokenUsage { .. },
                } => window.usage_moved,
                _ => false,
            };
            if !skip {
                self.emit(event).await?;
            }
        }
        if !window.turn_ended {
            const PENDING: [(&str, &str); 3] = [
                ("pendingPermissions", "daemon.request_permission"),
                ("pendingAskUserRequests", "daemon.ask_user"),
                ("pendingPickOptionsRequests", "daemon.pick_options"),
            ];
            let title = self.watched.get(session).cloned().unwrap_or_default();
            for (key, method) in PENDING {
                for request in loaded[key].as_array().into_iter().flatten() {
                    let Some(request_id) =
                        request["requestId"].as_str().filter(|id| !id.is_empty())
                    else {
                        continue;
                    };
                    let own = request["sessionId"].as_str().is_none_or(|s| s == session);
                    if !own || window.settled.contains(request_id) {
                        continue;
                    }
                    let mut params = request.clone();
                    if params["sessionId"].as_str().is_none_or(str::is_empty) {
                        params["sessionId"] = json!(session);
                    }
                    if agent {
                        if self.marks.contains(request_id) {
                            continue;
                        }
                        params["agentSessionId"] = json!(session);
                        params["agentTitle"] = json!(title);
                        self.restored.insert(request_id.to_owned());
                        self.mark(request_id, method, &params);
                    } else {
                        if self.asking.contains(request_id) {
                            continue;
                        }
                        self.restored.insert(request_id.to_owned());
                        self.request(request_id.to_owned(), method, &params)?;
                    }
                }
            }
        }
        if agent {
            for summary in loaded["subagentInvocations"].as_array().into_iter().flatten() {
                let active = matches!(summary["status"].as_str(), Some("pending" | "running"));
                if active
                    && let Some(child) = summary["childSessionId"]
                        .as_str()
                        .filter(|c| !c.is_empty())
                {
                    self.follow_agent_child(child, session)?;
                }
            }
        }
        Ok(())
    }

    /// Hydrate pending prompts from a workstream agent's Task child
    /// `load_session` response, attributed to the parent `agent` on the roster.
    fn agent_child_loaded(&mut self, child: &str, agent: &str, loaded: &Value) {
        let window = self.watched_loading.remove(child).unwrap_or_default();
        if !window.went_inactive {
            self.marks.loaded(child);
        }
        if window.turn_ended {
            return;
        }
        const PENDING: [(&str, &str); 3] = [
            ("pendingPermissions", "daemon.request_permission"),
            ("pendingAskUserRequests", "daemon.ask_user"),
            ("pendingPickOptionsRequests", "daemon.pick_options"),
        ];
        let title = self.watched.get(agent).cloned().unwrap_or_default();
        for (key, method) in PENDING {
            for request in loaded[key].as_array().into_iter().flatten() {
                let Some(request_id) = request["requestId"].as_str().filter(|id| !id.is_empty())
                else {
                    continue;
                };
                let own = request["sessionId"].as_str().is_none_or(|s| s == child);
                if !own || window.settled.contains(request_id) || self.marks.contains(request_id) {
                    continue;
                }
                let mut params = request.clone();
                if params["sessionId"].as_str().is_none_or(str::is_empty) {
                    params["sessionId"] = json!(child);
                }
                params["agentSessionId"] = json!(agent);
                params["agentTitle"] = json!(title);
                self.restored.insert(request_id.to_owned());
                self.mark(request_id, method, &params);
            }
        }
    }

    /// `session`'s frame settled some of its dialogs: Droid said so (timed
    /// out, answered elsewhere, or the turn ended), or its working state moved
    /// ([`super::super::stale_prompts`]). Their cards close; nothing answers them.
    pub(super) fn settle_dialogs(&mut self, session: &str, n: &Value) {
        for (id, task) in self.asking.settle(session, n) {
            if let Some(window) = self.watched_loading.get_mut(session) {
                window.settled.insert(id);
            }
            task.abort();
        }
    }

    /// Keep a dialog for one of Droid's requests until it's settled.
    pub(super) fn keep_asking(&mut self, id: String, method: &str, params: &Value, task: AbortHandle) {
        // Another session's request (a subagent's, a worker's) goes with that
        // session's state, not this one's.
        let session = params["sessionId"].as_str().unwrap_or(&self.session).to_owned();
        let prompt = Prompt::of(method, params, &session);
        let restored = self.restored.remove(&id);
        self.asking.open(id, session, prompt, params, restored, task);
    }

    pub(super) async fn notification(&mut self, n: &Value) -> Result<(), HarnessError> {
        self.watch_spawned(n)?;
        if let Some(events) = self.mission.notification(&self.session, n) {
            for event in events {
                self.emit(event).await?;
            }
            // The mission took `/create-skill` away or gave it back.
            self.readvertise_commands().await?;
            // Usage also measures the context, below.
            if string(n, "type") != "session_token_usage_changed" {
                return Ok(());
            }
        }
        match string(n, "type") {
            "create_message" => {
                let message = &n["message"];
                match string(message, "role") {
                    "user" => {
                        if let Some(request) = n["requestId"].as_str() {
                            self.confirm_delivery(request).await?;
                        }
                    }
                    "assistant" if self.active => {
                        for event in self.norm.message(message) {
                            if self.shows(&event) {
                                self.emit(event).await?;
                            }
                        }
                    }
                    _ => {}
                }
            }
            kind @ ("assistant_text_delta" | "thinking_text_delta") if self.active => {
                for event in self.norm.delta(n, kind == "thinking_text_delta") {
                    if self.shows(&event) {
                        self.emit(event).await?;
                    }
                }
            }
            "tool_call" => self.norm.tool_streaming(n),
            // Droid took back the reply it was streaming (a retried or
            // fallen-back attempt): it comes off the transcript.
            "assistant_message_retracted" if self.active => {
                if let Some(event) = self.norm.retract(string(n, "messageId")) {
                    self.emit(event).await?;
                }
            }
            "tool_result" if self.active => {
                for event in self.norm.tool_result(n) {
                    self.emit(event).await?;
                }
            }
            "spec_handoff_session_created" => permission::store_spec_handoff(
                &self.session,
                permission::SpecHandoff {
                    new_session_id: string(n, "newSessionId").to_owned(),
                    initial_prompt: string(n, "initialPrompt").to_owned(),
                },
            ),
            "child_session_available" => {
                let (child, tool_use) = (string(n, "childSessionId"), string(n, "toolUseId"));
                self.watch_child(child, tool_use)?;
            }
            "droid_working_state_changed" => {
                if string(n, "newState") == "idle" {
                    self.turn
                        .set_background(n["backgroundWork"].as_u64().unwrap_or(0) as usize);
                } else if !self.active {
                    // A wake: Droid resumed on its own (background work
                    // ended, or a message the run didn't send, such as the
                    // Plan tab's comments). The host hears it as the wake it
                    // is ([`TurnControl::note_wake`]), so a parked run takes
                    // the turn, its questions included (R26 item 7).
                    self.turn.note_wake();
                    self.begin();
                    self.assistant = uuid::Uuid::new_v4().to_string();
                    self.started().await?;
                }
            }
            "background_processes_changed" => self.report_processes(n),
            "agent_turn_completed" if self.active => self.completed(n).await?,
            "error" => {
                let message = string(n, "message").trim().to_owned();
                if self.active {
                    // Shown if it ends the turn; one Droid recovered from is not.
                    self.error = Some(message).filter(|m| !m.is_empty());
                } else if !message.is_empty() {
                    self.emit(AgentEvent::Error { message }).await?;
                }
            }
            "queued_messages_discarded" => {
                if let Some(request) = n["requestId"].as_str() {
                    self.deliveries.remove(request);
                }
                self.steer_lost().await?;
            }
            // The daemon unloaded the session (`session_inactivity`,
            // `session_process_exited`, `session_closed`,
            // `session_unsubscribed`; the desktop app marks it not loaded).
            "session_inactivity" | "session_process_exited" | "session_closed"
            | "session_unsubscribed" => {
                tracing::info!(target: "zeron_harness::droid", session = %self.session, kind = string(n, "type"), "Droid's daemon let the session go");
                if self.active {
                    self.error = Some("Droid's session ended during the turn.".into());
                    self.end(DoneStatus::Errored).await?;
                }
                self.unloaded = true;
            }
            // Droid backing off a failed model call: the turn stays visibly
            // alive, and the session store shows Factory's passing "Retrying
            // the model request" line ([`super::super::store`]) until it moves again.
            "llm_retry" if self.active => {
                let attempt = n["attempt"].as_u64().unwrap_or(1);
                tracing::info!(target: "zeron_harness::droid", attempt, reason = string(n, "reason"), "model retry");
                self.emit(AgentEvent::ReasoningDelta {
                    text: String::new(),
                })
                .await?;
            }
            // Droid's model-written title; its first-message stand-in and a
            // manual rename are not titles to adopt.
            "session_title_updated" if string(n, "updateType") == "llm_generated" => {
                let title = string(n, "title").trim();
                if !title.is_empty() {
                    self.emit(AgentEvent::SessionTitle {
                        title: title.to_owned(),
                    })
                    .await?;
                }
            }
            "session_token_usage_changed" => self.usage(n).await?,
            "settings_updated" => {
                let settings = &n["settings"];
                if let Some(model) = settings["modelId"].as_str() {
                    // Another model, another window.
                    if model != self.model {
                        self.model = model.to_owned();
                        self.ask_window();
                    }
                }
                self.report_model(settings).await?;
                if settings["tags"].is_array() {
                    self.tags = settings["tags"].clone();
                    self.orchestrator = mission::is_orchestrator(settings);
                    // A Missions 2.0 lead's tag holds `/rewind-conversation`.
                    self.readvertise_commands().await?;
                }
                if self.orchestrator
                    && let Some(event) = mission::settings(&settings["missionSettings"])
                {
                    self.emit(event).await?;
                }
                self.follow_mode(settings).await?;
            }
            _ => {}
        }
        Ok(())
    }

    /// The ring's and the cache row's figures in one of Droid's usage
    /// frames ([`super::super::usage`]).
    pub(super) async fn usage(&self, frame: &Value) -> Result<(), HarnessError> {
        for event in super::super::usage::read(frame) {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Asks Droid for the context breakdown, whose answer gives the ring its
    /// window (the model's compaction limit) and the latest call's count:
    /// at the start of a run, as the model changes, and after each turn, so
    /// the window is known from the first message and follows the model.
    pub(super) fn ask_window(&mut self) {
        if let Ok(id) = self.client.request("daemon.get_context_breakdown", json!({})) {
            self.pending.insert(id, Pending::Context);
        }
    }

    pub(super) async fn completed(&mut self, n: &Value) -> Result<(), HarnessError> {
        let usage = &n["tokenUsage"];
        if let (Some(input), Some(output)) = (usage["inputTokens"].as_u64(), usage["outputTokens"].as_u64()) {
            self.emit(AgentEvent::Usage {
                input_tokens: input + usage["cacheReadTokens"].as_u64().unwrap_or(0),
                output_tokens: output,
            })
            .await?;
        }
        let (status, error) = terminal(string(n, "reason"), self.error.take(), self.stopping);
        if status == DoneStatus::Completed && !self.deliveries.is_empty() {
            // A prompt reached Droid after this turn ended: it runs as the
            // next turn, which is still this run's. Should it never land
            // (refused, or dropped from the queue), the turn ends after all.
            self.norm.reset();
            self.awaiting_next = Some(status);
            return Ok(());
        }
        self.error = error;
        self.end(status).await
    }

    pub(super) async fn end(&mut self, status: DoneStatus) -> Result<(), HarnessError> {
        self.active = false;
        self.awaiting_next = None;
        self.first = false;
        self.stopping = false;
        self.deliveries.clear();
        let error = self.error.take();
        self.emit(AgentEvent::Done {
            status,
            result: None,
            error,
            session_id: Some(self.session.clone()),
        })
        .await?;
        self.norm.reset();
        self.ask_window();
        Ok(())
    }

    /// Droid settled an agent's request (answered in the agent's chat,
    /// timed out, or its turn ended): its roster mark goes, or moves to the
    /// agent's next open request.
    pub(super) async fn settle_marks(&mut self, session: &str, n: &Value) {
        // A turn's end settles what it asked.
        let settled = if string(n, "type") == "agent_turn_completed" {
            self.marks.take_session(session)
        } else {
            let pairs = self.marks.settle(session, n);
            if let Some(window) = self.watched_loading.get_mut(session) {
                window.settled.extend(pairs.iter().map(|(id, _)| id.clone()));
            }
            pairs.into_iter().map(|(_, v)| v).collect()
        };
        let Some(cleared) = settled.into_iter().last() else {
            return;
        };
        let next = self.marks.values().filter(|m| m.agent == cleared.agent).min_by_key(|m| m.since_ms).cloned();
        match next {
            Some(next) => next.set().await,
            None => cleared.clear().await,
        }
    }

    /// A workstream agent's request, or one of its subagent's, that this
    /// run observes: the roster shows the agent waiting on the person until
    /// Droid settles it. Nothing here answers it.
    pub(super) fn mark(&mut self, id: &str, method: &str, params: &Value) {
        let attention = match method {
            "daemon.request_permission" => AgentAttention::Permission,
            "daemon.ask_user" => AgentAttention::Question,
            _ => return,
        };
        let Some(waiting) = self.agent_waiting(params, attention) else {
            return;
        };
        let origin = params["sessionId"].as_str().unwrap_or_default().to_owned();
        let Some(prompt) = Prompt::of(method, params, &origin) else {
            return;
        };
        let restored = self.restored.remove(id);
        self.marks.open(id.to_owned(), origin, Some(prompt), params, restored, waiting.clone());
        self.dialogs.spawn(async move { waiting.set().await });
    }

    /// A workstream agent's prompt (`agentSessionId`): the roster shows the
    /// agent waiting on the person while it's open.
    pub(super) fn agent_waiting(&self, params: &Value, attention: AgentAttention) -> Option<AgentWaiting> {
        let agent = params["agentSessionId"].as_str().filter(|s| !s.is_empty())?;
        Some(AgentWaiting {
            tx: self.tx.clone(),
            agent: agent.to_owned(),
            attention,
            summary: permission::attention_summary(params, attention),
            since_ms: chrono::Utc::now().timestamp_millis(),
        })
    }

    /// Answer one of Droid's requests, asking the person when it must.
    pub(super) fn request(&mut self, id: String, method: &str, params: &Value) -> Result<(), HarnessError> {
        // An agent's request names its own session; it's labelled with the
        // agent.
        let agent_params;
        // A subagent's request shows on its agent's row.
        let asker = params["sessionId"].as_str().map(|s| self.agent_children.get(s).map_or(s, String::as_str));
        let params = match asker.and_then(|s| self.watched.get_key_value(s)) {
            Some((agent, title)) if *agent != self.session => {
                let mut labelled = params.clone();
                labelled["agentSessionId"] = json!(agent);
                labelled["agentTitle"] = json!(title);
                agent_params = labelled;
                &agent_params
            }
            _ => params,
        };
        // A workstream agent's request is answered in the agent's own view,
        // as the desktop app answers it (R:864345-864377): the agent's chat
        // or its session store asks, and this run only marks the roster.
        if let Some(agent) = params["agentSessionId"].as_str()
            && self.agents.contains(agent)
        {
            self.mark(&id, method, params);
            return Ok(());
        }
        match method {
            "daemon.request_permission" => match permission::decide(params, false) {
                Decision::Answer(answer) => self.client.reply(&id, answer),
                Decision::Ask { mut question, choices } => {
                    permission::label_agent(params, std::slice::from_mut(&mut question));
                    let asked = vec![question.clone()];
                    self.ask(id, method, params, asked, Some(AgentAttention::Permission), permission::cancel(), move |answers| {
                        choices.answer(&question, answers)
                    })
                }
            },
            "daemon.ask_user" => {
                let mut questions = permission::ask_user_questions(params);
                permission::label_agent(params, &mut questions);
                let unanswered = permission::ask_user_result(&questions, &[]);
                let asked = questions.clone();
                self.ask(id, method, params, asked, Some(AgentAttention::Question), unanswered, move |answers| {
                    permission::ask_user_result(&questions, answers)
                })
            }
            "daemon.pick_options" => {
                let (question, rows) = permission::pick_question(params);
                let asked = if rows.is_empty() { Vec::new() } else { vec![question] };
                let unanswered = permission::pick_result(&rows, &[]);
                self.ask(id, method, params, asked, None, unanswered, move |answers| permission::pick_result(&rows, answers))
            }
            other => self.client.reply_unknown(&id, other),
        }
    }

    /// Ask the person `questions` for Droid's request `id`, and reply with
    /// what `answer` makes of their answers; with no one to ask (or nothing
    /// to ask), reply `unanswered` now. While it's open, an agent's roster
    /// row shows it waiting (`attention`).
    #[allow(clippy::too_many_arguments)]
    pub(super) fn ask(
        &mut self,
        id: String,
        method: &str,
        params: &Value,
        questions: Vec<UserInputQuestion>,
        attention: Option<AgentAttention>,
        unanswered: Value,
        answer: impl FnOnce(&[UserInputAnswer]) -> Value + Send + 'static,
    ) -> Result<(), HarnessError> {
        let Some(input) = self.input.clone().filter(|_| !questions.is_empty()) else {
            return self.client.reply(&id, unanswered);
        };
        let answers = (input)(questions);
        let client = self.client.clone();
        let reply_to = id.clone();
        let waiting = attention.and_then(|attention| self.agent_waiting(params, attention));
        let task = self.dialogs.spawn(async move {
            if let Some(waiting) = &waiting {
                waiting.set().await;
            }
            let answers = answers.await.unwrap_or_default();
            let _ = client.reply(&reply_to, answer(&answers));
            if let Some(waiting) = waiting {
                waiting.clear().await;
            }
        });
        self.keep_asking(id, method, params, task);
        Ok(())
    }
}
