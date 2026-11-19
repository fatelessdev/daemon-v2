//! New Workstream's branch choice, decided as the Factory desktop app's:
//! where the orchestrator starts (`nKd`, R:860892), what a worktree may not do
//! (`worktreeSessionSetup`, I:3624), and how a failed switch reads (`xHd`,
//! R:843922). The form draws it (`shell/workstream_branch.rs`).
use serde_json::{Value, json};

use super::workstreams::worktree_branch;

/// `settings.worktreeBranchModeSelector`: how a worktree uses the chosen
/// branch (`WorktreeBranchMode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum BranchMode {
    #[default]
    Copy,
    Existing,
}

impl BranchMode {
    pub const ALL: [BranchMode; 2] = [BranchMode::Copy, BranchMode::Existing];

    pub fn label(self) -> &'static str {
        match self {
            BranchMode::Copy => "Create a branch copy",
            BranchMode::Existing => "Use existing branch",
        }
    }

    fn wire(self) -> &'static str {
        match self {
            BranchMode::Copy => "copy",
            BranchMode::Existing => "existing",
        }
    }
}

/// A worktree's lifecycle (`settings.worktreeControls.lifecycleOption`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Lifecycle {
    #[default]
    Ephemeral,
    Persistent,
}

impl Lifecycle {
    pub const ALL: [Lifecycle; 2] = [Lifecycle::Ephemeral, Lifecycle::Persistent];

    pub fn label(self) -> &'static str {
        match self {
            Lifecycle::Ephemeral => "Ephemeral",
            Lifecycle::Persistent => "Persistent",
        }
    }

    pub fn tooltip(self) -> &'static str {
        match self {
            Lifecycle::Ephemeral => "Single-session worktrees that are cleaned up automatically.",
            Lifecycle::Persistent => "Multi-session worktrees that can only be deleted manually.",
        }
    }

    fn wire(self) -> &'static str {
        match self {
            Lifecycle::Ephemeral => "ephemeral",
            Lifecycle::Persistent => "persistent",
        }
    }
}

/// What the form has chosen for the folder.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Choice {
    /// The branch the folder has checked out; `None` on a detached HEAD.
    pub current: Option<String>,
    /// The branch picked for a worktree; the current one until then.
    pub base: Option<String>,
    /// A new branch the worktree gets (`worktreeNewBranch`).
    pub new_branch: Option<String>,
    pub mode: BranchMode,
    pub lifecycle: Lifecycle,
    pub profile: Option<String>,
    pub worktree: bool,
}

impl Choice {
    /// The trigger's words: what the workstream will be on.
    pub fn label(&self) -> Option<&str> {
        if self.worktree {
            self.new_branch.as_deref().or(self.base.as_deref()).or(self.current.as_deref())
        } else {
            self.current.as_deref()
        }
    }

    /// `n.clearSelection()`: running in a worktree or not starts the pick over.
    pub fn set_worktree(&mut self, on: bool) {
        self.worktree = on;
        self.base = None;
        self.new_branch = None;
        self.mode = BranchMode::Copy;
    }

    /// Where the orchestrator starts (`nKd`).
    pub fn location_note(&self, path: &str, title: &str) -> String {
        if !self.worktree {
            return match &self.current {
                Some(branch) => format!(
                    "The orchestrator starts in {path} on {branch}. Agents on this machine share that checkout."
                ),
                None => format!(
                    "The orchestrator starts in {path} on its current checkout. Agents on this machine share it."
                ),
            };
        }
        let base = self.base.as_deref().or(self.current.as_deref());
        let existing = |branch: &str| {
            format!("The orchestrator starts in a new worktree of {path} on {branch}. Agents on this machine share it.")
        };
        let Some(base) = base.filter(|_| self.mode == BranchMode::Copy) else {
            return existing(base.or(self.new_branch.as_deref()).unwrap_or_default());
        };
        let cut = |branch: &str| {
            format!(
                "The orchestrator starts in a new worktree of {path} on {branch}, cut from {base}. Agents on this machine share it."
            )
        };
        match &self.new_branch {
            Some(branch) => cut(branch),
            None if title.trim().is_empty() => format!(
                "The orchestrator starts in a new worktree of {path}, cut from {base} on a branch named after the workstream. Agents on this machine share it."
            ),
            None => cut(&worktree_branch(title)),
        }
    }

