//! Daemon: Settings › Daemon › Worktrees (findings 5.30 W2, B27d), Factory's
//! Worktrees settings page (`Z$o` R:1036074, words `lBu` I:9462, the
//! editor `akc` I:17330-17362) as a page in Zeron's Settings under
//! "Daemon" (hook S1). This file is the ops and what each answers; the
//! rules are worktree_rules.rs, the calls worktrees_bridge.rs.
//!
//! "Worktree Settings": the folder row says Droid's worktrees go in
//! Zeron's folder (5.30 Q8, the user's option C; the engine keeps Droid's
//! `worktreeDirectory` in step, droid_session.rs `follow_worktree_folder`),
//! and the ephemeral limit is saved as Droid's `worktreeAutoDeleteLimit`.
//! "Setup profiles": a project's profiles, Local and Shared, saved,
//! deleted and copied as Factory's page does. "Managed worktrees" (B27e):
//! Droid's worktrees by repository, and the delete dialog's inspection and
//! cleanup (worktree_delete.luau), which archives Daemon's chats for the
//! sessions Droid archived.

use serde_json::{Value as Json, json};

use super::worktree_rules::{self as rules, Profile};

pub const OPS: &[&str] = &[
    "wt_settings", "wt_limit", "wt_profiles", "wt_profile_rule", "wt_profile_save", "wt_profile_delete", "wt_profile_copy", "wt_managed", "wt_inspect", "wt_delete",
    "wt_archive_check",
];
/// Zeron's worktree folder (Settings › General › Git).
pub const ZERON_WORKTREES: &str = "GetWorktreeSettings";
pub const DROID_DEFAULTS: &str = "DroidDefaults";
pub const UPDATE_DROID_DEFAULTS: &str = "UpdateDroidDefaults";
pub const LIST_PROFILES: &str = "daemon.list_worktree_setup_profiles";
pub const SAVE_PROFILE: &str = "daemon.save_worktree_setup_profile";
pub const DELETE_PROFILE: &str = "daemon.delete_worktree_setup_profile";
pub const LIST_MANAGED: &str = super::new_workstream::LIST_MANAGED_WORKTREES;
pub const INSPECT: &str = "daemon.inspect_worktree_deletion";
pub const CLEANUP: &str = "daemon.cleanup_worktree";

/// A profile as the editor holds it.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Draft {
    pub id: Option<String>,
    pub name: String,
    pub contents: [String; 3],
}

impl Draft {
    fn from_json(v: &Json) -> Self {
        let text = |k: &str| v[k].as_str().unwrap_or_default().to_string();
        Draft {
            id: v["id"].as_str().filter(|s| !s.is_empty()).map(str::to_string),
            name: text("name"),
            contents: [text("script"), text("initialPrompt"), text("cleanupScript")],
        }
    }

    fn contents(&self) -> [&str; 3] {
        [&self.contents[0], &self.contents[1], &self.contents[2]]
    }

    pub fn blocker(&self) -> Option<&'static str> {
        rules::save_blocker(&self.name, self.contents())
    }

    pub fn params(&self, cwd: &str) -> Json {
        rules::save_params(cwd, self.id.as_deref(), &self.name, self.contents())
    }
}

#[derive(Debug, PartialEq)]
pub enum Op {
    Settings,
    /// The limit typed, or `None` when it isn't one: put back, nothing sent.
    Limit(Option<u64>),
    Profiles { path: String },
    /// Why Save is off for the editor's fields, if it is.
    Rule(Draft),
    Save { path: String, draft: Draft },
    Delete { path: String, id: String },
    Copy(Draft),
    /// "Managed worktrees" (B27e).
    Managed,
    /// What the delete dialog shows of a worktree.
    Inspect { path: String },
    /// The delete dialog's Confirm (`ve`).
    Cleanup { path: String, local: bool, remote: bool, force: bool },
    /// A Droid chat archived (hook A1, B27f): held for the delete dialog,
    /// or archived.
    ArchiveCheck { chat: String },
}

