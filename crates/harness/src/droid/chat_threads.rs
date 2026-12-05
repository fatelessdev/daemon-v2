//! A MessageUser chat's threads, placed as the Factory desktop app places
//! them (desktop 1.28.0's `bye`, R28:103771-103883, over Droid's own
//! `ChatThreadIndex`, packages/utils/src/session/index.ts:2443, "the one
//! rule the CLI and every client place messages by").
//!
//! A workstream lead whose tag says `userMessaging: "tool"` reaches the
//! person only through MessageUser, so its transcript is the lead's posts:
//! - its plain text is never shown (an assistant message's text blocks are
//!   dropped; thinking stays);
//! - a post that starts a thread stays where it was made, one that replies
//!   moves into its thread, and one that failed (its result an error) shows
//!   nowhere;
//! - a person's message is placed by its `replyTo`: a reply moves into its
//!   thread;
//! - an AskUser question or a RequestAttention request that names a thread
//!   moves into it.
//!
//! [`place`] is pure: [`super::thread::Thread`] hands it the session's
//! messages and their results, and draws what it says.
use std::collections::{HashMap, HashSet};

use serde_json::Value;
use zeron_proto::droid_session::{ChatThread, ThreadEntry};

use super::normalize::string;

pub(super) const MESSAGE_USER: &str = "MessageUser";
const ASK_USER: &str = "AskUser";
const REQUEST_ATTENTION: &str = "RequestAttention";
/// The calls whose input placement reads.
pub(super) const READS: [&str; 3] = [MESSAGE_USER, ASK_USER, REQUEST_ATTENTION];

/// Where [`ChatThreadIndex::place`] put a message (`ChatThreadPlacement`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Placement {
    Root,
    Reply { root: String, quoted: String },
    Unresolved,
    Duplicate,
}

/// Droid's `ChatThreadIndex`: messages are placed in transcript order with
/// the ids they answer. One answering nothing is a root; one answering a
/// placed message joins its thread, preferring the first id whose thread is
/// resolved; one answering only ids not placed is unresolved, and so is a
/// reply to an unresolved message, a chain of them sharing the thread id of
/// its first message. An id keeps its first placement.
#[derive(Debug, Default)]
pub struct ChatThreadIndex {
    /// id → (thread id, resolved).
    threads: HashMap<String, (String, bool)>,
}

impl ChatThreadIndex {
    pub fn place(&mut self, id: &str, answers: &[String]) -> Placement {
        if self.threads.contains_key(id) {
            return Placement::Duplicate;
        }
        if answers.is_empty() {
            self.threads.insert(id.to_owned(), (id.to_owned(), true));
            return Placement::Root;
        }
        let placed: Vec<(&String, String, bool)> = answers
            .iter()
            .filter_map(|quoted| self.threads.get(quoted).map(|(thread, resolved)| (quoted, thread.clone(), *resolved)))
            .collect();
        let parent = placed.iter().find(|(_, _, resolved)| *resolved).or(placed.first()).cloned();
        if let Some((quoted, thread, true)) = parent {
            self.threads.insert(id.to_owned(), (thread.clone(), true));
            return Placement::Reply { root: thread, quoted: quoted.clone() };
        }
        let thread = parent.map_or_else(|| id.to_owned(), |(_, thread, _)| thread);
        self.threads.insert(id.to_owned(), (thread, false));
        Placement::Unresolved
    }

    /// The thread `id` is in: its root, or for an unresolved message the
    /// first message of its unresolved chain.
    pub fn thread_of(&self, id: &str) -> Option<&str> {
        self.threads.get(id).map(|(thread, _)| thread.as_str())
    }
}

/// A message of the session, as [`place`] reads it.
pub struct Message<'a> {
    pub id: &'a str,
    pub created_at: i64,
    pub kind: Kind<'a>,
}

pub enum Kind<'a> {
    /// One a person sent to the chat, the only user message that starts or
    /// joins a thread (Droid's `isChatThreadHumanMessage`): its `replyTo`,
    /// the text it shows, and whether an automation sent it
    /// (`userMessageSource`, or a pull request autofix's id).
    Person { reply_to: Vec<String>, text: String, automation: bool },
    /// The lead's: its blocks in order.
    Assistant { blocks: &'a [Value] },
    /// Anything else (tool results, notices): no thread's concern here.
    Other,
}

/// A call's result as the session holds it: (is it an error, its text).
pub type Outcome = (bool, String);

