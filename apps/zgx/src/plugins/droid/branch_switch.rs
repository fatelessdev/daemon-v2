//! Daemon: New Workstream's branch switch outside a worktree (findings 5.30
//! W1, B27c), decided as the Factory desktop app's git branches hook `fpn`
//! (R:844420-844960) and its checkout mutation `RHd` (R:844054) decide it:
//! a branch picked (or created) outside a worktree checks the folder out on
//! it now. Running chats in the folder are asked about first (`mYe`); Droid
//! may answer that uncommitted changes need a choice (`AYe`); a refusal is
//! said in Factory's words (`mOo`: `UVi`, then `xHd`; else "Failed to switch
//! branches"), and a branch another worktree holds offers "Go there" (`pOo`
//! R:843860).
//!
//! Daemon's departures (the user's, 5.30): the running sessions counted are
//! Daemon's chats in that folder that are working or waiting on you (Q11),
//! and "Go there" opens the chat Daemon holds in that worktree, or with none
//! the toast says it without the button (Q7).

use regex::Regex;
use serde_json::{Value as Json, json};

use super::branch_choice::checked_out_elsewhere;

/// `DroidDaemonCall`'s checkout (`checkoutGitBranch`).
pub const CHECKOUT: &str = "daemon.checkout_git_branch";
/// `gitBranches.failedToSwitchBranches` (I:3669).
pub const FAILED: &str = "Failed to switch branches";
/// `occupiedWorktree.message` (I:3837).
pub const OCCUPIED: &str = "This branch is already occupied by an existing worktree. Continue there?";
/// JSON-RPC's METHOD_NOT_FOUND (`gOo`): a Droid without branches.
const METHOD_NOT_FOUND: i64 = -32601;

/// One checkout the dialog asks for (`F`'s arguments in `fpn`).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Switch {
    pub path: String,
    pub branch: String,
    /// "Create branch" (`create: !0`).
    pub create: bool,
    /// Picked from the origin list (`createFromOrigin`).
    pub from_origin: bool,
    /// "stash" or "commit", from the uncommitted-changes dialog.
    pub resolution: Option<String>,
    /// The running-sessions warning was answered Continue
    /// (`skipActiveSessionsCheck`).
    pub confirmed: bool,
}

impl Switch {
    pub fn from_json(v: &Json) -> Result<Self, String> {
        let text = |k: &str| v[k].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        Ok(Switch {
            path: text("path").ok_or("Which folder?")?,
            branch: text("branch").ok_or("Which branch?")?,
            create: v["create"] == true,
            from_origin: v["fromOrigin"] == true,
            resolution: text("resolution").filter(|r| r == "stash" || r == "commit"),
            confirmed: v["confirmed"] == true,
        })
    }

    /// `checkout_git_branch`'s params as `RHd`'s mutation sends them: the
    /// origin flag only when set, `pullFromOrigin` only with it (`!!d`, no
    /// session in this dialog: false), the resolution when chosen.
    pub fn params(&self) -> Json {
        let mut p = json!({ "cwd": self.path, "branch": self.branch });
        if self.create {
            p["create"] = json!(true);
        }
        if self.from_origin {
            p["createFromOrigin"] = json!(true);
            p["pullFromOrigin"] = json!(false);
        }
        if let Some(r) = &self.resolution {
            p["resolution"] = json!(r);
        }
        p
    }

    /// Before Droid is asked: with chats running in the folder and the
    /// warning not yet answered, the dialog asks (`countActiveSessionsForCwd
    /// > 0`, `p({… sessionCount})`).
    pub fn ask_first(&self, running: usize) -> Option<Json> {
        (!self.confirmed && running > 0).then(|| json!({ "ask": "sessions", "count": running, "branch": self.branch }))
    }

    /// What the dialog does with Droid's answer (`reply` as `DroidDaemonCall`
    /// gives it with `answered`: `{ result }` or `{ failure: { code,
    /// message, data } }`): `{ needsResolution }` (the counts), `{
    /// checkedOut, toast? }` (a pull failure), `{ unsupported }`, or `{
    /// toast, goThere? }` (a chat id) for a refusal.
    pub fn answer(&self, reply: Result<Json, String>, chats: &Json) -> Json {
        let reply = match reply {
            Ok(r) => r,
            Err(why) => return json!({ "toast": if why.is_empty() { FAILED } else { &why }, "tone": "danger" }),
        };
        if let Some(f) = reply.get("failure").filter(|f| !f.is_null()) {
            return refusal(f, chats);
        }
        let r = &reply["result"];
        match r["status"].as_str() {
            Some("needs_resolution") => json!({ "needsResolution": {
                "branch": self.branch,
                "changedFiles": r["changedFiles"].as_u64().unwrap_or(0),
                "additions": r["additions"].as_u64().unwrap_or(0),
                "deletions": r["deletions"].as_u64().unwrap_or(0),
                "untrackedFiles": r["untrackedFiles"].as_u64().unwrap_or(0),
            } }),
            _ => {
                let mut a = json!({ "checkedOut": r["currentBranch"].as_str().unwrap_or(&self.branch) });
                if let Some(pull) = r["pullFailure"].as_str().filter(|p| !p.is_empty()) {
                    a["toast"] = json!(pull);
                    a["tone"] = json!("warning");
                }
                a
            }
        }
    }
}

