//! What a person's message shows, as the Factory desktop app draws one
//! (`XPs`/`JPs` R:83855-83885): blocks meant for the model, not the person,
//! are taken out of its text — `<system-reminder>`, `<system-notification>`
//! and Factory's delegation and Slack/Teams context tags. A block whose
//! closing tag is missing stays as written (`YPs`).
//!
//! Droid's own prompts carry them: an automation run's instructions, and
//! `/create-skill`'s task.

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

/// A Task prompt's framing (`$8r`, `H8r`, `jwn`, `n7r`, `Qwn`; Droid's
/// `TASK_INVOCATION_PROMPT_HEADING` and `extractTaskInvocationAssignment`).
const TASK_HEADING: &str = "# Task Tool Invocation\n\nSubagent type: ";
const TASK_BEGIN: &str = "\n---BEGIN TASK FROM PARENT AGENT---\n";
const TASK_END: &str = "---END TASK FROM PARENT AGENT---";
const TASK_LEAD_IN: &str = "Execute the following assignment precisely and efficiently. Do not perform any other work.";
const TASK_REPORTING: &str = "\n\n## Reporting requirements\n";

/// The assignment inside the prompt that started a Task's subagent, without
/// the framing written for the model (`i7r`, R:199573). `None` for other text.
fn task_assignment(text: &str) -> Option<&str> {
    if !text.starts_with(TASK_HEADING) {
        return None;
    }
    let lead_in = format!("\n## Task\n{TASK_LEAD_IN}\n");
    let start = text.match_indices(TASK_BEGIN).map(|(at, _)| at).find(|&at| {
        text[..at].ends_with("\n## Task") || text[..at].ends_with(&lead_in)
    })? + TASK_BEGIN.len();
    let end = text.rfind(&format!("\n{TASK_END}"))?;
    if end < start {
        return None;
    }
    let trailer = &text[end + 1 + TASK_END.len()..];
    let reporting = trailer
        .strip_prefix(TASK_REPORTING)
        .is_some_and(|list| list.split('\n').all(|line| line.starts_with("- ")));
    (trailer.is_empty() || reporting).then(|| &text[start..end])
}

/// A person's view of a user message: a Task prompt reads "Subagent Prompt:
/// {assignment}" (`UYi`, R:345323), anything else as it is.
pub fn shown_user_text(text: &str) -> std::borrow::Cow<'_, str> {
    match task_assignment(text) {
        Some(assignment) => format!("Subagent Prompt: {}", assignment.trim()).into(),
        None => text.into(),
    }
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
    fn a_task_prompt_shows_only_its_assignment() {
        let prompt = "# Task Tool Invocation\n\nSubagent type: explorer\nTask description: ---BEGIN TASK FROM PARENT AGENT---\n\n## Context\nStay within this assignment.\n\n## Task\n---BEGIN TASK FROM PARENT AGENT---\nFind names.\n---END TASK FROM PARENT AGENT---";
        assert_eq!(shown_user_text(prompt), "Subagent Prompt: Find names.");
        // Older prompts carry a lead-in and a list of reporting requirements.
        let older = format!(
            "# Task Tool Invocation\n\nSubagent type: worker\n\n## Task\n{TASK_LEAD_IN}\n\n---BEGIN TASK FROM PARENT AGENT---\nDo it.\n---END TASK FROM PARENT AGENT---\n\n## Reporting requirements\n- one\n- two"
        );
        assert_eq!(shown_user_text(&older), "Subagent Prompt: Do it.");
        // Anything else after the frame isn't Droid's prompt.
        let other = format!("{prompt}\nMore");
        assert_eq!(shown_user_text(&other), other);
        assert_eq!(shown_user_text("# Task Tool Invocation"), "# Task Tool Invocation");
    }

    #[test]
    fn a_message_of_only_blocks_shows_nothing() {
        assert_eq!(visible("<slack-thread>t</slack-thread>"), "");
    }
}
