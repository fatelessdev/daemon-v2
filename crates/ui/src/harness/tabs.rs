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
    /// A workstream's pull requests.
    Prs,
    /// A session's subagents.
    Subagents,
    /// A workstream's automations (rank 44).
    Automations,
}

impl HarnessTab {
    pub fn label(self) -> &'static str {
        match self {
            HarnessTab::Mission => "Mission",
            HarnessTab::Agents => super::workstream_prs::AGENTS_TAB,
            HarnessTab::Prs => super::workstream_prs::TAB,
            HarnessTab::Subagents => super::subagents::TITLE,
            HarnessTab::Automations => "Automations",
        }
    }

    /// Its row's element id in the right pane's launchers.
    pub fn id(self) -> &'static str {
        match self {
            HarnessTab::Mission => "harness-tab-mission",
            HarnessTab::Agents => "harness-tab-agents",
            HarnessTab::Prs => "harness-tab-prs",
            HarnessTab::Subagents => "harness-tab-subagents",
            HarnessTab::Automations => "harness-tab-automations",
        }
    }

    /// Factory's Lucide icon for it, from Zeron's set.
    pub fn icon(self) -> &'static str {
        match self {
            HarnessTab::Mission => icons::CHECKLIST,
            HarnessTab::Agents => icons::USERS_GROUP_ROUNDED,
            HarnessTab::Prs => icons::PULL_REQUEST,
            HarnessTab::Subagents => icons::BOT,
            HarnessTab::Automations => icons::CLOCK_CIRCLE,
        }
    }

    /// The tabs a workstream's lead and its agents open with, in Factory's
    /// launcher order (Agents, PRs, Automations; `l6u`, I:3697-3712).
    pub const WORKSTREAM: [HarnessTab; 3] = [HarnessTab::Agents, HarnessTab::Prs, HarnessTab::Automations];
}
