//! A Droid session's conversation, kept as the Factory desktop app's store
//! keeps it (`daemon-sdk` `SessionStore`, the renderer's notification switch
//! at `renderer-index.js:100063-100480`): messages by id, in order, filled by
//! `load_session` and then each notification. A saved message takes the place
//! of what streamed (`upsertMessage`), a retraction takes it out
//! (`removeMessage`), and a compaction hides what's before its boundary
//! (`pruneMessagesBeforeCutoff`).
//!
//! [`Thread::pieces`] says what the transcript draws, in Zeron's own message
//! parts: one piece per message that shows anything. The engine joins them
//! with what only the chat holds and folds them into turns.
use std::collections::HashMap;

use serde_json::Value;
use zeron_doc::{MessagePart, fold_event_into_parts, sanitize_tool_call};
use zeron_proto::{
    AgentEvent, ToolCall, UserInputAnswer, UserInputQuestion,
    droid_session::{DroidSessionState, HookExecution, ToolActivity},
};

use super::chat_threads;
use super::normalize::{card, result_event, string};
use super::queued_ask;
use super::system_blocks;

const HOOK_PREFIX: &str = "hook-";

/// What Droid saves as a waiting call's result until it has one
/// (`TOOL_RESULT_PENDING_MARKER`, `@factory/common/sessionV2`).
const TOOL_RESULT_PENDING: &str = "__TOOL_RESULT_PENDING__";

