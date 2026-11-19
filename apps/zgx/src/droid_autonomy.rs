//! Daemon: a Droid chat's access chip is Droid's autonomy level, as the
//! Factory desktop app's composer has it (`chat.chatComposerAutonomyMenuV3`,
//! the renderer's `_pa`: the chip names the level, its menu is "Autonomy
//! level" over the four, a check on the current one). GPUI's frozen copy is
//! `crates/ui/src/pickers/autonomy.rs`.
//!
//! Zeron's three access modes can't say Medium, so the level lives in the
//! chat's model options (`droidAutonomy`, [`AUTONOMY_OPTION`]) with the
//! nearest mode beside it in `access` for the rest of Zeron; the driver reads
//! the option first (`crates/harness/src/droid/session.rs` `settings`). On
//! the chip the level is its wire value (`off`, `low`, `medium`, `high`):
//! the host lists the levels for Droid (a session's `access_levels`, the
//! catalog's Droid harness) and the composer draws them in place of Zeron's
//! three (`ui/ds/composer_levels.luau`). Every other agent is untouched.

use serde_json::{Map, Value as Json, json};
use zeron_proto::droid_session::{AUTONOMY_OPTION, Autonomy};
use zeron_proto::{AccessMode, DROID_SLUG};
use zgx_script::Value;

fn droid(config: &Json) -> bool {
    config["harness"].as_str() == Some(DROID_SLUG)
}

/// A Zeron access mode as zgx's chip names it (`ds/composer.luau` `ACCESS`).
fn chip_mode(mode: AccessMode) -> &'static str {
    match mode {
        AccessMode::Supervised => "supervised",
        AccessMode::AutoAcceptEdits => "edits",
        AccessMode::Auto => "auto",
        AccessMode::FullAccess => "full",
    }
}

fn mode_of_chip(chip: &str) -> Option<AccessMode> {
    match chip {
        "supervised" => Some(AccessMode::Supervised),
        "edits" => Some(AccessMode::AutoAcceptEdits),
        "full" => Some(AccessMode::FullAccess),
        _ => None,
    }
}

/// A config's access mode, as zgx keeps it (`chat.rs` `merged_config`: no
/// `access` is full access).
fn mode_of_config(config: &Json) -> AccessMode {
    match config["access"].as_str() {
        Some("supervised") => AccessMode::Supervised,
        Some("auto-accept-edits") => AccessMode::AutoAcceptEdits,
        Some("auto") => AccessMode::Auto,
        _ => AccessMode::FullAccess,
    }
}

fn set_access(c: &mut Json, mode: AccessMode) {
    match mode {
        AccessMode::Supervised => c["access"] = json!("supervised"),
        AccessMode::AutoAcceptEdits => c["access"] = json!("auto-accept-edits"),
        AccessMode::Auto => c["access"] = json!("auto"),
        AccessMode::FullAccess => {
            if let Some(map) = c.as_object_mut() {
                map.remove("access");
            }
        }
    }
}

/// The level a Droid config runs at (its own, else its access mode's).
fn level_of(config: &Json) -> Autonomy {
    let empty = Map::new();
    let options = config["modelOptions"].as_object().unwrap_or(&empty);
    Autonomy::of(options, mode_of_config(config))
}

/// The chip's choices for an agent: Droid's four levels, least trusting
/// first as Factory lists them (`f7n`), each with its wire value, the
/// nearest Zeron mode and that mode's icon (Factory draws a meter of bars,
/// `aDn`; deviation 118). Nil for every other agent: Zeron's three.
pub fn levels_of_harness(harness: &str) -> Value {
    if harness != DROID_SLUG {
        return Value::Nil;
    }
    let levels: Vec<Value> = Autonomy::ALL
        .into_iter()
        .map(|level| {
            let mode = chip_mode(level.access());
            Value::record([
                ("value", Value::from(level.wire())),
                ("mode", Value::from(mode)),
                ("icon", Value::from(format!("access-{mode}").as_str())),
            ])
        })
        .collect();
    Value::List(levels.into())
}

/// A chat's chip value and choices, for a Droid chat: its level's wire
/// value and the four levels. `None` for every other agent.
pub fn chip(config: &Json) -> Option<(&'static str, Value)> {
    droid(config).then(|| (level_of(config).wire(), levels_of_harness(DROID_SLUG)))
}

/// What the chip picked, into a chat's config `c` (already merged with the
/// rest of the script's choices; `was` is the config it came from): for a
/// Droid chat, the level in `droidAutonomy` and its nearest mode in `access`
/// together, as GPUI's `pick_autonomy` writes them (a Zeron mode picked
/// before the chat was Droid's is the level it maps to, `Autonomy::of`).
/// A level reaching another agent (a draft whose model moved off Droid)
/// is its nearest mode. A Zeron mode for another agent is Zeron's own,
/// already written. The level is never in the script's picked options
/// (`chat.rs` `options_value` leaves it out), so options picked whole keep
/// the chat's.
pub fn merge(c: &mut Json, was: &Json, chip: Option<&str>) {
    if c["modelOptions"].get(AUTONOMY_OPTION).is_none()
        && let Some(level) = was["modelOptions"].get(AUTONOMY_OPTION)
    {
        c["modelOptions"][AUTONOMY_OPTION] = level.clone();
    }
    let Some(chip) = chip else {
        return;
    };
    let on_droid = droid(c);
    let level = match Autonomy::from_wire(chip) {
        Some(level) => level,
        None if on_droid => match mode_of_chip(chip) {
            Some(mode) => Autonomy::of(&Map::new(), mode),
            None => return,
        },
        None => return,
    };
    if on_droid {
        c["modelOptions"][AUTONOMY_OPTION] = json!(level.wire());
    }
    set_access(c, level.access());
}

