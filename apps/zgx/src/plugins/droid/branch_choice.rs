//! Daemon: New Workstream's branch choice (findings 5.30 W1, B27a), decided
//! as the Factory desktop app's dialog decides it: the worktree's base and
//! launch fields (`KOo` R:849253, `Vef` prepareSubmit R:1056920), which
//! "Use existing branch" picks it refuses (`onModeChange` R:849504), where
//! the orchestrator starts (`nKd` R:860894), the branch list's search
//! (`rLi` R:168757) and the worktree's slug (`QVi` R:310113). Carried from
//! the GPUI dialog's rules (`crates/ui/src/harness/branch_choice.rs`) with
//! its departures from Factory fixed (5.30 table: 5, 6, a, b, f).
//!
//! The plugin draws; every rule is here (5.4). Its state travels as JSON:
//! the choice as the dialog holds it (`Choice::from_json`), and Droid's
//! `list_git_branches` answer (`Listing::from_json`).

use serde_json::{Value as Json, json};
use unicode_normalization::UnicodeNormalization;

/// `worktreeSessionSetup.useExistingBranchUnavailable` (I:3624).
pub const EXISTING_NEEDS_A_BRANCH: &str =
    "Use existing branch is not available for a new worktree branch. Select an already existing branch instead";
/// `worktreeSessionSetup.cannotOccupyRootBranch` (I:3626).
pub const ROOT_BRANCH: &str = "Worktrees cannot occupy the root branch.";
/// `newMissionDialog.branchSwitchInProgress` (I:1754): Start while a switch runs.
pub const SWITCHING: &str = "The folder is still switching branches. Try again once it has finished.";

/// `sO`, the worktree branch mode (`settings.worktreeBranchModeSelector`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum BranchMode {
    #[default]
    Copy,
    Existing,
}

impl BranchMode {
    pub fn label(self) -> &'static str {
        match self {
            BranchMode::Copy => "Create a branch copy",
            BranchMode::Existing => "Use existing branch",
        }
    }
    pub fn wire(self) -> &'static str {
        match self {
            BranchMode::Copy => "copy",
            BranchMode::Existing => "existing",
        }
    }
    pub fn from_wire(s: &str) -> Option<Self> {
        match s {
            "copy" => Some(BranchMode::Copy),
            "existing" => Some(BranchMode::Existing),
            _ => None,
        }
    }
}

/// A worktree's lifecycle (`RE`); the dialog remembers it, Persistent until
/// changed (`Gef` R:1056821, "mission-worktree-lifecycle").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Lifecycle {
    Ephemeral,
    #[default]
    Persistent,
}

impl Lifecycle {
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
    pub fn wire(self) -> &'static str {
        match self {
            Lifecycle::Ephemeral => "ephemeral",
            Lifecycle::Persistent => "persistent",
        }
    }
    pub fn from_wire(s: &str) -> Option<Self> {
        match s {
            "ephemeral" => Some(Lifecycle::Ephemeral),
            "persistent" => Some(Lifecycle::Persistent),
            _ => None,
        }
    }
}

/// The setup profile picked (`be`): what the launch needs of it.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Profile {
    pub id: String,
    /// It runs a setup script, so Droid gets 300 s instead of 120 (`aGd`).
    pub script: bool,
    /// Its "Initial prompt to Droid" (`worktreeInitialPrompt`).
    pub initial_prompt: Option<String>,
}

/// What the dialog has chosen (the branch selection `qOo` and the atoms).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Choice {
    /// "Run in a worktree".
    pub worktree: bool,
    /// The branch picked as the worktree's base (`baseBranch`, `S`).
    pub base: Option<String>,
    /// That pick came from the origin list (`baseBranchFromOrigin`, `E`).
    pub base_from_origin: bool,
    /// A branch named with "Create branch" (`newBranch`, `w`).
    pub new_branch: Option<String>,
    pub mode: BranchMode,
    pub lifecycle: Lifecycle,
    pub profile: Option<Profile>,
    /// "On session start: Pull from origin" (`xko`).
    pub pull_from_origin: bool,
}

/// A branch checked out in a worktree (`checkedOutBranches`).
#[derive(Debug, Clone, PartialEq)]
pub struct CheckedOut {
    pub branch: String,
    pub path: Option<String>,
    /// Droid's occupied-worktree conflict, when it gave one.
    pub conflict: Option<Json>,
}

/// Droid's `list_git_branches` answer, as the dialog uses it.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Listing {
    pub branches: Vec<String>,
    pub origin_branches: Vec<String>,
    /// The folder's checkout; `None` on a detached HEAD.
    pub current: Option<String>,
    pub default: Option<String>,
    pub checked_out: Vec<CheckedOut>,
    /// The folder is itself a worktree (`ae`, R:849395).
    pub in_worktree: bool,
}

