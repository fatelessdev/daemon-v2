//! How Mission Control writes times, durations and token counts.
use super::*;

/// After this long without model output a worker reads as delayed.
pub const WORKER_DELAYED_RESPONSE_MS: i64 = 90_000;

pub(super) fn parse_ms(timestamp: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(timestamp)
        .ok()
        .map(|t| t.timestamp_millis())
}

/// `formatMissionElapsedTime`: `1h 5m`, `3m 2s`, `0s`.
pub fn format_elapsed(ms: i64) -> String {
    if ms <= 0 {
        return "0s".into();
    }
    let total = ms / 1000;
    let (h, m, s) = (total / 3600, (total % 3600) / 60, total % 60);
    match (h, m, s) {
        (h, 0, _) if h > 0 => format!("{h}h"),
        (h, m, _) if h > 0 => format!("{h}h {m}m"),
        (_, m, 0) if m > 0 => format!("{m}m"),
        (_, m, s) if m > 0 => format!("{m}m {s}s"),
        (_, _, s) => format!("{s}s"),
    }
}

/// `formatDurationCompact` (English): the same shape as [`format_elapsed`].
pub fn format_duration_compact(ms: i64) -> String {
    format_elapsed(ms)
}

/// `formatMissionLogAge(…, {withAgoSuffix: true})`: `5m ago`, `<1m ago`.
pub fn format_log_age(timestamp: &str, now_ms: i64) -> String {
    let Some(ts) = parse_ms(timestamp) else {
        return String::new();
    };
    let secs = (now_ms - ts) as f64 / 1000.0;
    const UNITS: [(&str, f64); 6] = [
        ("y", 365.0 * 86400.0),
        (" mths", 30.0 * 86400.0),
        ("w", 7.0 * 86400.0),
        ("d", 86400.0),
        ("h", 3600.0),
        ("m", 60.0),
    ];
    for (unit, per) in UNITS {
        if secs >= per {
            let n = (secs / per).trunc() as i64;
            // Intl's short English month: "1 mth", "2 mths".
            let unit = if unit == " mths" && n == 1 {
                " mth"
            } else {
                unit
            };
            return format!("{n}{unit} ago");
        }
    }
    "<1m ago".into()
}

/// `formatStartTime`: `HH:MM` for today, `MM/DD` otherwise, `-` unknown.
pub fn format_start_time<Tz: TimeZone>(timestamp: Option<&str>, now: DateTime<Tz>) -> String {
    let Some(ts) = timestamp.and_then(|t| DateTime::parse_from_rfc3339(t).ok()) else {
        return "-".into();
    };
    let local = ts.with_timezone(&now.timezone());
    if local.date_naive() == now.date_naive() {
        format!("{:02}:{:02}", local.hour(), local.minute())
    } else {
        format!("{:02}/{:02}", local.month(), local.day())
    }
}

/// `formatTokenCount`: `1.2K`, `3.4M`.
pub fn format_token_count(value: f64) -> String {
    let value = if value.is_finite() { value } else { 0.0 };
    // `toFixed(1)` takes the larger of two equally near tenths.
    let tenths = |v: f64| format!("{:.1}", (v * 10.0).round() / 10.0);
    if value >= 1e9 {
        format!("{}B", tenths(value / 1e9))
    } else if value >= 1e6 {
        format!("{}M", tenths(value / 1e6))
    } else if value >= 1e3 {
        format!("{}K", tenths(value / 1e3))
    } else if value.fract() == 0.0 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

/// Now, in epoch milliseconds.
pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}
