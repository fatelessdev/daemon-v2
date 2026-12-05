//! Daemon: a MessageUser lead's posts, drawn as the lead's own words. The
//! desktop app makes each post a `missionPost` block of its message and
//! draws it as a message row of its own (`bye` and `r5l`,
//! R28:103771-103915): the lead's plain text is never shown, so its posts
//! are what it says. The Droid harness keeps each post's text on its call
//! (crates/harness chat_threads.rs, thread.rs `show_threaded`); here a
//! post's call becomes a `text` part named for it, so the transcript draws
//! it as Zeron draws a reply's words, a compact transcript counts it as what
//! the reply said, and Copy copies it. Its block keeps `post` (the call's
//! id), where ds/transcript opens the `chat.droid_post` hook the Droid
//! plugin fills with the post's thread (plugins-builtin/droid/threads.luau).
//!
//! One hook in `chat.rs`: the `assistant` arm of an entry reads it through
//! [`as_text`], and its text blocks carry [`post_of`].

use std::borrow::Cow;

use serde_json::{Value as Json, json};

const MESSAGE_USER: &str = "MessageUser";

/// A post's call: its tool part whose call is `MessageUser` with the text
/// the harness kept.
fn post(part: &Json) -> Option<&str> {
    let call = &part["call"];
    (part["kind"] == "tool" && call["kind"] == "unknown" && call["name"] == MESSAGE_USER)
        .then(|| call["input"]["text"].as_str())
        .flatten()
}

/// The entry with each post's call as a `text` part (`post`: the call's
/// id); the entry itself when it has none.
pub fn as_text(entry: &Json) -> Cow<'_, Json> {
    let parts = entry["parts"].as_array();
    if !parts.is_some_and(|parts| parts.iter().any(|p| post(p).is_some())) {
        return Cow::Borrowed(entry);
    }
    let mut owned = entry.clone();
    if let Some(parts) = owned["parts"].as_array_mut() {
        for part in parts.iter_mut() {
            if let Some(text) = post(part) {
                *part = json!({"kind": "text", "id": part["id"], "text": text, "post": part["id"]});
            }
        }
    }
    Cow::Owned(owned)
}

/// The `post` a text block carries: its call's id, for a post's.
pub fn post_of(part: &Json) -> Option<&str> {
    part["post"].as_str()
}
