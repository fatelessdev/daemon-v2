//! The app commands a Droid chat offers (`/compress`, `/handoff`, ...)
//! and Droid's own slash commands.
use super::*;

impl Runner {
    /// Ask for the session's custom commands and skills (the `/` popup).
    pub(super) fn list_commands(&mut self) -> Result<(), HarnessError> {
        let id = self.client.request("daemon.list_commands", json!({}))?;
        self.pending.insert(id, Pending::Commands);
        let id = self.client.request("daemon.list_skills", json!({}))?;
        self.pending.insert(id, Pending::Skills);
        Ok(())
    }

    pub(super) async fn advertise_commands(&mut self) -> Result<(), HarnessError> {
        let offer = self.offer();
        self.advertised = offer;
        let commands = super::super::commands::slash_commands(&self.commands, &self.skills, super::super::app_commands::rows(offer));
        super::super::chat_commands::advertised(super::super::daemon_client::port(&self.request.env), &self.session, &commands);
        self.emit(AgentEvent::AvailableCommands { commands }).await
    }

    /// The `/` list sent again when what it offers has changed.
    pub(super) async fn readvertise_commands(&mut self) -> Result<(), HarnessError> {
        if self.offer() != self.advertised {
            self.advertise_commands().await?;
        }
        Ok(())
    }

    /// The guarded commands offered now: `/create-skill` not while the
    /// session's mission holds it ([`Mission::holds_skill_creation`]);
    /// `/rewind-conversation` not in a mission, Droid 1.0's or a Missions 2.0
    /// lead's, nor in a child chat as the engine stamps it (`nb`'s `e2`,
    /// R:875760, as the window's Rewind button:
    /// apps/zgx/src/plugins/droid/rewind.rs `offered`).
    pub(super) fn offer(&self) -> super::super::app_commands::Offer {
        super::super::app_commands::Offer::of(
            &self.request.model_options,
            self.lead(),
            self.mission.holds_skill_creation(),
        )
    }

    /// One of Factory's app commands in place of a message
    /// ([`super::super::app_commands`]; the user, 2026-11-16: "run by the engine").
    /// `/compress` and `/handoff` are Droid's `compact_session` on this run's
    /// own connection (no 30 s cap: a summary takes longer), as the desktop
    /// app's `S3` and `ly` call `compactSession(session, instructions)` and
    /// `compactSession(session, instructions, "handoff")` (R:876173-876232),
    /// with no idle check of their own (Droid refuses during a turn).
    /// `/create-skill` asks Droid nothing: the window opens its dialog with
    /// the text (`J1`, R:876335-876342). Nor does `/rewind-conversation`:
    /// the window opens the rewind modal at its list (`nA()`, R:875786-875796,
    /// with its idle check). What each comes to goes to the
    /// session store, for the window to take
    /// ([`super::super::store::take_app_command`]). An idle session's command is a
    /// turn of its own, so the chat shows it working until it ends.
    pub(super) async fn app_command(&mut self, command: super::super::app_commands::AppCommand) -> Result<(), HarnessError> {
        use super::super::app_commands::AppCommand;
        let port = super::super::daemon_client::port(&self.request.env);
        let seq = super::super::store::next_command_seq(port, &self.session);
        let opened = !self.active;
        if opened {
            self.begin();
        }
        let mut noted = zeron_proto::droid_session::AppCommand {
            seq,
            name: command.name().to_owned(),
            running: true,
            ..Default::default()
        };
        match command {
            AppCommand::CreateSkill(_) | AppCommand::RewindConversation => {
                noted.running = false;
                noted.text = match command {
                    AppCommand::CreateSkill(text) => text,
                    _ => None,
                };
                super::super::store::note_app_command(port, &self.session, noted);
                if opened {
                    self.end(DoneStatus::Completed).await?;
                }
            }
            AppCommand::Compress(instructions) | AppCommand::Handoff(instructions) => {
                let handoff = noted.name == "handoff";
                let params = super::super::compact_params(&self.session, instructions.as_deref(), handoff);
                let id = self.client.request("daemon.compact_session", params)?;
                self.pending.insert(id, Pending::AppCommand { seq, name: if handoff { "handoff" } else { "compress" }, opened });
                super::super::store::note_app_command(port, &self.session, noted);
            }
        }
        Ok(())
    }

    /// Droid answered an app command's `compact_session`: how many messages
    /// the summary replaced and, for a handoff, its new session; or why not.
    pub(super) async fn app_command_done(
        &mut self,
        seq: u64,
        name: &str,
        opened: bool,
        result: Result<Value, Failure>,
    ) -> Result<(), HarnessError> {
        let port = super::super::daemon_client::port(&self.request.env);
        let mut noted = zeron_proto::droid_session::AppCommand {
            seq,
            name: name.to_owned(),
            ..Default::default()
        };
        match result {
            Ok(answer) => {
                noted.removed = answer["removedCount"].as_u64();
                noted.new_session = answer["newSessionId"].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
            }
            Err(failure) => noted.error = Some(failure.message),
        }
        super::super::store::note_app_command(port, &self.session, noted);
        if opened && self.active {
            self.end(DoneStatus::Completed).await?;
        }
        Ok(())
    }
}
