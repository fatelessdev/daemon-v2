//! A Droid session's scheduled loops (its `session_prompt` crons), decided
//! as the Factory desktop app's loop indicator decides them
//! (`renderer-index.js` R:451440-452140, `Kyl`/`qyl`; its hook `Btu`
//! R:873933-874010), for the Droid plugin's pill over the message box
//! (plugins-builtin/droid/loops.luau). Loops come from `/loop` or Droid's
//! cron tool; the app makes none itself.
//!
//! The rules are the frozen GPUI app's (crates/ui/src/harness/loops.rs),
//! carried here as they are, as `StatusLine` was carried beside the proxy
//! (findings 5.32 A.1). What Factory says through `chat.loopIndicator`
//! (I:12439-12456) the plugin words from its `locales/`; what Factory writes
//! in code (`Pyl`'s summary, `Wdo`'s cadence, `qdo`'s clock) is said here,
//! in Factory's English.
//!
//! And which loop an asked action keeps busy until it's answered (Factory's
//! `pendingLoopIds`, `Btu`'s `p`), for the proxy to hold
//! (session_watch.rs, automations_bridge.rs).

use std::collections::BTreeSet;

use chrono::{DateTime, Local, TimeZone, Utc};
use serde_json::{Value as Json, json};
use zeron_proto::droid_session::SessionLoop;

const MINUTE: u64 = 60_000;
const HOUR: u64 = 60 * MINUTE;
const DAY: u64 = 24 * HOUR;

/// Active or running (`YDt`).
fn is_live(l: &SessionLoop) -> bool {
    l.status == "active" || l.status == "running"
}

fn running(l: &SessionLoop) -> bool {
    l.status == "running"
}

/// The loops in the app's order (`Ydo`): live ones first, then by next run,
/// then by id.
fn sorted(loops: &[SessionLoop]) -> Vec<SessionLoop> {
    let mut sorted = loops.to_vec();
    sorted.sort_by(|a, b| {
        (!is_live(a))
            .cmp(&!is_live(b))
            .then_with(|| a.next_run_at.as_deref().unwrap_or_default().cmp(b.next_run_at.as_deref().unwrap_or_default()))
            .then_with(|| a.id.cmp(&b.id))
    });
    sorted
}

/// A clock time as the app writes it (`qdo`): "9:05am", local.
fn clock<Tz: TimeZone>(at: DateTime<Tz>) -> String
where
    Tz::Offset: std::fmt::Display,
{
    at.with_timezone(&Local).format("%-I:%M%P").to_string()
}

/// When a loop runs next, as a clock time (`Kdo`).
fn next_run(at: Option<&str>) -> Option<String> {
    DateTime::parse_from_rfc3339(at?).ok().map(clock)
}

/// A comma list of numbers, sorted (`TCt`).
fn numbers(field: &str) -> Option<Vec<u64>> {
    let mut list: Vec<u64> = field.split(',').map(|n| n.parse().ok()).collect::<Option<_>>()?;
    list.sort_unstable();
    Some(list)
}

/// The step of an evenly spaced list over `total` (`PQn`).
fn even_step(list: &[u64], total: u64) -> Option<u64> {
    let len = list.len() as u64;
    if len == 0 || total % len != 0 {
        return None;
    }
    let step = total / len;
    if list[0] >= step || list.windows(2).any(|w| w[1] - w[0] != step) {
        return None;
    }
    Some(step)
}

/// An interval the app names (`OQn`).
fn plain_interval(ms: u64) -> bool {
    if ms < MINUTE || ms % MINUTE != 0 {
        return false;
    }
    let minutes = ms / MINUTE;
    if minutes < 60 {
        return [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30].contains(&minutes);
    }
    ms % HOUR == 0 && [1, 2, 3, 4, 6, 8, 12, 24].contains(&(ms / HOUR))
}

/// The interval of an every-N-minutes or every-N-hours expression (`kyl`).
fn interval(expression: &str) -> Option<u64> {
    let fields: Vec<&str> = expression.split_whitespace().collect();
    if fields.len() != 5 || fields[2..].iter().any(|f| *f != "*") {
        return None;
    }
    let (minute, hour) = (fields[0], fields[1]);
    let every = |field: &str| field.strip_prefix("*/").and_then(|n| n.parse::<u64>().ok());
    if hour == "*" {
        if minute == "*" {
            return Some(MINUTE);
        }
        if let Some(n) = every(minute) {
            return plain_interval(n * MINUTE).then_some(n * MINUTE);
        }
        return even_step(&numbers(minute)?, 60).map(|step| step * MINUTE);
    }
    if numbers(minute)?.len() != 1 {
        return None;
    }
    if let Some(n) = every(hour) {
        return plain_interval(n * HOUR).then_some(n * HOUR);
    }
    even_step(&numbers(hour)?, 24).map(|step| step * HOUR)
}

/// A loop's cadence in words (`Wdo`): "every 5m", "every 2h", "daily at
/// 9:00am", or "custom schedule".
fn cadence(expression: &str) -> String {
    let Some(ms) = interval(expression) else {
        return "custom schedule".into();
    };
    if ms == DAY {
        let mut fields = expression.split_whitespace();
        let (minute, hour) = (fields.next().unwrap_or_default(), fields.next().unwrap_or_default());
        let at = minute
            .parse::<u32>()
            .ok()
            .zip(hour.parse::<u32>().ok())
            .and_then(|(m, h)| Utc::now().date_naive().and_hms_opt(h, m, 0))
            .map(|t| clock(Utc.from_utc_datetime(&t)));
        return match at {
            Some(at) => format!("daily at {at}"),
            None => "daily".into(),
        };
    }
    let minutes = ms / MINUTE;
    if minutes % 60 == 0 { format!("every {}h", minutes / 60) } else { format!("every {minutes}m") }
}