fn text(v: &Json) -> Option<String> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn names(v: &Json) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(Json::as_str).map(str::to_string).collect()
}

impl Listing {
    /// `list_git_branches`' answer; `inWorktree` beside it says the folder
    /// is a worktree.
    pub fn from_json(v: &Json) -> Self {
        Listing {
            branches: names(&v["branches"]),
            origin_branches: names(&v["originBranches"]),
            current: text(&v["currentBranch"]),
            default: text(&v["defaultBranch"]),
            checked_out: v["checkedOutBranches"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|c| {
                    Some(CheckedOut {
                        branch: text(&c["branch"])?,
                        path: text(&c["path"]),
                        conflict: c.get("conflict").filter(|x| !x.is_null()).cloned(),
                    })
                })
                .collect(),
            in_worktree: v["inWorktree"] == true,
        }
    }
}

/// What a change of "Worktree branch" comes to (`onModeChange`).
#[derive(Debug, Clone, PartialEq)]
pub enum Verdict {
    Allowed,
    /// Refused with nothing said (no base yet).
    Refused,
    /// Refused with an error toast.
    Toast(String),
    /// Refused: the branch is another worktree's; its toast offers "Go there".
    GoThere(Json),
}

impl Choice {
    pub fn from_json(v: &Json) -> Self {
        let profile = text(&v["profile"]["id"]).map(|id| Profile {
            id,
            script: v["profile"]["script"] == true,
            initial_prompt: text(&v["profile"]["initialPrompt"]),
        });
        Choice {
            worktree: v["worktree"] == true,
            base: text(&v["base"]),
            base_from_origin: v["baseFromOrigin"] == true,
            new_branch: text(&v["newBranch"]),
            mode: v["mode"].as_str().and_then(BranchMode::from_wire).unwrap_or_default(),
            lifecycle: v["lifecycle"].as_str().and_then(Lifecycle::from_wire).unwrap_or_default(),
            profile,
            pull_from_origin: v["pullFromOrigin"] == true,
        }
    }

    pub fn json(&self) -> Json {
        json!({
            "worktree": self.worktree,
            "base": self.base,
            "baseFromOrigin": self.base_from_origin,
            "newBranch": self.new_branch,
            "mode": self.mode.wire(),
            "lifecycle": self.lifecycle.wire(),
            "profile": self.profile.as_ref().map(|p| json!({ "id": p.id, "script": p.script, "initialPrompt": p.initial_prompt })),
            "pullFromOrigin": self.pull_from_origin,
        })
    }

    /// Turning the worktree on or off starts the pick over (`L`,
    /// `n.clearSelection()`).
    pub fn set_worktree(&mut self, on: bool) {
        if on != self.worktree {
            self.worktree = on;
            self.base = None;
            self.base_from_origin = false;
            self.new_branch = None;
            self.mode = BranchMode::Copy;
        }
    }

    /// The worktree's base (`ge`): the pick, else for a worktree folder its
    /// checkout, else the repository's default branch (Q3).
    pub fn base(&self, l: &Listing) -> Option<String> {
        self.base.clone().or_else(|| {
            if l.in_worktree {
                l.current.clone().or_else(|| l.default.clone())
            } else {
                l.default.clone().or_else(|| l.current.clone())
            }
        })
    }

    /// The branch the trigger shows: in a worktree `newBranch ?? base`, else
    /// the folder's checkout.
    pub fn shown(&self, l: &Listing) -> Option<String> {
        if self.worktree { self.new_branch.clone().or_else(|| self.base(l)) } else { l.current.clone() }
    }

    /// The trigger's accessible words (`branchValue`, `branchValueWorktree`,
    /// `branch`, I:1741-1743).
    pub fn aria(&self, l: &Listing) -> String {
        match self.shown(l) {
            Some(b) if self.worktree => format!("Branch: {b}, in a new worktree"),
            Some(b) => format!("Branch: {b}"),
            None => "Branch".into(),
        }
    }

    /// Where the orchestrator starts (`nKd`, I:1744-1753).
    pub fn location_note(&self, l: &Listing, path: &str, title: &str) -> String {
        if !self.worktree {
            return match &l.current {
                Some(branch) => format!(
                    "The orchestrator starts in {path} on {branch}. Agents on this machine share that checkout."
                ),
                None => format!(
                    "The orchestrator starts in {path} on its current checkout. Agents on this machine share it."
                ),
            };
        }
        let d = self.base(l).or_else(|| l.current.clone());
        let existing = |branch: &str| {
            format!("The orchestrator starts in a new worktree of {path} on {branch}. Agents on this machine share it.")
        };
        let base = match d {
            Some(base) if self.mode == BranchMode::Copy => base,
            d => return existing(d.as_deref().or(self.new_branch.as_deref()).unwrap_or_default()),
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
            None => cut(&format!("droid/{}", slug(title))),
        }
    }