pub fn call(op: &str, asked: &Json) -> Option<Result<Op, String>> {
    let path = || asked["path"].as_str().map(str::trim).filter(|p| !p.is_empty()).map(str::to_string).ok_or_else(|| "Which project?".to_string());
    Some(match op {
        "wt_settings" => Ok(Op::Settings),
        "wt_limit" => Ok(Op::Limit(rules::valid_limit(&asked["value"]))),
        "wt_profiles" => path().map(|path| Op::Profiles { path }),
        "wt_profile_rule" => Ok(Op::Rule(Draft::from_json(asked))),
        "wt_profile_save" => path().map(|path| Op::Save { path, draft: Draft::from_json(asked) }),
        "wt_profile_delete" => match (path(), asked["id"].as_str()) {
            (Ok(path), Some(id)) => Ok(Op::Delete { path, id: id.to_string() }),
            _ => Err("Which profile?".into()),
        },
        "wt_profile_copy" => Ok(Op::Copy(Draft::from_json(asked))),
        "wt_managed" => Ok(Op::Managed),
        "wt_inspect" => path().map(|path| Op::Inspect { path }),
        "wt_archive_check" => asked["chat"].as_str().filter(|c| !c.is_empty()).map(|chat| Op::ArchiveCheck { chat: chat.to_string() }).ok_or_else(|| "Which chat?".to_string()),
        "wt_delete" => path().map(|path| Op::Cleanup { path, local: asked["local"] == true, remote: asked["remote"] == true, force: asked["force"] == true }),
        _ => return None,
    })
}

/// "Worktree Settings" from Zeron's worktree settings and Droid's defaults:
/// the folder Droid's worktrees go in (Zeron's, and whether an environment
/// variable sets it), the limit (Droid's, else its 15) and whether the
/// organization locks it.
pub fn settings(zeron: &Json, droid: &Json) -> Json {
    json!({
        "folder": zeron["effectiveDirectory"],
        "environment": zeron["environmentOverride"],
        "limit": droid["worktreeAutoDeleteLimit"].as_u64().unwrap_or(rules::LIMIT_DEFAULT),
        "limitLocked": rules::managed_setting(droid, "worktreeAutoDeleteLimit"),
    })
}

/// A project's profiles as the page groups them (`Z$o`): Local, then
/// Shared (`dbe`), each a row with what it holds (`skc`'s three marks);
/// `supported` false for a Droid too old to keep them (`isSupported`).
pub fn profiles(list: &Json) -> Json {
    let row = |p: &Profile| {
        let marks: Vec<&str> = [(&p.script, "Setup script"), (&p.initial_prompt, "Droid prompt"), (&p.cleanup_script, "Cleanup script")]
            .into_iter()
            .filter(|(v, _)| !v.trim().is_empty())
            .map(|(_, w)| w)
            .collect();
        json!({
            "id": p.id,
            "name": p.name,
            "marks": marks.join(" · "),
            "shared": p.shared,
            "script": p.script,
            "initialPrompt": p.initial_prompt,
            "cleanupScript": p.cleanup_script,
        })
    };
    let all = rules::profiles(list);
    json!({
        "supported": list["isSupported"] != json!(false),
        "local": all.iter().filter(|p| !p.shared).map(row).collect::<Vec<_>>(),
        "shared": all.iter().filter(|p| p.shared).map(row).collect::<Vec<_>>(),
    })
}

/// What Copy puts on the clipboard (`Gqu`).
pub fn copy_text(d: &Draft) -> String {
    rules::profile_yaml(&Profile {
        id: d.id.clone().unwrap_or_default(),
        name: d.name.clone(),
        script: d.contents[0].clone(),
        initial_prompt: d.contents[1].clone(),
        cleanup_script: d.contents[2].clone(),
        shared: false,
    })
}

/// What a finished cleanup answers the dialog (`ee`: its toast, whether the
/// worktree went) and the chats to archive with it (`H`: Daemon's chats
/// for the sessions Droid archived), as `Mutate` calls.
pub fn after_cleanup(result: &Json, chats: &Json) -> (Json, Vec<Json>) {
    let archive = rules::archived_chats(result, chats)
        .into_iter()
        .map(|chat| json!({ "op": "setChatArchived", "chatId": chat, "archived": true, "force": true }))
        .collect();
    (json!({ "toast": rules::cleanup_toast(result), "removed": result["worktreeRemoved"] == true }), archive)
}

/// The archive guard's answer (B27f): `{ held }` with the worktree the
/// delete dialog asks about, or `{ archived }` with the `Mutate` that
/// archives the chat as Zeron's own archive does (sessions.rs).
pub fn archive_answer(held: Option<Json>, chat: &str) -> (Json, Option<Json>) {
    match held {
        Some(worktree) => (json!({ "held": worktree }), None),
        None => (json!({ "archived": true }), Some(json!({ "op": "setChatArchived", "chatId": chat, "archived": true }))),
    }
}
