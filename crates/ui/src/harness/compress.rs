//! `/compress` shows that it runs and what it did — the user's call
//! (deviation 43): Factory's app shows nothing for a manual compression
//! (the daemon reports `compacting_conversation` only for automatic ones,
//! `AgentLoop.ts`), and when the whole conversation is summarized there is
//! no boundary to prune at (`uiRenderCutoff.ts`), so nothing changes on
//! screen.
//!
//! While it runs, the transcript's working line (Zeron's spinner, as Zeron
//! shows its own agents compacting: a turn's working line) reads Factory's
//! own status words; when it ends, a toast says how many messages the
//! summary replaced. An automatic compaction mid-turn reads the same.

use crate::state::AppState;

/// Factory's status words for a compaction (`droidStatusIndicator.compacting`,
/// without its ellipsis: the working line adds its own).
pub const WORD: &str = "Compressing history";

/// Droid is compacting `chat_id` on its own, mid-turn: the working line
/// keeps the turn's timer and reads [`WORD`].
pub fn automatic(state: &AppState, chat_id: &str) -> bool {
    state.droid_live.as_ref().is_some_and(|live| live.chat_id == chat_id && live.compacting)
}

/// When `chat_id`'s `/compress` started (ms), while it runs.
pub fn started(state: &AppState, chat_id: &str) -> Option<i64> {
    state
        .droid_compressing
        .as_ref()
        .filter(|(chat, _)| chat == chat_id)
        .map(|(_, at)| *at)
}

/// What the toast says once Droid has compressed `removed` messages.
pub fn done(removed: u64) -> String {
    match removed {
        0 => "Nothing to compress yet".to_owned(),
        1 => "Compressed 1 message into a summary".to_owned(),
        n => format!("Compressed {n} messages into a summary"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_toast_counts_what_the_summary_replaced() {
        assert_eq!(done(121), "Compressed 121 messages into a summary");
        assert_eq!(done(1), "Compressed 1 message into a summary");
        assert_eq!(done(0), "Nothing to compress yet");
    }
}
