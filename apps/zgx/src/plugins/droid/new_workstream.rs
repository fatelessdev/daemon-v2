//! Daemon: New Workstream and its launch (findings 5.26, B22a and B22b), as
//! the Factory desktop app starts one (`Kef` R:1057169, `dKd` R:861225,
//! `uKd` R:861281, `mKd` R:861726). The dialog's folders, its folder check,
//! Start and Discard come here as `droid_call` ops; the launch's state, the
//! step it is on or why it failed, is kept per chat and published as
//! `launches = { [chat] = { step, failed?, hackbot } }` (and to the window as
//! `chat.droid_launches`, which the message box reads: hook C1).
//!
//! Start makes the lead's chat and answers with it at once, so the dialog
//! closes and the chat opens while the launch runs (`dKd`: the optimistic
//! session, then the navigation, then the dialog closed); the launch goes on
//! in the background (new_workstream_bridge.rs), wherever the window is
//! (`hKd` R:1047427). Its two steps are this computer's (row 69: no
//! computers): "connect" reads Droid's defaults, "start" initializes the
//! lead (`LaunchDroidWorkstream`). Discard deletes the chat (nothing
//! started) and hands back what was typed, for the dialog to reopen with.
//!
//! The user's calls (5.26 section 7, 2026-11-18): the folders are this
//! device's projects (Q2), the lead's folder is trusted silently (Q3, in the
//! engine), the lead starts on Droid's default model (Q9). The branch
//! field's rules are branch_choice.rs (5.30, B27a): Start carries the
//! dialog's choice and the folder's branches, and the launch gets Factory's
//! worktree fields from them.

use std::collections::BTreeMap;

use serde_json::{Value as Json, json};
use zeron_proto::{AccessMode, ChatConfig, HarnessId, SandboxLevel};

use super::automations::{BIND_DROID_SESSION, MUTATE};
use super::branch_choice::{BranchMode, Choice, Listing, SWITCHING};
use super::branch_switch::Switch;

pub const CHECK_DROID_FOLDER: &str = "CheckDroidFolder";
pub const DROID_DEFAULTS: &str = "DroidDefaults";
pub const LAUNCH_DROID_WORKSTREAM: &str = "LaunchDroidWorkstream";

pub const OPS: &[&str] = &["ws_folders", "ws_check_folder", "ws_branches", "ws_branch_rule", "ws_checkout", "ws_start", "ws_discard", "ws_host"];

/// Daemon (Hackbot HQ): the team's airgap is bubblewrap's, so it starts
/// only where the workstream's Droid daemon runs on Linux.
pub const HACKBOT_NEEDS_LINUX: &str = "Hackbot HQ requires a Linux daemon host (bubblewrap airgap)";

/// `DroidDaemonCall`'s three reads behind the branch field (`fpn`, `WOo`,
/// `hpn`; R:844420, R:849253).
pub const LIST_GIT_BRANCHES: &str = "daemon.list_git_branches";
pub const LIST_SETUP_PROFILES: &str = "daemon.list_worktree_setup_profiles";
pub const LIST_MANAGED_WORKTREES: &str = "daemon.list_managed_worktrees";

/// Factory's name limit (`zui`, R:1056556).
pub const NAME_MAX: usize = 120;

/// `missionLaunch.startFailed` (R:861498): a failure with no words of its own.
pub const START_FAILED: &str = "The workstream could not start.";

/// What New Workstream's form holds as Start is pressed (its prefill again
/// after Discard).
#[derive(Debug, Clone, PartialEq)]
pub struct Form {
    pub title: String,
    pub symbol: Option<String>,
    pub path: String,
    /// The project it is in, when it is one of this device's.
    pub space: Option<String>,
    /// The branch field's choice (`choice`), and the folder's branches it
    /// was made on (`branches`, `list_git_branches`' answer).
    pub choice: Choice,
    pub listing: Listing,
    /// Daemon (Hackbot HQ): the lead and its agents run as an autonomous
    /// security-audit team (`hackbot`).
    pub hackbot: bool,
}

impl Form {
    pub fn json(&self) -> Json {
        json!({ "title": self.title, "symbol": self.symbol, "path": self.path, "space": self.space, "choice": self.choice.json(), "hackbot": self.hackbot })
    }
}