/// The id of the reply opened for a streamed call that no message holds yet
/// (`pendingAssistantMessageId`); the saved reply takes its place.
pub fn stand_in_id(call: &str) -> String {
    format!("pending-assistant-{call}")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Role {
    User,
    Assistant,
    /// A tool's result, shown on its call's card.
    Tool,
    System,
}

#[derive(Debug, Clone)]
struct Message {
    role: Role,
    created_at: i64,
    updated_at: i64,
    /// What it shows; empty for a hidden message or a tool result.
    parts: Vec<MessagePart>,
    /// What a MessageUser chat places it by ([`chat_threads::place`]).
    source: Source,
}

/// A message as [`chat_threads::place`] reads it, kept from the saved
/// message. A reply still streaming has none ([`Source::Live`]): its calls
/// are read from its parts.
#[derive(Debug, Clone, Default)]
enum Source {
    /// One a person sent (Droid's `isChatThreadHumanMessage`).
    Person { reply_to: Vec<String>, text: String, automation: bool },
    /// A saved reply's blocks, each `{type}`, a call's with its `id` and
    /// `name`, and the `input` of the calls a thread reads.
    Assistant(Vec<Value>),
    #[default]
    Live,
    Other,
}

/// One message of the conversation as the transcript draws it.
#[derive(Debug, Clone, PartialEq)]
pub struct Piece {
    pub id: String,
    pub user: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub parts: Vec<MessagePart>,
}

/// A call as the session's messages hold it ([`Thread::call`]): its tool's
/// name, its input, and once it came its result (`isError`, output).
#[derive(Debug, Clone, PartialEq)]
pub struct Call {
    pub name: String,
    pub input: Value,
    pub result: Option<(bool, Option<String>)>,
}

/// One session's messages.
#[derive(Debug, Clone, Default)]
pub struct Thread {
    order: Vec<String>,
    messages: HashMap<String, Message>,
    /// Calls' names and inputs, by tool use id, for reading their results.
    calls: HashMap<String, (String, Value)>,
    /// Results by tool use id: a call's message can be replaced after its
    /// result came (`create_message` for one streamed so far).
    results: HashMap<String, AgentEvent>,
    /// The assistant message opened for a streamed call when none could hold
    /// it (`pendingAssistantMessageId`).
    pending: Option<String>,
    /// Hide what's before this message.
    cutoff: Option<String>,
    /// The last message of a turn that was stopped.
    stopped: Option<String>,
    /// The message each `AskUser` call is in, by tool use id: its answers
    /// show there once its result comes.
    asks: HashMap<String, String>,
    /// A person's images, as Droid keeps them in the message (base64), by
    /// the id of the part that shows each: (media type, data).
    images: HashMap<String, (String, String)>,
    /// The part each streamed thinking block went to, by (message, Droid's
    /// block index), until the message is saved.
    thinking_blocks: HashMap<(String, u64), String>,
    /// A workstream lead that reaches the person only through MessageUser
    /// (its tag's `userMessaging: "tool"`, `O0t`): its transcript shows its
    /// posts, placed in threads ([`chat_threads`]).
    message_user: bool,
    /// The session's earlier messages aren't all here
    /// (`hasOlderMessages`, until they're read): `unloadedThreads`.
    unloaded: bool,
}

impl Thread {
    /// The session as `load_session` gave it. A message that arrived live
    /// while the load was on its way, and that the load doesn't name, stays
    /// after it, as the desktop app's `loadSession` keeps one (R:99938).
    pub fn load(&mut self, messages: &[Value]) {
        let named: std::collections::HashSet<&str> = messages.iter().filter_map(|m| m["id"].as_str()).collect();
        let live: Vec<(String, Message)> = std::mem::take(&mut self.order)
            .into_iter()
            .filter(|id| !named.contains(id.as_str()))
            .filter_map(|id| self.messages.remove(&id).map(|message| (id, message)))
            .collect();
        let (calls, results) = (std::mem::take(&mut self.calls), std::mem::take(&mut self.results));
        let (asks, images) = (std::mem::take(&mut self.asks), std::mem::take(&mut self.images));
        *self = Self {
            calls,
            results,
            asks,
            images,
            cutoff: self.cutoff.take(),
            message_user: self.message_user,
            unloaded: self.unloaded,
            ..Self::default()
        };
        for message in messages {
            self.upsert(message);
        }
        for (id, message) in live {
            self.order.push(id.clone());
            self.messages.insert(id, message);
        }
    }

    /// Drop every message, before a load that stands for all of them.
    pub fn forget(&mut self) {
        self.order.clear();
        self.messages.clear();
        self.pending = None;
    }

    /// Messages older than what's held (`hasOlderMessages`), oldest first.
    pub fn prepend(&mut self, older: &[Value]) {
        let newer = std::mem::take(&mut self.order);
        for message in older {
            let known = message["id"].as_str().is_some_and(|id| newer.iter().any(|n| n == id));
            if !known {
                self.upsert(message);
            }
        }
        self.order.extend(newer);
    }

    fn order_if_new(&mut self, id: &str) {
        if !self.messages.contains_key(id) {
            self.order.push(id.to_owned());
        }
    }

    /// `upsertMessage`: a saved message, in place of what streamed under its
    /// id. A hidden one (`visibility: llm_only`, `hiddenFromUserViews`) keeps
    /// its place, since a compaction boundary can name it, and shows nothing.
    pub fn upsert(&mut self, message: &Value) {
        let Some(id) = message["id"].as_str().filter(|id| !id.is_empty()) else {
            return;
        };
        let role = match string(message, "role") {
            "user" => Role::User,
            "assistant" => Role::Assistant,
            "tool" => Role::Tool,
            "system" => Role::System,
            _ => return,
        };
        let created_at = message["createdAt"].as_i64().unwrap_or(0);
        let updated_at = message["updatedAt"].as_i64().unwrap_or(created_at);
        let blocks = message["content"].as_array().map(Vec::as_slice).unwrap_or_default();
        if role == Role::Tool {
            for block in blocks.iter().filter(|b| string(b, "type") == "tool_result") {
                self.result(block);
            }
        }
        for block in blocks.iter().filter(|b| string(b, "type") == "tool_use") {
            self.calls.insert(
                string(block, "id").to_owned(),
                (string(block, "name").to_owned(), block["input"].clone()),
            );
            if string(block, "name") == ASK_USER {
                self.asks.insert(string(block, "id").to_owned(), id.to_owned());
            }
        }
        if role == Role::User {
            for (n, block) in blocks.iter().filter(|b| person_image(b)).enumerate() {
                let source = &block["source"];
                self.images.insert(
                    image_part_id(n, id),
                    (string(source, "mediaType").to_owned(), string(source, "data").to_owned()),
                );
            }
        }
        self.thinking_blocks.retain(|(held, _), _| held != id);
        let hidden = message["hiddenFromUserViews"] == true
            || string(message, "visibility") == "llm_only"
            || queued_ask::is_receipt(id);
        // A queued AskUser set's record shows as Droid's block of the
        // answers, not as the person's text (`EYi`, `MGa`).
        let record = !hidden && role == Role::User && queued_ask::is_answer_record(id);
        let parts = if hidden {
            Vec::new()
        } else if record {
            queued_ask::card(id, &text_of(message, blocks)).into_iter().collect()
        } else {
            self.parts_of(id, role, message, blocks)
        };
        // The streamed call's stand-in gives way to the saved reply, which
        // takes its place in the order.
        if role == Role::Assistant
            && let Some(pending) = self.pending.take()
        {
            if let Some(at) = self.order.iter().position(|m| *m == pending) {
                self.order.remove(at);
            }
            self.messages.remove(&pending);
        }
        self.order_if_new(id);
        let source = source_of(id, role, message, blocks, &parts, hidden || record);
        let role = if record { Role::Assistant } else { role };
        self.messages.insert(id.to_owned(), Message { role, created_at, updated_at, parts, source });
    }

    fn parts_of(&self, id: &str, role: Role, message: &Value, blocks: &[Value]) -> Vec<MessagePart> {
        if let Some(hook) = hook_of(id, message) {
            return vec![hook_part(&hook)];
        }
        let mut parts = Vec::new();
        match role {
            Role::Tool => {}
            Role::User | Role::System => {
                let mut texts = 0;
                let plain = message["content"].as_str().map(|text| json_text(text));
                for block in plain.iter().chain(blocks.iter()) {
                    if string(block, "type") != "text" {
                        continue;
                    }
                    let shown = system_blocks::visible(string(block, "text"));
                    if !shown.is_empty() {
                        let shown = system_blocks::shown_user_text(&shown).into_owned();
                        parts.push(MessagePart::Text { id: format!("t{texts}@{id}"), text: shown });
                        texts += 1;
                    }
                }
                // A message from another session of the workstream (an agent's
                // report, the lead's assignment) names its sender as Zeron
                // names a message from another chat: in the routing header
                // the transcript lifts off (`DroidSender`, Factory's `sender`).
                if role == Role::User
                    && let Some(sender) = zeron_proto::droid_session::DroidSender::of(message)
                    && let Some(MessagePart::Text { text, .. }) = parts.first_mut()
                {
                    *text = zeron_proto::agent_messages::agent_message(sender.label(), &sender.chat_key(), text);
                }
                // The person's images, as the app draws them from the message.
                // Their bytes are kept here ([`Self::image`]); whoever shows
                // the part gives it a file.
                if role == Role::User {
                    for (n, block) in blocks.iter().filter(|b| person_image(b)).enumerate() {
                        let mime = string(&block["source"], "mediaType");
                        let ext = mime.strip_prefix("image/").unwrap_or("png").replace("jpeg", "jpg");
                        parts.push(MessagePart::Image {
                            id: image_part_id(n, id),
                            path: String::new(),
                            name: format!("image-{}.{ext}", n + 1),
                            mime_type: mime.to_owned(),
                        });
                    }
                }
            }
            Role::Assistant => {
                let (mut texts, mut thoughts) = (0, 0);
                for block in blocks {
                    match string(block, "type") {
                        "text" if !string(block, "text").is_empty() => {
                            parts.push(MessagePart::Text {
                                id: format!("t{texts}@{id}"),
                                text: string(block, "text").to_owned(),
                            });
                            texts += 1;
                        }
                        "thinking" if !string(block, "thinking").is_empty() => {
                            parts.push(MessagePart::Reasoning {
                                id: format!("r{thoughts}@{id}"),
                                text: string(block, "thinking").to_owned(),
                            });
                            thoughts += 1;
                        }
                        "tool_use" => self.fold_call(&mut parts, string(block, "id"), string(block, "name"), &block["input"]),
                        _ => {}
                    }
                }
            }
        }
        parts
    }

    /// A call's card, with its result if that came first.
    fn fold_call(&self, parts: &mut Vec<MessagePart>, id: &str, name: &str, input: &Value) {
        if name == ASK_USER {
            parts.extend(self.results.get(id).and_then(|result| ask_part(id, result)));
            return;
        }
        let Some(call) = card(name, input) else {
            return;
        };
        fold_event_into_parts(parts, &AgentEvent::ToolCall { id: id.to_owned(), call: shown(&call) });
        if let Some(result) = self.results.get(id) {
            fold_event_into_parts(parts, result);
        }
    }

    fn message_mut(&mut self, id: &str, role: Role) -> &mut Message {
        self.order_if_new(id);
        let now = now_ms();
        self.messages.entry(id.to_owned()).or_insert_with(|| Message {
            role,
            created_at: now,
            updated_at: now,
            parts: Vec::new(),
            source: if role == Role::Assistant { Source::Live } else { Source::Other },
        })
    }

    /// `assistant_text_delta` (`handleStreamingTextDelta`): onto the message's
    /// last text, or a new one.
    pub fn text_delta(&mut self, id: &str, delta: &str) {
        if id.is_empty() || delta.is_empty() {
            return;
        }
        let message = self.message_mut(id, Role::Assistant);
        let last = message.parts.iter_mut().rev().find_map(|p| match p {
            MessagePart::Text { text, .. } => Some(text),
            _ => None,
        });
        match last {
            Some(text) => text.push_str(delta),
            None => {
                let part = format!("t0@{id}");
                message.parts.push(MessagePart::Text { id: part, text: delta.to_owned() });
            }
        }
        message.updated_at = now_ms();
    }

    /// `thinking_text_delta` (`handleStreamingThinkingDelta`): onto its block.
    pub fn thinking_delta(&mut self, id: &str, block: u64, delta: &str) {
        if id.is_empty() || delta.is_empty() {
            return;
        }
        // Named as the saved message will name it: by its place among the
        // message's thoughts, not by Droid's block index, which also counts
        // the text and calls between them (Factory keeps the same map,
        // `rememberThinkingBlockContentIndex`). Named by the index, a thought
        // changed name when its message was saved and was drawn again.
        let known = self.thinking_blocks.get(&(id.to_owned(), block)).cloned();
        let message = self.message_mut(id, Role::Assistant);
        let part = known.unwrap_or_else(|| {
            let nth = message.parts.iter().filter(|p| matches!(p, MessagePart::Reasoning { .. })).count();
            format!("r{nth}@{id}")
        });
        let held = message.parts.iter_mut().find_map(|p| match p {
            MessagePart::Reasoning { id, text } if *id == part => Some(text),
            _ => None,
        });
        match held {
            Some(text) => text.push_str(delta),
            None => message.parts.push(MessagePart::Reasoning { id: part.clone(), text: delta.to_owned() }),
        }
        message.updated_at = now_ms();
        self.thinking_blocks.insert((id.to_owned(), block), part);
    }

    /// `assistant_message_retracted`: the message goes, and any stand-in with
    /// it (a retried attempt's calls never ran).
    pub fn retract(&mut self, id: &str) {
        let pending = self.pending.take();
        for gone in std::iter::once(id).chain(pending.as_deref()) {
            if self.messages.remove(gone).is_some() {
                self.order.retain(|m| m != gone);
            }
        }
    }

    /// `tool_call`: its card on the pending message, else the last message if
    /// that's a reply, else a stand-in reply opened for it. A call some reply
    /// already holds stays there.
    pub fn tool_call(&mut self, tool: &Value) {
        let (id, name, input) = (string(tool, "id"), string(tool, "name"), &tool["input"]);
        if id.is_empty() {
            return;
        }
        self.calls.insert(id.to_owned(), (name.to_owned(), input.clone()));
        let Some(call) = card(name, input) else {
            return;
        };
        let call = AgentEvent::ToolCall { id: id.to_owned(), call: shown(&call) };
        if self.pending.as_ref().is_some_and(|p| !self.messages.contains_key(p)) {
            self.pending = None;
        }
        let holder = match self.pending.clone() {
            Some(pending) => Some(pending),
            None => self.last_conversation_message().filter(|m| self.messages[m].role == Role::Assistant),
        };
        if let Some(holder) = holder {
            if let Some(message) = self.messages.get_mut(&holder) {
                fold_event_into_parts(&mut message.parts, &call);
            }
            return;
        }
        let held = self.messages.values().any(|m| {
            m.role == Role::Assistant && m.parts.iter().any(|p| matches!(p, MessagePart::Tool { id: t, .. } if t == id))
        });
        if held {
            return;
        }
        let pending = stand_in_id(id);
        let message = self.message_mut(&pending, Role::Assistant);
        fold_event_into_parts(&mut message.parts, &call);
        self.pending = Some(pending);
    }

    /// The last message that's part of the conversation (`uX`: not a saved
    /// hook, not a notice for the person).
    fn last_conversation_message(&self) -> Option<String> {
        self.order
            .iter()
            .rev()
            .find(|id| {
                self.messages.get(*id).is_some_and(|m| {
                    m.role != Role::System && !m.parts.iter().any(|p| p.id().starts_with(HOOK_PREFIX))
                })
            })
            .cloned()
    }

    /// `tool_result` (`handleToolResultNotification`): onto its call's card,
    /// and, once a reply holds the call, its tool message (`messageId`) is
    /// the conversation's last, as the desktop app adds it to its store. A
    /// call streamed after it then opens a stand-in that the saved reply
    /// replaces; joined to the reply before, the call showed twice once that
    /// reply was saved holding it too. (A result for a call no reply holds
    /// yet is the app's orphan, kept out of the order: `orphanedToolMessages`.)
    pub fn tool_result(&mut self, n: &Value) {
        self.result(n);
        let (message, call) = (string(n, "messageId"), string(n, "toolUseId"));
        if message.is_empty() || self.messages.contains_key(message) {
            return;
        }
        let held = self.messages.values().any(|m| {
            m.role == Role::Assistant && m.parts.iter().any(|p| matches!(p, MessagePart::Tool { id, .. } if id == call))
        });
        if held {
            self.message_mut(message, Role::Tool);
        }
    }

    /// A tool's result (a `tool_result` notification, or a saved `tool`
    /// message's block): onto its call's card.
    pub fn result(&mut self, block: &Value) {
        let id = string(block, "toolUseId");
        // A call still waiting (on a permission, a review) holds Droid's
        // placeholder in the saved session until it runs; that's no result,
        // and the call stays waiting until its own result comes, as the
        // desktop app's rows pass it by (`Y6e`'s `f.content === kqt`,
        // R:344756; `TOOL_RESULT_PENDING_MARKER`).
        if id.is_empty() || block["content"] == TOOL_RESULT_PENDING {
            return;
        }
        let (name, input) = self.calls.get(id).cloned().unwrap_or_default();
        let result = result_event(id, &name, &input, block["isError"] == true, &block["content"]);
        if name == ASK_USER {
            let part = ask_part(id, &result);
            if let (Some(part), Some(message)) =
                (part, self.asks.get(id).and_then(|holder| self.messages.get_mut(holder)))
            {
                message.parts.retain(|p| p.id() != part.id());
                message.parts.push(part);
                message.updated_at = now_ms();
            }
            self.results.insert(id.to_owned(), result);
            return;
        }
        for message in self.messages.values_mut() {
            if message.parts.iter().any(|p| matches!(p, MessagePart::Tool { id: t, .. } if t == id)) {
                fold_event_into_parts(&mut message.parts, &result);
                message.updated_at = now_ms();
                break;
            }
        }
        self.results.insert(id.to_owned(), result);
    }

    /// `session_compacted`: what's before `boundary` stops showing.
    pub fn set_cutoff(&mut self, boundary: Option<String>) {
        self.cutoff = boundary;
    }

    /// `agent_turn_completed`.
    pub fn turn_completed(&mut self, reason: &str) {
        // The last message that shows anything: a tool's result is a message
        // too and shows on its call's card, so the last in order is often one
        // no piece is named for, and the stop would mark nothing.
        let shown = || {
            self.order.iter().rev().find(|id| self.messages.get(*id).is_some_and(|m| !m.parts.is_empty()))
        };
        self.stopped = (reason == "cancelled").then(shown).flatten().cloned();
    }

    /// A person's image by its part's id: (media type, base64 data).
    pub fn image(&self, part: &str) -> Option<&(String, String)> {
        self.images.get(part)
    }

    /// A call by its tool use id, as the session's messages hold it: what
    /// the desktop app's transcript card reads (`Wjn`'s `input`, `result`,
    /// `isError`, R:408508).
    pub fn call(&self, id: &str) -> Option<Call> {
        let (name, input) = self.calls.get(id)?;
        let result = match self.results.get(id) {
            Some(AgentEvent::ToolResult { is_error, output, .. }) => Some((*is_error, output.clone())),
            _ => None,
        };
        Some(Call { name: name.clone(), input: input.clone(), result })
    }

    /// The turn holding the last message was stopped.
    pub fn stopped_at(&self) -> Option<&str> {
        self.stopped.as_deref()
    }

    /// What the transcript draws: from the cutoff on, each message that shows
    /// something, with running tools' output so far and hooks after the calls
    /// they ran around. A boundary no longer in the history fails open, as
    /// Droid's does.
    pub fn pieces(&self, state: &DroidSessionState) -> Vec<Piece> {
        let from = self
            .cutoff
            .as_ref()
            .and_then(|boundary| self.order.iter().position(|m| m == boundary))
            .unwrap_or(0);
        let mut pieces: Vec<Piece> = self.order[from..]
            .iter()
            .filter_map(|id| {
                let message = self.messages.get(id)?;
                let hook = message.parts.iter().any(|p| p.id().starts_with(HOOK_PREFIX));
                (!message.parts.is_empty()).then(|| Piece {
                    id: id.clone(),
                    // Droid saves a hook's run as a user-role message.
                    user: message.role == Role::User && !hook,
                    created_at: message.created_at,
                    updated_at: message.updated_at,
                    parts: message.parts.clone(),
                })
            })
            .collect();
        for piece in &mut pieces {
            for part in &mut piece.parts {
                live_output(part, &state.tools);
            }
        }
        for hook in &state.hooks {
            place_hook(&mut pieces, hook);
        }
        if let Some(placed) = self.placed() {
            self.show_threaded(&mut pieces, &placed);
        }
        pieces
    }

    /// The session is a MessageUser lead (its tag says so, [`Thread`]'s
    /// `message_user`), as the store reads it from its tags.
    pub fn set_message_user(&mut self, on: bool) {
        self.message_user = on;
    }

    /// Whether the session's earlier messages are still to be read.
    pub fn set_unloaded(&mut self, unloaded: bool) {
        self.unloaded = unloaded;
    }

    /// A MessageUser chat's threads; None for any other chat.
    pub fn chat_threads(&self) -> Option<Vec<zeron_proto::droid_session::ChatThread>> {
        self.placed().map(|placed| placed.threads)
    }

    /// `bye` over the whole session (Droid places from its full log; a
    /// compaction only hides what's before its boundary). A reply still
    /// streaming is read from its calls.
    fn placed(&self) -> Option<chat_threads::Placed> {
        if !self.message_user {
            return None;
        }
        let live: HashMap<&str, Vec<Value>> = self
            .order
            .iter()
            .filter_map(|id| {
                let message = self.messages.get(id)?;
                matches!(message.source, Source::Live).then(|| {
                    let blocks = message
                        .parts
                        .iter()
                        .filter_map(|part| match part {
                            MessagePart::Tool { id, .. } => {
                                let (name, input) = self.calls.get(id)?;
                                Some(serde_json::json!({"type": "tool_use", "id": id, "name": name, "input": input}))
                            }
                            _ => None,
                        })
                        .collect();
                    (id.as_str(), blocks)
                })
            })
            .collect();
        let messages: Vec<chat_threads::Message> = self
            .order
            .iter()
            .filter_map(|id| {
                let message = self.messages.get(id)?;
                let kind = match &message.source {
                    Source::Person { reply_to, text, automation } => chat_threads::Kind::Person {
                        reply_to: reply_to.clone(),
                        text: text.clone(),
                        automation: *automation,
                    },
                    Source::Assistant(blocks) => chat_threads::Kind::Assistant { blocks },
                    Source::Live => chat_threads::Kind::Assistant { blocks: live.get(id.as_str())? },
                    Source::Other => chat_threads::Kind::Other,
                };
                Some(chat_threads::Message { id, created_at: message.created_at, kind })
            })
            .collect();
        let result = |call: &str| match self.results.get(call) {
            Some(AgentEvent::ToolResult { is_error, output, .. }) => Some((*is_error, output.clone().unwrap_or_default())),
            _ => None,
        };
        Some(chat_threads::place(&messages, &result, self.unloaded))
    }

    /// What a MessageUser chat's transcript draws (`bye`, then `r5l`): the
    /// lead's text never; a person's reply, and a post, question or request
    /// placed in a thread, in that thread only; a failed post nowhere; each
    /// post that stays, with its text.
    fn show_threaded(&self, pieces: &mut Vec<Piece>, placed: &chat_threads::Placed) {
        pieces.retain(|piece| !(piece.user && placed.moved.contains(&piece.id)));
        for piece in pieces.iter_mut() {
            let lead = self.messages.get(&piece.id).is_none_or(|m| m.role == Role::Assistant);
            piece.parts.retain(|part| match part {
                MessagePart::Text { .. } => !lead,
                MessagePart::Tool { id, .. } => !placed.moved.contains(id) && !placed.dropped.contains(id),
                MessagePart::Input { id, .. } => id.strip_prefix("ask@").is_none_or(|call| !placed.moved.contains(call)),
                _ => true,
            });
            for part in &mut piece.parts {
                if let MessagePart::Tool { id, call: zeron_proto::ToolCall::Unknown { name, input }, .. } = part
                    && name == chat_threads::MESSAGE_USER
                {
                    let text = placed.posts.get(id.as_str()).cloned().unwrap_or_default();
                    *input = Some(serde_json::json!({ "text": text }));
                }
            }
        }
        pieces.retain(|piece| !piece.parts.is_empty());
    }
}

/// A lead's agent tools, and the input keys its transcript reads from them:
/// the agent's title and session (Factory's `LFe` names a row by them, and
/// `aLo` shows an in-flight spawn only once it has its title).
const AGENT_TOOLS: [&str; 5] = ["SpawnAgent", "SendMessage", "InterruptAgent", "RenameAgent", "ArchiveAgent"];
const AGENT_KEYS: [&str; 2] = ["title", "sessionId"];

/// A call as the transcript holds it: Zeron's card, with no prompt or file
/// contents (`sanitize_tool_call`), but keeping the agent a lead's agent
/// tool names, which the roster and the agent rows read.
fn shown(call: &zeron_proto::ToolCall) -> zeron_proto::ToolCall {
    let mut shown = sanitize_tool_call(call);
    if let (zeron_proto::ToolCall::Unknown { name, input: Some(full) }, zeron_proto::ToolCall::Unknown { input: kept, .. }) =
        (call, &mut shown)
        && AGENT_TOOLS.contains(&name.as_str())
    {
        for key in AGENT_KEYS {
            if let Some(value) = full.get(key).and_then(Value::as_str) {
                kept.get_or_insert_with(|| Value::Object(Default::default()))[key] = Value::from(value);
            }
        }
    }
    shown
}

/// An image the person attached (Droid's `image` block; one the model made
/// is `generated`).
fn person_image(block: &Value) -> bool {
    string(block, "type") == "image" && block["generated"] != true && string(&block["source"], "type") == "base64"
}

fn image_part_id(n: usize, message: &str) -> String {
    format!("i{n}@{message}")
}

const ASK_USER: &str = "AskUser";

/// An answered `AskUser` as Factory's card shows it (`TGa`): its questions
/// and answers from the result Droid saved (`N. [question] …` then
/// `[answer] …`, read as `E1a`), drawn as Zeron's answered question card. A
/// failed or dismissed one shows its result, else "AskUser failed". A call
/// still waiting has no part: the run's own question card asks it.
fn ask_part(id: &str, result: &AgentEvent) -> Option<MessagePart> {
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
    let questions = pairs
        .iter()
        .enumerate()
        .map(|(ix, (question, _))| UserInputQuestion {
            id: (ix + 1).to_string(),
            header: String::new(),
            question: question.clone(),
            options: Vec::new(),
            multi_select: false,
            prefill: None,
            multiline: false,
            note: None,
        })
        .collect();
    let answers = pairs
        .iter()
        .enumerate()
        .map(|(ix, (_, answer))| UserInputAnswer { question_id: (ix + 1).to_string(), labels: vec![answer.clone()] })
        .collect();
    Some(MessagePart::Input { id: part_id, request_id: id.to_owned(), questions, resolved: true, answers: Some(answers) })
}

/// `E1a`: an `AskUser` result's question and answer pairs, each running on
/// to the next tag line.
fn asked_and_answered(text: &str) -> Vec<(String, String)> {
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
fn tag<'a>(line: &'a str, name: &str) -> Option<&'a str> {
    let head = line.get(..name.len())?;
    head.eq_ignore_ascii_case(name).then(|| line[name.len()..].trim_start_matches([' ', '\t']))
}

