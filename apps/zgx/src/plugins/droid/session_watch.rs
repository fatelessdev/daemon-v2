//! A Droid chat's live session state, for the plugins showing that chat
//! (`droid.session(chat)` in the Droid plugin's droid.luau), as the GPUI app
//! watches the selected chat's session (crates/ui/src/shell/droid_session.rs
//! 47-180): the chat's Droid session found among the window's chats (its
//! harness Droid's, its `harnessSessionId` set; `targetDeviceId` only for a
//! chat another device hosts), one `WatchDroidSession` a chat however many
//! plugins and nodes show it, a watch that fails or ends tried again while
//! the chat is still shown (after Zeron's own wait for a pull request watch,
//! `github::Retry`: 2 s, doubling to five minutes while it keeps ending, 2 s
//! again once heard), and the state it last sent kept
//! through an end, as the GPUI watch keeps it.
//!
//! Published beside the workstreams as `sessions = { [chat] = { status? } }`
//! for a Droid chat whose session has said something: `status` its line
//! (`StatusLine`, Factory's active-session status, R:878660-878705) as
//! `{ key, attempt?, spins }`, worded by the plugin from its `locales/`.
//! Daemon: and `rewind = { idle }` where Rewind is offered (rewind.rs,
//! Factory's `nb`), `idle` whether Droid's working state is idle; and
//! `missionAgent = true` on a mission's agent, which isn't offered "Copy as
//! Markdown" (copy_markdown.rs, Factory's `isMissionAgent`); `working = true`
//! while Droid works and `waiting = true` while it waits on the person
//! (R35: the turn foot's liveness and Factory's waiting line).
//! And `loops` while the session has scheduled loops (loops.rs `published`,
//! Factory's loop indicator), each row `busy` while an action on it is on
//! its way (`loop_busy`). Room is left for the returned draft (findings 5.16).
//!
//! And what the plugin says of a chat in its turn's working word's place
//! (`Words`): the status line worded, which the window's `chat.turn_word`
//! holds for Zeron's turn foot (ui/screens/chat/turn_glue.luau), the user's
//! placement (deviation 43). Pure: the bridge spawns and publishes
//! (session_watch_bridge.rs).

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use serde_json::{Map, Value as Json, json};
use zeron_proto::DROID_SLUG;
use zeron_proto::droid_session::DroidSessionState;
use zeron_proto::droid_status_line::StatusLine;

/// The engine's call behind it.
pub const WATCH: &str = "WatchDroidSession";

/// How long a watch waits before it's tried again: Zeron's pull request
/// watch's (github.rs `Retry`), not GPUI's fixed 2 s (`RETRY_DELAY`), which
/// asked a session Droid no longer has every 2 s for as long as its chat
/// showed (R35).
pub type Again = crate::plugins::github::Retry;

/// Where a chat's session is watched: its Droid session, and the device
/// that hosts it when that isn't this one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub session: String,
    pub device: Option<String>,
}

impl Target {
    /// `WatchDroidSession`'s params (`{ sessionId, targetDeviceId? }`).
    pub fn params(&self) -> Json {
        let mut params = json!({ "sessionId": self.session });
        if let Some(device) = &self.device {
            params["targetDeviceId"] = json!(device);
        }
        params
    }
}

/// Chat `chat`'s target among the window's chats (sessions.rs `with_chats`)
/// with this device `here`: none for a chat that isn't Droid's or has no
/// session yet (GPUI's `droid_session_target`). A chat on another device
/// names it; one on this device, or with no device, names none; with this
/// device not known yet, every device is another's, as GPUI's
/// `local_device_id != Some(device)`.
pub fn target_of(chats: &Json, here: Option<&str>, chat: &str) -> Option<Target> {
    let c = chats.as_array()?.iter().find(|c| c["id"].as_str() == Some(chat))?;
    if c["config"]["harness"].as_str() != Some(DROID_SLUG) {
        return None;
    }
    let session = c["harnessSessionId"].as_str().filter(|s| !s.is_empty())?;
    let device = c["deviceId"].as_str().filter(|d| !d.is_empty() && Some(*d) != here);
    Some(Target { session: session.to_string(), device: device.map(str::to_string) })
}

/// One watch to start: chat `chat`'s, try `ticket`, at `target`.
#[derive(Debug, Clone, PartialEq)]
pub struct Try {
    pub chat: String,
    pub ticket: u64,
    pub target: Target,
}

/// What a change asks of the bridge: the watches to start, those to let go
/// (dropped with no borrow held), whether what's published moved, and
/// whether the window's chats are to be followed (`follow`, the first chat
/// shown) or no longer (`unfollow`, the last one gone).
#[derive(Debug)]
pub struct Moved<W> {
    pub tries: Vec<Try>,
    pub let_go: Vec<W>,
    pub publish: bool,
    pub follow: bool,
    pub unfollow: bool,
}

impl<W> Default for Moved<W> {
    fn default() -> Self {
        Self { tries: Vec::new(), let_go: Vec::new(), publish: false, follow: false, unfollow: false }
    }
}

