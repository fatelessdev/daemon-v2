//! The right pane's harness tabs: each Droid session kind brings its own,
//! as the Factory desktop app's session panel does (`IS`, R:659188-659265;
//! the workstream launcher `l6u`, I:3697-3712). Zeron's pane hosts them all
//! behind one surface (`RightSurface::Harness`); this module says what each
//! is called and drawn with.
use crate::icons;

/// One harness tab of the right pane.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HarnessTab {
    /// A mission's Mission Control (Model, Features, Progress Log).
    Mission,
    /// A workstream's agent roster.
    Agents,
    /// A workstream's shared folder ([`super::shared_files_view`]).
    Files,
    /// A workstream's pull requests.
    Prs,
    /// A session's subagents.
    Subagents,
    /// A workstream's automations (rank 44).
    Automations,
    /// A workstream's Ledger report ([`super::progress_view`]).
    Progress,
    /// A spec under review ([`super::spec_review_view`]).
    Plan,
}

impl HarnessTab {
    pub fn label(self) -> &'static str {
        match self {
            HarnessTab::Mission => "Mission",
            HarnessTab::Agents => super::workstream_prs::AGENTS_TAB,
            HarnessTab::Files => "Files",
            HarnessTab::Prs => super::workstream_prs::TAB,
            HarnessTab::Subagents => super::subagents::TITLE,
            HarnessTab::Automations => "Automations",
            // `rightPaneV2Launcher.progress`.
            HarnessTab::Progress => "Migration",
            HarnessTab::Plan => "Plan",
        }
    }

    /// Its row's element id in the right pane's launchers.
    pub fn id(self) -> &'static str {
        match self {
            HarnessTab::Mission => "harness-tab-mission",
            HarnessTab::Agents => "harness-tab-agents",
            HarnessTab::Files => "harness-tab-files",
            HarnessTab::Prs => "harness-tab-prs",
            HarnessTab::Subagents => "harness-tab-subagents",
            HarnessTab::Automations => "harness-tab-automations",
            HarnessTab::Progress => "harness-tab-progress",
            HarnessTab::Plan => "harness-tab-plan",
        }
    }

    /// Factory's Lucide icon for it, from Zeron's set.
    pub fn icon(self) -> &'static str {
        match self {
            HarnessTab::Mission => icons::CHECKLIST,
            HarnessTab::Agents => icons::USERS_GROUP_ROUNDED,
            HarnessTab::Files => icons::FOLDER_WITH_FILES,
            HarnessTab::Prs => icons::PULL_REQUEST,
            HarnessTab::Subagents => icons::BOT,
            HarnessTab::Automations => icons::CLOCK_CIRCLE,
            HarnessTab::Progress => icons::CHECKLIST,
            HarnessTab::Plan => icons::DOCUMENT,
        }
    }

    /// The tabs a workstream's lead and its agents open with, in Factory's
    /// launcher order (Agents, PRs, Automations; `l6u`, I:3697-3712).
    pub const WORKSTREAM: [HarnessTab; 3] = [HarnessTab::Agents, HarnessTab::Prs, HarnessTab::Automations];
}

/// A row of the right pane's launchers (the `+` menu and the empty pane):
/// a harness tab, or one of Zeron's own surfaces beside them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LauncherRow {
    Harness(HarnessTab),
    Files,
    Browser,
    Terminal,
    /// Zeron's Diffs: Factory's Review row, which a workstream doesn't offer.
    Diffs,
    /// Zeron's History, which Factory has no row for.
    History,
}

/// The line under a launcher row, as Factory's launcher (`nMd`, R:784876)
/// and the plain session panel describe them: `rightPaneV2Launcher` (`l6u`)
/// in a workstream, `rightPaneToolDescriptions` (`a6u`) elsewhere. Mission
/// Control is Droid 1.0's and has no row in Factory's app.
pub fn launcher_description(row: LauncherRow, workstream: bool) -> Option<&'static str> {
    Some(match (row, workstream) {
        (LauncherRow::Harness(HarnessTab::Mission), _) => return None,
        // A spec opens from its card, not the launcher (`Oi.SpecReview`).
        (LauncherRow::Harness(HarnessTab::Plan), _) => return None,
        (LauncherRow::Harness(HarnessTab::Agents), true) => "Agents the orchestrator delegated",
        (LauncherRow::Harness(HarnessTab::Agents), false) => "Agents working on this workstream",
        (LauncherRow::Harness(HarnessTab::Prs), _) => "Every PR opened by the workstream",
        (LauncherRow::Harness(HarnessTab::Automations), _) => "Scheduled and triggered runs for this workstream",
        (LauncherRow::Harness(HarnessTab::Subagents), _) => "Track this session's subagents",
        (LauncherRow::Harness(HarnessTab::Files), _) => "Workstream files and outputs",
        (LauncherRow::Harness(HarnessTab::Progress), _) => "Where the migration stands",
        (LauncherRow::Files, true) => "Workstream files and outputs",
        (LauncherRow::Files, false) => "Browse the session's workspace",
        (LauncherRow::Browser, true) => "Workstream sites and previews",
        (LauncherRow::Browser, false) => "Preview local and web pages",
        (LauncherRow::Terminal, true) => "A shell on the workstream computer",
        (LauncherRow::Terminal, false) => "A shell on the session computer",
        (LauncherRow::Diffs, false) => "Review the session's code changes",
        (LauncherRow::Diffs, true) | (LauncherRow::History, _) => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_workstream_launcher_describes_its_rows() {
        let ws = |row| launcher_description(row, true);
        assert_eq!(ws(LauncherRow::Harness(HarnessTab::Agents)), Some("Agents the orchestrator delegated"));
        assert_eq!(ws(LauncherRow::Harness(HarnessTab::Prs)), Some("Every PR opened by the workstream"));
        assert_eq!(ws(LauncherRow::Harness(HarnessTab::Automations)), Some("Scheduled and triggered runs for this workstream"));
        assert_eq!(ws(LauncherRow::Files), Some("Workstream files and outputs"));
        assert_eq!(ws(LauncherRow::Browser), Some("Workstream sites and previews"));
        assert_eq!(ws(LauncherRow::Terminal), Some("A shell on the workstream computer"));
    }

    #[test]
    fn a_session_launcher_describes_its_rows() {
        let session = |row| launcher_description(row, false);
        assert_eq!(session(LauncherRow::Harness(HarnessTab::Subagents)), Some("Track this session's subagents"));
        assert_eq!(session(LauncherRow::Files), Some("Browse the session's workspace"));
        assert_eq!(session(LauncherRow::Browser), Some("Preview local and web pages"));
        assert_eq!(session(LauncherRow::Terminal), Some("A shell on the session computer"));
        assert_eq!(session(LauncherRow::Diffs), Some("Review the session's code changes"));
        assert_eq!(launcher_description(LauncherRow::Diffs, true), None, "a workstream has no Review row");
        assert_eq!(session(LauncherRow::Harness(HarnessTab::Mission)), None, "Factory has no Mission Control row");
    }
}
