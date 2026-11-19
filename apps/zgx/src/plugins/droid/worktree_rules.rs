//! Daemon: the Worktrees settings page's rules (findings 5.30 W2, B27d),
//! decided as the Factory desktop app's (`Z$o` R:1036074, the limit's
//! `ONd` R:797608, the profile editor `akc` R:630405): setup profiles,
//! what a save sends and when it may, the file Copy puts on the clipboard,
//! and the ephemeral limit. Carried from the GPUI page's rules
//! (`crates/ui/src/harness/worktree_rules.rs`); its directory rules are
//! gone: on zgx Droid's worktrees go in Zeron's folder (5.30 Q8, option C).

use serde_json::{Value as Json, json};

/// Where the ephemeral limit may go (`tEo`, `nEo`, R:655248).
pub const LIMIT_MIN: u64 = 1;
pub const LIMIT_MAX: u64 = 100;
/// Droid's limit when none is saved (`TRi`, R:106690).
pub const LIMIT_DEFAULT: u64 = 15;
/// `settings.worktreeSetupProfileModal.profileNameRequired` (I:17360).
pub const NAME_REQUIRED: &str = "Profile name required";
/// `settings.worktreeSetupProfileModal.contentRequired` (I:17361).
pub const CONTENT_REQUIRED: &str = "A setup script, an initial prompt, or a cleanup script is required";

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

impl Profile {
    pub fn from_json(p: &Json) -> Option<Self> {
        let text = |key: &str| p[key].as_str().unwrap_or_default().to_owned();
        Some(Profile {
            id: p["id"].as_str()?.to_owned(),
            name: p["name"].as_str()?.to_owned(),
            script: text("script"),
            initial_prompt: text("initialPrompt"),
            cleanup_script: text("cleanupScript"),
            shared: p["source"].as_str() == Some("repository"),
        })
    }
}

pub fn profiles(list: &Json) -> Vec<Profile> {
    list["profiles"].as_array().into_iter().flatten().filter_map(Profile::from_json).collect()
}

/// Why a profile can't be saved yet (`w`, R:630420): Save stays off and
/// says this.
pub fn save_blocker(name: &str, contents: [&str; 3]) -> Option<&'static str> {
    if name.trim().is_empty() {
        Some(NAME_REQUIRED)
    } else if contents.iter().all(|c| c.trim().is_empty()) {
        Some(CONTENT_REQUIRED)
    } else {
        None
    }
}

/// What saving a profile sends (`K`, R:1036136): empty fields are left out.
pub fn save_params(cwd: &str, id: Option<&str>, name: &str, contents: [&str; 3]) -> Json {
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

/// A profile as Copy puts it on the clipboard: the file a person could
/// commit (`Gqu`, R:1035008; `zqu` names the keys and their order).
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
    if reads_otherwise { format!("'{}'", value.replace('\'', "''")) } else { value.to_owned() }
}