/// One chat shown: who shows it, where it's watched, the watch (`W`) and
/// the try it is (`ticket`, none between a target's going and the next),
/// and what its session last said.
struct Watched<W> {
    plugins: BTreeSet<String>,
    target: Option<Target>,
    watch: Option<W>,
    ticket: Option<u64>,
    state: Option<DroidSessionState>,
    /// True after the watch ended and before a fresh frame arrives: transient
    /// live spinners (`working`, `waiting`, `status`) are omitted while
    /// non-ephemeral `events` and `continues` stay.
    stale: bool,
    /// Daemon: the last app command whose outcome was confirmed taken, so
    /// each is taken once (session_actions.rs).
    taken: u64,
    /// Daemon: the app command currently in flight (`DroidSessionAction`),
    /// committed to `taken` on RPC success or cleared on RPC failure.
    taking: Option<u64>,
    /// Daemon: what the plugin is told of the chat's app commands, newest
    /// last, each with its own `id` (session_actions.rs `Taken::Event`).
    events: Vec<Json>,
    /// Daemon: whether the chat is offered Rewind (rewind.rs `offered`,
    /// Factory's `nb`), as of the window's chats.
    rewind: bool,
    /// Daemon: whether the chat is a mission's agent (copy_markdown.rs), as
    /// of the window's chats.
    agent: bool,
    /// Daemon: whether the chat is an Antigravity chat offered Rewind
    /// (rewind.rs `antigravity`), as of the window's chats.
    antigravity: bool,
    /// The loops with an action on its way (Factory's `pendingLoopIds`,
    /// loops.rs `busy_of`).
    busy: BTreeSet<String>,
    /// How long its next end waits before it's tried again.
    again: Again,
}

/// The chats plugins show, each watched once (`W`, the watch; `E`, what the
/// window follows while any is shown: its chats).
pub struct Sessions<W, E> {
    chats: BTreeMap<String, Watched<W>>,
    tickets: u64,
    words: Words,
    pub following: Vec<E>,
    /// Daemon: each handoff's new chat and the chat it continues (`{ chat,
    /// title }`), for the window's life, as GPUI's `droid_handoffs` and
    /// Factory's route state (`compressedFromSessionId`, R:874909): Droid's
    /// daemon never says a session's `parent` (findings 5.24, Handoff).
    continues: BTreeMap<String, Json>,
    events: u64,
}

/// At most this many of a chat's events are kept for the plugin.
const EVENTS: usize = 8;

impl<W, E> Default for Sessions<W, E> {
    fn default() -> Self {
        Self { chats: BTreeMap::new(), tickets: 0, words: Words::default(), following: Vec::new(), continues: BTreeMap::new(), events: 0 }
    }
}

impl<W, E> Sessions<W, E> {
    fn try_for(&mut self, chat: &str) -> Option<Try> {
        self.tickets += 1;
        let ticket = self.tickets;
        let w = self.chats.get_mut(chat)?;
        let target = w.target.clone()?;
        w.ticket = Some(ticket);
        Some(Try { chat: chat.to_string(), ticket, target })
    }

    /// Plugin `plugin` showing chat `chat` (`on`), or no longer, with the
    /// window's chats as they are now. The first plugin to show a chat
    /// finds its target and starts its watch; the last to go lets it go,
    /// and with it what the chat published and what it was said to be.
    pub fn show(&mut self, plugin: &str, chat: &str, on: bool, here: Option<&str>, chats: &Json) -> Moved<W> {
        let mut out = Moved::default();
        if on {
            out.follow = self.chats.is_empty();
            let new = !self.chats.contains_key(chat);
            let w = self.chats.entry(chat.to_string()).or_insert_with(|| Watched {
                plugins: BTreeSet::new(),
                target: None,
                watch: None,
                ticket: None,
                state: None,
                stale: false,
                taken: 0,
                taking: None,
                events: Vec::new(),
                rewind: false,
                agent: false,
                antigravity: false,
                busy: BTreeSet::new(),
                again: Again::new(),
            });
            w.plugins.insert(plugin.to_string());
            if new {
                w.target = target_of(chats, here, chat);
                w.rewind = super::rewind::offered(chats, chat);
                w.agent = super::copy_markdown::mission_agent(chats, chat);
                w.antigravity = super::rewind::antigravity(chats, here, chat);
                out.tries.extend(self.try_for(chat));
            }
            return out;
        }
        let Some(w) = self.chats.get_mut(chat) else { return out };
        w.plugins.remove(plugin);
        out.publish = self.words.forget(plugin, chat);
        if w.plugins.is_empty() {
            let w = self.chats.remove(chat).expect("held");
            out.publish |= (w.target.is_some() && w.state.is_some()) || w.antigravity;
            out.let_go.extend(w.watch);
            out.unfollow = self.chats.is_empty();
        }
        out
    }

