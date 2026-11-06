//! The Worktrees settings page's rules, decided as the Factory desktop app's:
//! setup profiles (`Z$o`, R:1036070), the managed worktree list (`Xqu`,
//! R:1035440) and what the delete dialog says (`okc`, R:629830). The page
//! draws them (`worktrees_page`).
use serde_json::{Value, json};

/// Where the ephemeral limit may go (`tEo`, `nEo`, R:655248).
pub const LIMIT_MIN: u64 = 1;
pub const LIMIT_MAX: u64 = 100;
/// Droid's limit when none is saved (`TRi`, R:106690).
pub const LIMIT_DEFAULT: u64 = 15;
/// Where shared profiles are committed (`rWu`, R:1035981).
pub const SHARED_DIRECTORY: &str = ".factory/worktree-setups/";

/// A setup profile as `daemon.list_worktree_setup_profiles` lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub script: String,
    pub initial_prompt: String,
    pub cleanup_script: String,
    /// Committed to the repository, so read-only here (`dbe`, R:1036067).
    pub shared: bool,
}

pub fn profiles(list: &Value) -> Vec<Profile> {
    let text = |p: &Value, key: &str| p[key].as_str().unwrap_or_default().to_owned();
    list["profiles"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| {
            Some(Profile {
                id: p["id"].as_str()?.to_owned(),
                name: p["name"].as_str()?.to_owned(),
                script: text(p, "script"),
                initial_prompt: text(p, "initialPrompt"),
                cleanup_script: text(p, "cleanupScript"),
                shared: p["source"].as_str() == Some("repository"),
            })
        })
        .collect()
}

/// Why a profile can't be saved yet (`w`, R:630420).
pub fn save_blocker(name: &str, contents: [&str; 3]) -> Option<&'static str> {
    if name.trim().is_empty() {
        Some("Profile name required")
    } else if contents.iter().all(|c| c.trim().is_empty()) {
        Some("A setup script, an initial prompt, or a cleanup script is required")
    } else {
        None
    }
}

/// What saving a profile sends (`K`, R:1036136): empty fields are left out.
pub fn save_params(cwd: &str, id: Option<&str>, name: &str, contents: [&str; 3]) -> Value {
    let mut params = json!({ "cwd": cwd, "name": name.trim() });
    for (key, value) in ["script", "initialPrompt", "cleanupScript"].into_iter().zip(contents) {
        let value = value.trim();
        if !value.is_empty() {
            params[key] = json!(value);
        }
    }
    if let Some(id) = id {
        params["profileId"] = json!(id);
    }
    params
}

/// A profile as Copy puts it on the clipboard: the file a person could commit
/// (`Gqu`, R:1035008; `zqu` names the keys and their order).
pub fn profile_yaml(profile: &Profile) -> String {
    let fields = [
        ("name", &profile.name),
        ("script", &profile.script),
        ("initial_prompt", &profile.initial_prompt),
        ("cleanup_script", &profile.cleanup_script),
    ];
    let mut out = String::new();
    for (key, value) in fields {
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        if value.contains('\n') {
            out.push_str(key);
            out.push_str(": |-\n");
            for line in value.lines() {
                if !line.is_empty() {
                    out.push_str("  ");
                    out.push_str(line);
                }
                out.push('\n');
            }
        } else {
            out.push_str(key);
            out.push_str(": ");
            out.push_str(&yaml_scalar(value));
            out.push('\n');
        }
    }
    out
}

/// One line of YAML: plain unless plain would read as something else.
fn yaml_scalar(value: &str) -> String {
    const LEADING: &[char] = &['!', '&', '*', '-', '?', '|', '>', '@', '`', '"', '\'', '#', '%', '{', '}', '[', ']', ',', ':', '~'];
    let reads_otherwise = value.starts_with(LEADING)
        || value.contains(": ")
        || value.contains(" #")
        || value.ends_with(':')
        || value.parse::<f64>().is_ok()
        || matches!(value.to_ascii_lowercase().as_str(), "true" | "false" | "null" | "yes" | "no" | "on" | "off");
    if reads_otherwise {
        format!("'{}'", value.replace('\'', "''"))
    } else {
        value.to_owned()
    }
}