/// A message's text, as the app joins its text blocks (`k1a`).
fn text_of(message: &Value, blocks: &[Value]) -> String {
    if let Some(text) = message["content"].as_str() {
        return text.to_owned();
    }
    blocks.iter().filter(|b| string(b, "type") == "text").map(|b| string(b, "text")).collect()
}

/// A prompt given as plain text, as the block it stands for.
fn json_text(text: &str) -> Value {
    serde_json::json!({"type": "text", "text": text})
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn optional(value: &Value, key: &str) -> Option<String> {
    value[key].as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}

/// A saved hook run (`isPersistedHookMessage`: it names its event, commands
/// and status).
fn hook_of(id: &str, message: &Value) -> Option<HookExecution> {
    let event = message["hookEventName"].as_str()?;
    message["hookCommands"].as_array()?;
    let status = message["hookStatus"].as_str()?;
    Some(HookExecution {
        hook_id: optional(message, "hookId").unwrap_or_else(|| id.to_owned()),
        event_name: event.to_owned(),
        matcher: optional(message, "hookMatcher"),
        commands: hook_commands(&message["hookCommands"]),
        tool_call_id: optional(message, "hookToolCallId"),
        parent_id: optional(message, "hookParentId"),
        status: status.to_owned(),
        prevented_action: message["hookPreventedAction"] == true,
        results: message["hookResults"].as_array().cloned().unwrap_or_default(),
    })
}

/// What a MessageUser chat places a saved message by. A person's message is
/// one Droid's `isChatThreadHumanMessage` counts: not a mission peer's
/// (`sender`), a literal or hidden notice, a tool result, a hook's run, or a
/// queued AskUser answer or receipt. `parts` are what it shows: a person's
/// text is theirs, joined as the desktop app's `$Ys` joins it.
fn source_of(id: &str, role: Role, message: &Value, blocks: &[Value], parts: &[MessagePart], hidden: bool) -> Source {
    match role {
        Role::User => {
            let visibility = string(message, "visibility");
            let person = !hidden
                && message["sender"].is_null()
                && message["literalText"] != true
                && (visibility.is_empty() || visibility == "both")
                && !blocks.iter().any(|b| string(b, "type") == "tool_result")
                && hook_of(id, message).is_none()
                && !queued_ask::is_answer_record(id)
                && !queued_ask::is_receipt(id);
            if !person {
                return Source::Other;
            }
            let text = parts
                .iter()
                .filter_map(|p| match p {
                    MessagePart::Text { text, .. } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n\n");
            Source::Person {
                reply_to: message["replyTo"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|r| r.as_str().map(str::to_owned))
                    .collect(),
                text,
                automation: string(message, "userMessageSource") == "automation" || id.starts_with("pr-autofix:"),
            }
        }
        Role::Assistant => Source::Assistant(
            blocks
                .iter()
                .map(|b| match string(b, "type") {
                    "tool_use" if chat_threads::READS.contains(&string(b, "name")) => {
                        serde_json::json!({"type": "tool_use", "id": b["id"], "name": b["name"], "input": b["input"]})
                    }
                    "tool_use" => serde_json::json!({"type": "tool_use", "id": b["id"], "name": b["name"]}),
                    kind => serde_json::json!({"type": kind}),
                })
                .collect(),
        ),
        Role::Tool | Role::System => Source::Other,
    }
}

/// A hook's configured commands.
pub(super) fn hook_commands(commands: &Value) -> Vec<String> {
    commands
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| c["command"].as_str().or(c.as_str()).map(str::to_owned))
        .collect()
}

fn place_hook(pieces: &mut Vec<Piece>, hook: &HookExecution) {
    let part = hook_part(hook);
    // A run that's also saved shows once.
    if pieces.iter().any(|p| p.parts.iter().any(|x| x.id() == part.id())) {
        return;
    }
    if let Some(tool) = &hook.tool_call_id
        && let Some((piece, at)) = pieces
            .iter_mut()
            .find_map(|p| p.parts.iter().position(|x| x.id() == tool).map(|at| (p, at)))
    {
        // After the call and the hooks already placed after it.
        let mut at = at + 1;
        while piece.parts.get(at).is_some_and(|p| p.id().starts_with(HOOK_PREFIX)) {
            at += 1;
        }
        piece.parts.insert(at, part);
        return;
    }
    match pieces.last_mut() {
        Some(last) if !last.user => last.parts.push(part),
        last => {
            let at = last.map(|p| p.updated_at).unwrap_or_else(now_ms);
            pieces.push(Piece {
                id: format!("droid-hook-{}", hook.hook_id),
                user: false,
                created_at: at,
                updated_at: at,
                parts: vec![part],
            });
        }
    }
}

/// A running tool's card, with its output so far.
fn live_output(part: &mut MessagePart, tools: &[ToolActivity]) {
    let MessagePart::Tool { id, resolved: false, output, output_bytes, output_truncated, output_lines, .. } = part else {
        return;
    };
    let Some(live) = tools.iter().find(|t| t.tool_use_id == *id).and_then(output_of) else {
        return;
    };
    *output = Some(live.text);
    *output_truncated = live.truncated;
    *output_bytes = live.truncated.then_some(live.bytes);
    *output_lines = live.truncated.then_some(live.lines);
}

/// A running tool's output as its card shows it. A command's is cut and
/// redacted as Zeron keeps a finished command's tail
/// ([`zeron_doc::command_output_tail`]), so the card reads the same while it
/// runs and once it ends; a subagent's steps show whole.
struct LiveOutput {
    text: String,
    truncated: bool,
    bytes: u64,
    lines: u64,
}

/// What a running tool shows so far: an Execute's output, else its steps (a
/// subagent's), one per line as the TUI's panel lists them.
fn output_of(tool: &ToolActivity) -> Option<LiveOutput> {
    if let Some(output) = tool.output.as_ref().filter(|o| !o.trim().is_empty()) {
        if let Some(ToolCall::Exec { command }) = &tool.call {
            let tail = zeron_doc::command_output_tail(command, output)?;
            return Some(LiveOutput { text: tail.text, truncated: tail.truncated, bytes: tail.bytes, lines: tail.lines });
        }
        return Some(whole(output.clone()));
    }
    (!tool.steps.is_empty()).then(|| {
        whole(
            tool.steps
                .iter()
                .map(|step| match &step.tool_name {
                    Some(name) if step.kind == "tool_call" => format!("[tool] {name} {}", step.text),
                    _ => step.text.clone(),
                })
                .collect::<Vec<_>>()
                .join("\n"),
        )
    })
}

fn whole(text: String) -> LiveOutput {
    let lines = text.lines().count() as u64;
    LiveOutput { bytes: text.len() as u64, text, truncated: false, lines }
}

/// A hook run as a "Hooks" row, as Droid's TUI draws it
/// (`components/HookDisplay.tsx`; the desktop app keeps runs but draws none):
/// its header (`getHookContextLabel`, `common:hooks.hookCount`,
/// `common:parallelHooks.*Count`) and what its commands printed (only the
/// failures when any failed, `getCompactOutput`).
fn hook_part(hook: &HookExecution) -> MessagePart {
    let commands = hook.commands.len().max(1);
    let exit = |r: &Value| r["exitCode"].as_i64().unwrap_or(0);
    let (executing, completed, failed) = if hook.status == "executing" {
        (commands, 0, 0)
    } else if !hook.results.is_empty() {
        let failed = hook.results.iter().filter(|r| exit(r) != 0).count();
        (0, hook.results.len() - failed, failed)
    } else if hook.status == "error" {
        (0, 0, commands)
    } else {
        (0, commands, 0)
    };
    let mut label = hook.event_name.clone();
    if let Some(matcher) = hook.matcher.as_deref().filter(|m| !m.is_empty() && *m != "*") {
        label.push_str(&format!(" → {matcher}"));
    }
    let noun = if commands == 1 { "hook" } else { "hooks" };
    label.push_str(&format!(" · {commands} {noun}"));
    let counts: Vec<String> = [(executing, "executing"), (completed, "completed"), (failed, "failed")]
        .into_iter()
        .filter(|(n, _)| *n > 0)
        .map(|(n, word)| format!("{n} {word}"))
        .collect();
    if !counts.is_empty() {
        label.push_str(&format!(" · {}", counts.join(", ")));
    }
    let shown: Vec<&Value> = if failed > 0 {
        hook.results.iter().filter(|r| exit(r) != 0).collect()
    } else {
        hook.results.iter().collect()
    };
    let lines: Vec<String> = shown
        .iter()
        .filter_map(|r| {
            let out = r["stdout"].as_str().unwrap_or("");
            let err = r["stderr"].as_str().unwrap_or("");
            let (preferred, fallback) = if exit(r) == 0 { (out, err) } else { (err, out) };
            let text = if preferred.trim().is_empty() { fallback.trim() } else { preferred.trim() };
            (!text.is_empty()).then(|| text.to_owned())
        })
        .collect();
    let output = (!lines.is_empty()).then(|| lines.join("\n"));
    MessagePart::Tool {
        id: format!("{HOOK_PREFIX}{}", hook.hook_id),
        call: ToolCall::Unknown {
            name: "Hooks".into(),
            input: Some(Value::String(label)),
        },
        is_error: failed > 0 || hook.prevented_action,
        resolved: executing == 0,
        output_bytes: None,
        output_lines: None,
        output,
        diff: None,
        preview_paths: Vec::new(),
        output_ref: None,
        diff_ref: None,
        diff_stats: None,
        subagent_ref: None,
        subagent_status: None,
        subagent_tail: None,
        exit_code: None,
        output_truncated: false,
        review: None,
        chats: Vec::new(),
        privacy_suppressed: false,
        execution_key: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use zeron_proto::droid_session::ToolStep;

    fn text(id: &str, role: &str, body: &str) -> Value {
        json!({"id": id, "role": role, "createdAt": 10, "content": [{"type": "text", "text": body}]})
    }

    fn state() -> DroidSessionState {
        DroidSessionState::new("s")
    }

    /// A MessageUser lead (desktop 1.28.0's `bye`, R28:103771): its text is
    /// never shown; a post that starts a thread stays with its text; a
    /// post, a person's message, or a question placed in a thread shows
    /// only there; a failed post shows nowhere. Any other chat is left as it
    /// is.
    #[test]
    fn a_message_user_leads_chat_shows_its_posts_and_keeps_replies_in_their_threads() {
        let call = |id: &str, name: &str, input: Value| json!({"type": "tool_use", "id": id, "name": name, "input": input});
        let result = |id: &str, content: &str, error: bool| {
            json!({"type": "tool_result", "toolUseId": id, "content": content, "isError": error})
        };
        let session = vec![
            json!({"id": "u1", "role": "user", "createdAt": 1, "content": [{"type": "text", "text": "Status?"}]}),
            json!({"id": "a1", "role": "assistant", "createdAt": 2, "content": [
                {"type": "thinking", "thinking": "plan"},
                {"type": "text", "text": "hidden from the person"},
                call("p1", "MessageUser", json!({"text": "Started the audit."})),
                call("p2", "MessageUser", json!({"text": "Two agents on it.", "threadId": "u1"})),
                call("p3", "MessageUser", json!({"text": "never posted"})),
                call("q1", "AskUser", json!({"questions": [{"question": "Which repo?"}], "threadId": "p1"})),
            ]}),
            json!({"id": "r1", "role": "tool", "createdAt": 3, "content": [
                result("p1", r#"{"messageId":"p1"}"#, false),
                result("p2", r#"{"messageId":"p2","threadId":"u1"}"#, false),
                result("p3", "MessageUser failed", true),
            ]}),
            json!({"id": "u2", "role": "user", "createdAt": 4, "replyTo": ["p1"], "content": [{"type": "text", "text": "Thanks"}]}),
        ];
        let mut thread = Thread::default();
        thread.set_message_user(true);
        thread.load(&session);
        let pieces = thread.pieces(&state());
        let shown: Vec<(String, Vec<String>)> = pieces
            .iter()
            .map(|p| (p.id.clone(), p.parts.iter().map(|part| part.id().to_owned()).collect()))
            .collect();
        assert_eq!(shown, vec![("u1".to_owned(), vec!["t0@u1".to_owned()]), ("a1".to_owned(), vec!["r0@a1".to_owned(), "p1".to_owned()])]);
        assert!(matches!(
            &pieces[1].parts[1],
            MessagePart::Tool { call: zeron_proto::ToolCall::Unknown { input: Some(input), .. }, .. } if input["text"] == "Started the audit."
        ));
        let threads = thread.chat_threads().unwrap();
        let summary: Vec<(String, Vec<(String, String, bool)>)> = threads
            .iter()
            .map(|t| (t.root_id.clone(), t.entries.iter().map(|e| (e.id.clone(), e.kind.clone(), e.waiting)).collect()))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("u1".into(), vec![("p2".into(), "reply".into(), false)]),
                ("p1".into(), vec![("q1".into(), "question".into(), true), ("u2".into(), "reply".into(), false)]),
            ]
        );
        assert_eq!(threads[0].root.as_ref().map(|r| (r.text.as_str(), r.from_user)), Some(("Status?", true)));

        let mut plain = Thread::default();
        plain.load(&session);
        assert!(plain.chat_threads().is_none());
        assert!(plain.pieces(&state()).iter().any(|p| p.parts.iter().any(|part| part.id() == "t0@a1")));
    }

    fn ids(thread: &Thread) -> Vec<String> {
        thread.pieces(&state()).into_iter().map(|p| p.id).collect()
    }

    fn body(piece: &Piece) -> String {
        piece
            .parts
            .iter()
            .filter_map(|p| match p {
                MessagePart::Text { text, .. } | MessagePart::Reasoning { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("|")
    }

    #[test]
    fn a_loaded_session_shows_what_the_person_sees() {
        let mut thread = Thread::default();
        thread.load(&[
            json!({"id": "context-u1", "role": "user", "visibility": "llm_only", "content": [{"type": "text", "text": "<system-reminder>x</system-reminder>"}]}),
            text("u1", "user", "hello"),
            json!({"id": "a1", "role": "assistant", "createdAt": 11, "content": [
                {"type": "thinking", "thinking": "hm"},
                {"type": "tool_use", "id": "t1", "name": "Execute", "input": {"command": "ls"}},
            ]}),
            json!({"id": "r1", "role": "tool", "createdAt": 12, "content": [
                {"type": "tool_result", "toolUseId": "t1", "content": "a.txt\n[Process exited with code 3]", "isError": true},
            ]}),
            text("a2", "assistant", "done"),
        ]);
        let pieces = thread.pieces(&state());
        assert_eq!(pieces.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["u1", "a1", "a2"]);
        assert!(pieces[0].user && !pieces[1].user);
        match &pieces[1].parts[1] {
            MessagePart::Tool { id, resolved, is_error, output, exit_code, .. } => {
                assert_eq!(id, "t1");
                assert!(*resolved && *is_error);
                assert_eq!(output.as_deref(), Some("a.txt"));
                assert_eq!(*exit_code, Some(3));
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn model_only_blocks_leave_a_prompt_and_an_empty_one_shows_nothing() {
        let mut thread = Thread::default();
        thread.load(&[
            text("u1", "user", "<system-reminder>x</system-reminder>\nreal words"),
            text("u2", "user", "<system-reminder>only this</system-reminder>"),
        ]);
        let pieces = thread.pieces(&state());
        assert_eq!(pieces.len(), 1);
        assert_eq!(body(&pieces[0]), "real words");
    }

    #[test]
    fn a_saved_message_takes_the_place_of_what_streamed() {
        let mut thread = Thread::default();
        thread.upsert(&text("u1", "user", "hi"));
        thread.text_delta("a1", "Hel");
        thread.text_delta("a1", "lo wrold");
        thread.upsert(&text("u2", "user", "later"));
        assert_eq!(body(&thread.pieces(&state())[1]), "Hello wrold");
        // The rewrite lands in place, not after what came since.
        thread.upsert(&text("a1", "assistant", "Hello world"));
        let pieces = thread.pieces(&state());
        assert_eq!(pieces.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["u1", "a1", "u2"]);
        assert_eq!(body(&pieces[1]), "Hello world");
    }

    #[test]
    fn thinking_streams_by_block_and_a_retraction_takes_the_message_out() {
        let mut thread = Thread::default();
        thread.thinking_delta("a1", 0, "first ");
        thread.thinking_delta("a1", 0, "thought");
        thread.thinking_delta("a1", 5, "second");
        thread.text_delta("a1", "text");
        assert_eq!(body(&thread.pieces(&state())[0]), "first thought|second|text");
        // Droid's block 5 is the message's second thought, as its saved
        // message will name it.
        assert!(thread.pieces(&state())[0].parts.iter().any(|p| p.id() == "r1@a1"));
        thread.retract("a1");
        assert!(thread.pieces(&state()).is_empty());
    }

    #[test]
    fn a_lead_spawn_is_in_the_transcript_from_its_call() {
        // The roster's in-flight "New agent" row (`aLo`) reads the lead's
        // unresolved `SpawnAgent` part, so it must be there from `tool_call`,
        // as Factory's spawn list has it from `TOOL_CALL` (R:100368-100410).
        let mut thread = Thread::default();
        thread.upsert(&text("u1", "user", "split the work"));
        thread.tool_call(&json!({"id": "t1", "name": "SpawnAgent", "input": {"title": "Scout"}}));
        let pieces = thread.pieces(&state());
        let spawn = pieces.iter().flat_map(|p| &p.parts).find_map(|p| match p {
            MessagePart::Tool { id, call: zeron_proto::ToolCall::Unknown { name, input }, resolved, .. } if id == "t1" => {
                Some((name.clone(), input.clone(), *resolved))
            }
            _ => None,
        });
        assert_eq!(spawn, Some(("SpawnAgent".into(), Some(json!({"title": "Scout"})), false)));
    }

    #[test]
    fn a_stop_after_a_tool_ran_marks_the_reply_that_called_it() {
        let mut thread = Thread::default();
        thread.upsert(&json!({"id": "a1", "role": "assistant", "content": [
            {"type": "text", "text": "Reading."},
            {"type": "tool_use", "id": "t1", "name": "Read", "input": {"file_path": "a.rs"}},
        ]}));
        thread.upsert(&json!({"id": "r1", "role": "tool", "content": [
            {"type": "tool_result", "toolUseId": "t1", "content": "ok"},
        ]}));
        thread.turn_completed("cancelled");
        assert_eq!(thread.stopped_at(), Some("a1"));
    }

    #[test]
    fn a_streaming_call_shows_on_the_reply_or_its_own_stand_in() {
        let mut thread = Thread::default();
        thread.upsert(&text("u1", "user", "go"));
        // No reply to hold it: a stand-in opens, as the app's pending message.
        thread.tool_call(&json!({"id": "t1", "name": "Read", "input": {"file_path": "a"}}));
        assert_eq!(ids(&thread), ["u1", "pending-assistant-t1"]);
        // The next streamed call joins it.
        thread.tool_call(&json!({"id": "t2", "name": "Read", "input": {"file_path": "b"}}));
        assert_eq!(thread.pieces(&state())[1].parts.len(), 2);
        // The saved reply replaces it, and a result that came first still lands.
        thread.result(&json!({"toolUseId": "t1", "content": "x"}));
        thread.upsert(&json!({"id": "a1", "role": "assistant", "createdAt": 20, "content": [
            {"type": "tool_use", "id": "t1", "name": "Read", "input": {"file_path": "a"}},
            {"type": "tool_use", "id": "t2", "name": "Read", "input": {"file_path": "b"}},
        ]}));
        assert_eq!(ids(&thread), ["u1", "a1"]);
        let pieces = thread.pieces(&state());
        assert!(matches!(&pieces[1].parts[0], MessagePart::Tool { resolved: true, .. }));
        assert!(matches!(&pieces[1].parts[1], MessagePart::Tool { resolved: false, .. }));
        // A later call goes on the reply that's now last.
        thread.tool_call(&json!({"id": "t3", "name": "Read", "input": {"file_path": "c"}}));
        assert_eq!(thread.pieces(&state())[1].parts.len(), 3);
    }

    #[test]
    fn a_question_tool_has_no_card() {
        let mut thread = Thread::default();
        thread.upsert(&json!({"id": "a1", "role": "assistant", "content": [
            {"type": "tool_use", "id": "t1", "name": "AskUser", "input": {}},
        ]}));
        assert!(thread.pieces(&state()).is_empty());
    }

    /// B21 (R28/R29 B2): a call that waits on the person (here a mission
    /// proposal) is saved with Droid's placeholder result. Loaded, it still
    /// waits; answered after the load, it shows the result that comes.
    #[test]
    fn a_call_answered_after_the_load_waits_until_its_result_comes() {
        let mut thread = Thread::default();
        thread.load(&[
            text("u1", "user", "PROPOSE_MISSION"),
            json!({"id": "a1", "role": "assistant", "createdAt": 11, "content": [
                {"type": "tool_use", "id": "t1", "name": "ProposeMission", "input": {"title": "Rollout", "proposal": "# Rollout"}},
            ]}),
            json!({"id": "r1", "role": "tool", "createdAt": 12, "content": [
                {"type": "tool_result", "toolUseId": "t1", "content": TOOL_RESULT_PENDING},
            ]}),
        ]);
        let card = |thread: &Thread| {
            let pieces = thread.pieces(&state());
            match pieces.iter().flat_map(|p| &p.parts).find(|p| p.id() == "t1") {
                Some(MessagePart::Tool { resolved, .. }) => *resolved,
                other => panic!("{other:?}"),
            }
        };
        assert!(!card(&thread), "the loaded proposal still waits");
        assert_eq!(thread.call("t1").map(|c| c.result), Some(None));
        let accepted = r#"{"accepted":true,"missionDir":"m"}"#;
        thread.result(&json!({"toolUseId": "t1", "content": accepted, "isError": false}));
        // The part keeps no output (`fold_event_into_parts`); the card reads
        // the result with the call (`ReadReviewInput`, `Thread::call`).
        assert!(card(&thread), "the answered proposal no longer waits");
        assert_eq!(thread.call("t1").and_then(|c| c.result), Some((false, Some(accepted.to_owned()))));
    }

    #[test]
    fn an_answered_question_shows_from_its_result_live_and_after_a_reopen() {
        let call = json!({"id": "a1", "role": "assistant", "createdAt": 1, "content": [
            {"type": "tool_use", "id": "t1", "name": "AskUser", "input": {"questionnaire": "1. [question] Which db?\n[option] pg\n[option] sqlite"}},
        ]});
        let answered = json!({"id": "r1", "role": "tool", "createdAt": 2, "content": [
            {"type": "tool_result", "toolUseId": "t1", "content": "1. [question] Which db?\n[answer] pg\n\n2. [question] Why\nso?\n[answer] speed\nand size"},
        ]});
        let card = |thread: &Thread| match &thread.pieces(&state())[..] {
            [piece] => piece.parts.clone(),
            other => panic!("{other:?}"),
        };
        let expected = vec![MessagePart::Input {
            id: "ask@t1".into(),
            request_id: "t1".into(),
            questions: vec![
                UserInputQuestion {
                    id: "1".into(),
                    header: String::new(),
                    question: "Which db?".into(),
                    options: vec![],
                    multi_select: false,
                    prefill: None,
                    multiline: false,
                    note: None,
                },
                UserInputQuestion {
                    id: "2".into(),
                    header: String::new(),
                    question: "Why\nso?".into(),
                    options: vec![],
                    multi_select: false,
                    prefill: None,
                    multiline: false,
                    note: None,
                },
            ],
            resolved: true,
            answers: Some(vec![
                UserInputAnswer { question_id: "1".into(), labels: vec!["pg".into()] },
                UserInputAnswer { question_id: "2".into(), labels: vec!["speed\nand size".into()] },
            ]),
        }];
        // Live: the call, then its result.
        let mut live = Thread::default();
        live.upsert(&call);
        assert!(live.pieces(&state()).is_empty(), "a waiting question is the run's card");
        live.upsert(&answered);
        assert_eq!(card(&live), expected);
        // Reopened: both from `load_session`.
        let mut reopened = Thread::default();
        reopened.load(&[call.clone(), answered]);
        assert_eq!(card(&reopened), expected);
        // Dismissed: Droid saves an error result.
        let mut dismissed = Thread::default();
        dismissed.load(&[call, json!({"id": "r1", "role": "tool", "content": [
            {"type": "tool_result", "toolUseId": "t1", "isError": true, "content": "User cancelled AskUser"},
        ]})]);
        assert_eq!(
            card(&dismissed),
            [MessagePart::Error { id: "ask@t1".into(), message: "User cancelled AskUser".into() }]
        );
    }

    #[test]
    fn a_compaction_hides_exactly_what_is_before_its_boundary() {
        let mut thread = Thread::default();
        thread.load(&[
            text("u1", "user", "one"),
            text("a1", "assistant", "two"),
            text("u2", "user", "three"),
            text("a2", "assistant", "four"),
        ]);
        thread.set_cutoff(Some("u2".into()));
        assert_eq!(ids(&thread), ["u2", "a2"]);
        // One the history no longer has fails open.
        thread.set_cutoff(Some("gone".into()));
        assert_eq!(ids(&thread).len(), 4);
    }

    #[test]
    fn a_running_tool_shows_its_output_so_far() {
        let mut thread = Thread::default();
        thread.upsert(&json!({"id": "a1", "role": "assistant", "content": [
            {"type": "tool_use", "id": "t1", "name": "Task", "input": {"description": "look"}},
        ]}));
        let mut state = state();
        state.tools.push(ToolActivity {
            tool_use_id: "t1".into(),
            name: "Task".into(),
            phase: "executing".into(),
            input: Value::Null,
            call: None,
            unsaved: false,
            output: None,
            exit_code: None,
            steps: vec![ToolStep { kind: "tool_call".into(), tool_name: Some("Read".into()), text: "a.rs".into() }],
        });
        match &thread.pieces(&state)[0].parts[0] {
            MessagePart::Tool { output, .. } => assert_eq!(output.as_deref(), Some("[tool] Read a.rs")),
            other => panic!("{other:?}"),
        }
    }

    fn hook(id: &str, tool: Option<&str>) -> HookExecution {
        HookExecution {
            hook_id: id.into(),
            event_name: "PreToolUse".into(),
            matcher: Some("Execute".into()),
            commands: vec!["./a.sh".into(), "./b.sh".into()],
            tool_call_id: tool.map(Into::into),
            parent_id: None,
            status: "completed".into(),
            prevented_action: false,
            results: vec![
                json!({"exitCode": 0, "stdout": "fine", "stderr": ""}),
                json!({"exitCode": 2, "stdout": "", "stderr": "blocked rm -rf"}),
            ],
        }
    }

    #[test]
    fn a_hook_row_follows_its_call_worded_as_the_tui() {
        let mut thread = Thread::default();
        thread.upsert(&json!({"id": "a1", "role": "assistant", "content": [
            {"type": "tool_use", "id": "t1", "name": "Read", "input": {"file_path": "a"}},
            {"type": "tool_use", "id": "t2", "name": "Read", "input": {"file_path": "b"}},
        ]}));
        let mut state = state();
        state.hooks = vec![hook("h1", Some("t1"))];
        let pieces = thread.pieces(&state);
        let order: Vec<&str> = pieces[0].parts.iter().map(|p| p.id()).collect();
        assert_eq!(order, ["t1", "hook-h1", "t2"]);
        match &pieces[0].parts[1] {
            MessagePart::Tool { call: ToolCall::Unknown { name, input }, is_error, output, resolved, .. } => {
                assert_eq!(name, "Hooks");
                assert_eq!(
                    input.as_ref().and_then(|i| i.as_str()),
                    Some("PreToolUse → Execute · 2 hooks · 1 completed, 1 failed")
                );
                assert!(*is_error && *resolved);
                assert_eq!(output.as_deref(), Some("blocked rm -rf"), "only the failure's output");
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_saved_hook_shows_after_a_reopen_and_is_not_the_persons_message() {
        let mut thread = Thread::default();
        thread.load(&[json!({
            "id": "h1", "role": "user", "visibility": "user_only", "createdAt": 5, "content": [],
            "hookEventName": "SessionStart", "hookMatcher": "startup",
            "hookCommands": [{"type": "command", "command": "./start.sh"}],
            "hookStatus": "completed",
            "hookResults": [{"exitCode": 0, "stdout": "ok"}],
        })]);
        let pieces = thread.pieces(&state());
        assert!(!pieces[0].user);
        assert_eq!(pieces[0].parts[0].id(), "hook-h1");
    }

    #[test]
    fn a_message_from_another_session_names_its_sender() {
        let mut thread = Thread::default();
        let mut report = text("m1", "user", "Coffee.");
        report["sender"] = json!({"kind": "agent", "sessionId": "s-agent", "title": "Question Asker"});
        thread.upsert(&report);
        thread.upsert(&text("m2", "user", "Thanks"));
        let pieces = thread.pieces(&state());
        let MessagePart::Text { text: first, .. } = &pieces[0].parts[0] else { panic!("text") };
        let (sender, body) = zeron_proto::agent_messages::agent_message_sender(first).expect("header");
        assert_eq!(body, "Coffee.");
        assert_eq!(
            zeron_proto::droid_session::DroidSender::from_chat_key(&sender.chat_id, &sender.title),
            Some(zeron_proto::droid_session::DroidSender::Agent {
                session_id: "s-agent".into(),
                title: "Question Asker".into()
            })
        );
        let MessagePart::Text { text: plain, .. } = &pieces[1].parts[0] else { panic!("text") };
        assert_eq!(plain, "Thanks");
    }
}