#[derive(Debug, PartialEq)]
pub enum Op {
    /// This device's projects, and the one to start from (the open chat's).
    Folders { chat: Option<String> },
    Check { path: String },
    /// The folder's branches and setup profiles (`ws_branches`), origin
    /// branches with them while "Include origin branches" is on (`wko`).
    Branches { path: String, origin: bool },
    /// The branch field's words, list and guard (`ws_branch_rule`).
    BranchRule { path: String, title: String, query: String, mode: Option<BranchMode>, choice: Choice, listing: Listing },
    /// A branch picked or created outside a worktree, checked out now
    /// (`ws_checkout`, branch_switch.rs).
    Checkout(Switch),
    Start(Form),
    Discard { chat: String },
    /// Daemon (Hackbot HQ): the host the workstream's Droid daemon runs on
    /// (`ws_host`): `{ platform, gateway }`.
    Host,
}

pub fn call(op: &str, asked: &Json) -> Option<Result<Op, String>> {
    let field = |k: &str| asked[k].as_str().map(str::trim).filter(|v| !v.is_empty()).map(str::to_string);
    Some(match op {
        "ws_folders" => Ok(Op::Folders { chat: field("chat") }),
        "ws_check_folder" => field("path").map(|path| Op::Check { path }).ok_or_else(|| "Which folder?".to_string()),
        "ws_branches" => field("path").map(|path| Op::Branches { path, origin: asked["origin"] == true }).ok_or_else(|| "Which folder?".to_string()),
        "ws_checkout" => Switch::from_json(asked).map(Op::Checkout),
        "ws_branch_rule" => Ok(Op::BranchRule {
            path: field("path").unwrap_or_default(),
            title: asked["title"].as_str().unwrap_or_default().to_string(),
            query: asked["query"].as_str().unwrap_or_default().to_string(),
            mode: asked["mode"].as_str().and_then(BranchMode::from_wire),
            choice: Choice::from_json(&asked["choice"]),
            listing: Listing::from_json(&asked["branches"]),
        }),
        "ws_start" => {
            // (`Vef` prepareSubmit R:1056920: Start stays on while the
            // folder switches branch, and says so when pressed.)
            if asked["switching"] == true {
                return Some(Err(SWITCHING.into()));
            }
            let title = field("title").unwrap_or_default();
            // (`rt` R:1057350: a trimmed name of 1 to 120.)
            if title.is_empty() || title.encode_utf16().count() > NAME_MAX {
                return Some(Err("Name the workstream (120 characters at most)".into()));
            }
            match field("path") {
                Some(path) => Ok(Op::Start(Form {
                    title,
                    symbol: field("symbol"),
                    path,
                    space: field("space"),
                    choice: Choice::from_json(&asked["choice"]),
                    listing: Listing::from_json(&asked["branches"]),
                    hackbot: asked["hackbot"] == true,
                })),
                None => Err("Choose a working directory".into()),
            }
        }
        "ws_discard" => field("chat").map(|chat| Op::Discard { chat }).ok_or_else(|| "Which workstream?".to_string()),
        "ws_host" => Ok(Op::Host),
        _ => return None,
    })
}

/// This device's projects as the dialog offers them, `{ folders: [{ space,
/// name, path }], start }`: `start` the open chat's project, else the first.
pub fn folders(spaces: &Json, chats: &Json, here: &str, chat: Option<&str>) -> Json {
    let mine: Vec<&Json> = spaces
        .as_array()
        .into_iter()
        .flatten()
        .filter(|s| s["deviceId"].as_str() == Some(here) && s["path"].as_str().is_some_and(|p| !p.is_empty()))
        .collect();
    let open = chat.and_then(|c| chats.as_array()?.iter().find(|x| x["id"].as_str() == Some(c))).and_then(|c| c["spaceId"].as_str());
    let start = open.and_then(|o| mine.iter().position(|s| s["id"].as_str() == Some(o))).unwrap_or(0);
    let rows: Vec<Json> = mine
        .iter()
        .map(|s| {
            let path = s["path"].as_str().unwrap_or_default();
            let name = s["name"].as_str().filter(|n| !n.is_empty()).map(str::to_string).unwrap_or_else(|| last_part(path));
            json!({ "space": s["id"], "name": name, "path": path })
        })
        .collect();
    json!({ "folders": rows, "start": if rows.is_empty() { Json::Null } else { json!(start) } })
}

fn last_part(path: &str) -> String {
    path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or(path).to_string()
}

/// The folder check's answer as the dialog reads it, `{ error?, git }`.
pub fn checked(reply: Result<Json, String>) -> Json {
    match reply {
        Ok(check) => json!({ "error": check["error"], "git": check["isGitRepository"] == true }),
        Err(why) => json!({ "error": why, "git": false }),
    }
}