    /// Whether "Worktree branch" may become `to` (`onModeChange`).
    pub fn mode_change(&self, l: &Listing, to: BranchMode) -> Verdict {
        if to == BranchMode::Copy {
            return Verdict::Allowed;
        }
        if self.new_branch.is_some() {
            return Verdict::Toast(EXISTING_NEEDS_A_BRANCH.into());
        }
        let Some(base) = self.base(l) else { return Verdict::Refused };
        if l.default.as_deref() == Some(base.as_str()) {
            return Verdict::Toast(ROOT_BRANCH.into());
        }
        match l.checked_out.iter().find(|c| c.branch == base) {
            Some(CheckedOut { conflict: Some(conflict), .. }) => Verdict::GoThere(conflict.clone()),
            Some(c) => Verdict::Toast(checked_out_elsewhere(c.path.as_deref())),
            None => Verdict::Allowed,
        }
    }

    /// The launch's `worktree` (the engine's `LaunchDroidWorkstream`), as
    /// `KOo`'s prepareSubmit builds `worktreeInitFields`: the branch mode
    /// only for Existing, the base's origin flag only with a base.
    pub fn launch_fields(&self, l: &Listing, title: &str) -> Option<Json> {
        if !self.worktree {
            return None;
        }
        let mut w = json!({ "promptSlug": slug(title), "lifecycle": self.lifecycle.wire() });
        if self.mode == BranchMode::Existing {
            w["branchMode"] = json!(self.mode.wire());
        }
        if let Some(base) = self.base(l) {
            w["baseBranch"] = json!(base);
            if self.base.is_some() && self.base_from_origin {
                w["baseBranchFromOrigin"] = json!(true);
            }
        }
        if let Some(branch) = &self.new_branch {
            w["newBranch"] = json!(branch);
        }
        if let Some(p) = &self.profile {
            w["setupProfileId"] = json!(p.id);
            w["setupScript"] = json!(p.script);
            if let Some(prompt) = &p.initial_prompt {
                w["initialPrompt"] = json!(prompt);
            }
        }
        Some(w)
    }

    /// `pullFromOrigin` on the launch (`Vef` prepareSubmit): a worktree
    /// launch with "Pull from origin" on or a base taken from origin.
    pub fn pull_from_origin(&self) -> bool {
        self.worktree && (self.pull_from_origin || (self.base.is_some() && self.base_from_origin))
    }

    /// `ws_branch_rule`'s answer: the trigger, the base, the note, the list for
    /// `query` (local and, with origin included, origin) and the verdict on
    /// a mode change when one is asked.
    pub fn rule(&self, l: &Listing, path: &str, title: &str, query: &str, mode: Option<BranchMode>) -> Json {
        let shown = self.shown(l);
        let verdict = mode.map(|to| match self.mode_change(l, to) {
            Verdict::Allowed => json!({ "ok": true }),
            Verdict::Refused => json!({ "ok": false }),
            Verdict::Toast(words) => json!({ "ok": false, "toast": words }),
            Verdict::GoThere(conflict) => json!({ "ok": false, "goThere": conflict }),
        });
        json!({
            "branch": shown,
            // (What "Create branch" names as its base, `Luo`.)
            "base": self.base(l),
            "aria": self.aria(l),
            "note": self.location_note(l, path, title),
            "branches": filtered(&l.branches, query, shown.as_deref()),
            "originBranches": filtered(&l.origin_branches, query, None),
            "verdict": verdict,
        })
    }
}

/// The branch list's search (`rLi`): a lowercase contains, untrimmed, the
/// current branch first.
pub fn filtered<'a>(branches: &'a [String], query: &str, current: Option<&str>) -> Vec<&'a str> {
    let query = query.to_lowercase();
    let mut out: Vec<&str> = branches.iter().filter(|b| b.to_lowercase().contains(&query)).map(String::as_str).collect();
    if let Some(at) = current.and_then(|c| out.iter().position(|b| *b == c)) {
        let first = out.remove(at);
        out.insert(0, first);
    }
    out
}

/// `UVi` (R:310087): a branch another worktree has checked out.
pub fn checked_out_elsewhere(path: Option<&str>) -> String {
    let at = path.map(|p| format!(" ({p})")).unwrap_or_default();
    format!("That branch is checked out in another worktree{at}. Open it there, or pick a different branch.")
}

