//! What a person's message shows, as the Factory desktop app draws one
//! (`XPs`/`JPs` R:83855-83885): blocks meant for the model, not the person,
//! are taken out of its text — `<system-reminder>`, `<system-notification>`
//! and Factory's delegation and Slack/Teams context tags. A block whose
//! closing tag is missing stays as written (`YPs`).
//!
//! Droid's own prompts carry them: an automation run's instructions, and
//! `/create-skill`'s task ([`super::create_skill`]).

const TAGS: [&str; 7] = [
    "system-reminder",
    "system-notification",
    "remote-delegation-instructions",
    "user-delegation-instructions",
    "slack-thread",
    "slack-image-manifest",
    "teams-conversation",
];

/// `text` without its model-only blocks, trimmed when any was taken out
/// (Factory trims what remains). Text without one comes back unchanged.
pub fn visible(text: &str) -> std::borrow::Cow<'_, str> {
    if !TAGS.iter().any(|tag| text.contains(&format!("<{tag}>"))) {
        return std::borrow::Cow::Borrowed(text);
    }
    let mut out = text.to_owned();
    for tag in TAGS {
        out = strip(&out, &format!("<{tag}>"), &format!("</{tag}>"));
    }
    std::borrow::Cow::Owned(out.trim().to_owned())
}

/// `YPs`: each `open … close` pair out, the innermost `open` before a
/// `close` starting the block.
fn strip(text: &str, open: &str, close: &str) -> String {
    let mut kept = String::new();
    let mut at = 0;
    while at < text.len() {
        let Some(start) = text[at..].find(open).map(|i| at + i) else {
            break;
        };
        let Some(end) = text[start + open.len()..].find(close).map(|i| start + open.len() + i) else {
            break;
        };
        let start = text[..end].rfind(open).unwrap_or(start);
        kept.push_str(&text[at..start]);
        at = end + close.len();
    }
    kept.push_str(&text[at..]);
    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_only_blocks_leave_the_shown_text() {
        let text = "<system-notification>\n# Task\n</system-notification>\n<system-reminder>\nref\n</system-reminder>\nCreate a reusable skill: x";
        assert_eq!(visible(text), "Create a reusable skill: x");
        assert_eq!(visible("<system-reminder>\nYou are running an automation.\n</system-reminder>\nCheck the build"), "Check the build");
    }

    #[test]
    fn plain_and_unclosed_text_stays_as_written() {
        assert!(matches!(visible("hello <b>"), std::borrow::Cow::Borrowed("hello <b>")));
        assert_eq!(visible("a <system-reminder> never closed"), "a <system-reminder> never closed");
    }

    #[test]
    fn a_message_of_only_blocks_shows_nothing() {
        assert_eq!(visible("<slack-thread>t</slack-thread>"), "");
    }
}
