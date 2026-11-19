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