/// What [`place`] made of a MessageUser chat.
#[derive(Debug, Default, PartialEq)]
pub struct Placed {
    /// What left the main list for a thread (`rootIdsByReplyId`'s keys): a
    /// person's replies by message id; posts, questions and requests by
    /// their call's id.
    pub moved: HashSet<String>,
    /// MessageUser calls that posted nothing (their result is an error):
    /// shown nowhere.
    pub dropped: HashSet<String>,
    /// Each post still in the main list, by its call's id: its text.
    pub posts: HashMap<String, String>,
    /// Every thread, in the order its root was placed.
    pub threads: Vec<ChatThread>,
}

/// Droid's `readToolThreadIdInput` (`TVe`): a call's `threadId`, trimmed.
fn thread_input(input: &Value) -> Option<String> {
    input["threadId"].as_str().map(str::trim).filter(|t| !t.is_empty()).map(str::to_owned)
}

/// The thread a MessageUser result names (`Zbl`).
fn result_thread(text: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(text).ok()?;
    parsed["threadId"].as_str().filter(|t| !t.is_empty()).map(str::to_owned)
}

/// An AskUser result that queued nothing: its questions were already
/// pending as another call (`lxt`, `ixs` R:38139).
fn already_pending(text: &str) -> bool {
    let line = text.split('\n').next().unwrap_or_default();
    line.strip_prefix("Not queued again: these questions are already pending as AskUser call ")
        .and_then(|rest| rest.split_once(". "))
        .is_some_and(|(call, tail)| {
            !call.is_empty()
                && !call.contains(char::is_whitespace)
                && tail == "The user's answers will arrive later as a user message; keep working."
        })
}

/// An AskUser call's first question (`Z4l`): its `questions`, else its
/// `questionnaire`'s first `[question]` line.
fn first_question(input: &Value) -> String {
    if let Some(question) = input["questions"].as_array().and_then(|q| q.first()) {
        return string(question, "question").to_owned();
    }
    input["questionnaire"]
        .as_str()
        .into_iter()
        .flat_map(str::lines)
        .find_map(|line| {
            let line = line.trim_start_matches(|c: char| c.is_ascii_digit());
            let line = line.strip_prefix('.').map_or(line, str::trim_start);
            let lower = line.get(..10)?.to_ascii_lowercase();
            (lower == "[question]").then(|| line[10..].trim_start_matches([' ', '\t']).to_owned())
        })
        .unwrap_or_default()
}

/// A RequestAttention result's doc (`jVe`): the request stands when it
/// names a path.
fn attention_path(text: &str) -> bool {
    serde_json::from_str::<Value>(text).is_ok_and(|v| v["path"].as_str().is_some_and(|p| !p.is_empty()))
}

/// An automation's run prompt (`A6n`): its name and the prompt after the
/// header `Automation run: "<name>" (trigger: …, run id: …)`.
pub(super) fn automation_prompt(text: &str) -> Option<(String, String)> {
    let rest = text.strip_prefix("Automation run: ")?;
    let mut end = None;
    let mut escaped = false;
    for (at, c) in rest.char_indices().skip(1) {
        match c {
            _ if escaped => escaped = false,
            '\\' => escaped = true,
            '"' => {
                end = Some(at);
                break;
            }
            _ => {}
        }
    }
    let (quoted, after) = rest.split_at(end? + 1);
    if !quoted.starts_with('"') || quoted.chars().any(|c| (c as u32) < 32) {
        return None;
    }
    let name: String = serde_json::from_str(quoted).ok()?;
    let after = after.strip_prefix(" (trigger: ")?;
    let (trigger, after) = after.split_once(", run id: ")?;
    if trigger.is_empty() || trigger.contains(')') {
        return None;
    }
    let (run, after) = after.split_once(')')?;
    if run.is_empty() || run.contains(char::is_whitespace) {
        return None;
    }
    let after = after.strip_prefix("\r\n").or_else(|| after.strip_prefix('\n')).or(after.is_empty().then_some(after))?;
    if name.trim().is_empty() {
        return None;
    }
    Some((name, after.trim_start_matches(['\r', '\n']).to_owned()))
}

/// A thread as it is built (`threadsByRootId`'s values): its entries in the
/// order they came.
#[derive(Default)]
struct Building {
    entries: Vec<ThreadEntry>,
}

