//! Which of a session's open prompts its working state settles, as the Factory
//! desktop app decides it (`clearStalePromptsOnResume`, R:101651, called from
//! the working-state case at R:101731-101744).
//!
//! Droid 1.0.0 never says a question was settled: `ask_user_resolved` isn't in
//! its protocol, answered elsewhere or stopped alike (measured,
//! `verify-droid-harness/journeys/question-elsewhere.ts`,
//! `stop-while-asking.ts`). What it does is leave
//! `waiting_for_tool_confirmation`, and this rule reads that.

/// What a prompt is, as far as the rule cares.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Prompt {
    /// `relayed`: it surfaces on another session too, so that session's
    /// request isn't this one's to drop (`preserveRelayed`, R:105010).
    Permission { relayed: bool },
    /// `blocking` false is a queued question, which the turn doesn't wait on
    /// (`preserveQueuedAskUser`, R:101574).
    Question { blocking: bool },
    Pick,
}

impl Prompt {
    /// The prompt Droid's `method` and `params` ask, on `session`.
    pub(super) fn of(method: &str, params: &serde_json::Value, session: &str) -> Option<Self> {
        match method {
            "daemon.request_permission" => Some(Self::Permission {
                relayed: params["associatedSessionIds"]
                    .as_array()
                    .is_some_and(|ids| ids.iter().any(|id| id.as_str().is_some_and(|id| id != session))),
            }),
            "daemon.ask_user" => Some(Self::Question { blocking: params["blocking"] != false }),
            "daemon.pick_options" => Some(Self::Pick),
            _ => None,
        }
    }
}

/// The sessions a permission counts on: its own, and each it's relayed to
/// (`associatedSessionIds`). Nothing for another kind of prompt.
pub(super) fn surfaces_of(prompt: Option<Prompt>, session: &str, params: &serde_json::Value) -> Vec<String> {
    if !matches!(prompt, Some(Prompt::Permission { .. })) {
        return Vec::new();
    }
    let mut surfaces = vec![session.to_owned()];
    for id in params["associatedSessionIds"].as_array().into_iter().flatten().filter_map(|id| id.as_str()) {
        if !surfaces.iter().any(|s| s == id) {
            surfaces.push(id.to_owned());
        }
    }
    surfaces
}

/// The sessions a new permission makes concurrent, given each pending
/// permission's surfaces: wherever two meet, every surface of both
/// (`markConcurrentPermissionSurfaces`, R:101635, called on arrival at R:102187).
pub(super) fn concurrent_surfaces(permissions: &[&[String]]) -> Vec<String> {
    let mut marked: Vec<String> = Vec::new();
    for surface in permissions.iter().flat_map(|surfaces| surfaces.iter()) {
        let meeting: Vec<&&[String]> = permissions.iter().filter(|surfaces| surfaces.contains(surface)).collect();
        if meeting.len() > 1 {
            for other in meeting.into_iter().flat_map(|surfaces| surfaces.iter()) {
                if !marked.contains(other) {
                    marked.push(other.clone());
                }
            }
        }
    }
    marked
}

/// One open prompt.
#[derive(Debug, Clone, Copy)]
pub(super) struct Open<'a> {
    pub id: &'a str,
    pub prompt: Prompt,
    /// It came from a load's pending lists (`isRestored`, R:103171).
    pub restored: bool,
}

/// What the rule remembers about one session.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct Surface {
    /// More than one prompt was open: which the session moved on from isn't
    /// known (`markConcurrentPrompts`, R:101660).
    concurrent: bool,
    /// Unloaded: its prompts wait for the next load (`markSessionInactive`,
    /// R:101692; `markSessionActive` on a load, R:103313).
    inactive: bool,
}

impl Surface {
    pub(super) fn went_inactive(&mut self) {
        self.inactive = true;
    }

    pub(super) fn loaded(&mut self) {
        self.inactive = false;
    }