    /// The window's chats read again: a shown chat whose target moved (it
    /// became Droid's, got its session, or moved devices) lets its watch
    /// go, forgets what it said, and watches the new one, as GPUI starts a
    /// new watch when the session id changes.
    pub fn chats_read(&mut self, here: Option<&str>, chats: &Json) -> Moved<W> {
        let mut out = Moved::default();
        // (Daemon: Rewind offered as the chat now is, Mission mode or a
        // parent set since.)
        for (chat, w) in &mut self.chats {
            let offered = super::rewind::offered(chats, chat);
            let agent = super::copy_markdown::mission_agent(chats, chat);
            let antigravity = super::rewind::antigravity(chats, here, chat);
            if w.antigravity != antigravity {
                w.antigravity = antigravity;
                out.publish = true;
            }
            if w.rewind != offered || w.agent != agent {
                w.rewind = offered;
                w.agent = agent;
                out.publish |= w.target.is_some() && w.state.is_some();
            }
        }
        let moved: Vec<String> = self
            .chats
            .iter()
            .filter(|(chat, w)| w.target != target_of(chats, here, chat))
            .map(|(chat, _)| chat.clone())
            .collect();
        for chat in moved {
            let w = self.chats.get_mut(&chat).expect("listed");
            out.publish |= w.target.is_some() && w.state.is_some();
            w.target = target_of(chats, here, &chat);
            w.state = None;
            w.stale = false;
            w.ticket = None;
            w.taken = 0;
            w.taking = None;
            out.let_go.extend(w.watch.take());
            out.tries.extend(self.try_for(&chat));
        }
        out
    }

    /// Try `ticket`'s watch started: held, or handed back to be dropped
    /// when it's no longer wanted (its chat let go, or watched elsewhere).
    pub fn started(&mut self, chat: &str, ticket: u64, watch: W) -> Option<W> {
        match self.chats.get_mut(chat) {
            Some(w) if w.ticket == Some(ticket) => {
                w.watch = Some(watch);
                None
            }
            _ => Some(watch),
        }
    }

    /// A frame of try `ticket`'s watch (a whole `DroidSessionState`; one
    /// that doesn't parse is skipped, as GPUI skips it): whether what's
    /// published moved.
    pub fn heard(&mut self, chat: &str, ticket: u64, frame: &Json) -> bool {
        let Some(w) = self.chats.get_mut(chat).filter(|w| w.ticket == Some(ticket)) else { return false };
        let Ok(state) = serde_json::from_value::<DroidSessionState>(frame.clone()) else { return false };
        w.again.heard();
        let was = entry(w, self.continues.get(chat));
        // (Working, it is getting messages: Factory's note shows only on an
        // empty session, R:880199-880214.)
        if !state.working_state.is_empty() && state.working() {
            self.continues.remove(chat);
        }
        w.state = Some(state);
        w.stale = false;
        entry(w, self.continues.get(chat)) != was
    }

    /// Daemon: chat `chat`'s finished app command not taken or in flight yet,
    /// marked as in flight (`taking`): where to take it from, and its number.
    /// Committed to `taken` only after `DroidSessionAction` succeeds
    /// (`confirm_taken`), or released on error (`release_taken`).
    pub fn to_take(&mut self, chat: &str) -> Option<(Target, u64)> {
        let w = self.chats.get_mut(chat)?;
        let command = w.state.as_ref()?.app_command.as_ref().filter(|c| !c.running && c.seq > w.taken && w.taking != Some(c.seq))?;
        let target = w.target.clone()?;
        w.taking = Some(command.seq);
        Some((target, command.seq))
    }

    /// Daemon: `DroidSessionAction` succeeded for command `seq` on chat `chat`:
    /// commit `taken` and clear the in-flight marker.
    pub fn confirm_taken(&mut self, chat: &str, seq: u64) {
        if let Some(w) = self.chats.get_mut(chat) {
            w.taken = w.taken.max(seq);
            if w.taking == Some(seq) {
                w.taking = None;
            }
        }
    }

    /// Daemon: `DroidSessionAction` failed for command `seq` on chat `chat`:
    /// release the in-flight marker so the next frame or reconnect retries it.
    pub fn release_taken(&mut self, chat: &str, seq: u64) {
        if let Some(w) = self.chats.get_mut(chat)
            && w.taking == Some(seq)
        {
            w.taking = None;
        }
    }

    /// Daemon: `event` told to the plugins showing chat `chat` (`id` added,
    /// the oldest dropped past `EVENTS`): whether what's published moved.
    pub fn event(&mut self, chat: &str, mut event: Json) -> bool {
        let Some(w) = self.chats.get_mut(chat) else { return false };
        self.events += 1;
        event["id"] = json!(self.events);
        w.events.push(event);
        if w.events.len() > EVENTS {
            w.events.remove(0);
        }
        entry(w, self.continues.get(chat)).is_some()
    }

    /// Chat `chat`'s loop `cron` busy (an action on it on its way) or no
    /// longer, as Factory's `Btu` holds `pendingLoopIds`: whether what's
    /// published moved.
    pub fn loop_busy(&mut self, chat: &str, cron: &str, on: bool) -> bool {
        let Some(w) = self.chats.get_mut(chat) else { return false };
        let was = entry(w, self.continues.get(chat));
        if on {
            w.busy.insert(cron.to_string());
        } else {
            w.busy.remove(cron);
        }
        entry(w, self.continues.get(chat)) != was
    }

    /// Daemon: handoff chat `chat` continues `from` (`{ chat, title }`).
    pub fn continue_from(&mut self, chat: &str, from: Json) {
        self.continues.insert(chat.to_string(), from);
    }