/// The limit a typed value commits, when it's one (`ONd`'s `r`): a whole
/// number from 1 to 100; anything else goes back and sends nothing.
pub fn valid_limit(typed: &Json) -> Option<u64> {
    let n = match typed {
        Json::Number(n) => n.as_f64()?,
        Json::String(s) if !s.trim().is_empty() => s.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    (n.fract() == 0.0 && (LIMIT_MIN as f64..=LIMIT_MAX as f64).contains(&n)).then_some(n as u64)
}

/// Whether the organization manages `key` (`jm`, R:797457).
pub fn managed_setting(defaults: &Json, key: &str) -> bool {
    defaults["management"][key]["disabled"].as_bool().unwrap_or(false)
}

// Managed worktrees and their deletion (B27e): `sWu` R:1035677, the
// delete dialog `okc` R:629830 and its caller `fef` R:1055089.

fn base_name(path: &str) -> &str {
    path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or(path)
}

/// `daemon.list_managed_worktrees` grouped as the page groups it: per
/// repository root, sorted, its Ephemeral and its Persistent worktrees,
/// each sorted by path (`tWu`, `eWu`, `Zqu`). A worktree's sessions keep
/// Droid's order (newest first) and name the chat Daemon holds for each,
/// if any (row 92); a persistent one carries `project`, the repository
/// with the worktree's folder in brackets (`$ut`, R:1035440).
pub fn managed_repos(list: &Json, chats: &Json) -> Json {
    let chat_of = |session: &str| {
        chats.as_array().into_iter().flatten().filter(|c| c["archived"] != true).find(|c| c["harnessSessionId"].as_str() == Some(session)).map(|c| c["id"].clone())
    };
    let mut repos: Vec<(String, Vec<Json>, Vec<Json>)> = Vec::new();
    for w in list["worktrees"].as_array().into_iter().flatten() {
        let (Some(path), Some(root)) = (w["path"].as_str(), w["repoRoot"].as_str()) else {
            continue;
        };
        let ephemeral = w["lifecycle"].as_str() == Some("ephemeral");
        let sessions: Vec<Json> = w["sessions"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|s| {
                let id = s["sessionId"].as_str()?;
                Some(json!({ "id": id, "title": s["title"].as_str().unwrap_or(id), "chat": chat_of(id).unwrap_or(Json::Null) }))
            })
            .collect();
        let row = json!({
            "path": path,
            "branch": w["branch"],
            "sessions": sessions,
            "project": if ephemeral { Json::Null } else { json!(format!("{} ({})", base_name(root), base_name(path))) },
        });
        let ix = match repos.iter().position(|r| r.0 == root) {
            Some(ix) => ix,
            None => {
                repos.push((root.to_owned(), Vec::new(), Vec::new()));
                repos.len() - 1
            }
        };
        if ephemeral { repos[ix].1.push(row) } else { repos[ix].2.push(row) }
    }
    repos.sort_by(|a, b| a.0.cmp(&b.0));
    let by_path = |v: &mut Vec<Json>| v.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    json!(repos
        .into_iter()
        .map(|(root, mut ephemeral, mut persistent)| {
            by_path(&mut ephemeral);
            by_path(&mut persistent);
            json!({ "root": root, "ephemeral": ephemeral, "persistent": persistent })
        })
        .collect::<Vec<_>>())
}

/// What the delete dialog shows of `daemon.inspect_worktree_deletion`'s
/// answer, with `fef`'s fallbacks (`?? 0`, `hasRemoteBranch ?? true`,
/// `remoteRefsStale ?? false`, R:1055290-1055330).
pub fn inspection(answer: &Json) -> Json {
    let count = |key: &str| answer[key].as_u64().unwrap_or(0);
    json!({
        "branch": answer["branch"],
        "changedFiles": count("changedFiles"),
        "additions": count("additions"),
        "deletions": count("deletions"),
        "untrackedFiles": count("untrackedFiles"),
        "pullRequest": answer["pullRequest"]["state"],
        "hasRemoteBranch": answer["hasRemoteBranch"].as_bool().unwrap_or(true),
        "remoteRefsStale": answer["remoteRefsStale"].as_bool().unwrap_or(false),
    })
}

/// What Confirm sends (`ve`, R:1055340): forced when the worktree was
/// inspected.
pub fn cleanup_params(path: &str, local: bool, remote: bool, inspected: bool) -> Json {
    json!({ "worktreePath": path, "deleteLocalBranch": local, "deleteRemoteBranch": remote, "force": inspected })
}

/// The toast a finished cleanup leaves (`ee`, R:1055235; words I:3593):
/// `warnings` (removed, with Droid's warnings), `kept` (uncommitted
/// changes), `not_removed`, or none.
pub fn cleanup_toast(result: &Json) -> Json {
    if result["worktreeRemoved"].as_bool() == Some(true) {
        let warnings: Vec<&str> = result["warnings"].as_array().into_iter().flatten().filter_map(Json::as_str).collect();
        if warnings.is_empty() { Json::Null } else { json!({ "key": "warnings", "warnings": warnings.join(" ") }) }
    } else if result["preservedReason"].as_str() == Some("uncommitted_changes") {
        json!({ "key": "kept" })
    } else {
        json!({ "key": "not_removed" })
    }
}

/// Daemon's chats for the sessions a cleanup archived (`H`: Factory marks
/// them archived; Daemon archives the chats bound to them), not archived yet.
pub fn archived_chats(result: &Json, chats: &Json) -> Vec<String> {
    let ids: Vec<&str> = result["archivedSessionIds"].as_array().into_iter().flatten().filter_map(Json::as_str).collect();
    chats
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| c["archived"] != true)
        .filter(|c| c["harnessSessionId"].as_str().is_some_and(|s| ids.contains(&s)))
        .filter_map(|c| c["id"].as_str().map(str::to_string))
        .collect()
}

/// The archive guard (B27f; 5.30 Q10, Factory's `ZLo` R:874361 and `TOo`
/// R:845237): archiving a chat whose session is the last live, non-worker
/// session of a Droid-managed worktree deletes that worktree instead, so
/// the delete dialog is asked first. Droid's list already leaves out
/// archived and worker sessions (`list_managed_worktrees`). The worktree
/// `{ path, branch, sessions }` when held, else none.
pub fn archive_guard(list: &Json, session: &str) -> Option<Json> {
    let w = list["worktrees"].as_array()?.iter().find(|w| w["sessions"].as_array().is_some_and(|s| s.iter().any(|s| s["sessionId"].as_str() == Some(session))))?;
    let others = w["sessions"].as_array()?.iter().filter(|s| s["sessionId"].as_str() != Some(session)).count();
    (others == 0).then(|| json!({ "path": w["path"], "branch": w["branch"], "sessions": 1 }))
}
