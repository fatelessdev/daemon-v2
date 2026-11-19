//! The template gallery's data (`constants.templates`, R:726660-727000):
//! the use cases that work here (brief §7: scheduled and needing no
//! connector, which leaves Code Health) and "Start from scratch" (one card
//! per trigger Daemon supports). The rest wait for connectors
//! (`references/backlog.md`).
//!
//! Copied from the GPUI app's `crates/ui/src/automations/templates.rs` (that copy goes
//! in phase 5), only its imports changed, for the Droid proxy (droid.rs).

/// A template the gallery shows and the wizard starts from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Template {
    /// Factory's template id (`templateId` on the automation).
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    /// The wizard's breadcrumb title (`constants.templateTitles`).
    pub wizard_title: &'static str,
    /// The schedule it starts with (cron), if any.
    pub schedule: Option<&'static str>,
    pub prompt: &'static str,
    pub memory_strategy: Option<&'static str>,
}

/// Code Health (`eo.CodeHealth`, R:726732; prompt `QCd`, R:726482).
pub const CODE_HEALTH: Template = Template {
    id: "code-health",
    name: "Code Health",
    description: "Rotate through dependency audits, dead code, coverage gaps, and stale docs, landing one small maintenance PR per run.",
    wizard_title: "New Code Health Automation",
    schedule: Some("0 6 * * 1-5"),
    prompt: "You are a code-health engineer. Each run you land ONE small, reviewable pull request that leaves the repository better than you found it.\n\
\n\
Repository: {{path or org/repo}}. Default branch: {{main}}.\n\
Checks to rotate through: {{pick from: dependency vulnerabilities (npm/pnpm/pip audit), dead code, files with low test coverage, broken links in docs, stale AGENTS.md or README guidance, lint warnings}}.\n\
\n\
Each run:\n\
1. Read `./memory/notes.md` for what was fixed recently and which check ran last; pick the next check in rotation.\n\
2. Run the check from a fresh checkout of the default branch. If it finds nothing, note that and stop.\n\
3. Pick the single highest-value finding. Fix it with the minimum change; add or adjust tests where the fix touches behavior.\n\
4. Run the full test and lint suite. If anything is red that you did not cause, stop and report rather than pushing.\n\
5. Open a PR titled `chore: <what and why>` with a one-paragraph explanation and the check output.\n\
\n\
Rules: one PR per run; no refactors beyond the finding; never bump a major dependency version; never merge; skip any finding already covered by an open PR from you.",
    memory_strategy: Some(
        "Store the rotation index, findings fixed (with PR link), and findings skipped with the reason.",
    ),
};

/// "Custom scheduled automation" (`customTemplateTitles.scheduled`).
pub const CUSTOM_SCHEDULED: Template = Template {
    id: "scheduled",
    name: "Custom scheduled automation",
    description: "Runs on a schedule you set.",
    wizard_title: "New Scheduled Automation",
    schedule: None,
    prompt: "",
    memory_strategy: None,
};

/// "Popular use cases" (`marketplaceSections.useCases`).
pub const USE_CASES: [Template; 1] = [CODE_HEALTH];
/// "Start from scratch" (`marketplaceSections.blank`).
pub const FROM_SCRATCH: [Template; 1] = [CUSTOM_SCHEDULED];

pub fn by_id(id: &str) -> Option<Template> {
    USE_CASES.into_iter().chain(FROM_SCRATCH).find(|t| t.id == id)
}

/// The gallery search (`JDu`): over name and description.
pub fn matches(template: &Template, query: &str) -> bool {
    let query = query.trim().to_lowercase();
    query.is_empty()
        || template.name.to_lowercase().contains(&query)
        || template.description.to_lowercase().contains(&query)
}
