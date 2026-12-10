//! The run's settings as Droid's session takes them: model, effort,
//! autonomy, modes, MCP servers, and following Droid's own changes.
use super::*;

impl Runner {
    pub(super) fn model_id(&self) -> Option<&str> {
        self.request
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty() && *m != "default")
    }

    /// The level this run asks for: the chat's own (Medium included), else
    /// its access mode's.
    pub(super) fn autonomy(&self) -> Autonomy {
        if self.request.auto_approve {
            Autonomy::High
        } else {
            Autonomy::of(&self.request.model_options, self.request.access)
        }
    }

    /// The session settings this run asks for.
    pub(super) fn settings(&self) -> Value {
        let autonomy = self.autonomy().wire();
        let mode = if self.mission_mode() || self.lead() {
            "mission"
        } else if self.request.plan {
            "spec"
        } else {
            "auto"
        };
        let mut settings = json!({"interactionMode": mode, "autonomyLevel": autonomy});
        if let Some(model) = self.model_id() {
            settings["modelId"] = json!(model);
        }
        if let Some(effort) = catalog::effort(self.request.reasoning) {
            settings["reasoningEffort"] = json!(effort);
        }
        // The model Spec mode plans with, as the desktop app's spec model
        // picker sets it (`setSpecModeModelId`).
        if let Some(model) = zeron_proto::droid_session::spec_model(&self.request.model_options) {
            settings["specModeModelId"] = json!(model);
            if let Some(effort) = self
                .request
                .model_options
                .get(zeron_proto::droid_session::SPEC_REASONING_OPTION)
                .and_then(Value::as_str)
            {
                settings["specModeReasoningEffort"] = json!(effort);
            }
        }
        if self.request.mcp.as_ref().is_some_and(|m| m.side_chats_only()) {
            settings["disabledToolIds"] = json!(SUBAGENT_TOOLS);
        }
        if let Some(mode) = self.tool_execution_mode() {
            settings["toolExecutionMode"] = json!(mode);
        }
        settings
    }

    /// The chat is in Mission mode.
    pub(super) fn mission_mode(&self) -> bool {
        zeron_proto::mission::mission_mode(&self.request.model_options)
    }

    /// What a workstream lead's agents run on: the chat's model and
    /// reasoning picks for them (Factory's workstream settings).
    pub(super) fn agent_settings(&self) -> mission_v2::AgentSettings {
        mission_v2::AgentSettings::inheriting(
            &self.request.model_options,
            self.model_id(),
            catalog::effort(self.request.reasoning),
        )
    }

    /// The chat is a Missions 2.0 lead.
    pub(super) fn mission_v2(&self) -> bool {
        zeron_proto::mission::mission_v2(&self.request.model_options)
    }

    /// The session is a workstream's lead: the chat says so, or Droid's tag
    /// does. A lead stays one whichever chat opens it (a search result's
    /// carries no workstream option): nothing in Daemon or Factory turns a
    /// lead back into a plain session.
    pub(super) fn lead(&self) -> bool {
        self.mission_v2() || mission_v2::is_lead(&self.tags)
    }

    /// The chat's Script mode choice.
    pub(super) fn tool_execution_mode(&self) -> Option<&'static str> {
        catalog::tool_execution_mode(&self.request.model_options)
    }

    /// [`Self::settings`] for a live session: no Script mode choice is a
    /// return to the model's default (null), which a new session needs no
    /// word for.
    pub(super) fn update_params(&mut self) -> Value {
        let mut settings = self.settings();
        if self.tool_execution_mode().is_none() {
            settings["toolExecutionMode"] = Value::Null;
        }
        // Entering or leaving Mission mode changes what the session is, as
        // the TUI's enterMissionMode / Exit Mission do.
        if !self.session.is_empty() && self.mission_mode() != self.orchestrator {
            self.tags = if self.mission_mode() {
                self.mission.enter();
                mission::orchestrator_tags(&self.tags, &self.session)
            } else {
                mission::without_tag(&self.tags)
            };
            self.orchestrator = self.mission_mode();
            settings["tags"] = self.tags.clone();
        }
        // Missions 2.0: the session becomes the lead of its own mission, its
        // agents on the chat's picks. A chat without the workstream option
        // that opened a lead leaves its tag, agent picks included, as it is.
        if !self.session.is_empty() && self.mission_v2() {
            let agents = self.agent_settings();
            if !mission_v2::is_lead(&self.tags) || mission_v2::agent_settings(&self.tags) != agents {
                self.tags = mission_v2::lead_tags(&self.tags, &self.session, &agents);
                settings["tags"] = self.tags.clone();
            }
        }
        settings
    }

    /// Zeron's MCP server, added to the session beside the user's own. None
    /// for a session its `droidSession` airgaps (Daemon, Hackbot ADR-0003):
    /// that session has no MCP servers at all.
    pub(super) fn mcp_servers(&self) -> Option<Value> {
        let airgapped = self
            .request
            .model_options
            .get(zeron_proto::mission::DROID_SESSION_OPTION)
            .is_some_and(|launch| launch["sandboxProfile"] == super::super::HACKBOT_AIRGAP);
        if airgapped {
            return None;
        }
        let mcp = self.request.mcp.as_ref()?;
        Some(json!([{
            "name": mcp.name,
            "command": mcp.command,
            "args": mcp.args,
            "env": mcp.env,
        }]))
    }

    /// Tell the engine the model the session runs on when it changes: the
    /// chat then shows Droid's own choice, as the desktop app's model shows
    /// the session's `settings_updated` model (`setModelId`).
    pub(super) async fn report_model(&mut self, settings: &Value) -> Result<(), HarnessError> {
        let Some(model) = settings["modelId"].as_str().filter(|m| !m.is_empty()) else {
            return Ok(());
        };
        if self.reported_model.as_deref() == Some(model) {
            return Ok(());
        }
        self.reported_model = Some(model.to_owned());
        let update = MissionUpdate::SessionModel {
            model: zeron_proto::mission::WorkerModel {
                model_id: model.to_owned(),
                reasoning_effort: settings["reasoningEffort"].as_str().map(str::to_owned),
            },
        };
        self.emit(AgentEvent::Mission { update }).await
    }

    /// The chat follows the mode and autonomy level its session moved to,
    /// as the desktop app's composer reads them from the session's
    /// `settings_updated` (`applyInteractionSettings`, R:100820-100830; `E9`
    /// R:99340: each field it carries replaces the store's). So an approved
    /// spec that keeps the work in this chat takes the chat out of plan mode
    /// at the level picked (`tool-confirmation.ts:661-697`), and its next
    /// turn doesn't plan again; a new-chat approval leaves the session in
    /// Spec (:651-659), and the chat with it. Told once per change: Droid's
    /// echo of what this run asked for moves nothing.
    pub(super) async fn follow_mode(&mut self, settings: &Value) -> Result<(), HarnessError> {
        let plan = settings["interactionMode"]
            .as_str()
            .map(|mode| mode == "spec")
            .filter(|plan| *plan != self.request.plan);
        let autonomy = settings["autonomyLevel"]
            .as_str()
            .and_then(Autonomy::from_wire)
            .filter(|level| *level != self.autonomy());
        if plan.is_none() && autonomy.is_none() {
            return Ok(());
        }
        // The run's own settings too, so the next message, sent with the
        // chat's settings as they now are, reads as no change.
        if let Some(plan) = plan {
            self.request.plan = plan;
        }
        if let Some(level) = autonomy {
            self.request
                .model_options
                .insert(zeron_proto::droid_session::AUTONOMY_OPTION.to_owned(), json!(level.wire()));
            self.request.access = level.access();
        }
        let update = MissionUpdate::SessionMode {
            plan,
            autonomy: autonomy.map(|level| level.wire().to_owned()),
        };
        self.emit(AgentEvent::Mission { update }).await
    }

    pub(super) fn update_settings(&mut self) -> Result<(), HarnessError> {
        let params = self.update_params();
        let id = self
            .client
            .request("daemon.update_session_settings", params)?;
        self.pending
            .insert(id, Pending::Other("update_session_settings"));
        Ok(())
    }
}
