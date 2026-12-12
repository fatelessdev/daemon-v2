//! The welcome cards (`automationsWelcomeDialog`, R:548552-548716): shown
//! the first time the page opens and again from "How automations work".
//! The second card lists the triggers Daemon supports (brief §7: Scheduled
//! for now; the rest when connectors land, `references/backlog.md`).
//!
//! Moved from the retired GPUI app (`git show b81032c7:crates/ui/src/automations/welcome.rs`).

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
        assert_eq!(eyebrow(0), "Automations · Welcome · 1 of 3");
    }
}
