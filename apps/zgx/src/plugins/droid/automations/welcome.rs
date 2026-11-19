//! The welcome cards (`automationsWelcomeDialog`, R:548552-548716): shown
//! the first time the page opens and again from "How automations work".
//! The second card lists the triggers Daemon supports (brief §7: Scheduled
//! for now; the rest when connectors land, `references/backlog.md`).
//!
//! Copied from the GPUI app's `crates/ui/src/automations/welcome.rs` (that copy goes
//! in phase 5), only its imports changed, for the Droid proxy (droid.rs).
use std::path::Path;

/// Factory's mark (`oSd`, `factory:automations:welcome-seen:v1`), kept as a
/// file beside Zeron's other settings.
const SEEN_FILE: &str = "automations-welcome-seen-v1";

pub fn seen(data_dir: &Path) -> bool {
    data_dir.join(SEEN_FILE).exists()
}

pub fn mark_seen(data_dir: &Path) {
    let _ = std::fs::create_dir_all(data_dir);
    let _ = std::fs::write(data_dir.join(SEEN_FILE), b"1");
}

/// One card: its title and body (`<term>` spans are emphasised).
pub struct Card {
    pub title: &'static str,
    pub body: String,
}

/// `welcomeTriggerCopy` for the triggers Daemon supports.
const SUPPORTED_TRIGGERS: [&str; 1] = ["on a <term>schedule</term>"];

/// `nMu`'s three cards.
pub fn cards() -> [Card; 3] {
    let triggers = match SUPPORTED_TRIGGERS.as_slice() {
        [one] => (*one).to_owned(),
        [rest @ .., last] => format!("{}, or {last}", rest.join(", ")),
        [] => String::new(),
    };
    [
        Card {
            title: "Put Droid to work on a trigger",
            body: "An <term>automation</term> is a prompt plus a trigger. Each time the trigger fires, Droid starts a full session with your repositories, tools, and connectors, does the work, and posts the result where your team already looks.".into(),
        },
        Card {
            title: "Choose what starts a run",
            body: format!(
                "Each automation has one trigger. Run it {triggers}. Every run is a session you can open, follow, and pick up from."
            ),
        },
        Card {
            title: "Start from a use case",
            body: "Browse <term>templates</term> for the jobs teams automate most, or describe what you want and Droid sets it up with you in chat. To change an automation later, tell Droid what to do differently.".into(),
        },
    ]
}

/// "Automations · Welcome · 1 of 3" (`eyebrow`, in Zeron's case: deviation 70).
pub fn eyebrow(step: usize) -> String {
    format!("Automations · Welcome · {} of 3", step + 1)
}

/// `body` as one line of text with the byte ranges of its `<term>` spans, for
/// drawing as a single wrapped paragraph.
pub fn paragraph(body: &str) -> (String, Vec<std::ops::Range<usize>>) {
    let mut text = String::new();
    let mut terms = Vec::new();
    for (run, term) in runs(body) {
        let start = text.len();
        text.push_str(&run);
        if term {
            terms.push(start..text.len());
        }
    }
    (text, terms)
}

/// Splits `<term>…</term>` into (text, emphasised) runs.
pub fn runs(body: &str) -> Vec<(String, bool)> {
    let mut out = Vec::new();
    let mut rest = body;
    while let Some(start) = rest.find("<term>") {
        if start > 0 {
            out.push((rest[..start].to_owned(), false));
        }
        let after = &rest[start + "<term>".len()..];
        let end = after.find("</term>").unwrap_or(after.len());
        out.push((after[..end].to_owned(), true));
        rest = after.get(end + "</term>".len()..).unwrap_or("");
    }
    if !rest.is_empty() {
        out.push((rest.to_owned(), false));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_trigger_card_lists_what_daemon_supports() {
        let cards = cards();
        assert_eq!(cards[1].body, "Each automation has one trigger. Run it on a <term>schedule</term>. Every run is a session you can open, follow, and pick up from.");
        assert_eq!(
            runs(&cards[1].body)[1],
            ("schedule".to_owned(), true)
        );
        let (text, terms) = paragraph(&cards[0].body);
        assert!(text.starts_with("An automation is a prompt plus a trigger."), "{text}");
        assert_eq!(&text[terms[0].clone()], "automation");
        assert_eq!(eyebrow(0), "Automations · Welcome · 1 of 3");
    }
}