/// The pill's summary (`Pyl`): when the next runs, the first live loop's
/// cadence, or what they all are; none without a loop. (While one runs the
/// pill says `loopsRunning` instead, worded by the plugin.)
fn summary(loops: &[SessionLoop]) -> Option<String> {
    let sorted = sorted(loops);
    let first = sorted.first()?;
    let count = if loops.len() == 1 { "1 loop".to_owned() } else { format!("{} loops", loops.len()) };
    let live: Vec<&SessionLoop> = sorted.iter().filter(|l| is_live(l)).collect();
    let next = live.iter().find(|l| l.next_run_at.is_some()).and_then(|l| next_run(l.next_run_at.as_deref()));
    Some(match (next, live.first()) {
        (Some(next), _) => format!("{count} active \u{b7} next {next}"),
        (None, Some(first_live)) => format!("{count} active \u{b7} {}", cadence(&first_live.expression)),
        (None, None) if sorted.iter().all(|l| l.status == "paused") => format!("{count} paused"),
        (None, None) => format!("{count} {}", first.status),
    })
}

/// One loop's dot (`Zdo`): "live", "idle" or "error".
fn tone(l: &SessionLoop) -> &'static str {
    match l.status.as_str() {
        "error" => "error",
        "paused" => "idle",
        _ => "live",
    }
}

/// The pill's dot (`Gyl`): error over live over idle.
fn pill_tone(loops: &[SessionLoop]) -> &'static str {
    if loops.iter().any(|l| l.status == "error") {
        "error"
    } else if loops.iter().any(|l| tone(l) == "live") {
        "live"
    } else {
        "idle"
    }
}

/// A row's first line: the prompt's first line (`zyl`).
fn title(l: &SessionLoop) -> String {
    let prompt = l.prompt.trim();
    prompt.lines().next().filter(|line| !line.is_empty()).unwrap_or(prompt).to_owned()
}

/// A row's second line as the plugin words it (`Vyl`): `{ key, cadence,
/// next?, error? }` (`key` the `chat.loopIndicator.status` message, or
/// "cadence" for the cadence alone), and its tone ("accent" | "tertiary" |
/// "error", Factory's `Pe`).
fn status(l: &SessionLoop) -> (Json, &'static str) {
    let cadence = cadence(&l.expression);
    match l.status.as_str() {
        "running" => (json!({ "key": "running_now", "cadence": cadence }), "accent"),
        "paused" => (json!({ "key": "paused", "cadence": cadence }), "tertiary"),
        "error" => match &l.last_error {
            Some(error) => (json!({ "key": "error_with_message", "cadence": cadence, "error": error }), "error"),
            None => (json!({ "key": "error", "cadence": cadence }), "error"),
        },
        _ => match next_run(l.next_run_at.as_deref()) {
            Some(next) => (json!({ "key": "next_run", "cadence": cadence, "next": next }), "tertiary"),
            None => (json!({ "key": "cadence", "cadence": cadence }), "tertiary"),
        },
    }
}

/// What the plugin draws of a session's loops, or none when it has none
/// (`Pyl` gives no label: Factory draws no pill): `{ pill = { summary,
/// running?, tone, pulsing }, count, stale, rows }`, `running` the count
/// while one runs (the pill's `loopsRunning`), `stale` the last read failed
/// ("Couldn't refresh" in the header), each row `{ id, title, prompt,
/// status, fires, tone, text_tone, paused, running, busy }` in Factory's
/// order, `busy` while an action on it is on its way.
pub fn published(loops: &[SessionLoop], stale: bool, busy: &BTreeSet<String>) -> Option<Json> {
    let summary = summary(loops)?;
    let runs = loops.iter().any(running);
    let mut pill = json!({ "summary": summary, "tone": pill_tone(loops), "pulsing": runs });
    if runs {
        pill["running"] = json!(loops.len());
    }
    let rows: Vec<Json> = sorted(loops)
        .iter()
        .map(|l| {
            let (status, text_tone) = status(l);
            json!({
                "id": l.id,
                "title": title(l),
                "prompt": l.prompt,
                "status": status,
                "fires": l.fire_count,
                "tone": tone(l),
                "text_tone": text_tone,
                "paused": l.status == "paused",
                "running": running(l),
                "busy": busy.contains(&l.id),
            })
        })
        .collect();
    Some(json!({ "pill": pill, "count": loops.len(), "stale": stale, "rows": rows }))
}

/// The loop an asked `droid_call` acts on, `(chat, cron)`: Pause, Resume or
/// Stop through `session_act`, which keep it busy until answered (`Btu`'s
/// `p`: `u((A) => [...A, g])`, cleared in its `finally`).
pub fn busy_of(asked: &Json) -> Option<(String, String)> {
    if asked["op"].as_str() != Some("session_act") {
        return None;
    }
    let action = &asked["action"];
    if !matches!(action["kind"].as_str(), Some("pauseLoop" | "resumeLoop" | "stopLoop")) {
        return None;
    }
    let chat = asked["chat"].as_str().map(str::trim).filter(|c| !c.is_empty())?;
    let cron = action["cronId"].as_str().filter(|c| !c.is_empty())?;
    Some((chat.to_owned(), cron.to_owned()))
}