    /// Try `ticket` failed or ended: how long before it's tried again (its
    /// chat still shown, its target the same), none if it isn't; the ended
    /// watch handed back to be dropped; and whether published state changed
    /// (transient live spinners are cleared on disconnect while retaining
    /// non-ephemeral `events` and `continues`).
    pub fn ended(&mut self, chat: &str, ticket: u64) -> (Option<Duration>, Option<W>, bool) {
        let continues = self.continues.get(chat);
        match self.chats.get_mut(chat) {
            Some(w) if w.ticket == Some(ticket) => {
                let was = entry(w, continues);
                w.stale = true;
                let publish = entry(w, continues) != was;
                (Some(w.again.ended()), w.watch.take(), publish)
            }
            _ => (None, None, false),
        }
    }

    /// The engine reconnected: reset backoff, drop old watches, advance
    /// tickets, and emit immediate retries for every watched chat with a target.
    pub fn reconnect(&mut self) -> (Vec<Try>, Vec<W>) {
        let mut tries = Vec::new();
        let mut let_go = Vec::new();
        let chats: Vec<String> = self.chats.keys().cloned().collect();
        for chat in chats {
            let w = self.chats.get_mut(&chat).expect("listed");
            w.again.heard();
            let_go.extend(w.watch.take());
            if w.target.is_some() {
                tries.extend(self.try_for(&chat));
            }
        }
        (tries, let_go)
    }

    /// The wait passed after try `ticket` ended: the next try, unless the
    /// chat went or a newer try is on its way.
    pub fn again(&mut self, chat: &str, ticket: u64) -> Option<Try> {
        let w = self.chats.get(chat)?;
        if w.ticket != Some(ticket) || w.watch.is_some() {
            return None;
        }
        self.try_for(chat)
    }

    /// Chat `chat`'s pending doc requests (`attentionRequests`), as its
    /// session last said them: what the lead's attention card's Open file
    /// also clears (agent_requests.rs).
    pub fn attention(&self, chat: &str) -> &[zeron_proto::droid_session::AttentionRequest] {
        self.chats.get(chat).and_then(|w| w.state.as_ref()).map_or(&[], |s| s.attention_requests.as_slice())
    }

    /// `sessions`: each shown Droid chat whose session has said something.
    pub fn published(&self) -> Json {
        let mut out = Map::new();
        for (chat, w) in &self.chats {
            if let Some(e) = entry(w, self.continues.get(chat)) {
                out.insert(chat.clone(), e);
            }
        }
        Json::Object(out)
    }

    /// Daemon: `rewinds`, each shown Antigravity chat offered Rewind, as a
    /// Droid chat's `rewind`: `{ idle = true }`, the engine refusing while
    /// Antigravity works (its answer told as the modal's failure).
    pub fn rewinds(&self) -> Json {
        let offered = self.chats.iter().filter(|(_, w)| w.antigravity);
        Json::Object(offered.map(|(chat, _)| (chat.clone(), json!({ "idle": true }))).collect())
    }

    /// Every plugin showing a chat.
    pub fn showing(&self) -> impl Iterator<Item = &String> {
        self.chats.values().flat_map(|w| &w.plugins)
    }

    /// Whether any plugin shows chat `chat` (the Droid plugin watches every
    /// chat on show, status_line.luau): the roster's unread mark reads it.
    pub fn shown(&self, chat: &str) -> bool {
        self.chats.contains_key(chat)
    }

    /// Whether plugin `plugin` shows chat `chat`.
    pub fn shows(&self, plugin: &str, chat: &str) -> bool {
        self.chats.get(chat).is_some_and(|w| w.plugins.contains(plugin))
    }

    /// Plugin `plugin` says `word` (`{ text?, spinner, live? }`, or none) in chat
    /// `chat`'s working word's place: taken only while it shows the chat.
    /// Whether the window's `chat.turn_word` moved.
    pub fn say(&mut self, plugin: &str, chat: &str, word: Option<Json>) -> bool {
        if word.is_some() && !self.shows(plugin, chat) {
            return false;
        }
        self.words.say(plugin, chat, word)
    }

    /// The window's `chat.turn_word`: `{ [chat] = { text?, spinner, live? } }`,
    /// from plugins that `may` say it.
    pub fn words(&self, may: impl Fn(&str) -> bool) -> Json {
        self.words.published(may)
    }
}

