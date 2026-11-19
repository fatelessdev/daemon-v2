//! Daemon: how well the provider's prompt cache held for a chat, for the
//! context ring's hover card (hook K1, findings 5.29 section 7, the user's
//! Q9; deviation row 203). The figures are the chat's context snapshot's
//! (`contextUsage.sessionCache` / `.lastCallCache`, filled only by harnesses
//! that report the split: Droid's `session_token_usage_changed`), handed to
//! `ds/context_usage.luau`'s card, which words them as GPUI's session card
//! row does (`crates/ui/src/shell/session_info.rs` `cache_row`,
//! `cache_tooltip`). Factory shows no cache figures.

use serde_json::{Value as Json, json};
use zeron_proto::CacheUsage;

/// The card's figures for a chat's `contextUsage`, or none when it carries
/// no session cache: `{ session, last? }`, each `{ rate?, cached, uncached,
/// written, output }`, `rate` the whole percent served from the cache
/// (missing before anything was sent).
pub fn row(usage: &Json) -> Option<Json> {
    let cache = |key: &str| usage.get(key).filter(|c| !c.is_null()).and_then(|c| serde_json::from_value::<CacheUsage>(c.clone()).ok());
    let mut out = json!({ "session": figures(cache("sessionCache")?) });
    if let Some(last) = cache("lastCallCache") {
        out["last"] = figures(last);
    }
    Some(out)
}

fn figures(cache: CacheUsage) -> Json {
    let mut out = json!({
        "cached": cache.cache_read_tokens,
        "uncached": cache.input_tokens,
        "written": cache.cache_write_tokens,
        "output": cache.output_tokens,
    });
    if let Some(rate) = cache.hit_rate() {
        out["rate"] = json!((rate * 100.).round());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn counts() -> impl Strategy<Value = (u64, u64, u64, u64)> {
        let n = prop_oneof![Just(0u64), 0u64..2_000, 0u64..5_000_000_000];
        (n.clone(), n.clone(), n.clone(), n)
    }

    proptest! {
        /// For any counts, the card is handed the cache's share of what was
        /// sent as a whole percent (none with nothing sent: "—"), with the
        /// counts it is made of, for the session and the last call when
        /// there is one; no session cache, no row.
        #[test]
        fn the_cache_row_carries_the_rounded_hit_rate(session in counts(), last in prop::option::of(counts())) {
            let cache = |(input, read, write, output): (u64, u64, u64, u64)| {
                json!({ "inputTokens": input, "cacheReadTokens": read, "cacheWriteTokens": write, "outputTokens": output })
            };
            let expect = |(input, read, write, output): (u64, u64, u64, u64)| {
                let sent = input as f64 + read as f64 + write as f64;
                let rate = if sent == 0. { Json::Null } else { json!((read as f64 / sent * 100.).round()) };
                (rate, json!([read, input, write, output]))
            };
            let seen = |f: &Json| (f["rate"].clone(), json!([f["cached"], f["uncached"], f["written"], f["output"]]));
            let mut usage = json!({ "tokens": 1000, "window": 2000, "sessionCache": cache(session) });
            if let Some(last) = last {
                usage["lastCallCache"] = cache(last);
            }
            let row = row(&usage).expect("a row");
            let rate = row["session"]["rate"].as_f64();
            prop_assert!(rate.is_none_or(|r| r.fract() == 0. && (0. ..=100.).contains(&r)));
            prop_assert_eq!(seen(&row["session"]), expect(session));
            prop_assert_eq!(row.get("last").map(seen), last.map(expect));
            let uncached = json!({ "tokens": 1, "window": 2, "lastCallCache": cache(session) });
            prop_assert!(super::row(&uncached).is_none());
        }
    }

    /// The context ring's card (ds/context_usage.luau, hook K1), handed a
    /// Droid chat's figures as screens/chat/composer.luau hands them, ends
    /// with GPUI's cache row and its breakdown; with no cache, no row. (The
    /// window's composer fixture, its card drawn in place.)
    #[test]
    fn the_context_card_says_how_well_the_cache_held() {
        use zgx_script::{ScriptHost, Value, testing::TestApp};
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("ui/composer_place_fixture.luau");
        let mut app = TestApp::new(move |runtime| ScriptHost::new(runtime, path));
        app.ui.scene.borrow_mut().resize(900., 700.);
        let usage = json!({
            "tokens": 408389,
            "window": 1000000,
            "sessionCache": { "inputTokens": 30000, "cacheReadTokens": 364000, "cacheWriteTokens": 6000, "outputTokens": 12345 },
            "lastCallCache": { "inputTokens": 88, "cacheReadTokens": 12, "cacheWriteTokens": 0, "outputTokens": 5 },
        });
        let mut handed = json!({ "tokens": 408389, "window": 1000000 });
        handed["cache"] = row(&usage).expect("a row");
        app.host.set_state("test_place_usage", crate::plugins::json_value(&handed)).unwrap();
        app.host.set_state("test_place_card", Value::Bool(true)).unwrap();
        app.frames(30);
        assert!(app.shown("composer-context-cache"), "{}", app.tree());
        assert_eq!(app.text("composer-context-cache-hits"), "Cache hits 91%");
        assert_eq!(app.text("composer-context-cache-last"), "last call 12%");
        assert_eq!(
            app.text("composer-context-cache-detail"),
            "This session\n364,000 cached · 30,000 uncached · 6,000 written\n12,345 output\n\nLast call\n12 cached · 88 uncached · 0 written\n5 output"
        );
        // Another harness's chat: no split reported, no row.
        app.host.set_state("test_place_usage", crate::plugins::json_value(&json!({ "tokens": 408389, "window": 1000000 }))).unwrap();
        app.frames(30);
        assert!(!app.shown("composer-context-cache"));
        assert!(app.error().is_none(), "{:?}", app.error());
    }
}
