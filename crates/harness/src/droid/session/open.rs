//! Opening (or resuming) the session on Droid's daemon, trusting its folder.
use super::*;

impl Runner {
    /// Open the session: resume the stored one, or start fresh — also when
    /// the stored one is gone, with a notice (the engine would otherwise try
    /// the same dead id forever). Returns the session's settings.
    pub(super) async fn open(&mut self, backlog: &mut Vec<Inbound>) -> Result<Value, HarnessError> {
        if let Some(id) = self.request.resume.clone() {
            let mut params = json!({"sessionId": id});
            if let Some(servers) = self.mcp_servers() {
                params["mcpServers"] = servers;
            }
            match self.host.call("daemon.load_session", params, backlog).await? {
                Ok(loaded) => {
                    self.session = id;
                    self.tags = loaded["settings"]["tags"].clone();
                    if !self.tags.is_array() {
                        self.tags = Value::Array(vec![]);
                    }
                    self.orchestrator = mission::is_orchestrator(&loaded["settings"]);
                    if self.orchestrator {
                        self.mission.enter();
                    }
                    self.loaded_mission = self.mission.loaded(&loaded);
                    // What it already runs in the background, before the
                    // first change frame, as the session store reads it.
                    self.report_processes(&loaded["backgroundProcesses"]);
                    // Its usage so far: a load sends no usage notification,
                    // so its answer is where it's read (R:103077-103081).
                    self.usage(&loaded).await?;
                    // What the session already waits on: Droid doesn't send
                    // it again on a connection it asked, so the load is
                    // where it's read, as the desktop app replays it
                    // (`replayBufferedPermissionOnLoad`, R:103101).
                    let pending = [
                        ("pendingPermissions", "daemon.request_permission"),
                        ("pendingAskUserRequests", "daemon.ask_user"),
                        ("pendingPickOptionsRequests", "daemon.pick_options"),
                    ];
                    // A load makes the session active again (R:103313).
                    self.asking.loaded(&self.session);
                    for (key, method) in pending {
                        for request in loaded[key].as_array().into_iter().flatten() {
                            let own = request["sessionId"].as_str().is_none_or(|s| s == self.session);
                            if let Some(request_id) = request["requestId"].as_str().filter(|_| own) {
                                self.restored.insert(request_id.to_owned());
                                backlog.push(Inbound::Request {
                                    id: request_id.to_owned(),
                                    method: method.to_owned(),
                                    params: request.clone(),
                                });
                            }
                        }
                    }
                    let mut params = self.update_params();
                    if self.tool_execution_mode().is_none()
                        && let Some(p) = params.as_object_mut()
                    {
                        p.remove("toolExecutionMode");
                    }
                    // The session runs on what this run just asked for, not
                    // on what the load answered with before that: reported as
                    // loaded, the chat's model flipped back to the session's
                    // old one and then forward again.
                    let mut settings = loaded["settings"].clone();
                    for key in ["modelId", "reasoningEffort"] {
                        if let Some(asked) = params.get(key).filter(|v| !v.is_null()) {
                            settings[key] = asked.clone();
                        }
                    }
                    self.call("daemon.update_session_settings", params, backlog)
                        .await?;
                    // A resumed session keeps the directory it was created
                    // in; pin it to this run's checkout so edits land where
                    // Zeron tracks them.
                    if let Some(cwd) = loaded["cwd"].as_str()
                        && !same_dir(cwd, &self.request.cwd)
                    {
                        let params = json!({"workingDirectory": self.request.cwd});
                        self.call("daemon.change_working_directory", params, backlog)
                            .await?;
                    }
                    return Ok(settings);
                }
                Err(failure) if failure.not_found() => {
                    self.lost_context = Some(format!(
                        "Droid could not restore session {id}; starting a new session without \
                         the previous context."
                    ));
                    self.request.resume = None;
                }
                Err(failure) => return Err(failed("load_session", &failure)),
            }
        }
        self.trust_folder(backlog).await?;
        let mut params = self.settings();
        if self.mission_mode() {
            params["decompSessionType"] = json!("orchestrator");
            self.orchestrator = true;
            self.mission.enter();
        }
        // A Missions 2.0 lead names its own mission, so its id is chosen
        // here, as Droid's new-mission form does.
        if self.mission_v2() {
            let id = uuid::Uuid::new_v4().to_string();
            params["tags"] = mission_v2::lead_tags(&json!([]), &id, &self.agent_settings());
            params["sessionId"] = json!(id);
        }
        // A session opened for a purpose (an automation's run) starts with
        // the launch fields the desktop app gives it.
        if let Some(Value::Object(launch)) = self
            .request
            .model_options
            .get(zeron_proto::mission::DROID_SESSION_OPTION)
        {
            for (key, value) in launch {
                params[key] = value.clone();
            }
        }
        params["machineId"] = json!("local");
        params["cwd"] = json!(self.request.cwd);
        if let Some(servers) = self.mcp_servers() {
            params["mcpServers"] = servers;
        }
        if params["sandboxProfile"] == super::super::HACKBOT_AIRGAP {
            params["mcpServers"] = json!([]);
        }
        let opened = self.call("daemon.initialize_session", params, backlog).await?;
        self.session = string(&opened, "sessionId").to_owned();
        if opened["settings"]["tags"].is_array() {
            self.tags = opened["settings"]["tags"].clone();
        }
        if self.session.is_empty() {
            return Err(HarnessError::Protocol(
                "Droid opened a session without an id".into(),
            ));
        }
        Ok(opened["settings"].clone())
    }

    /// A new session's folder trusted first, as the Factory desktop app's
    /// `kOo` (R:845478-845650) does before it starts a session on this
    /// computer, with no dialog (the user, 2026-11-16, 5.24: "Folder trust:
    /// no dialog"; deviation 156): `daemon.check_folder_trust` on the
    /// folder and, where it would ask (`promptRequired`), `daemon.trust_folder`
    /// on its root (`trustRootPath`), as Trust folder does
    /// (`confirmTrustPrompt` R:845632-845645). A check that fails stops the
    /// session with Factory's words ("Unable to verify folder trust. Please
    /// try again.", I:3741-3742), a trust that fails with "Failed to save
    /// trust decision." (I:3746), as nothing goes on in Factory either.
    pub(super) async fn trust_folder(&mut self, backlog: &mut Vec<Inbound>) -> Result<(), HarnessError> {
        let path = json!({"path": self.request.cwd});
        let checked = match self.host.call("daemon.check_folder_trust", path, backlog).await? {
            Ok(checked) => checked,
            Err(_) => return Err(HarnessError::Protocol(UNVERIFIED_TRUST.into())),
        };
        if checked["promptRequired"] != json!(true) {
            return Ok(());
        }
        let root = checked["trustRootPath"].as_str().filter(|r| !r.is_empty()).unwrap_or(&self.request.cwd);
        let root = json!({"path": root});
        match self.host.call("daemon.trust_folder", root, backlog).await? {
            Ok(_) => Ok(()),
            Err(_) => Err(HarnessError::Protocol(UNSAVED_TRUST.into())),
        }
    }
}
