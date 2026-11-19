//! A workstream's Migration tab in the right pane: the shell's side of
//! [`crate::harness::progress_view`]: where its references lead (R:906817) and
//! what the workstream tells it.
use std::collections::HashMap;
use std::rc::Rc;

use super::*;
use crate::harness::progress_view::{ProgressActions, ProgressView, TeamMember};
use crate::harness::roster::Status;
use crate::harness::shared_files_view::SharedFilesView;
use crate::harness::tabs::HarnessTab;

impl Shell {
    pub(super) fn new_workstream_progress(
        &self,
        files: Entity<SharedFilesView>,
        cx: &mut Context<Self>,
    ) -> Entity<ProgressView> {
        let (agent, file, pull_request) = (cx.weak_entity(), cx.weak_entity(), cx.weak_entity());
        let actions = ProgressActions {
            // `Uc(id, { pin: true })`.
            open_agent: Rc::new(move |session, _, cx| {
                agent.update(cx, |shell, cx| shell.open_mission_v2_agent(session, cx)).ok();
            }),
            // `Mg.openPath(path)`, then the Files tab.
            open_file: Rc::new(move |path, _, cx| {
                file.update(cx, |shell, cx| {
                    let Some(files) = shell.mission_v2.as_ref().map(|view| view.files.clone()) else {
                        return;
                    };
                    files.update(cx, |files, cx| files.open_path(&path, cx));
                    shell.show_workstream_tab(HarnessTab::Files, cx);
                })
                .ok();
            }),
            // `ua(url)`: the pull request's own tab.
            open_pull_request: Rc::new(move |url, window, cx| {
                pull_request
                    .update(cx, |shell, cx| {
                        let device =
                            shell.mission_v2.as_ref().and_then(|view| shell.mission_v2_target(&view.chat_id, cx));
                        shell.open_chat_pull_request(url, device, window, cx);
                    })
                    .ok();
            }),
        };
        let state = self.state.clone();
        cx.new(|cx| ProgressView::new(state, files, actions, cx))
    }

    pub(super) fn render_workstream_progress(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let chat_id = self.mission_v2_chat(cx)?;
        let view = self.mission_v2.as_ref().filter(|v| v.chat_id == chat_id)?;
        // The tab only exists on a Ledger workstream (`mi`, R:906816).
        let listing = view.listing.as_ref().filter(|l| l.ledger)?;
        let title = listing.title.clone().unwrap_or_default();
        let (team, lead_working) = {
            let state = self.state.read(cx);
            let lead_working = state
                .session_for(&chat_id)
                .is_some_and(|s| s.status == zeron_proto::SessionStatus::Working);
            let lead: &[zeron_doc::SessionMessageEntry] =
                if state.selected_chat.as_deref() == Some(chat_id.as_str()) { &state.transcript } else { &[] };
            (view.roster(lead, lead_working), lead_working)
        };
        // `ei || fo.length > 0`: the lead or any agent (R:906819).
        let is_working = lead_working || team.iter().any(|agent| agent.status == Status::Working);
        let team: HashMap<String, TeamMember> = team
            .into_iter()
            .map(|agent| {
                let working = agent.status == Status::Working;
                (agent.session, TeamMember { name: agent.name, working })
            })
            .collect();
        let progress = view.progress.clone();
        progress.update(cx, |progress, cx| progress.set_team(title, is_working, team, cx));
        Some(progress.into_any_element())
    }
}