    /// Why this worktree can't start (`worktreeSessionSetup`, I:3624-3627).
    pub fn refusal(&self) -> Option<&'static str> {
        if !self.worktree || self.mode != BranchMode::Existing {
            return None;
        }
        if self.new_branch.is_some() {
            return Some(
                "Use existing branch is not available for a new worktree branch. Select an already existing branch instead",
            );
        }
        let chosen = self.base.as_deref().or(self.current.as_deref());
        (chosen.is_some() && chosen == self.current.as_deref()).then_some("Worktrees cannot occupy the root branch.")
    }

    /// `worktreeInitFields` (`Pko`, R:720079) as the launch sends them.
    pub fn launch_fields(&self, title: &str) -> Option<Value> {
        self.worktree.then(|| {
            json!({
                "baseBranch": self.base.as_deref().or(self.current.as_deref()),
                "promptSlug": worktree_branch(title).trim_start_matches("droid/"),
                "branchMode": self.mode.wire(),
                "newBranch": self.new_branch,
                "lifecycle": self.lifecycle.wire(),
                "setupProfileId": self.profile,
            })
        })
    }
}

/// `daemon.list_git_branches`, as the form uses it.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Listing {
    pub branches: Vec<String>,
    pub current: Option<String>,
}

pub fn listing(value: &Value) -> Listing {
    Listing {
        branches: value["branches"]
            .as_array()
            .map(|list| list.iter().filter_map(Value::as_str).map(str::to_owned).collect())
            .unwrap_or_default(),
        current: value["currentBranch"].as_str().map(str::to_owned),
    }
}

/// The branches the picker's search leaves.
pub fn filtered<'a>(branches: &'a [String], search: &str) -> Vec<&'a str> {
    let search = search.trim().to_lowercase();
    branches
        .iter()
        .filter(|branch| search.is_empty() || branch.to_lowercase().contains(&search))
        .map(String::as_str)
        .collect()
}

/// A failed switch in Factory's words (`xHd`, `gitBranches.failures`); its
/// own text when none fits.
pub fn failure_message(error: &str) -> String {
    let lower = error.to_lowercase();
    let has = |needles: &[&str]| needles.iter().any(|n| lower.contains(n));
    if has(&["would be overwritten", "would be removed"]) {
        "Files in the working tree still block this switch. Commit, stash, or move them, then try again.".into()
    } else if has(&["unmerged files", "you need to resolve your current index"]) {
        "This repository has unresolved merge conflicts. Resolve them before switching branches.".into()
    } else if has(&["already exists"]) {
        "That branch already exists. Switch to it instead of creating it.".into()
    } else if has(&["branch not found", "did not match any file", "unknown revision", "invalid reference"]) {
        "That branch no longer exists in this repository.".into()
    } else if has(&["invalid branch name", "is not a valid branch name"]) {
        "Git does not accept that branch name.".into()
    } else if has(&["index.lock", "another git process"]) {
        "Another git process is running in this repository. Wait for it to finish and try again.".into()
    } else if has(&["not a git repository"]) {
        "This working directory is not a git repository.".into()
    } else {
        format!("Failed to switch branches: {error}")
    }
}

/// `sessionsAffectedWarning`, I:17193.
pub fn sessions_warning(count: usize, branch: &str) -> String {
    let lead = if count == 1 {
        format!("Warning: there is {count} session currently running")
    } else {
        format!("Warning: there are {count} sessions currently running")
    };
    format!(
        "{lead} that would be affected by switching branches. Switching to {branch} will change the working directory's branch for those sessions."
    )
}

