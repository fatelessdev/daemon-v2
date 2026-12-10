//! The session's agents and mission: watching spawned and child sessions,
//! the roster, and Mission Control's commands.
use super::*;

impl Runner {
    /// Listen to an agent's or worker's own session, as the Factory desktop
    /// app does when it shows one: its stream comes to this run. A
    /// mission worker's requests come with it, for Mission Control to ask.
    /// A workstream agent's requests are the agent's own: this run only
    /// marks the roster while one waits, and the agent's chat (or the
    /// session store, with no chat open) asks the person, as the desktop
    /// app answers one from the agent's view (`gYd`, R:864345).
    pub(super) fn watch(&mut self, session: &str, title: &str, agent: bool) -> Result<(), HarnessError> {
        if session.is_empty() || session == self.session || self.watched.contains_key(session) {
            return Ok(());
        }
        self.watched.insert(session.to_owned(), title.to_owned());
        if agent {
            self.agents.insert(session.to_owned());
            self.client.observe(session);
        }
        let id = self
            .client
            .request("daemon.load_session", json!({"sessionId": session}))?;
        self.watched_loading
            .insert(session.to_owned(), WatchedLoadWindow::default());
        self.pending.insert(
            id,
            Pending::Watched {
                session: session.to_owned(),
                agent,
            },
        );
        Ok(())
    }

    /// Listen to a Task child's own session (its history comes with the
    /// load), as the desktop app's Subagents panel does.
    pub(super) fn watch_child(&mut self, child: &str, tool_use: &str) -> Result<(), HarnessError> {
        if uuid::Uuid::parse_str(child).is_err()
            || tool_use.is_empty()
            || self.children.contains_key(child)
        {
            return Ok(());
        }
        self.children
            .insert(child.to_owned(), super::super::subagent::DaemonChild::new(child, tool_use));
        let id = self
            .client
            .request("daemon.load_session", json!({"sessionId": child}))?;
        self.pending.insert(id, Pending::Child(child.to_owned()));
        Ok(())
    }

    /// One page of the daemon's workstream sessions, for a resumed lead's
    /// agents.
    pub(super) fn list_agents(&mut self, end_before: Option<Value>) -> Result<(), HarnessError> {
        let mut params = json!({
            "limit": 100,
            "filter": {"missionSessions": true, "missionVersion": "v2"},
        });
        let end_before_sent = end_before.clone();
        if let Some(cursor) = end_before {
            params["endBefore"] = cursor;
        }
        let id = self.client.request("daemon.list_available_sessions", params)?;
        self.pending.insert(id, Pending::Agents(end_before_sent));
        Ok(())
    }

    /// A lead's new agent (its `SpawnAgent` result) or a mission's new
    /// worker: watch it.
    pub(super) fn watch_spawned(&mut self, n: &Value) -> Result<(), HarnessError> {
        match string(n, "type") {
            "tool_result" if n["isError"] != true => {
                let spawned = self.norm.tool(string(n, "toolUseId")).and_then(|(name, input)| {
                    super::super::daemon_client::spawned_agent(name, input, &n["content"])
                });
                if let Some((agent, title)) = spawned {
                    self.watch(&agent, &title, true)?;
                }
            }
            "mission_worker_started" => {
                let worker = string(n, "workerSessionId").to_owned();
                self.watch(&worker, "", false)?;
            }
            _ => {}
        }
        Ok(())
    }

    /// Mission Control's command, sent to the live session.
    pub(super) fn mission_command(&mut self, command: MissionCommand) -> Result<(), HarnessError> {
        if self.session.is_empty() {
            return Ok(());
        }
        const WORKSTREAM: &str = "Workstream";
        const MISSION_CONTROL: &str = "Mission Control";
        let (surface, method, params) = match command {
            MissionCommand::KillWorker { worker_session_id } => (
                MISSION_CONTROL,
                "daemon.kill_worker_session",
                json!({"workerSessionId": worker_session_id}),
            ),
            MissionCommand::InterruptWorker { worker_session_id } => (
                MISSION_CONTROL,
                "daemon.interrupt_session",
                json!({"sessionId": worker_session_id}),
            ),
            MissionCommand::MessageWorker { worker_session_id, text } => (
                MISSION_CONTROL,
                "daemon.add_user_message",
                json!({"sessionId": worker_session_id, "text": text}),
            ),
            MissionCommand::Settings { settings } => (
                MISSION_CONTROL,
                "daemon.update_session_settings",
                json!({"missionSettings": settings}),
            ),
            // As the desktop app renames a session (`droidActions.ts`); an
            // agent stops and archives as its own chat (docs/adr/0004).
            MissionCommand::RenameAgent { agent_session_id, title } => (
                WORKSTREAM,
                "daemon.rename_session",
                json!({"sessionId": agent_session_id, "title": title}),
            ),
        };
        self.mission_commands.push_back((surface, method, params));
        self.next_mission_command()
    }

    pub(super) fn next_mission_command(&mut self) -> Result<(), HarnessError> {
        if self.mission_inflight {
            return Ok(());
        }
        let Some((surface, method, params)) = self.mission_commands.pop_front() else {
            return Ok(());
        };
        let id = self.client.request(method, params)?;
        self.pending.insert(
            id,
            Pending::Mission {
                surface,
                method: method.trim_start_matches("daemon."),
            },
        );
        self.mission_inflight = true;
        Ok(())
    }

    /// Follow one of an agent's Task subagents, observing only.
    pub(super) fn follow_agent_child(&mut self, child: &str, agent: &str) -> Result<(), HarnessError> {
        if self.agent_children.contains_key(child) || child == self.session {
            return Ok(());
        }
        self.agent_children.insert(child.to_owned(), agent.to_owned());
        self.client.observe(child);
        let id = self.client.request("daemon.load_session", json!({"sessionId": child}))?;
        self.watched_loading
            .insert(child.to_owned(), WatchedLoadWindow::default());
        self.pending.insert(
            id,
            Pending::AgentChild {
                child: child.to_owned(),
                agent: agent.to_owned(),
            },
        );
        Ok(())
    }
}