/// `bye`: the chat's messages as a MessageUser chat shows them.
/// `result(call)` is the call's result, if one came; `unloaded` when the
/// session's earlier messages aren't held, so a reply whose root isn't here
/// opens that thread without it (`unloadedThreads`).
pub fn place(messages: &[Message], result: &dyn Fn(&str) -> Option<Outcome>, unloaded: bool) -> Placed {
    // Calls a reply can't join while their own thread is unknown
    // (`threadlessIds`): in an unloaded window, every call but a post's.
    let mut threadless: HashSet<String> = HashSet::new();
    if unloaded {
        for message in messages {
            if let Kind::Assistant { blocks } = message.kind {
                for block in blocks.iter().filter(|b| string(b, "type") == "tool_use") {
                    if string(block, "name") != MESSAGE_USER {
                        threadless.insert(string(block, "id").to_owned());
                    }
                }
            }
        }
    }
    let mut index = ChatThreadIndex::default();
    let mut roots: Vec<String> = Vec::new();
    let mut root_entries: HashMap<String, ThreadEntry> = HashMap::new();
    let mut root_of: HashMap<String, String> = HashMap::new();
    let mut threads: HashMap<String, Building> = HashMap::new();
    let mut unloaded_roots: HashSet<String> = HashSet::new();
    let mut placed = Placed::default();

    // `p`: in an unloaded window, an unresolved reply joins the thread of an
    // id it answers that's in one, else opens a thread for the first id.
    let widen = |id: &str,
                 answers: &[String],
                 placement: Placement,
                 threadless: &mut HashSet<String>,
                 root_of: &HashMap<String, String>,
                 threads: &mut HashMap<String, Building>,
                 unloaded_roots: &mut HashSet<String>,
                 roots: &mut Vec<String>|
     -> Placement {
        let Some(first) = answers.first() else {
            return placement;
        };
        if !unloaded || placement != Placement::Unresolved {
            return placement;
        }
        let joined = answers.iter().find(|a| root_of.contains_key(*a) && !threadless.contains(*a));
        if joined.is_none() && answers.iter().any(|a| threadless.contains(a)) {
            threadless.insert(id.to_owned());
            return placement;
        }
        let quoted = joined.unwrap_or(first).clone();
        let root = root_of.get(&quoted).cloned().unwrap_or_else(|| quoted.clone());
        if !threads.contains_key(&root) {
            threads.insert(root.clone(), Building::default());
            unloaded_roots.insert(root.clone());
            roots.push(root.clone());
        }
        Placement::Reply { root, quoted }
    };

    for message in messages {
        match &message.kind {
            Kind::Person { reply_to, text, automation } => {
                let parsed = automation_prompt(text);
                let entry = ThreadEntry {
                    id: message.id.to_owned(),
                    from_user: true,
                    text: parsed.as_ref().map_or_else(|| text.clone(), |(_, prompt)| prompt.clone()),
                    created_at: message.created_at,
                    automation: parsed.map(|(name, _)| name).or_else(|| automation.then(String::new)),
                    kind: "reply".into(),
                    waiting: false,
                };
                let placement = index.place(message.id, reply_to);
                match widen(
                    message.id,
                    reply_to,
                    placement,
                    &mut threadless,
                    &root_of,
                    &mut threads,
                    &mut unloaded_roots,
                    &mut roots,
                ) {
                    Placement::Root => {
                        open_root(message.id, entry, &mut roots, &mut root_entries, &mut threads, &mut unloaded_roots);
                    }
                    Placement::Reply { root, .. } => {
                        root_of.insert(message.id.to_owned(), root.clone());
                        placed.moved.insert(message.id.to_owned());
                        threads.entry(root).or_default().entries.push(entry);
                    }
                    Placement::Unresolved | Placement::Duplicate => {}
                }
            }
            Kind::Other => {}
            Kind::Assistant { blocks } => {
                // What moves into a thread, in the order of its blocks.
                let mut moving: Vec<(String, ThreadEntry)> = Vec::new();
                for block in blocks.iter().filter(|b| string(b, "type") == "tool_use") {
                    let (id, name, input) = (string(block, "id"), string(block, "name"), &block["input"]);
                    let outcome = result(id);
                    match name {
                        ASK_USER => {
                            // `eSl`: no question when the call failed or its
                            // questions were already pending elsewhere; a
                            // failed one still sits in the thread it named.
                            let quoted = match &outcome {
                                Some((true, _)) => thread_input(input),
                                Some((false, text)) if already_pending(text) => None,
                                _ => thread_input(input),
                            };
                            let Some(quoted) = quoted else { continue };
                            let placement = index.place(id, std::slice::from_ref(&quoted));
                            let placement = widen(
                                id,
                                std::slice::from_ref(&quoted),
                                placement,
                                &mut threadless,
                                &root_of,
                                &mut threads,
                                &mut unloaded_roots,
                                &mut roots,
                            );
                            if let Placement::Reply { root, .. } = placement {
                                moving.push((
                                    root,
                                    ThreadEntry {
                                        id: id.to_owned(),
                                        from_user: false,
                                        text: first_question(input),
                                        created_at: message.created_at,
                                        automation: None,
                                        kind: "question".into(),
                                        waiting: outcome.is_none(),
                                    },
                                ));
                            }
                        }
                        REQUEST_ATTENTION => {
                            // `e5l`: a request stands once its result names
                            // the doc; placed without widening (`r.place`).
                            let Some((false, text)) = &outcome else { continue };
                            let Some(quoted) = thread_input(input).filter(|_| attention_path(text)) else {
                                continue;
                            };
                            if let Placement::Reply { root, .. } = index.place(id, &[quoted]) {
                                moving.push((
                                    root,
                                    ThreadEntry {
                                        id: id.to_owned(),
                                        from_user: false,
                                        text: string(input, "note").trim().to_owned(),
                                        created_at: message.created_at,
                                        automation: None,
                                        kind: "request".into(),
                                        waiting: false,
                                    },
                                ));
                            }
                        }
                        MESSAGE_USER => {
                            // `OWs`: a failed call posted nothing.
                            if matches!(outcome, Some((true, _))) {
                                placed.dropped.insert(id.to_owned());
                                continue;
                            }
                            let quoted = thread_input(input);
                            let thread = outcome.as_ref().and_then(|(_, text)| result_thread(text)).or(quoted);
                            let text = string(input, "text").to_owned();
                            let answers: Vec<String> = thread.iter().cloned().collect();
                            let placement = match &outcome {
                                // A post still on its way may have posted
                                // nothing yet, so nothing can answer it: it
                                // joins a thread only if that one is known
                                // (`m`).
                                None => {
                                    threadless.insert(id.to_owned());
                                    let root = thread
                                        .as_ref()
                                        .filter(|t| !threadless.contains(*t))
                                        .and_then(|t| root_of.get(t).cloned().or_else(|| threads.contains_key(t).then(|| t.clone())));
                                    let placement = match (root, &thread) {
                                        (Some(root), Some(t)) => Placement::Reply { root, quoted: t.clone() },
                                        _ => Placement::Unresolved,
                                    };
                                    widen(
                                        id,
                                        &answers,
                                        placement,
                                        &mut threadless,
                                        &root_of,
                                        &mut threads,
                                        &mut unloaded_roots,
                                        &mut roots,
                                    )
                                }
                                Some(_) => {
                                    let placement = index.place(id, &answers);
                                    widen(
                                        id,
                                        &answers,
                                        placement,
                                        &mut threadless,
                                        &root_of,
                                        &mut threads,
                                        &mut unloaded_roots,
                                        &mut roots,
                                    )
                                }
                            };
                            let entry = ThreadEntry {
                                id: id.to_owned(),
                                from_user: false,
                                text: text.clone(),
                                created_at: message.created_at,
                                automation: None,
                                kind: "reply".into(),
                                waiting: false,
                            };
                            match placement {
                                Placement::Reply { root, .. } => moving.push((root, entry)),
                                Placement::Root => {
                                    open_root(id, entry, &mut roots, &mut root_entries, &mut threads, &mut unloaded_roots);
                                    placed.posts.insert(id.to_owned(), text);
                                }
                                Placement::Unresolved | Placement::Duplicate => {
                                    placed.posts.insert(id.to_owned(), text);
                                }
                            }
                        }
                        _ => {}
                    }
                }
                for (root, entry) in moving {
                    threadless.remove(&entry.id);
                    root_of.insert(entry.id.clone(), root.clone());
                    placed.moved.insert(entry.id.clone());
                    threads.entry(root).or_default().entries.push(entry);
                }
            }
        }
    }
    placed.threads = roots
        .into_iter()
        .map(|root| ChatThread {
            root: (!unloaded_roots.contains(&root)).then(|| root_entries.get(&root).cloned()).flatten(),
            entries: threads.remove(&root).map(|b| b.entries).unwrap_or_default(),
            root_id: root,
        })
        .collect();
    placed
}