/// What a shown chat publishes: nothing for a chat that isn't Droid's or
/// whose session hasn't said anything; else `{ status?, loops?, events?,
/// continues? }`. Daemon: while `/compress` or `/handoff` summarizes, the
/// status is `compressing` with its spinner (deviation 43; the plugin words
/// it Factory's `droidStatusIndicator.compacting`).
fn entry<W>(w: &Watched<W>, continues: Option<&Json>) -> Option<Json> {
    w.target.as_ref()?;
    let state = w.state.as_ref()?;
    let mut e = Map::new();
    if !w.stale {
        let compressing = state.app_command.as_ref().is_some_and(|c| c.running && (c.name == "compress" || c.name == "handoff"));
        if compressing {
            e.insert("status".into(), json!({ "key": "compressing", "spins": true }));
        } else if let Some(line) = StatusLine::of(state) {
            e.insert("status".into(), status(&line));
        }
    }
    // The session's loops, while it has one (Factory's pill, loops.rs).
    if let Some(loops) = super::loops::published(&state.loops, state.loops_stale, &w.busy) {
        e.insert("loops".into(), loops);
    }
    // Daemon: the doc the agent asked the person to look at
    // (`RequestAttention`), while it waits (attention.luau draws it).
    if !state.attention_requests.is_empty() {
        e.insert("attention".into(), json!(state.attention_requests));
    }
    // Daemon: what the session touched, grouped as Factory's artifacts panel
    // (artifacts.rs; artifacts_tab.luau draws it).
    if let Some(groups) = super::artifacts::published(&state.artifacts) {
        e.insert("artifacts".into(), groups);
    }
    // Daemon: a MessageUser lead's threads (crates/harness chat_threads.rs),
    // by root, in the order their roots came (threads.luau draws them).
    if let Some(threads) = &state.chat_threads {
        e.insert("threads".into(), json!(threads));
    }
    if !w.events.is_empty() {
        e.insert("events".into(), json!(w.events));
    }
    if let Some(from) = continues {
        e.insert("continues".into(), from.clone());
    }
    // Daemon: Rewind offered, and whether Droid is idle, which opening it
    // asks (`nA` R:875786-875796: `workingState !== Idle`).
    if w.rewind {
        e.insert("rewind".into(), json!({ "idle": state.working_state == "idle" }));
    }
    // Daemon: a mission's agent, not offered "Copy as Markdown".
    if w.agent {
        e.insert("missionAgent".into(), json!(true));
    }
    // Daemon (R35): Droid works (any state but idle), and waits on the
    // person (Factory's `Svl` R:446657 reads Waiting first, from
    // `WaitingForToolConfirmation`, the state a permission or an AskUser
    // puts the session in). The plugin's word tells the turn foot the turn
    // is live, so a chat Droid works in with no run here (a workstream's
    // agent) isn't called cut off.
    if !w.stale {
        if state.working() {
            e.insert("working".into(), json!(true));
        }
        if state.working_state == "waiting_for_tool_confirmation" {
            e.insert("waiting".into(), json!(true));
        }
    }
    Some(Json::Object(e))
}

/// The status line as the plugin words it: `key` ("compacting" |
/// "retrying"), the retry's `attempt`, and `spins` (Factory's spinner,
/// beside compacting only).
pub fn status(line: &StatusLine) -> Json {
    let mut s = json!({ "key": line.key(), "spins": line.spins() });
    if let Some(attempt) = line.attempt() {
        s["attempt"] = json!(attempt);
    }
    s
}

/// What plugins say in a chat's turn's working word's place, by chat and
/// plugin.
#[derive(Default)]
struct Words(BTreeMap<String, BTreeMap<String, Json>>);

impl Words {
    fn say(&mut self, plugin: &str, chat: &str, word: Option<Json>) -> bool {
        match word {
            Some(word) => {
                let said = self.0.entry(chat.to_string()).or_default();
                said.insert(plugin.to_string(), word.clone()) != Some(word)
            }
            None => self.forget(plugin, chat),
        }
    }

    fn forget(&mut self, plugin: &str, chat: &str) -> bool {
        let Some(said) = self.0.get_mut(chat) else { return false };
        let had = said.remove(plugin).is_some();
        if said.is_empty() {
            self.0.remove(chat);
        }
        had
    }

    /// Each chat's word: the first plugin's, by id, of those that may.
    fn published(&self, may: impl Fn(&str) -> bool) -> Json {
        let mut out = Map::new();
        for (chat, said) in &self.0 {
            if let Some((_, word)) = said.iter().find(|(p, _)| may(p)) {
                out.insert(chat.clone(), word.clone());
            }
        }
        Json::Object(out)
    }
}

/// A word a plugin says (`droid_turn_word`'s `{ text?, spinner, live? }`),
/// checked: none when it has neither text nor `live` (it says nothing now),
/// else its text, bounded, whether it spins, and `live` when the turn is
/// live by what the plugin knows (Droid working or waiting, R35).
pub fn word_of(asked: &Json) -> Option<Json> {
    let text = asked["text"].as_str().map(str::trim).filter(|t| !t.is_empty());
    let live = asked["live"].as_bool() == Some(true);
    if text.is_none() && !live {
        return None;
    }
    let mut word = json!({ "spinner": asked["spinner"].as_bool() == Some(true) });
    if let Some(text) = text {
        word["text"] = json!(text.chars().take(MAX_WORD).collect::<String>());
    }
    if live {
        word["live"] = json!(true);
    }
    Some(word)
}

/// At most this many characters said in a working word's place.
const MAX_WORD: usize = 300;

#[cfg(test)]
mod tests {
    use super::*;

    type S = Sessions<&'static str, ()>;

