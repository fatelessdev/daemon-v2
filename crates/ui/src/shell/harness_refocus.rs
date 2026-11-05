//! Harness mode's lists read again when the window comes back to the front.
//! The desktop app's lists are react-query queries, which refetch whatever
//! is on show when the window regains focus (`refetchOnWindowFocus`, on by
//! default and set explicitly on the automations list `kun`, R:729148, and
//! the missions list `Xfu`), so what changed while the person was in another
//! app is there the moment they come back.
use super::*;

impl Shell {
    /// The window came to the front: read again each harness list on show.
    pub(super) fn harness_window_activated(&mut self, cx: &mut Context<Self>) {
        if !self.state.read(cx).mode.is_harness() {
            return;
        }
        // The sidebar's Workstreams section shows whenever harness mode does.
        if self.workstreams_section.is_some()
            && let Some(read) = self.read_workstreams(cx)
        {
            read.detach();
        }
        // A workstream's roster.
        if self.mission_v2.is_some() {
            self.read_mission_v2_listing(cx);
        }
        // The automations, which the page and the workstream tab share.
        let automations_on_show = matches!(self.route, Route::Automations)
            || (self.mission_v2.is_some() && self.workstream_automations.is_some());
        if automations_on_show {
            crate::automations::store::AutomationsStore::global(&self.state, cx)
                .update(cx, |store, cx| store.refresh(cx));
        }
        if matches!(self.route, Route::Missions)
            && let Some((page, _)) = &self.missions_page
        {
            page.update(cx, |page, cx| page.refresh(cx));
        }
    }
}