    /// Another permission arrived beside one here ([`concurrent_surfaces`]).
    pub(super) fn mark_concurrent(&mut self) {
        self.concurrent = true;
    }

    /// Droid settled the last prompt here (`clearDrainedConcurrentPromptMarkers`,
    /// R:101645, called at R:101687), so the next one follows the rule again.
    pub(super) fn drained(&mut self) {
        self.concurrent = false;
    }

    /// The prompts `new_state` settles. `relayed_here` counts the permissions
    /// of other sessions that surface on this one (`associatedSessionIds`).
    pub(super) fn settled<'a>(&mut self, new_state: &str, open: &[Open<'a>], relayed_here: usize) -> Vec<&'a str> {
        let is_blocking = |o: &&Open<'a>| matches!(o.prompt, Prompt::Question { blocking: true });
        let is_permission = |o: &&Open<'a>| matches!(o.prompt, Prompt::Permission { .. });
        // The tool that asked is still the one executing (R:101731).
        if new_state == "executing_tool"
            && open.iter().filter(|o| is_blocking(o) || is_permission(o)).any(|o| o.restored)
        {
            return Vec::new();
        }
        if new_state == "waiting_for_tool_confirmation" || self.inactive {
            return Vec::new();
        }
        let permissions = open.iter().filter(is_permission).count() + relayed_here;
        let questions = open.iter().filter(is_blocking).count();
        if permissions == 0 && questions == 0 {
            self.concurrent = false;
            return Vec::new();
        }
        if permissions > 1 || questions > 1 {
            self.concurrent = true;
            return Vec::new();
        }
        if self.concurrent {
            return Vec::new();
        }
        // `clearPendingUserActionsForSession` (R:101571).
        open.iter()
            .filter(|o| match o.prompt {
                Prompt::Permission { relayed } => !relayed,
                Prompt::Question { blocking } => blocking,
                Prompt::Pick => true,
            })
            .map(|o| o.id)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PERMISSION: Prompt = Prompt::Permission { relayed: false };
    const QUESTION: Prompt = Prompt::Question { blocking: true };

    fn open(id: &str, prompt: Prompt) -> Open<'_> {
        Open { id, prompt, restored: false }
    }

    #[test]
    fn moving_on_settles_the_one_open_prompt_and_waiting_does_not() {
        for state in ["streaming_assistant_message", "thinking", "executing_tool", "idle"] {
            assert_eq!(Surface::default().settled(state, &[open("q", QUESTION)], 0), ["q"], "{state}");
            assert_eq!(Surface::default().settled(state, &[open("p", PERMISSION)], 0), ["p"], "{state}");
        }
        assert!(Surface::default().settled("waiting_for_tool_confirmation", &[open("q", QUESTION)], 0).is_empty());
    }

    #[test]
    fn a_question_and_a_permission_are_one_each_and_both_go() {
        let both = [open("q", QUESTION), open("p", PERMISSION)];
        assert_eq!(Surface::default().settled("idle", &both, 0), ["q", "p"]);
    }

    #[test]
    fn two_of_a_kind_stay_and_stay_until_none_is_open() {
        let mut surface = Surface::default();
        let two = [open("a", QUESTION), open("b", QUESTION)];
        assert!(surface.settled("idle", &two, 0).is_empty());
        // One answered here: which the session moved on from still isn't known.
        assert!(surface.settled("idle", &two[..1], 0).is_empty());
        assert!(surface.settled("idle", &[], 0).is_empty());
        assert_eq!(surface.settled("idle", &[open("c", QUESTION)], 0), ["c"], "drained, so the rule is back");
    }

    #[test]
    fn a_permission_relayed_here_counts_toward_concurrent() {
        assert!(Surface::default().settled("idle", &[open("p", PERMISSION)], 1).is_empty());
    }

    #[test]
    fn a_relayed_permission_and_a_queued_question_are_not_this_sessions_to_drop() {
        let relayed = open("r", Prompt::Permission { relayed: true });
        let queued = open("q", Prompt::Question { blocking: false });
        assert!(Surface::default().settled("idle", &[relayed, queued], 0).is_empty());
    }

    #[test]
    fn a_pick_alone_stays_and_goes_with_a_prompt_that_settles() {
        assert!(Surface::default().settled("idle", &[open("x", Prompt::Pick)], 0).is_empty());
        assert_eq!(Surface::default().settled("idle", &[open("q", QUESTION), open("x", Prompt::Pick)], 0), ["q", "x"]);
    }

    #[test]
    fn a_restored_prompt_survives_its_tool_executing_only() {
        let restored = [Open { id: "q", prompt: QUESTION, restored: true }];
        assert!(Surface::default().settled("executing_tool", &restored, 0).is_empty());
        assert_eq!(Surface::default().settled("thinking", &restored, 0), ["q"]);
    }

    #[test]
    fn an_inactive_session_keeps_its_prompts_until_a_load() {
        let mut surface = Surface::default();
        surface.went_inactive();
        assert!(surface.settled("idle", &[open("q", QUESTION)], 0).is_empty());
        surface.loaded();
        assert_eq!(surface.settled("idle", &[open("q", QUESTION)], 0), ["q"]);
    }

    #[test]
    fn a_mark_on_arrival_keeps_the_tail_until_it_drains() {
        let mut surface = Surface::default();
        surface.mark_concurrent();
        assert!(surface.settled("idle", &[open("p", PERMISSION)], 0).is_empty(), "the tail stays");
        surface.drained();
        assert_eq!(surface.settled("idle", &[open("q", QUESTION)], 0), ["q"]);
    }

    #[test]
    fn permissions_meeting_on_a_surface_mark_every_surface_of_both() {
        let s = |ids: &[&str]| ids.iter().map(|id| (*id).to_owned()).collect::<Vec<_>>();
        let (a, b, apart) = (s(&["child-1", "lead"]), s(&["child-2", "lead"]), s(&["other"]));
        let mut marked = concurrent_surfaces(&[&a, &b, &apart]);
        marked.sort();
        assert_eq!(marked, ["child-1", "child-2", "lead"], "`other` shares nothing");
        assert!(concurrent_surfaces(&[&a, &apart]).is_empty(), "nothing meets");
        assert!(concurrent_surfaces(&[&a]).is_empty(), "one alone");
    }

    #[test]
    fn only_a_permission_has_surfaces() {
        let params = serde_json::json!({"associatedSessionIds": ["s", "parent"]});
        assert_eq!(surfaces_of(Some(PERMISSION), "s", &params), ["s", "parent"]);
        assert_eq!(surfaces_of(Some(PERMISSION), "s", &serde_json::json!({})), ["s"]);
        assert!(surfaces_of(Some(QUESTION), "s", &params).is_empty());
        assert!(surfaces_of(None, "s", &params).is_empty());
    }

    #[test]
    fn prompts_read_droids_params() {
        let session = "s";
        let relayed = serde_json::json!({"associatedSessionIds": ["s", "parent"]});
        let own = serde_json::json!({"associatedSessionIds": ["s"]});
        assert_eq!(Prompt::of("daemon.request_permission", &relayed, session), Some(Prompt::Permission { relayed: true }));
        assert_eq!(Prompt::of("daemon.request_permission", &own, session), Some(Prompt::Permission { relayed: false }));
        assert_eq!(Prompt::of("daemon.ask_user", &serde_json::json!({"blocking": false}), session), Some(Prompt::Question { blocking: false }));
        assert_eq!(Prompt::of("daemon.ask_user", &serde_json::json!({}), session), Some(Prompt::Question { blocking: true }));
        assert_eq!(Prompt::of("daemon.pick_options", &serde_json::json!({}), session), Some(Prompt::Pick));
        assert_eq!(Prompt::of("daemon.other", &serde_json::json!({}), session), None);
    }
}