    fn chats(here_device: &str) -> Json {
        json!([
            { "id": "droid", "deviceId": here_device, "harnessSessionId": "s-1", "config": { "harness": DROID_SLUG } },
            { "id": "away", "deviceId": "other", "harnessSessionId": "s-2", "config": { "harness": DROID_SLUG } },
            { "id": "claude", "deviceId": here_device, "harnessSessionId": "c-1", "config": { "harness": "claude" } },
            { "id": "fresh", "deviceId": here_device, "config": { "harness": DROID_SLUG } },
        ])
    }

    fn frame(working: &str, retry: Option<u32>) -> Json {
        let mut f = json!({ "sessionId": "s-1", "workingState": working });
        if let Some(attempt) = retry {
            f["retry"] = json!({ "attempt": attempt, "reason": "overloaded" });
        }
        f
    }

    #[test]
    fn targets_follow_the_gpui_rule() {
        let c = chats("here");
        assert_eq!(target_of(&c, Some("here"), "droid"), Some(Target { session: "s-1".into(), device: None }));
        assert_eq!(target_of(&c, Some("here"), "away").and_then(|t| t.device), Some("other".into()));
        assert_eq!(target_of(&c, None, "droid").and_then(|t| t.device), Some("here".into()), "this device unknown: another's");
        assert_eq!(target_of(&c, Some("here"), "claude"), None, "not Droid's");
        assert_eq!(target_of(&c, Some("here"), "fresh"), None, "no session yet");
        assert_eq!(target_of(&c, Some("here"), "away").unwrap().params(), json!({ "sessionId": "s-2", "targetDeviceId": "other" }));
        assert_eq!(target_of(&c, Some("here"), "droid").unwrap().params(), json!({ "sessionId": "s-1" }));
    }

    #[test]
    fn a_chat_that_isnt_droids_publishes_nothing_and_watches_nothing() {
        let mut s = S::default();
        let c = chats("here");
        let m = s.show("droid", "claude", true, Some("here"), &c);
        assert!(m.tries.is_empty() && m.follow);
        let m = s.show("droid", "fresh", true, Some("here"), &c);
        assert!(m.tries.is_empty(), "no session yet: nothing to watch");
        assert_eq!(s.published(), json!({}));
        // (Its session started: the chat's row changing watches it.)
        let started = json!([{ "id": "fresh", "deviceId": "here", "harnessSessionId": "s-9", "config": { "harness": DROID_SLUG } }]);
        let m = s.chats_read(Some("here"), &started);
        assert_eq!(m.tries.len(), 1);
        assert_eq!(m.tries[0].target.session, "s-9");
    }

    #[test]
    fn a_compacting_frame_publishes_factorys_line_with_its_spinner() {
        let mut s = S::default();
        let c = chats("here");
        let t = s.show("droid", "droid", true, Some("here"), &c).tries.remove(0);
        assert_eq!(s.started("droid", t.ticket, "w"), None);
        assert!(s.heard("droid", t.ticket, &frame("thinking", None)), "its first frame publishes the chat");
        assert_eq!(s.published(), json!({ "droid": { "rewind": { "idle": false }, "working": true } }));
        assert!(s.heard("droid", t.ticket, &frame("compacting_conversation", None)));
        assert_eq!(s.published(), json!({ "droid": { "status": { "key": "compacting", "spins": true }, "rewind": { "idle": false }, "working": true } }));
        assert!(!s.heard("droid", t.ticket, &frame("compacting_conversation", None)), "the same line: nothing moved");
        assert!(!s.heard("droid", t.ticket, &json!({ "garbled": true, "workingState": 3 })), "a bad frame is skipped");
        assert!(!s.heard("droid", t.ticket + 7, &frame("idle", None)), "another try's frame is stale");
        assert_eq!(StatusLine::Compacting.text(), "Compressing session history. The session will continue automatically when done.");
    }

    /// Daemon (B15b): Rewind offered as Factory's `nb`, with whether Droid
    /// is idle (`nA`'s guard), following the chat's row.
    #[test]
    fn rewind_is_offered_with_droids_working_state() {
        let mut s = S::default();
        let t = s.show("droid", "droid", true, Some("here"), &chats("here")).tries.remove(0);
        s.heard("droid", t.ticket, &frame("idle", None));
        assert_eq!(s.published(), json!({ "droid": { "rewind": { "idle": true } } }));
        assert!(s.heard("droid", t.ticket, &frame("executing_tool", None)));
        assert_eq!(s.published(), json!({ "droid": { "rewind": { "idle": false }, "working": true } }));
        // (In Mission mode since: not offered.)
        let mut c = chats("here");
        c[0]["config"]["modelOptions"] = json!({ "missionMode": "on" });
        assert!(s.chats_read(Some("here"), &c).publish);
        assert_eq!(s.published(), json!({ "droid": { "working": true } }));
    }

    #[test]
    fn a_retry_shows_only_while_the_session_works() {
        let mut s = S::default();
        let t = s.show("droid", "droid", true, Some("here"), &chats("here")).tries.remove(0);
        s.heard("droid", t.ticket, &frame("thinking", Some(3)));
        assert_eq!(s.published(), json!({ "droid": { "status": { "key": "retrying", "attempt": 3, "spins": false }, "rewind": { "idle": false }, "working": true } }));
        assert!(s.heard("droid", t.ticket, &frame("idle", Some(3))), "idle: the retry is over");
        assert_eq!(s.published(), json!({ "droid": { "rewind": { "idle": true } } }));
    }