/// The worktree's slug (`QVi`): NFKD, lowercase, runs of anything but
/// a-z0-9 as "-", at most five words padded with session/worktree/task to
/// three, at most 26 characters (`eoa` 32 less "droid/", `foa`).
pub fn slug(title: &str) -> String {
    const MAX: usize = 32 - "droid/".len();
    let folded: String = title.nfkd().collect::<String>().to_lowercase();
    let mut words: Vec<String> = folded
        .split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit()))
        .filter(|w| !w.is_empty())
        .take(5)
        .map(str::to_string)
        .collect();
    let have = words.len();
    words.extend(["session", "worktree", "task"].iter().skip(have.min(3)).take(3usize.saturating_sub(have)).map(|w| w.to_string()));
    let mut out = String::new();
    for word in &words {
        let next = if out.is_empty() { word.clone() } else { format!("{out}-{word}") };
        if next.len() > MAX {
            break;
        }
        out = next;
    }
    if out.is_empty() {
        out = words.first().map(|w| w.chars().take(MAX).collect()).unwrap_or_default();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const POOL: [&str; 4] = ["main", "dev", "feat/a", "wip"];

    fn branch() -> impl Strategy<Value = Option<String>> {
        prop_oneof![Just(None), (0..POOL.len()).prop_map(|i| Some(POOL[i].to_string()))]
    }

    fn listing() -> impl Strategy<Value = Listing> {
        (branch(), branch(), proptest::collection::vec((0..POOL.len(), any::<bool>()), 0..3), any::<bool>()).prop_map(
            |(current, default, held, in_worktree)| Listing {
                branches: POOL.iter().map(|b| b.to_string()).collect(),
                origin_branches: vec![],
                current,
                default,
                checked_out: held
                    .into_iter()
                    .map(|(i, conflict)| CheckedOut {
                        branch: POOL[i].into(),
                        path: Some(format!("C:/wt/{i}")),
                        conflict: conflict.then(|| json!({ "path": format!("C:/wt/{i}") })),
                    })
                    .collect(),
                in_worktree,
            },
        )
    }

    fn choice() -> impl Strategy<Value = Choice> {
        (branch(), any::<bool>(), prop_oneof![Just(None), Just(Some("new-one".to_string()))], any::<bool>(), any::<bool>(), any::<bool>())
            .prop_map(|(base, from_origin, new_branch, existing, persistent, pull)| Choice {
                worktree: true,
                base,
                base_from_origin: from_origin,
                new_branch,
                mode: if existing { BranchMode::Existing } else { BranchMode::Copy },
                lifecycle: if persistent { Lifecycle::Persistent } else { Lifecycle::Ephemeral },
                profile: None,
                pull_from_origin: pull,
            })
    }

    fn title() -> impl Strategy<Value = String> {
        prop_oneof![Just(String::new()), Just("Café déjà vu".to_string()), Just("Ship v2".to_string()), "[ -~À-ÿ]{0,40}"]
    }

    proptest! {
        /// For every choice and listing: the launch and the note name the
        /// same branches; the branch mode is sent iff Existing; "Use existing
        /// branch" never stands on the default branch, a new branch or a
        /// branch another worktree holds; and the slug is Factory's (the
        /// same for a title and its NFKD form, a-z0-9 and "-", 26 at most).
        #[test]
        fn the_launch_the_note_and_the_guard_agree_with_factory(l in listing(), c in choice(), title in title()) {
            let fields = c.launch_fields(&l, &title).unwrap();
            let note = c.location_note(&l, "C:/repo", &title);
            if let Some(base) = fields["baseBranch"].as_str() {
                prop_assert!(note.contains(base), "{note} / {fields}");
            }
            if c.mode == BranchMode::Copy {
                match fields["newBranch"].as_str() {
                    Some(new) => prop_assert!(note.contains(&format!("on {new}")), "{note} / {fields}"),
                    None if !title.trim().is_empty() && fields["baseBranch"].is_string() => {
                        let named = format!("on droid/{}, cut from", fields["promptSlug"].as_str().unwrap());
                        prop_assert!(note.contains(&named), "{note} / {fields}");
                    }
                    None => {}
                }
            }
            prop_assert_eq!(fields.get("branchMode").is_some(), c.mode == BranchMode::Existing);
            prop_assert_eq!(&fields["lifecycle"], c.lifecycle.wire());

            if c.mode_change(&l, BranchMode::Existing) == Verdict::Allowed {
                let base = c.base(&l);
                prop_assert!(c.new_branch.is_none());
                prop_assert!(base.is_some() && base != l.default);
                prop_assert!(!l.checked_out.iter().any(|h| Some(&h.branch) == base.as_ref()));
            }

            let s = slug(&title);
            prop_assert_eq!(&s, &slug(&title.nfkd().collect::<String>()));
            prop_assert!(!s.is_empty() && s.len() <= 26 && s.chars().all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-'), "{}", s);
        }
    }
}
