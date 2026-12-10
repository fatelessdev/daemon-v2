//! A queued (non-blocking) `AskUser` set's records, as the Factory desktop
//! app reads them. The call itself returns at once ("Queued. The user's
//! answers will arrive later…", `QUEUED_ASK_USER_RESULT_LINE`), so it shows no
//! card ([`super::thread`] `ask_part` finds no answers in it); the question
//! waits as the session's open card (`Prompt::Question { blocking: false }`).
//! Once the person answers or dismisses it, Droid writes a record message:
//!
//! - `ask-user-answer:<call>`: the record the agent reads, shown as Droid's
//!   (`EYi` re-roles it to the assistant), drawn as one block of every set it
//!   resolves (`MGa` → `RGa`, R:394574);
//! - `ask-user-receipt:<call>`: a receipt the app hides (`f0a`, R:344616,
//!   filtered at R:344764).
//!
//! Its text is `formatQueuedAskUserRecord`
//! (`droid-sdk-core/src/protocol/tools/queuedAskUser.ts:121`), read back as
//! the app's `fRi` (R:98092) reads it.

use zeron_proto::{UserInputAnswer, UserInputQuestion};

const ANSWER_PREFIX: &str = "ask-user-answer:";
const RECEIPT_PREFIX: &str = "ask-user-receipt:";
const QUESTION_LINE: &str = "Q: ";
const ANSWER_LINE: &str = "A: ";
/// `chat.askUserTool.dismissedWithoutAnswer`.
const DISMISSED_WITHOUT_ANSWER: &str = "Dismissed without an answer";

/// One set a record resolves.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Record {
    Answered { call: String, answers: Vec<(String, String)> },
    Dismissed { call: String, questions: Vec<String> },
}

/// Whether the message is a record the agent reads, drawn as Droid's.
pub(super) fn is_answer_record(message_id: &str) -> bool {
    message_id.len() > ANSWER_PREFIX.len() && message_id.starts_with(ANSWER_PREFIX)
}

/// Whether the message is a receipt the app never shows.
pub(super) fn is_receipt(message_id: &str) -> bool {
    message_id.len() > RECEIPT_PREFIX.len() && message_id.starts_with(RECEIPT_PREFIX)
}

/// `THs`: `^(Answered|Dismissed) queued questions \(AskUser call ([^)]+)\):`.
/// A superseded record names no answers and is no block.
fn header(line: &str) -> Option<(bool, &str)> {
    let (answered, rest) = if let Some(rest) = line.strip_prefix("Answered queued questions (AskUser call ") {
        (true, rest)
    } else {
        (false, line.strip_prefix("Dismissed queued questions (AskUser call ")?)
    };
    let end = rest.find(')')?;
    (end > 0 && rest[end + 1..].starts_with(':')).then(|| (answered, &rest[..end]))
}

/// `Pbn`: the JSON string after `prefix`, else nothing.
fn quoted(line: &str, prefix: &str) -> Option<String> {
    serde_json::from_str::<String>(line.strip_prefix(prefix)?).ok()
}

/// `fRi`: the sets a record's text resolves, in order.
pub(super) fn records(text: &str) -> Vec<Record> {
    let mut records: Vec<Record> = Vec::new();
    let mut question: Option<String> = None;
    for line in text.split('\n') {
        if let Some((answered, call)) = header(line) {
            question = None;
            let call = call.to_owned();
            records.push(if answered {
                Record::Answered { call, answers: Vec::new() }
            } else {
                Record::Dismissed { call, questions: Vec::new() }
            });
            continue;
        }
        let Some(last) = records.last_mut() else {
            continue;
        };
        if line.starts_with(QUESTION_LINE) {
            question = quoted(line, QUESTION_LINE);
            if let (Some(q), Record::Dismissed { questions, .. }) = (&question, &mut *last) {
                questions.push(q.clone());
            }
        } else if let (Record::Answered { answers, .. }, Some(q)) = (last, &question)
            && let Some(a) = quoted(line, ANSWER_LINE)
        {
            answers.push((q.clone(), a));
        }
    }
    records
}

