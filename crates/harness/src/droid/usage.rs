//! What a Droid chat's context ring and cache row show, read from Droid's
//! usage: the one place these rules live.
//!
//! Droid reports usage in three frames that share field names: the
//! `session_token_usage_changed` notification, the `load_session` answer
//! (no usage notification follows a load, so the desktop app seeds its store
//! from it, R:103077-103081), and the `get_context_breakdown` answer. [`read`]
//! takes any of them and says only what it carries; the engine's context
//! snapshot keeps the rest (a missing side keeps what was measured before).
//!
//! - **The ring's tokens** are the latest call's own count, as Droid's meter
//!   reads it (`computeLastCallCompactionTokens`: input, output and cache
//!   reads; `FooterStatusRow`, `/context`'s "Compaction meter"): from
//!   `lastCallTokenUsage`, else the breakdown's `lastCallCompactionTokens`.
//!   Never the breakdown's `usedTokens`, its characters-over-four estimate of
//!   everything sent, which ran past the window (456k of 250k).
//! - **The ring's window** is the model's compaction limit, the breakdown's
//!   `contextBudget` (Droid's `getCompactionTokenLimitForModel`).
//! - **The cache row** reads Droid's three disjoint buckets (uncached input,
//!   cache writes, cache reads): the session as `inclusiveTokenUsage` (its
//!   subagents' calls rolled in) else `tokenUsage`, as every usage readout
//!   of the desktop app takes `getInclusiveTokenUsage()` (R:98959); and the
//!   latest call.
//!
//!   usage::read(frame)   the ring's and the cache row's events in `frame`

use serde_json::Value;
use zeron_proto::{AgentEvent, CacheUsage};

/// The ring's and the cache row's events in one of Droid's usage frames: at
/// most one `ContextUsage` and one `CacheUsage`, none for what it doesn't carry.
pub(super) fn read(frame: &Value) -> Vec<AgentEvent> {
    let last = &frame["lastCallTokenUsage"];
    let tokens = last_call_tokens(last).or_else(|| count(&frame["lastCallCompactionTokens"]).filter(|n| *n > 0));
    let window = count(&frame["contextBudget"]).filter(|n| *n > 0);
    let mut events = Vec::new();
    if tokens.is_some() || window.is_some() {
        events.push(AgentEvent::ContextUsage { tokens, window });
    }
    let whole = Some(&frame["inclusiveTokenUsage"]).filter(|u| u.is_object()).unwrap_or(&frame["tokenUsage"]);
    let (session, last_call) = (buckets(whole), buckets(last));
    if session.is_some() || last_call.is_some() {
        events.push(AgentEvent::CacheUsage { session, last_call });
    }
    events
}

/// Droid's `computeLastCallCompactionTokens`.
fn last_call_tokens(last: &Value) -> Option<u64> {
    let input = last["inputTokens"].as_u64()?;
    let more = |key: &str| last[key].as_u64().unwrap_or(0);
    Some(input.saturating_add(more("outputTokens")).saturating_add(more("cacheReadTokens")))
}

/// A token count, as the breakdown sends it (a number, perhaps fractional).
fn count(v: &Value) -> Option<u64> {
    v.as_f64().filter(|n| n.is_finite()).map(|n| n.max(0.0).round() as u64)
}

fn buckets(usage: &Value) -> Option<CacheUsage> {
    let count = |key: &str| usage[key].as_u64().unwrap_or(0);
    usage["inputTokens"].as_u64().map(|input_tokens| CacheUsage {
        input_tokens,
        cache_read_tokens: count("cacheReadTokens"),
        cache_write_tokens: count("cacheCreationTokens"),
        output_tokens: count("outputTokens"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use serde_json::json;

    fn tally() -> impl Strategy<Value = Option<(u32, u32, u32, u32)>> {
        prop::option::of((any::<u32>(), any::<u32>(), any::<u32>(), any::<u32>()))
    }

    fn usage(t: Option<(u32, u32, u32, u32)>) -> Value {
        t.map_or(Value::Null, |(i, r, w, o)| {
            json!({"inputTokens": i, "cacheReadTokens": r, "cacheCreationTokens": w, "outputTokens": o, "thinkingTokens": 0})
        })
    }

    fn context(events: &[AgentEvent]) -> Option<(Option<u64>, Option<u64>)> {
        events.iter().find_map(|e| match e {
            AgentEvent::ContextUsage { tokens, window } => Some((*tokens, *window)),
            _ => None,
        })
    }

    fn cache(events: &[AgentEvent]) -> Option<(Option<CacheUsage>, Option<CacheUsage>)> {
        events.iter().find_map(|e| match e {
            AgentEvent::CacheUsage { session, last_call } => Some((*session, *last_call)),
            _ => None,
        })
    }

    proptest! {
        /// For any of Droid's frames: the ring's tokens are the latest
        /// call's input, output and cache reads (else the breakdown's
        /// canonical count), whatever the estimate says; its window the
        /// budget; the cache row's session the inclusive figures when
        /// Droid sends them, else the session's own; nothing invented for
        /// what the frame doesn't carry.
        #[test]
        fn the_ring_and_cache_row_read_droids_canonical_figures(
            own in tally(),
            inclusive in tally(),
            last in tally(),
            compaction in prop::option::of(any::<u32>()),
            budget in prop::option::of(any::<u32>()),
            estimate in prop::option::of(any::<u32>()),
        ) {
            let mut frame = json!({"tokenUsage": usage(own), "inclusiveTokenUsage": usage(inclusive), "lastCallTokenUsage": usage(last)});
            if let Some(n) = compaction { frame["lastCallCompactionTokens"] = json!(n); }
            if let Some(n) = budget { frame["contextBudget"] = json!(n); }
            if let Some(n) = estimate { frame["usedTokens"] = json!(n); }
            let events = read(&frame);

            let tokens = last.map(|(i, r, _, o)| i as u64 + r as u64 + o as u64)
                .or(compaction.map(u64::from).filter(|n| *n > 0));
            let window = budget.map(u64::from).filter(|n| *n > 0);
            let want = (tokens.is_some() || window.is_some()).then_some((tokens, window));
            prop_assert_eq!(context(&events), want);

            let bucket = |t: Option<(u32, u32, u32, u32)>| t.map(|(i, r, w, o)| CacheUsage {
                input_tokens: i.into(), cache_read_tokens: r.into(), cache_write_tokens: w.into(), output_tokens: o.into(),
            });
            let session = bucket(inclusive.or(own));
            let want = (session.is_some() || last.is_some()).then_some((session, bucket(last)));
            prop_assert_eq!(cache(&events), want);
            prop_assert!(events.len() <= 2);
        }
    }
}