/// `g`: a root's thread, keeping what an unloaded window had already put
/// in it before the root came.
fn open_root(
    id: &str,
    entry: ThreadEntry,
    roots: &mut Vec<String>,
    root_entries: &mut HashMap<String, ThreadEntry>,
    threads: &mut HashMap<String, Building>,
    unloaded_roots: &mut HashSet<String>,
) {
    if !unloaded_roots.remove(id) {
        roots.push(id.to_owned());
    }
    root_entries.insert(id.to_owned(), entry);
    threads.entry(id.to_owned()).or_default();
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use proptest::prelude::*;
    use serde_json::{Value, json};

    use super::{Kind, Message, Outcome, place};

    /// A chat's message as generated: a person's reply to some ids, or the
    /// lead's call (MessageUser or AskUser) naming a thread or not, with its
    /// result (none yet, an error, or one naming a thread).
    #[derive(Debug, Clone)]
    enum Gen {
        Person(Vec<usize>),
        Call { ask: bool, thread: Option<usize>, result: u8, named: Option<usize> },
    }

    fn id(i: usize) -> String {
        format!("m{i}")
    }

    fn chat() -> impl Strategy<Value = Vec<Gen>> {
        let one = prop_oneof![
            prop::collection::vec(0usize..10, 0..3).prop_map(Gen::Person),
            (any::<bool>(), prop::option::of(0usize..10), 0u8..3, prop::option::of(0usize..10))
                .prop_map(|(ask, thread, result, named)| Gen::Call { ask, thread, result, named }),
        ];
        prop::collection::vec(one, 1..10)
    }

    /// Every placed id with the thread it's in: a root's own id, an entry's
    /// root.
    fn homes(placed: &super::Placed) -> Vec<(String, String)> {
        placed
            .threads
            .iter()
            .flat_map(|t| {
                t.root.iter().map(|r| (r.id.clone(), t.root_id.clone())).chain(t.entries.iter().map(|e| (e.id.clone(), t.root_id.clone())))
            })
            .collect()
    }

    proptest! {
        /// Droid's rule (`ChatThreadIndex`: "an id keeps its first
        /// placement"; messages.ts `resolveChatThreads`): what a chat's
        /// beginning placed, the whole chat places the same way, so a
        /// transcript growing turn by turn never moves what it showed. And no
        /// message sits in two threads, nor both in a thread and in the main
        /// list as a post.
        #[test]
        fn a_growing_chat_never_moves_what_it_placed(chat_gen in chat()) {
            let blocks: Vec<Vec<Value>> = chat_gen
                .iter()
                .enumerate()
                .map(|(i, g)| match g {
                    Gen::Person(_) => vec![],
                    Gen::Call { ask, thread, .. } => {
                        let mut input = if *ask { json!({"questions": [{"question": "Which?"}]}) } else { json!({"text": format!("post {i}")}) };
                        if let Some(t) = thread {
                            input["threadId"] = json!(id(*t));
                        }
                        vec![json!({"type": "tool_use", "id": id(i), "name": if *ask { "AskUser" } else { "MessageUser" }, "input": input})]
                    }
                })
                .collect();
            let ids: Vec<String> = (0..chat_gen.len()).map(id).collect();
            let messages: Vec<Message> = chat_gen
                .iter()
                .enumerate()
                .map(|(i, g)| Message {
                    id: &ids[i],
                    created_at: i as i64 * 1000,
                    kind: match g {
                        Gen::Person(to) => Kind::Person { reply_to: to.iter().map(|t| id(*t)).collect(), text: format!("said {i}"), automation: false },
                        Gen::Call { .. } => Kind::Assistant { blocks: &blocks[i] },
                    },
                })
                .collect();
            let results: HashMap<String, Outcome> = chat_gen
                .iter()
                .enumerate()
                .filter_map(|(i, g)| match g {
                    Gen::Call { result: 1, .. } => Some((id(i), (true, "failed".to_owned()))),
                    Gen::Call { result: 2, named, ask, .. } => Some((
                        id(i),
                        (false, if *ask { "queued".to_owned() } else { named.map_or_else(|| json!({"messageId": id(i)}), |n| json!({"messageId": id(i), "threadId": id(n)})).to_string() }),
                    )),
                    _ => None,
                })
                .collect();
            let result = |call: &str| results.get(call).cloned();
            let whole = place(&messages, &result, false);
            let homes_whole: HashMap<String, String> = homes(&whole).into_iter().collect();
            prop_assert_eq!(homes_whole.len(), homes(&whole).len(), "an id in two threads: {:?}", whole.threads);
            for moved in &whole.moved {
                prop_assert!(!whole.posts.contains_key(moved), "{moved} moved and still posted");
            }
            for k in 1..messages.len() {
                let start = place(&messages[..k], &result, false);
                let homes_start: HashMap<String, String> = homes(&start).into_iter().collect();
                for placed in &ids[..k] {
                    prop_assert_eq!(homes_start.get(placed), homes_whole.get(placed), "{}'s thread changed as the chat grew from {} to {}", placed, k, messages.len());
                    prop_assert_eq!(start.posts.contains_key(placed), whole.posts.contains_key(placed), "{}'s post changed as the chat grew", placed);
                }
                prop_assert!(start.moved.is_subset(&whole.moved));
                prop_assert!(start.dropped.is_subset(&whole.dropped));
            }
        }
    }
}