/// A worktree Droid's daemon made (`daemon.list_managed_worktrees`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Managed {
    pub path: String,
    pub repo_root: String,
    pub branch: Option<String>,
    /// `(session id, title)`.
    pub sessions: Vec<(String, String)>,
    /// What a persistent one is called (`$ut`, `n$n`, `_at`, R:1035440): the
    /// repository, with the worktree's folder in brackets.
    pub project_name: Option<String>,
}

/// One repository's worktrees (`B`, R:1035530).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Repo {
    pub root: String,
    pub ephemeral: Vec<Managed>,
    pub persistent: Vec<Managed>,
}

fn base_name(path: &str) -> &str {
    path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or(path)
}

/// Grouped by repository; repositories and worktrees sorted by path (`tWu`,
/// `eWu`, `Zqu`).
pub fn managed_repos(list: &Value) -> Vec<Repo> {
    let mut repos: Vec<Repo> = Vec::new();
    for worktree in list["worktrees"].as_array().into_iter().flatten() {
        let (Some(path), Some(root)) = (worktree["path"].as_str(), worktree["repoRoot"].as_str()) else {
            continue;
        };
        let ephemeral = worktree["lifecycle"].as_str() == Some("ephemeral");
        let managed = Managed {
            path: path.to_owned(),
            repo_root: root.to_owned(),
            branch: worktree["branch"].as_str().map(str::to_owned),
            sessions: worktree["sessions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|s| Some((s["sessionId"].as_str()?.to_owned(), s["title"].as_str()?.to_owned())))
                .collect(),
            project_name: (!ephemeral).then(|| format!("{} ({})", base_name(root), base_name(path))),
        };
        let ix = match repos.iter().position(|r| r.root == root) {
            Some(ix) => ix,
            None => {
                repos.push(Repo { root: root.to_owned(), ..Repo::default() });
                repos.len() - 1
            }
        };
        if ephemeral {
            repos[ix].ephemeral.push(managed);
        } else {
            repos[ix].persistent.push(managed);
        }
    }
    repos.sort_by(|a, b| a.root.cmp(&b.root));
    for repo in &mut repos {
        repo.ephemeral.sort_by(|a, b| a.path.cmp(&b.path));
        repo.persistent.sort_by(|a, b| a.path.cmp(&b.path));
    }
    repos
}

/// What `daemon.inspect_worktree_deletion` found.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Inspection {
    pub branch: Option<String>,
    pub changed_files: u64,
    pub additions: u64,
    pub deletions: u64,
    pub untracked_files: u64,
    pub pull_request: Option<String>,
    pub has_remote_branch: bool,
    pub remote_refs_stale: bool,
}

pub fn inspection(answer: &Value) -> Inspection {
    let count = |key: &str| answer[key].as_u64().unwrap_or(0);
    Inspection {
        branch: answer["branch"].as_str().map(str::to_owned),
        changed_files: count("changedFiles"),
        additions: count("additions"),
        deletions: count("deletions"),
        untracked_files: count("untrackedFiles"),
        pull_request: answer["pullRequest"]["state"].as_str().map(str::to_owned),
        // `he = L?.hasRemoteBranch ?? !0`, R:1055296.
        has_remote_branch: answer["hasRemoteBranch"].as_bool().unwrap_or(true),
        remote_refs_stale: answer["remoteRefsStale"].as_bool().unwrap_or(false),
    }
}

/// The delete dialog's first line (`L`, `CUu`, R:629865).
pub fn archive_warning(sessions: usize) -> String {
    match sessions {
        0 => "Deleting this worktree will also archive all associated sessions.".into(),
        1 => "Deleting this worktree will also archive 1 associated session.".into(),
        n => format!("Deleting this worktree will also archive {n} associated sessions."),
    }
}