/// `ws_branches`' answer from Droid's three reads: `branches`, the
/// `list_git_branches` answer with `inWorktree` (the folder is one of
/// Droid's managed worktrees: `KOo`'s `ae`, paths compared lowercased as
/// `TOo` compares them); `profiles` `[{ id, name, shared, script,
/// initialPrompt }]` (`lGd` R:849635; `shared` a repository's, "Shared by
/// repository"); `lastUsedProfileId`, `repoRoot`; and which read failed,
/// for the plugin's toasts (`failedToLoadProfiles`,
/// `failedToLoadManagedWorktrees`, I:3621-3622). Without the branches,
/// the folder's branch field can't show: that read's failure is the answer's.
pub fn branches(path: &str, listing: Result<Json, String>, profiles: Result<Json, String>, managed: Result<Json, String>) -> Result<Json, String> {
    let mut listing = listing?;
    let same = |p: &str| p.replace('\\', "/").trim_end_matches('/').to_lowercase();
    let here = same(path);
    let in_worktree = managed.as_ref().is_ok_and(|m| {
        m["worktrees"].as_array().into_iter().flatten().any(|w| w["path"].as_str().is_some_and(|p| same(p) == here))
    });
    listing["inWorktree"] = json!(in_worktree);
    let (rows, last, root) = match &profiles {
        Ok(list) => (
            list["profiles"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|p| {
                    let text = |k: &str| p[k].as_str().map(str::trim).filter(|v| !v.is_empty());
                    Some(json!({
                        "id": text("id")?,
                        "name": text("name").unwrap_or_else(|| text("id").unwrap_or_default()),
                        "shared": p["source"] == "repository",
                        "script": text("script").is_some(),
                        "initialPrompt": text("initialPrompt"),
                    }))
                })
                .collect::<Vec<_>>(),
            list["lastUsedProfileId"].clone(),
            list["repoRoot"].clone(),
        ),
        Err(_) => (vec![], Json::Null, Json::Null),
    };
    Ok(json!({
        "branches": listing,
        "profiles": rows,
        "lastUsedProfileId": last,
        "repoRoot": root,
        "profilesFailed": profiles.is_err(),
        "managedFailed": managed.is_err(),
    }))
}

/// The lead's chat config: a Droid chat in workstream mode on Droid's
/// default model (no model: Factory's `j` sends none, R:861355; Q9), its
/// autonomy Droid's default once the launch reports it.
pub fn lead_config() -> ChatConfig {
    let mut options = serde_json::Map::new();
    options.insert(zeron_proto::mission::MISSION_MODE_OPTION.into(), zeron_proto::mission::MISSION_V2.into());
    ChatConfig {
        harness: HarnessId::Droid,
        model: None,
        reasoning: None,
        model_options: options,
        unrecognized_reasoning: None,
        unrecognized_sandbox: None,
        sandbox: SandboxLevel::WorkspaceWrite,
        access: AccessMode::default(),
        plan: false,
    }
}

/// The engine calls that make the lead's chat `chat` before the launch: the
/// chat in its project (else on this device) at the folder, then its name
/// (`dKd`'s optimistic session, listed at once with its title).
pub fn chat_calls(chat: &str, form: &Form, here: &str) -> Vec<(&'static str, Json)> {
    let mut create = json!({ "op": "createChat", "chatId": chat, "cwd": form.path, "config": lead_config() });
    match &form.space {
        Some(space) => create["spaceId"] = json!(space),
        None => create["deviceId"] = json!(here),
    }
    vec![(MUTATE, create), (MUTATE, json!({ "op": "renameChat", "chatId": chat, "title": form.title }))]
}

/// The launch's call (`uKd`'s `initialize_session`, through the engine):
/// with a worktree, `KOo`'s fields and `Vef`'s `pullFromOrigin`.
pub fn launch_params(form: &Form) -> Json {
    let mut params = json!({ "cwd": form.path, "title": form.title, "config": lead_config(), "symbol": form.symbol });
    if let Some(worktree) = form.choice.launch_fields(&form.listing, &form.title) {
        params["worktree"] = worktree;
        if form.choice.pull_from_origin() {
            params["pullFromOrigin"] = json!(true);
        }
    }
    // Daemon (Hackbot HQ): the profile lives in Droid's session settings and
    // the lead's tag, never in the chat's config (which syncs to every
    // device); no capability secret is sent from here.
    if form.hackbot {
        params["workstreamProfile"] = json!("hackbot-hq");
        params["sandboxProfile"] = json!("hackbot-airgap");
        params["autonomyLevel"] = json!("high");
        params["mcpServers"] = json!([]);
        params["droidSession"] = json!({ "disableBuiltinSkills": true });
    }
    params
}

