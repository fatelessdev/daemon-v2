//! Droid's background processes, mirrored to Zeron's task list.
use super::*;

impl Runner {
    /// Droid's background processes to Zeron's task list: `snapshot` is its
    /// whole set (`background_processes_changed`, or a load's
    /// `backgroundProcesses`), oldest first, each with the file its output
    /// goes to, as Claude's driver reports its shells. Droid's pid has no
    /// place in the row (`references/factory-deviations.md`, row 132).
    pub(super) fn report_processes(&self, snapshot: &Value) {
        let processes = super::super::store::processes(snapshot);
        let mut tasks: Vec<BackgroundTask> = processes
            .iter()
            .map(|process| BackgroundTask {
                id: process.id.clone(),
                command: process.command.clone(),
                description: None,
                started_at: chrono::DateTime::from_timestamp_millis(process.started_at_ms)
                    .unwrap_or_default(),
            })
            .collect();
        tasks.sort_by(|a, b| a.started_at.cmp(&b.started_at).then_with(|| a.id.cmp(&b.id)));
        self.turn.set_background_processes(tasks);
        for process in &processes {
            if let Some(file) = &process.output_file {
                self.turn
                    .set_background_output(&process.id, OutputSource::File(file.into()));
            }
        }
    }

    /// The person stopped one of the session's background processes: Droid
    /// kills it and reports the set without it. A refusal is logged
    /// ([`Pending::Other`]) and the list stays as Droid reports it, as the
    /// TUI only logs a failed kill (`BackgroundTasksPanel.tsx:428`). Sent on
    /// this run's own connection, so it reaches the daemon the session lives
    /// on.
    pub(super) fn kill_process(&mut self, process: &str) -> Result<(), HarnessError> {
        let id = self.client.request(
            super::super::store::KILL_BACKGROUND_PROCESS,
            super::super::store::kill_params(&self.session, process),
        )?;
        self.pending.insert(id, Pending::Other("kill_background_process"));
        Ok(())
    }
}