    #[test]
    fn the_last_reader_going_lets_the_watch_go() {
        let mut s = S::default();
        let c = chats("here");
        let t = s.show("droid", "droid", true, Some("here"), &c).tries.remove(0);
        s.started("droid", t.ticket, "w");
        assert!(s.show("other", "droid", true, Some("here"), &c).tries.is_empty(), "one watch a chat");
        s.heard("droid", t.ticket, &frame("compacting_conversation", None));
        assert!(s.say("droid", "droid", Some(json!({ "text": "Compressing…", "spinner": true }))));
        let m = s.show("other", "droid", false, Some("here"), &c);
        assert!(m.let_go.is_empty() && !m.unfollow, "still shown by one");
        let m = s.show("droid", "droid", false, Some("here"), &c);
        assert_eq!(m.let_go, vec!["w"]);
        assert!(m.publish && m.unfollow);
        assert_eq!(s.published(), json!({}));
        assert_eq!(s.words(|_| true), json!({}), "what it said went with it");
        assert_eq!(s.started("droid", t.ticket, "late"), Some("late"), "a watch landing after is dropped");
    }

    #[test]
    fn a_watch_that_ends_is_tried_again_while_shown() {
        let mut s = S::default();
        let c = chats("here");
        let t = s.show("droid", "droid", true, Some("here"), &c).tries.remove(0);
        s.started("droid", t.ticket, "w");
        s.heard("droid", t.ticket, &frame("compacting_conversation", None));
        assert_eq!(s.ended("droid", t.ticket), (Some(Duration::from_secs(2)), Some("w"), true));
        assert_eq!(
            s.published(),
            json!({ "droid": { "rewind": { "idle": false } } }),
            "transient spinners cleared on disconnect"
        );
        let again = s.again("droid", t.ticket).expect("tried again");
        assert_eq!(again.target, t.target);
        assert!(again.ticket > t.ticket);
        assert_eq!(s.again("droid", t.ticket), None, "the old try's wait finds a newer one");
        // Ending again unheard (a session Droid no longer has): it waits
        // longer each time, as Zeron's pull request watch; heard, 2 s again.
        s.started("droid", again.ticket, "w2");
        assert_eq!(s.ended("droid", again.ticket).0, Some(Duration::from_secs(4)));
        let again = s.again("droid", again.ticket).expect("tried again");
        s.started("droid", again.ticket, "w3");
        s.heard("droid", again.ticket, &frame("idle", None));
        assert_eq!(s.ended("droid", again.ticket).0, Some(Duration::from_secs(2)), "heard: the least again");
        let again = s.again("droid", again.ticket).expect("tried again");
        // Gone before its wait ran out: not tried again.
        s.show("droid", "droid", false, Some("here"), &c);
        assert_eq!(s.ended("droid", again.ticket), (None, None, false));
        assert_eq!(s.again("droid", again.ticket), None);
    }

    #[test]
    fn a_moved_target_watches_anew() {
        let mut s = S::default();
        let t = s.show("droid", "droid", true, Some("here"), &chats("here")).tries.remove(0);
        s.started("droid", t.ticket, "w");
        s.heard("droid", t.ticket, &frame("compacting_conversation", None));
        assert!(s.chats_read(Some("here"), &chats("here")).tries.is_empty(), "nothing moved");
        let moved = json!([{ "id": "droid", "deviceId": "here", "harnessSessionId": "s-new", "config": { "harness": DROID_SLUG } }]);
        let m = s.chats_read(Some("here"), &moved);
        assert_eq!(m.let_go, vec!["w"]);
        assert!(m.publish);
        assert_eq!(m.tries[0].target.session, "s-new");
        assert_eq!(s.published(), json!({}), "the old session's line went");
        assert!(!s.heard("droid", t.ticket, &frame("compacting_conversation", None)), "the old watch's frames are stale");
    }