/// Daemon (Hackbot HQ): `ws_host`'s answer from `DroidDefaults`, which the
/// engine running the workstream's Droid daemon fills: `{ platform, gateway }`.
pub fn host(defaults: &Json) -> Json {
    json!({ "platform": defaults["platform"].as_str().unwrap_or_default(), "gateway": defaults["hackbotGateway"] == true })
}

/// Daemon (Hackbot HQ): why `form` can't start on the host `defaults`
/// describes, if it can't.
pub fn host_refusal(form: &Form, defaults: &Json) -> Option<&'static str> {
    (form.hackbot && defaults["platform"] != "linux").then_some(HACKBOT_NEEDS_LINUX)
}

/// The engine calls after the lead started (`lead`, the launch's answer):
/// the chat bound to its session at its folder, and its autonomy taken
/// (`gko`: Droid's default), as the GPUI dialog's Start did. A lead that
/// works in a new worktree (Factory's `F = b?.worktree === !0 ?
/// N.worktree?.path`, R:861381) takes its chat there first, folder and
/// branch label, as Zeron repoints a chat at its fresh worktree
/// (crates/engine doc_host.rs): a run resumes a session only at its own
/// folder, so a chat left at the repository started a second session there.
pub fn started_calls(chat: &str, form: &Form, lead: &Json) -> Vec<(&'static str, Json)> {
    let session = lead["sessionId"].as_str().unwrap_or_default();
    let cwd = lead["cwd"].as_str().unwrap_or(&form.path);
    let mut calls = Vec::new();
    if cwd != form.path {
        calls.push((MUTATE, json!({ "op": "setChatCwd", "chatId": chat, "cwd": cwd })));
    }
    if let Some(branch) = lead["branch"].as_str().filter(|b| !b.is_empty()) {
        calls.push((MUTATE, json!({ "op": "setChatBranch", "chatId": chat, "branch": branch })));
    }
    calls.push((BIND_DROID_SESSION, json!({ "chatId": chat, "sessionId": session, "cwd": cwd })));
    if let Some(level) = lead["autonomyLevel"].as_str().and_then(zeron_proto::droid_session::Autonomy::from_wire) {
        let mut config = lead_config();
        config.model_options.insert(zeron_proto::droid_session::AUTONOMY_OPTION.into(), json!(level.wire()));
        config.access = level.access();
        calls.push((MUTATE, json!({ "op": "setChatConfig", "chatId": chat, "config": config })));
    }
    calls
}

/// Where a launch is (`oKd`'s two local steps).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Step {
    Connect,
    Start,
}

#[derive(Debug, Clone)]
pub struct Launch {
    pub step: Step,
    pub failed: Option<String>,
    pub form: Form,
}

/// The launches under way or failed, by chat (`goe`, R:861123).
#[derive(Debug, Default)]
pub struct Launches {
    by_chat: BTreeMap<String, Launch>,
}