/// `filesChanged`, `untrackedFiles` (I:17226-17228), the parts that aren't zero.
pub fn change_counts(changed: u64, untracked: u64) -> String {
    let mut parts = Vec::new();
    if changed > 0 {
        parts.push(format!("{changed} {}", if changed == 1 { "file changed" } else { "files changed" }));
    }
    if untracked > 0 {
        parts.push(format!("{untracked} {}", if untracked == 1 { "untracked file" } else { "untracked files" }));
    }
    parts.join(", ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn choice(worktree: bool) -> Choice {
        Choice { current: Some("main".into()), worktree, ..Choice::default() }
    }

    #[test]
    fn the_note_says_where_the_orchestrator_starts_in_factorys_five_cases() {
        assert_eq!(
            choice(false).location_note("~/app", "x"),
            "The orchestrator starts in ~/app on main. Agents on this machine share that checkout."
        );
        assert_eq!(
            Choice::default().location_note("~/app", "x"),
            "The orchestrator starts in ~/app on its current checkout. Agents on this machine share it."
        );
        assert!(choice(true).location_note("~/app", "  ").contains("cut from main on a branch named after the workstream"));
        assert!(choice(true).location_note("~/app", "Fix login bug").contains("on droid/fix-login-bug, cut from main"));
        let new_branch = Choice { new_branch: Some("feat".into()), ..choice(true) };
        assert!(new_branch.location_note("~/app", "x").contains("on feat, cut from main"));
        let existing = Choice { base: Some("dev".into()), mode: BranchMode::Existing, ..choice(true) };
        assert_eq!(
            existing.location_note("~/app", "x"),
            "The orchestrator starts in a new worktree of ~/app on dev. Agents on this machine share it."
        );
    }

    #[test]
    fn an_existing_branch_worktree_refuses_what_factory_refuses() {
        let root = Choice { mode: BranchMode::Existing, ..choice(true) };
        assert_eq!(root.refusal(), Some("Worktrees cannot occupy the root branch."));
        let other = Choice { base: Some("dev".into()), ..root.clone() };
        assert_eq!(other.refusal(), None);
        let new = Choice { new_branch: Some("feat".into()), ..root };
        assert!(new.refusal().unwrap().starts_with("Use existing branch is not available"));
        assert_eq!(Choice { mode: BranchMode::Existing, ..choice(false) }.refusal(), None);
    }

    #[test]
    fn turning_the_worktree_on_or_off_starts_the_pick_over() {
        let mut c = Choice { base: Some("dev".into()), new_branch: Some("feat".into()), mode: BranchMode::Existing, ..choice(true) };
        c.set_worktree(false);
        assert_eq!((c.base.clone(), c.new_branch.clone(), c.mode), (None, None, BranchMode::Copy));
        assert_eq!(c.label(), Some("main"));
    }

    #[test]
    fn the_launch_sends_only_a_worktrees_fields() {
        assert_eq!(choice(false).launch_fields("x"), None);
        let fields = Choice { base: Some("dev".into()), profile: Some("p".into()), lifecycle: Lifecycle::Persistent, ..choice(true) }
            .launch_fields("Fix login bug")
            .unwrap();
        assert_eq!(fields["baseBranch"], "dev");
        assert_eq!(fields["promptSlug"], "fix-login-bug");
        assert_eq!(fields["branchMode"], "copy");
        assert_eq!(fields["lifecycle"], "persistent");
        assert_eq!(fields["setupProfileId"], "p");
    }

    #[test]
    fn a_failed_switch_reads_in_factorys_words() {
        assert!(failure_message("error: local changes would be overwritten by checkout").starts_with("Files in the working tree"));
        assert!(failure_message("a branch named 'x' already exists").starts_with("That branch already exists"));
        assert!(failure_message("Unable to create index.lock").starts_with("Another git process"));
        assert_eq!(failure_message("boom"), "Failed to switch branches: boom");
    }

    #[test]
    fn the_warning_and_counts_agree_with_their_numbers() {
        assert!(sessions_warning(1, "dev").starts_with("Warning: there is 1 session"));
        assert!(sessions_warning(2, "dev").starts_with("Warning: there are 2 sessions"));
        assert_eq!(change_counts(1, 2), "1 file changed, 2 untracked files");
        assert_eq!(change_counts(0, 0), "");
    }

    #[test]
    fn the_search_narrows_the_branches() {
        let branches = vec!["main".to_owned(), "feat/Login".to_owned()];
        assert_eq!(filtered(&branches, "login"), ["feat/Login"]);
        assert_eq!(filtered(&branches, " ").len(), 2);
        let parsed = listing(&json!({"branches": ["a"], "currentBranch": null}));
        assert_eq!(parsed, Listing { branches: vec!["a".into()], current: None });
    }
}