    #[test]
    fn words_are_taken_only_from_a_plugin_showing_the_chat() {
        let mut s = S::default();
        let c = chats("here");
        let word = json!({ "text": "Retrying the model request (attempt 2)...", "spinner": false });
        assert!(!s.say("droid", "droid", Some(word.clone())), "not shown");
        s.show("droid", "droid", true, Some("here"), &c);
        assert!(s.say("droid", "droid", Some(word.clone())));
        assert!(!s.say("droid", "droid", Some(word.clone())), "the same again");
        assert_eq!(s.words(|_| true), json!({ "droid": word }));
        assert_eq!(s.words(|_| false), json!({}), "a plugin that may not");
        assert!(s.say("droid", "droid", None));
        assert_eq!(s.words(|_| true), json!({}));
        assert_eq!(word_of(&json!({ "text": "  ", "spinner": true })), None);
        assert_eq!(word_of(&json!({ "text": null })), None);
        assert_eq!(word_of(&json!({ "text": "Hi", "spinner": true })), Some(json!({ "text": "Hi", "spinner": true })));
    }
    #[test]
    fn an_app_command_compresses_then_is_taken_once_and_told() {
        let mut s = S::default();
        let t = s.show("droid", "droid", true, Some("here"), &chats("here")).tries.remove(0);
        let with = |command: Json| {
            let mut f = frame("idle", None);
            f["appCommand"] = command;
            f
        };
        s.heard("droid", t.ticket, &with(json!({ "seq": 1, "name": "compress", "running": true })));
        assert_eq!(s.published(), json!({ "droid": { "status": { "key": "compressing", "spins": true }, "rewind": { "idle": true } } }));
        assert_eq!(s.to_take("droid"), None, "still summarizing");
        s.heard("droid", t.ticket, &with(json!({ "seq": 1, "name": "compress", "removed": 3 })));
        assert_eq!(s.to_take("droid"), Some((Target { session: "s-1".into(), device: None }, 1)));
        assert_eq!(s.to_take("droid"), None, "taken once");
        assert!(s.event("droid", json!({ "kind": "compressed", "removed": 3 })));
        assert_eq!(s.published(), json!({ "droid": { "events": [{ "kind": "compressed", "removed": 3, "id": 1 }], "rewind": { "idle": true } } }));
        for _ in 0..10 {
            s.event("droid", json!({ "kind": "x" }));
        }
        assert_eq!(s.published()["droid"]["events"].as_array().unwrap().len(), EVENTS);
        assert!(!s.event("gone", json!({ "kind": "x" })), "a chat nobody shows");
    }

    #[test]
    fn a_handoffs_chat_says_what_it_continues_until_it_works() {
        let mut s = S::default();
        let t = s.show("droid", "droid", true, Some("here"), &chats("here")).tries.remove(0);
        s.continue_from("droid", json!({ "chat": "src", "title": "Parser" }));
        s.heard("droid", t.ticket, &frame("idle", None));
        assert_eq!(s.published(), json!({ "droid": { "continues": { "chat": "src", "title": "Parser" }, "rewind": { "idle": true } } }));
        assert!(s.heard("droid", t.ticket, &frame("thinking", None)));
        assert_eq!(s.published(), json!({ "droid": { "rewind": { "idle": false }, "working": true } }), "working: it has messages now");
        s.heard("droid", t.ticket, &frame("idle", None));
        assert_eq!(s.published(), json!({ "droid": { "rewind": { "idle": true } } }), "and the note doesn't come back");
    }

    #[test]
    fn ended_clears_transient_spinners_while_preserving_events_and_continues_and_reconnect_restarts() {
        let mut s = S::default();
        let t = s.show("droid", "droid", true, Some("here"), &chats("here")).tries.remove(0);
        s.started("droid", t.ticket, "w1");
        s.continue_from("droid", json!({ "chat": "src", "title": "Parser" }));
        let mut f = frame("idle", None);
        f["appCommand"] = json!({ "seq": 1, "name": "compress", "running": true });
        assert!(s.heard("droid", t.ticket, &f));
        assert!(s.event("droid", json!({ "kind": "compressed", "removed": 2 })));
        let before = s.published();
        assert_eq!(before["droid"]["status"], json!({ "key": "compressing", "spins": true }));
        assert_eq!(before["droid"]["continues"], json!({ "chat": "src", "title": "Parser" }));
        assert_eq!(before["droid"]["events"][0]["kind"], json!("compressed"));

        // Disconnect clears transient spinners while preserving events and continues.
        let (wait, dropped, publish) = s.ended("droid", t.ticket);
        assert_eq!((wait, dropped, publish), (Some(Duration::from_secs(2)), Some("w1"), true));
        let after = s.published();
        assert!(after["droid"].get("status").is_none());
        assert!(after["droid"].get("working").is_none());
        assert!(after["droid"].get("waiting").is_none());
        assert_eq!(after["droid"]["continues"], json!({ "chat": "src", "title": "Parser" }));
        assert_eq!(after["droid"]["events"][0]["kind"], json!("compressed"));

        // Reconnect emits an immediate Try with a new ticket and invalidates the old ticket's retry timer.
        let (tries, let_go) = s.reconnect();
        assert!(let_go.is_empty());
        assert_eq!(tries.len(), 1);
        assert!(tries[0].ticket > t.ticket);
        assert_eq!(s.again("droid", t.ticket), None, "old ticket timer invalidated");
    }

    #[test]
    fn to_take_retries_after_release_taken_and_skips_after_confirm_taken() {
        let mut s = S::default();
        let t = s.show("droid", "droid", true, Some("here"), &chats("here")).tries.remove(0);
        let mut f = frame("idle", None);
        f["appCommand"] = json!({ "seq": 7, "name": "compress", "running": false });
        s.heard("droid", t.ticket, &f);

        assert_eq!(s.to_take("droid"), Some((Target { session: "s-1".into(), device: None }, 7)));
        assert_eq!(s.to_take("droid"), None, "in-flight command is not dispatched twice");

        // Simulate RPC failure: release_taken allows retry on next frame/call.
        s.release_taken("droid", 7);
        assert_eq!(s.to_take("droid"), Some((Target { session: "s-1".into(), device: None }, 7)));

        // Simulate RPC success: confirm_taken commits w.taken permanently.
        s.confirm_taken("droid", 7);
        assert_eq!(s.to_take("droid"), None);
    }
}