impl Launches {
    pub fn begin(&mut self, chat: &str, form: Form) {
        self.by_chat.insert(chat.to_string(), Launch { step: Step::Connect, failed: None, form });
    }
    pub fn has(&self, chat: &str) -> bool {
        self.by_chat.contains_key(chat)
    }
    pub fn step(&mut self, chat: &str, step: Step) {
        if let Some(l) = self.by_chat.get_mut(chat) {
            l.step = step;
        }
    }
    /// The launch failed: its words, or Factory's when it has none.
    pub fn fail(&mut self, chat: &str, why: &str) {
        if let Some(l) = self.by_chat.get_mut(chat) {
            let why = why.trim();
            l.failed = Some(if why.is_empty() { START_FAILED.to_string() } else { why.to_string() });
        }
    }
    /// Done (the launch deleted, R:861527), or discarded: what was typed.
    pub fn end(&mut self, chat: &str) -> Option<Form> {
        self.by_chat.remove(chat).map(|l| l.form)
    }
    /// Daemon (Hackbot HQ): the chats of Hackbot HQ leads being launched.
    pub fn hackbot(&self) -> impl Iterator<Item = &str> {
        self.by_chat.iter().filter(|(_, l)| l.form.hackbot).map(|(chat, _)| chat.as_str())
    }
    pub fn published(&self) -> Json {
        let mut out = serde_json::Map::new();
        for (chat, l) in &self.by_chat {
            let step = match l.step {
                Step::Connect => "connect",
                Step::Start => "start",
            };
            // (`hackbot`: the welcome block describes the audit team.)
            out.insert(chat.clone(), json!({ "step": step, "failed": l.failed, "hackbot": l.form.hackbot }));
        }
        Json::Object(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A lead's chat runs where its session works: an engine run resumes a
    /// session only at its own folder (crates/engine sessions.rs
    /// `resume_for`), so a chat left at the repository while its lead works
    /// in a new worktree started a second session there on its first
    /// message, and the archive guard never knew it (R38 bug 1). Whatever
    /// the launch answers, the chat's folder at the bind is the session's,
    /// and its branch label the worktree's when one was cut.
    #[test]
    fn a_launched_leads_chat_runs_where_its_session_works() {
        let form = Form { title: "Kestrel".into(), symbol: None, path: "C:/work".into(), space: None, choice: Default::default(), listing: Default::default(), hackbot: false };
        for lead in [
            json!({ "sessionId": "s-1", "cwd": "C:/wt/d6/work", "branch": "droid/kestrel-task", "autonomyLevel": "medium" }),
            json!({ "sessionId": "s-2", "cwd": "C:/work", "branch": null }),
            json!({ "sessionId": "s-3" }),
        ] {
            let (mut cwd, mut branch) = (None::<Json>, None::<Json>);
            let mut bound = None::<Json>;
            for (method, params) in chat_calls("c-1", &form, "here").into_iter().chain(started_calls("c-1", &form, &lead)) {
                match (method, params["op"].as_str()) {
                    (MUTATE, Some("createChat")) => cwd = Some(params["cwd"].clone()),
                    (MUTATE, Some("setChatCwd")) => cwd = Some(params["cwd"].clone()),
                    (MUTATE, Some("setChatBranch")) => branch = Some(params["branch"].clone()),
                    (BIND_DROID_SESSION, _) => {
                        assert_eq!(Some(&params["cwd"]), cwd.as_ref(), "bound where the chat runs: {lead}");
                        bound = Some(params["cwd"].clone());
                    }
                    _ => {}
                }
            }
            let works = lead["cwd"].as_str().unwrap_or("C:/work");
            assert_eq!(bound, Some(json!(works)), "{lead}");
            assert_eq!(branch, lead["branch"].as_str().map(|b| json!(b)), "{lead}");
        }
    }

    /// Daemon (Hackbot HQ): Start with the switch on asks Droid for the
    /// team (profile, airgap, High autonomy, no built-in skills) and only on
    /// a Linux host; with it off or absent the launch is Factory's, anywhere.
    #[test]
    fn a_hackbot_hq_start_asks_for_the_team_and_only_on_linux() {
        const TEAM: [&str; 5] = ["workstreamProfile", "sandboxProfile", "autonomyLevel", "mcpServers", "droidSession"];
        for hackbot in [json!(true), json!(false), Json::Null] {
            let Some(Ok(Op::Start(form))) = call("ws_start", &json!({ "title": "Audit", "path": "C:/work", "hackbot": hackbot })) else {
                panic!("no start: {hackbot}");
            };
            let params = launch_params(&form);
            let on = hackbot == true;
            for key in TEAM {
                assert_eq!(params.get(key).is_some(), on, "{key} with hackbot {hackbot}");
            }
            if on {
                assert_eq!(params["workstreamProfile"], "hackbot-hq");
                assert_eq!(params["sandboxProfile"], "hackbot-airgap");
                assert_eq!(params["autonomyLevel"], "high");
                assert_eq!(params["mcpServers"], json!([]));
                assert_eq!(params["droidSession"], json!({ "disableBuiltinSkills": true }));
            }
            assert!(!params.to_string().contains("hbCapToken"), "no capability secret");
            assert!(params["config"]["modelOptions"].get("workstreamProfile").is_none(), "not in the synced chat config");
            for (platform, refused) in [("linux", false), ("windows", on), ("macos", on)] {
                assert_eq!(host_refusal(&form, &json!({ "platform": platform })), refused.then_some(HACKBOT_NEEDS_LINUX), "{platform}");
            }
            assert_eq!(host_refusal(&form, &json!({})), on.then_some(HACKBOT_NEEDS_LINUX), "an unknown host is refused");
        }
    }
}