/// A refusal from Droid: METHOD_NOT_FOUND (`gOo`), the occupied worktree
/// (`pOo`, its `conflict` in the error's data, `zTi`), else `mOo`'s words
/// over the message and the data (`wHd`), else "Failed to switch branches".
fn refusal(f: &Json, chats: &Json) -> Json {
    if f["code"].as_i64() == Some(METHOD_NOT_FOUND) {
        return json!({ "unsupported": true });
    }
    let message = f["message"].as_str().unwrap_or_default();
    if f["data"]["reason"] == "branch_occupied_by_managed_worktree" {
        return occupied(&f["data"], chats);
    }
    let data = if f["data"].is_null() { String::new() } else { f["data"].to_string() };
    let text = format!("{message} {data}");
    match failure_words(&text) {
        Some(words) => json!({ "toast": words, "tone": "danger" }),
        None => json!({ "toast": if message.is_empty() { FAILED } else { message }, "tone": "danger" }),
    }
}

/// The occupied toast, "Go there" naming the chat it opens, if Daemon holds
/// one there (5.30 Q7).
pub fn occupied(conflict: &Json, chats: &Json) -> Json {
    let mut a = json!({ "toast": OCCUPIED, "tone": "warning" });
    if let Some(chat) = go_there(conflict, chats) {
        a["goThere"] = json!(chat);
    }
    a
}

/// `mOo`: a branch checked out in another worktree (`coa`, then `UVi`),
/// else the first of `xHd`'s causes the text names.
pub fn failure_words(text: &str) -> Option<String> {
    let at = Regex::new(r"(?i)already (?:used by worktree|checked out) at '([^']+)'").expect("pattern");
    if let Some(c) = at.captures(text) {
        return Some(checked_out_elsewhere(Some(&c[1])));
    }
    if Regex::new(r"(?i)already (?:used by worktree|checked out)\b").expect("pattern").is_match(text) {
        return Some(checked_out_elsewhere(None));
    }
    // `xHd` (R:843925), `gitBranches.failures.*` (I:3656-3667).
    const CAUSES: [(&str, &str); 7] = [
        (r"(?i)would be (?:overwritten|removed)", "Files in the working tree still block this switch. Commit, stash, or move them, then try again."),
        (r"(?i)unmerged files|you need to resolve your current index", "This repository has unresolved merge conflicts. Resolve them before switching branches."),
        (r"(?i)already exists", "That branch already exists. Switch to it instead of creating it."),
        (r"(?i)branch not found|did not match any file|unknown revision|invalid reference", "That branch no longer exists in this repository."),
        (r"(?i)invalid branch name|is not a valid branch name", "Git does not accept that branch name."),
        (r"(?i)index\.lock|another git process", "Another git process is running in this repository. Wait for it to finish and try again."),
        (r"(?i)not a git repository", "This working directory is not a git repository."),
    ];
    CAUSES
        .iter()
        .find(|(pattern, _)| Regex::new(pattern).expect("pattern").is_match(text))
        .map(|(_, words)| words.to_string())
}

fn same_path(a: &str, b: &str) -> bool {
    let norm = |p: &str| p.trim_end_matches(['/', '\\']).replace('\\', "/").to_lowercase();
    norm(a) == norm(b)
}

/// The chat "Go there" opens for an occupied worktree (`pOo`; 5.30 Q7): an
/// ephemeral worktree's session's chat, else a live chat in its folder.
pub fn go_there(conflict: &Json, chats: &Json) -> Option<String> {
    let w = &conflict["worktree"];
    let live = chats.as_array().into_iter().flatten().filter(|c| c["archived"] != true);
    let id = |c: &Json| c["id"].as_str().map(str::to_string);
    if let Some(session) = w["sessionId"].as_str()
        && let Some(c) = live.clone().find(|c| c["harnessSessionId"].as_str() == Some(session))
    {
        return id(c);
    }
    let path = w["path"].as_str()?;
    live.filter(|c| c["cwd"].as_str().is_some_and(|p| same_path(p, path))).find_map(id)
}

/// Daemon's chats running in `path` (5.30 Q11, GPUI's
/// `active_sessions_in`): not archived, in that folder, and working or
/// waiting on you (`busy`, sessions.rs `busy_chats`).
pub fn running(chats: &Json, busy: &[String], path: &str) -> usize {
    chats
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| c["archived"] != true)
        .filter(|c| c["cwd"].as_str().is_some_and(|p| same_path(p, path)))
        .filter(|c| c["id"].as_str().is_some_and(|id| busy.iter().any(|b| b == id)))
        .count()
}

/// `ws_branch_rule`'s answer with an occupied branch's verdict made the
/// occupied toast: "Go there" naming Daemon's chat there, if any (Q7).
pub fn with_go_there(mut rule: Json, chats: &Json) -> Json {
    if let Some(conflict) = rule["verdict"].get("goThere").cloned() {
        let mut v = occupied(&conflict, chats);
        v["ok"] = json!(false);
        rule["verdict"] = v;
    }
    rule
}
