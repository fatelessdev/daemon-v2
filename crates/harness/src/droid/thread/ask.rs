//! An answered `AskUser` as Factory's card shows it.
use super::*;

pub(super) const ASK_USER: &str = "AskUser";

/// An answered `AskUser` as Factory's card shows it (`TGa`): its questions
/// and answers from the result Droid saved (`N. [question] …` then
/// `[answer] …`, read as `E1a`), drawn as Zeron's answered question card. A
/// failed or dismissed one shows its result, else "AskUser failed". A call
/// still waiting has no part: the run's own question card asks it.
pub(super) fn ask_part(id: &str, result: &AgentEvent) -> Option<MessagePart> {
    let AgentEvent::ToolResult { is_error, output, .. } = result else {
        return None;
    };
    let text = output.as_deref().unwrap_or_default().trim();
    let part_id = format!("ask@{id}");
    if *is_error {
        let message = if text.is_empty() { "AskUser failed" } else { text };
        return Some(MessagePart::Error { id: part_id, message: message.to_owned() });
    }
    let pairs = asked_and_answered(text);
    if pairs.is_empty() {
        return None;
    }
    Some(queued_ask::answered_input(part_id, id.to_owned(), pairs.into_iter().map(|(question, answer)| (question, vec![answer]))))
}

/// `E1a`: an `AskUser` result's question and answer pairs, each running on
/// to the next tag line.
pub(super) fn asked_and_answered(text: &str) -> Vec<(String, String)> {
    let mut pairs: Vec<(Vec<&str>, Option<Vec<&str>>)> = Vec::new();
    let mut in_answer = false;
    for line in text.lines() {
        let numbered = line.trim_start_matches(|c: char| c.is_ascii_digit());
        let numbered = if numbered.len() < line.len() {
            numbered.strip_prefix('.').map(str::trim_start).unwrap_or(line)
        } else {
            line
        };
        if let Some(question) = tag(numbered, "[question]") {
            pairs.push((vec![question], None));
            in_answer = false;
        } else if let Some(answer) = tag(line, "[answer]") {
            match pairs.last_mut() {
                Some((_, slot @ None)) => *slot = Some(vec![answer]),
                _ => pairs.push((Vec::new(), Some(vec![answer]))),
            }
            in_answer = true;
        } else if let Some((question, answer)) = pairs.last_mut() {
            match answer {
                Some(answer) if in_answer => answer.push(line),
                _ => question.push(line),
            }
        }
    }
    pairs
        .into_iter()
        .map(|(question, answer)| {
            (question.join("\n").trim().to_owned(), answer.unwrap_or_default().join("\n").trim().to_owned())
        })
        .collect()
}

/// The rest of `line` after `name`, matched without case.
pub(super) fn tag<'a>(line: &'a str, name: &str) -> Option<&'a str> {
    let head = line.get(..name.len())?;
    head.eq_ignore_ascii_case(name).then(|| line[name.len()..].trim_start_matches([' ', '\t']))
}