/// The dialog's warning lines under "Warning: this worktree has" (`K`,
/// R:629930): changed files show only when no line counts do.
pub fn work_lines(found: &Inspection) -> Vec<String> {
    let mut lines = Vec::new();
    if found.additions > 0 || found.deletions > 0 {
        lines.push(format!("+{} -{} uncommitted changes", found.additions, found.deletions));
    } else if found.changed_files > 0 {
        lines.push(counted(found.changed_files, "changed file"));
    }
    if found.untracked_files > 0 {
        lines.push(counted(found.untracked_files, "untracked file"));
    }
    lines
}

fn counted(count: u64, noun: &str) -> String {
    match count {
        1 => format!("1 {noun}"),
        n => format!("{n} {noun}s"),
    }
}

/// How a pull request reads beside "Delete origin branch" (`ikc`).
pub fn pull_request_label(state: &str) -> Option<&'static str> {
    match state {
        "open" => Some("PR open"),
        "merged" => Some("PR merged"),
        "closed" => Some("PR closed"),
        _ => None,
    }
}

/// A finished cleanup: which warning it leaves (`ee`, R:1055235).
pub fn cleanup_warning(result: &Value) -> Option<String> {
    if result["worktreeRemoved"].as_bool() == Some(true) {
        let warnings: Vec<&str> = result["warnings"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        (!warnings.is_empty()).then(|| format!("Worktree deleted with warnings: {}", warnings.join(" ")))
    } else if result["preservedReason"].as_str() == Some("uncommitted_changes") {
        Some("Worktree was kept: it holds uncommitted changes. Commit or stash them, or remove it with git worktree remove --force.".into())
    } else {
        Some("Worktree could not be removed. Remove it manually with git worktree remove.".into())
    }
}

/// The sessions a cleanup archived.
pub fn archived_sessions(result: &Value) -> Vec<String> {
    result["archivedSessionIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|id| id.as_str().map(str::to_owned))
        .collect()
}

/// The limit a draft commits, when it's one (`r`, `commit`, `ONd`, R:797610).
pub fn valid_limit(draft: &str) -> Option<u64> {
    draft.trim().parse::<u64>().ok().filter(|n| (LIMIT_MIN..=LIMIT_MAX).contains(n))
}

/// The default directory's row (`Vqu`, `Thn`, R:797467): the last folder of
/// Droid's home, under `~`.
pub fn default_directory(defaults: &Value) -> String {
    let home = defaults["specSavePresets"]["userFactoryDir"]
        .as_str()
        .and_then(|dir| dir.rsplit(['/', '\\']).find(|p| !p.is_empty()))
        .unwrap_or(".factory");
    format!("~/{home}/worktrees")
}

/// A saved custom directory: none when it's the default (`h`, R:1035030).
pub fn custom_directory(defaults: &Value) -> Option<String> {
    let saved = defaults["worktreeDirectory"].as_str().filter(|s| !s.is_empty())?;
    (saved != default_directory(defaults)).then(|| saved.to_owned())
}

/// Whether the organization manages `key` (`jm`, R:797457).
pub fn managed_setting(defaults: &Value, key: &str) -> bool {
    defaults["management"][key]["disabled"].as_bool().unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(script: &str, prompt: &str, cleanup: &str) -> Profile {
        Profile {
            id: "1".into(),
            name: "Node install".into(),
            script: script.into(),
            initial_prompt: prompt.into(),
            cleanup_script: cleanup.into(),
            shared: false,
        }
    }

    #[test]
    fn a_profile_needs_a_name_and_something_to_do() {
        assert_eq!(save_blocker(" ", ["x", "", ""]), Some("Profile name required"));
        assert_eq!(
            save_blocker("n", [" ", "", ""]),
            Some("A setup script, an initial prompt, or a cleanup script is required")
        );
        assert_eq!(save_blocker("n", ["", "", "x"]), None);
    }

    #[test]
    fn saving_leaves_out_empty_fields_and_names_an_edit() {
        assert_eq!(
            save_params("/r", None, " n ", ["npm ci", " ", ""]),
            json!({"cwd": "/r", "name": "n", "script": "npm ci"})
        );
        assert_eq!(save_params("/r", Some("9"), "n", ["", "", "x"])["profileId"], "9");
    }

    #[test]
    fn copy_writes_the_file_a_person_could_commit() {
        assert_eq!(
            profile_yaml(&profile("set -e\n\nnpm ci\n", "", "docker: down")),
            "name: Node install\nscript: |-\n  set -e\n\n  npm ci\ncleanup_script: 'docker: down'\n"
        );
    }

    #[test]
    fn repository_profiles_are_shared_and_the_rest_are_local() {
        let list = json!({"profiles": [
            {"id": "a", "name": "A", "source": "repository", "script": "x"},
            {"id": "b", "name": "B", "source": "local"},
            {"id": "c", "name": "C"},
        ]});
        let shared: Vec<bool> = profiles(&list).iter().map(|p| p.shared).collect();
        assert_eq!(shared, [true, false, false]);
    }

    #[test]
    fn worktrees_group_by_repository_in_path_order() {
        let list = json!({"worktrees": [
            {"path": "/w/z", "repoRoot": "/b", "lifecycle": "ephemeral", "sessions": []},
            {"path": "/w/c", "repoRoot": "/a", "lifecycle": "persistent", "sessions": [{"sessionId": "s", "title": "T", "updatedAt": 1}]},
            {"path": "/w/a", "repoRoot": "/b", "lifecycle": "ephemeral", "sessions": []},
        ]});
        let repos = managed_repos(&list);
        assert_eq!(repos.iter().map(|r| r.root.as_str()).collect::<Vec<_>>(), ["/a", "/b"]);
        assert_eq!(repos[1].ephemeral[0].path, "/w/a");
        assert_eq!(repos[0].persistent[0].project_name.as_deref(), Some("a (c)"));
        assert_eq!(repos[0].persistent[0].sessions[0].1, "T");
    }

    #[test]
    fn the_dialog_names_the_work_a_delete_takes() {
        let mut found = Inspection { changed_files: 2, untracked_files: 1, ..Inspection::default() };
        assert_eq!(work_lines(&found), ["2 changed files", "1 untracked file"]);
        found.additions = 3;
        assert_eq!(work_lines(&found), ["+3 -0 uncommitted changes", "1 untracked file"]);
        assert_eq!(archive_warning(0), "Deleting this worktree will also archive all associated sessions.");
        assert_eq!(archive_warning(1), "Deleting this worktree will also archive 1 associated session.");
    }

    #[test]
    fn a_cleanup_warns_only_about_what_went_wrong() {
        assert_eq!(cleanup_warning(&json!({"worktreeRemoved": true, "warnings": []})), None);
        assert_eq!(
            cleanup_warning(&json!({"worktreeRemoved": true, "warnings": ["a", "b"]})).as_deref(),
            Some("Worktree deleted with warnings: a b")
        );
        assert!(cleanup_warning(&json!({"worktreeRemoved": false, "preservedReason": "uncommitted_changes"})).unwrap().starts_with("Worktree was kept"));
        assert!(cleanup_warning(&json!({"worktreeRemoved": false})).unwrap().starts_with("Worktree could not"));
    }

    #[test]
    fn the_limit_stays_in_range() {
        assert_eq!(valid_limit("100"), Some(100));
        assert_eq!(valid_limit("0"), None);
        assert_eq!(valid_limit("101"), None);
        assert_eq!(valid_limit("1.5"), None);
    }

    #[test]
    fn the_default_directory_is_not_a_custom_one() {
        let defaults = json!({"specSavePresets": {"userFactoryDir": "C:\\Users\\me\\.factory"}, "worktreeDirectory": "~/.factory/worktrees"});
        assert_eq!(default_directory(&defaults), "~/.factory/worktrees");
        assert_eq!(custom_directory(&defaults), None);
        assert_eq!(custom_directory(&json!({"worktreeDirectory": "D:\\w"})).as_deref(), Some("D:\\w"));
    }
}