/// Whether a model option is the level (kept out of the options the model
/// picker shows and sends back).
pub fn is_level_option(key: &str) -> bool {
    key == AUTONOMY_OPTION
}

#[cfg(test)]
mod tests {
    use super::*;

    fn droid_chat(options: Json, access: Option<&str>) -> Json {
        let mut c = json!({ "harness": DROID_SLUG, "model": "scripted", "modelOptions": options });
        if let Some(a) = access {
            c["access"] = json!(a);
        }
        c
    }

    fn values(levels: &Value) -> Vec<(String, String, String)> {
        let Value::List(list) = levels else { panic!("a list") };
        list.iter()
            .map(|l| {
                let s = |k: &str| crate::auth::text(l.field(k).expect(k));
                (s("value"), s("mode"), s("icon"))
            })
            .collect()
    }

    #[test]
    fn autonomy_chip_offers_droids_four_levels_only_to_droid() {
        let four = values(&levels_of_harness(DROID_SLUG));
        let want: Vec<(String, String, String)> = [
            ("off", "supervised"),
            ("low", "edits"),
            ("medium", "edits"),
            ("high", "full"),
        ]
        .iter()
        .map(|(v, m)| (v.to_string(), m.to_string(), format!("access-{m}")))
        .collect();
        assert_eq!(four, want);
        for other in ["claude-code", "codex", "acp.factory-droid"] {
            assert!(matches!(levels_of_harness(other), Value::Nil), "{other}");
            assert!(chip(&json!({ "harness": other, "access": "supervised" })).is_none(), "{other}");
        }
    }

    /// The chip's words (ui/locales/en.json, read by ds/composer_levels)
    /// are Factory's, as `Autonomy` keeps them.
    #[test]
    fn autonomy_chip_words_are_factorys() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("ui/locales/en.json");
        let en: Json = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let words = &en["ds"]["composer"]["access"]["autonomy"];
        assert_eq!(words["heading"], json!("Autonomy level"));
        for level in Autonomy::ALL {
            assert_eq!(words[level.wire()], json!(level.label()), "{}", level.wire());
            assert_eq!(words[format!("{}_hint", level.wire())], json!(level.description()), "{}", level.wire());
        }
    }

    #[test]
    fn autonomy_chip_reads_a_droid_chats_level() {
        let at = |c: &Json| chip(c).map(|(v, _)| v);
        assert_eq!(at(&droid_chat(json!({ "droidAutonomy": "medium" }), Some("auto-accept-edits"))), Some("medium"));
        // None set: its access mode's (supervised off, edits low, full high).
        assert_eq!(at(&droid_chat(json!({}), Some("supervised"))), Some("off"));
        assert_eq!(at(&droid_chat(json!({}), Some("auto-accept-edits"))), Some("low"));
        assert_eq!(at(&droid_chat(json!({}), None)), Some("high"));
    }

    #[test]
    fn autonomy_chip_writes_the_level_and_its_access_together() {
        for (picked, access) in [("off", Some("supervised")), ("low", Some("auto-accept-edits")), ("medium", Some("auto-accept-edits")), ("high", None)] {
            let was = droid_chat(json!({}), Some("supervised"));
            let mut c = was.clone();
            merge(&mut c, &was, Some(picked));
            assert_eq!(c["modelOptions"]["droidAutonomy"], json!(picked), "{picked}");
            assert_eq!(c["access"].as_str(), access, "{picked}");
        }
        // A Zeron mode from a draft made before Droid was picked: the level
        // it maps to.
        let was = droid_chat(json!({ "droidAutonomy": "medium" }), Some("auto-accept-edits"));
        let mut c = was.clone();
        merge(&mut c, &was, Some("full"));
        assert_eq!(c["modelOptions"]["droidAutonomy"], json!("high"));
        assert!(c.get("access").is_none());
    }

    #[test]
    fn autonomy_level_survives_options_picked_whole() {
        let was = droid_chat(json!({ "droidAutonomy": "medium" }), Some("auto-accept-edits"));
        let mut c = was.clone();
        c["modelOptions"] = json!({ "lead": "b" });
        merge(&mut c, &was, None);
        assert_eq!(c["modelOptions"], json!({ "lead": "b", "droidAutonomy": "medium" }));
        assert_eq!(c["access"], json!("auto-accept-edits"));
    }

    #[test]
    fn autonomy_chip_leaves_other_agents_as_zeron_has_them() {
        for harness in ["claude-code", "codex"] {
            let was = json!({ "harness": harness, "model": "m", "modelOptions": {}, "access": "auto-accept-edits" });
            // Zeron's own mode: as `merged_config` wrote it.
            let mut c = was.clone();
            merge(&mut c, &was, Some("edits"));
            assert_eq!(c, was, "{harness}");
            // A level a draft kept from Droid: its nearest mode, no level.
            let mut c = was.clone();
            merge(&mut c, &was, Some("high"));
            assert!(c.get("access").is_none(), "{harness}");
            assert!(c["modelOptions"].get("droidAutonomy").is_none(), "{harness}");
        }
    }
}