/// The block an answer record draws (`RGa`), as Zeron's answered question
/// card: every answered question with its answer, every dismissed one with
/// none, or "Dismissed without an answer" when the block also answers some.
/// Nothing for a record that resolves no set.
pub(super) fn card(message_id: &str, text: &str) -> Option<zeron_doc::MessagePart> {
    let records = records(text);
    let any_answered = records.iter().any(|r| matches!(r, Record::Answered { .. }));
    let entries: Vec<(String, Option<String>)> = records
        .into_iter()
        .flat_map(|record| match record {
            Record::Answered { answers, .. } => answers.into_iter().map(|(q, a)| (q, Some(a))).collect::<Vec<_>>(),
            Record::Dismissed { questions, .. } => questions
                .into_iter()
                .map(|q| (q, any_answered.then(|| DISMISSED_WITHOUT_ANSWER.to_owned())))
                .collect(),
        })
        .collect();
    if entries.is_empty() {
        return None;
    }
    let id = format!("queued@{message_id}");
    Some(answered_input(id.clone(), id, entries.into_iter().map(|(question, answer)| (question, answer.into_iter().collect()))))
}

/// A resolved `Input` part, as Zeron's answered question card draws it: each
/// question numbered from 1 and answered by its labels. Both of Factory's
/// answered-ask readings (`fRi` here, `TGa` in [`super::thread`]) end in it.
pub(super) fn answered_input(
    id: String,
    request_id: String,
    pairs: impl IntoIterator<Item = (String, Vec<String>)>,
) -> zeron_doc::MessagePart {
    let (questions, answers) = pairs
        .into_iter()
        .enumerate()
        .map(|(ix, (question, labels))| {
            let id = (ix + 1).to_string();
            let asked = UserInputQuestion {
                id: id.clone(),
                header: String::new(),
                question,
                options: Vec::new(),
                multi_select: false,
                prefill: None,
                multiline: false,
                note: None,
            };
            (asked, UserInputAnswer { question_id: id, labels })
        })
        .unzip();
    zeron_doc::MessagePart::Input { id, request_id, questions, resolved: true, answers: Some(answers) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    /// `formatQueuedAskUserRecord` (`queuedAskUser.ts:121`), the writer of
    /// what [`records`] reads.
    fn format(record: &Record) -> String {
        match record {
            Record::Answered { call, answers } => std::iter::once(format!("Answered queued questions (AskUser call {call}):"))
                .chain(answers.iter().flat_map(|(q, a)| {
                    [format!("Q: {}", serde_json::to_string(q).unwrap()), format!("A: {}", serde_json::to_string(a).unwrap())]
                }))
                .collect::<Vec<_>>()
                .join("\n"),
            Record::Dismissed { call, questions } => std::iter::once(format!(
                "Dismissed queued questions (AskUser call {call}): the user closed them without answering; their answers will not arrive."
            ))
            .chain(questions.iter().map(|q| format!("Q: {}", serde_json::to_string(q).unwrap())))
            .collect::<Vec<_>>()
            .join("\n"),
        }
    }

    fn record() -> impl Strategy<Value = Record> {
        // A call id is a tool use id: no `)` and no line break.
        let call = "[A-Za-z0-9_:-]{1,24}";
        prop_oneof![
            (call, prop::collection::vec((any::<String>(), any::<String>()), 0..4))
                .prop_map(|(call, answers)| Record::Answered { call, answers }),
            (call, prop::collection::vec(any::<String>(), 0..4))
                .prop_map(|(call, questions)| Record::Dismissed { call, questions }),
        ]
    }

    proptest! {
        /// Whatever the questions and answers hold (line breaks, quotes,
        /// a line that looks like a header), a record Droid writes reads
        /// back as the sets it resolves, several in one message too.
        #[test]
        fn a_written_record_reads_back(sets in prop::collection::vec(record(), 1..4)) {
            let text = sets.iter().map(format).collect::<Vec<_>>().join("\n");
            prop_assert_eq!(records(&text), sets);
        }
    }
}
