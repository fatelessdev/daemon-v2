//! Schedules as the Factory desktop app reads and writes them. Droid's daemon
//! takes only a cron expression (or `daily` / `weekly` / `monthly`), so the
//! app turns plain words into cron itself and reads cron back as words:
//!
//! - [`to_cron`]: plain words or cron → a normalized 5-field cron, or `None`
//!   when it can't be read (`oxe`, `BAr`, R:157362-157940).
//! - [`label`]: the overview's sentence for a cron ("Weekdays at 6am UTC",
//!   `Zun` / `v8o`, R:739600-739885).
//! - [`preview`]: the line under the schedule input ("Runs every Monday at
//!   9:00 AM PST (5:00 PM UTC)", `tz` / `C8o`, R:739914-740215).
//!
//! The words are Factory's (`humanizeCron`, `scheduleInput`, R:983349-983420,
//! R:984028-984095).
//!
//! Copied from the GPUI app's `crates/ui/src/automations/schedule.rs` (that copy goes
//! in phase 5), only its imports changed, for the Droid proxy (droid.rs).
use std::collections::{BTreeSet, HashSet};
use std::sync::LazyLock;

use chrono::{Offset, Utc};
use regex::Regex;

/// `scheduleInput.inputError`.
pub const INPUT_ERROR: &str =
    "Enter a schedule like \"every Monday at 9am PST\" or a 5-part cron expression.";
/// `scheduleInput.inputPlaceholder`.
pub const INPUT_PLACEHOLDER: &str = "e.g. every Monday at 9am PST or 0 9 * * 1";

/// The time a schedule with no time named runs at (`cAr`, `dAr`).
const DEFAULT_HOUR: i64 = 9;
const DEFAULT_MINUTE: i64 = 0;

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("schedule pattern")
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/// `nxe`: cron's day names.
const CRON_DAYS: [(&str, i64); 7] = [
    ("SUN", 0),
    ("MON", 1),
    ("TUE", 2),
    ("WED", 3),
    ("THU", 4),
    ("FRI", 5),
    ("SAT", 6),
];
/// `ixe`: cron's month names.
const CRON_MONTHS: [(&str, i64); 12] = [
    ("JAN", 1),
    ("FEB", 2),
    ("MAR", 3),
    ("APR", 4),
    ("MAY", 5),
    ("JUN", 6),
    ("JUL", 7),
    ("AUG", 8),
    ("SEP", 9),
    ("OCT", 10),
    ("NOV", 11),
    ("DEC", 12),
];

/// `SWt` / `vwd`: the day words plain schedules use.
const DAY_WORDS: [(&str, i64); 25] = [
    ("sun", 0),
    ("sunday", 0),
    ("sundays", 0),
    ("mon", 1),
    ("monday", 1),
    ("mondays", 1),
    ("tue", 2),
    ("tues", 2),
    ("tuesday", 2),
    ("tuesdays", 2),
    ("wed", 3),
    ("weds", 3),
    ("wednesday", 3),
    ("wednesdays", 3),
    ("thu", 4),
    ("thur", 4),
    ("thurs", 4),
    ("thursday", 4),
    ("thursdays", 4),
    ("fri", 5),
    ("friday", 5),
    ("fridays", 5),
    ("sat", 6),
    ("saturday", 6),
    ("saturdays", 6),
];

fn day_word(word: &str) -> Option<i64> {
    DAY_WORDS.iter().find(|(w, _)| *w == word).map(|(_, d)| *d)
}

/// `humanizeCron.days` and `.months`.
const SHORT_DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const SHORT_MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
/// `scheduleInput.dayNames` and `.monthNames`.
const DAY_NAMES: [&str; 7] = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
];
const MONTH_NAMES: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

/// `humanizeCron.dayOfMonth` with English ordinals: 1st, 2nd, 3rd, 11th.
fn ordinal(n: i64) -> String {
    let suffix = match (n % 10, n % 100) {
        (1, r) if r != 11 => "st",
        (2, r) if r != 12 => "nd",
        (3, r) if r != 13 => "rd",
        _ => "th",
    };
    format!("{n}{suffix}")
}

// ---------------------------------------------------------------------------
// Cron fields
// ---------------------------------------------------------------------------

struct CronFields<'a> {
    minute: &'a str,
    hour: &'a str,
    day_of_month: &'a str,
    month: &'a str,
    day_of_week: &'a str,
}

/// `lit`: exactly five whitespace-separated fields.
fn fields(cron: &str) -> Option<CronFields<'_>> {
    let parts: Vec<&str> = cron.split_whitespace().collect();
    match parts.as_slice() {
        [minute, hour, day_of_month, month, day_of_week] => Some(CronFields {
            minute,
            hour,
            day_of_month,
            month,
            day_of_week,
        }),
        _ => None,
    }
}

/// JavaScript's `parseInt(text, 10)`: the leading integer, else NaN (`None`).
fn parse_int(text: &str) -> Option<i64> {
    let text = text.trim_start();
    let (sign, digits) = match text.strip_prefix('-') {
        Some(rest) => (-1, rest),
        None => (1, text.strip_prefix('+').unwrap_or(text)),
    };
    let end = digits.find(|c: char| !c.is_ascii_digit()).unwrap_or(digits.len());
    if end == 0 {
        return None;
    }
    digits[..end].parse::<i64>().ok().map(|n| sign * n)
}

/// `QG`: a number, or a name from `names`.
fn field_value(text: Option<&str>, names: &[(&str, i64)]) -> Option<i64> {
    let text = text?;
    parse_int(text).or_else(|| {
        let upper = text.to_uppercase();
        names.iter().find(|(name, _)| *name == upper).map(|(_, v)| *v)
    })
}

/// `KX`: one cron field is valid for `lo..=hi`.
fn field_valid(text: &str, lo: i64, hi: i64, names: &[(&str, i64)]) -> bool {
    if text == "*" {
        return true;
    }
    if let Some((base, step)) = text.split_once('/') {
        let step = parse_int(step);
        return step.is_some_and(|s| s > 0) && field_valid(base, lo, hi, names);
    }
    if text.contains('-') {
        let mut parts = text.split('-');
        let a = field_value(parts.next(), names);
        let b = field_value(parts.next(), names);
        return match (a, b) {
            (Some(a), Some(b)) => a >= lo && a <= hi && b >= lo && b <= hi && a <= b,
            _ => false,
        };
    }
    if text.contains(',') {
        return text.split(',').all(|part| field_valid(part, lo, hi, names));
    }
    field_value(Some(text), names).is_some_and(|v| v >= lo && v <= hi)
}

/// `PB`: every value a cron field names within `lo..=hi`, ascending.
fn expand(text: &str, lo: i64, hi: i64, names: &[(&str, i64)]) -> Vec<i64> {
    if text == "*" {
        return (lo..=hi).collect();
    }
    let mut values = BTreeSet::new();
    for part in text.split(',') {
        if let Some((range, step)) = part.split_once('/') {
            let Some(step) = parse_int(step).filter(|s| *s > 0) else {
                continue;
            };
            let (start, end) = if range == "*" {
                (Some(lo), Some(hi))
            } else {
                let mut bounds = range.split('-');
                let start = field_value(bounds.next(), names);
                let end = field_value(Some(bounds.next().unwrap_or(&hi.to_string())), names);
                (start, end)
            };
            let (Some(start), Some(end)) = (start, end) else {
                continue;
            };
            let mut v = start;
            while v <= end {
                if v >= lo && v <= hi {
                    values.insert(v);
                }
                v += step;
            }
        } else if part.contains('-') {
            let mut bounds = part.split('-');
            let (Some(a), Some(b)) = (field_value(bounds.next(), names), field_value(bounds.next(), names))
            else {
                continue;
            };
            for v in a..=b {
                if v >= lo && v <= hi {
                    values.insert(v);
                }
            }
        } else if let Some(v) = field_value(Some(part), names) {
            if v >= lo && v <= hi {
                values.insert(v);
            }
        }
    }
    values.into_iter().collect()
}

/// `XOi`: the field names one of `names`.
fn names_any(text: &str, names: &[(&str, i64)]) -> bool {
    text.to_uppercase()
        .split([',', '-', '/'])
        .any(|part| names.iter().any(|(name, _)| *name == part))
}

/// `DAr`: weekday names and 7 become numbers; all seven days become `*`.
fn normalize_day_of_week(text: &str) -> String {
    if text == "*" || (!text.contains('7') && !names_any(text, &CRON_DAYS)) {
        return text.to_owned();
    }
    let days = expand(text, 0, 7, &CRON_DAYS);
    if days.is_empty() {
        return text.to_owned();
    }
    let days: BTreeSet<i64> = days.into_iter().map(|d| if d == 7 { 0 } else { d }).collect();
    if days.len() == 7 {
        "*".into()
    } else {
        join(days.iter())
    }
}

/// `MAr`: month names become numbers; all twelve become `*`.
fn normalize_month(text: &str) -> String {
    if text == "*" || !names_any(text, &CRON_MONTHS) {
        return text.to_owned();
    }
    let months = expand(text, 1, 12, &CRON_MONTHS);
    if months.is_empty() {
        text.to_owned()
    } else if months.len() == 12 {
        "*".into()
    } else {
        join(months.iter())
    }
}

fn join<T: ToString>(values: impl Iterator<Item = T>) -> String {
    values.map(|v| v.to_string()).collect::<Vec<_>>().join(",")
}

/// `PAr`: a valid 5-field cron.
fn is_valid_cron(text: &str) -> bool {
    let Some(f) = fields(text) else {
        return false;
    };
    field_valid(f.minute, 0, 59, &[])
        && field_valid(f.hour, 0, 23, &[])
        && field_valid(f.day_of_month, 1, 31, &[])
        && field_valid(f.month, 1, 12, &CRON_MONTHS)
        && field_valid(f.day_of_week, 0, 7, &CRON_DAYS)
}

/// `OAr`.
fn normalize_cron(text: &str) -> String {
    let Some(f) = fields(text) else {
        return text.to_owned();
    };
    [
        f.minute.to_owned(),
        f.hour.to_owned(),
        f.day_of_month.to_owned(),
        normalize_month(f.month),
        normalize_day_of_week(f.day_of_week),
    ]
    .join(" ")
}

/// Plain words or cron → the cron Droid's daemon stores (`oxe` / `mx`).
/// `None` when the text can't be read; empty text is `None` too.
pub fn to_cron(input: &str) -> Option<String> {
    let text = input.trim();
    if text.is_empty() {
        return None;
    }
    if is_valid_cron(text) {
        Some(normalize_cron(text))
    } else {
        parse_words(text)
    }
}

/// `Twd`: an empty schedule or one that reads.
pub fn is_valid_input(input: &str) -> bool {
    input.trim().is_empty() || to_cron(input).is_some()
}

// ---------------------------------------------------------------------------
// Plain words → cron (`BAr`)
// ---------------------------------------------------------------------------

/// `WOi` / `Hdt`.
fn normalize_words(text: &str) -> String {
    static AND: LazyLock<Regex> = LazyLock::new(|| re(r"\band\b"));
    let lowered = text.trim().to_lowercase().replace(['.', ','], " ");
    let without_and = AND.replace_all(&lowered, " ");
    without_and.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A time zone a schedule names (`uAr`).
struct Zone {
    label: &'static str,
    names: &'static [&'static str],
    offset: ZoneOffset,
}

enum ZoneOffset {
    Fixed(i64),
    Iana(&'static str),
}

const ZONES: &[Zone] = &[
    Zone { label: "UTC", names: &[], offset: ZoneOffset::Fixed(0) },
    Zone { label: "GMT", names: &[], offset: ZoneOffset::Fixed(0) },
    Zone { label: "PST", names: &["pacific standard time"], offset: ZoneOffset::Fixed(-8 * 60) },
    Zone { label: "PDT", names: &["pacific daylight time"], offset: ZoneOffset::Fixed(-7 * 60) },
    Zone { label: "MST", names: &["mountain standard time"], offset: ZoneOffset::Fixed(-7 * 60) },
    Zone { label: "MDT", names: &["mountain daylight time"], offset: ZoneOffset::Fixed(-6 * 60) },
    Zone { label: "CST", names: &["central standard time"], offset: ZoneOffset::Fixed(-6 * 60) },
    Zone { label: "CDT", names: &["central daylight time"], offset: ZoneOffset::Fixed(-5 * 60) },
    Zone { label: "EST", names: &["eastern standard time"], offset: ZoneOffset::Fixed(-5 * 60) },
    Zone { label: "EDT", names: &["eastern daylight time"], offset: ZoneOffset::Fixed(-4 * 60) },
    Zone { label: "PT", names: &["pacific time"], offset: ZoneOffset::Iana("America/Los_Angeles") },
    Zone { label: "MT", names: &["mountain time"], offset: ZoneOffset::Iana("America/Denver") },
    Zone { label: "CT", names: &["central time"], offset: ZoneOffset::Iana("America/Chicago") },
    Zone { label: "ET", names: &["eastern time"], offset: ZoneOffset::Iana("America/New_York") },
    Zone { label: "BST", names: &["british summer time"], offset: ZoneOffset::Fixed(60) },
    Zone { label: "CET", names: &["central european time"], offset: ZoneOffset::Fixed(60) },
    Zone { label: "CEST", names: &["central european summer time"], offset: ZoneOffset::Fixed(2 * 60) },
    Zone { label: "EET", names: &["eastern european time"], offset: ZoneOffset::Fixed(2 * 60) },
    Zone { label: "EEST", names: &["eastern european summer time"], offset: ZoneOffset::Fixed(3 * 60) },
    Zone { label: "IST", names: &["india standard time"], offset: ZoneOffset::Fixed(5 * 60 + 30) },
    Zone { label: "SGT", names: &["singapore time"], offset: ZoneOffset::Fixed(8 * 60) },
    Zone { label: "HKT", names: &["hong kong time"], offset: ZoneOffset::Fixed(8 * 60) },
    Zone { label: "JST", names: &["japan standard time", "japan time"], offset: ZoneOffset::Fixed(9 * 60) },
    Zone { label: "KST", names: &["korea standard time", "korea time"], offset: ZoneOffset::Fixed(9 * 60) },
    Zone {
        label: "AWST",
        names: &["australian western standard time", "australian western time"],
        offset: ZoneOffset::Fixed(8 * 60),
    },
    Zone { label: "ACST", names: &["australian central standard time"], offset: ZoneOffset::Fixed(9 * 60 + 30) },
    Zone { label: "ACDT", names: &["australian central daylight time"], offset: ZoneOffset::Fixed(10 * 60 + 30) },
    Zone { label: "ACT", names: &["australian central time"], offset: ZoneOffset::Iana("Australia/Adelaide") },
    Zone { label: "AEST", names: &["australian eastern standard time"], offset: ZoneOffset::Fixed(10 * 60) },
    Zone { label: "AEDT", names: &["australian eastern daylight time"], offset: ZoneOffset::Fixed(11 * 60) },
    Zone { label: "AET", names: &["australian eastern time"], offset: ZoneOffset::Iana("Australia/Sydney") },
    Zone { label: "NZST", names: &["new zealand standard time"], offset: ZoneOffset::Fixed(12 * 60) },
    Zone { label: "NZDT", names: &["new zealand daylight time"], offset: ZoneOffset::Fixed(13 * 60) },
];

/// `fAr`: every zone word, longest first.
static ZONE_WORDS: LazyLock<Vec<(String, &'static Zone, Regex)>> = LazyLock::new(|| {
    let mut words: Vec<(String, &'static Zone)> = ZONES
        .iter()
        .flat_map(|zone| {
            std::iter::once(zone.label.to_lowercase())
                .chain(zone.names.iter().map(|n| (*n).to_owned()))
                .map(move |word| (word, zone))
        })
        .collect();
    words.sort_by(|a, b| b.0.len().cmp(&a.0.len()));
    words
        .into_iter()
        .map(|(word, zone)| {
            let pattern = re(&format!(r"\b{}\b", regex::escape(&word)));
            (word, zone, pattern)
        })
        .collect()
});

/// `uIn`: the zone's offset from UTC now, in minutes.
fn iana_offset(zone: chrono_tz::Tz) -> i64 {
    i64::from(Utc::now().with_timezone(&zone).offset().fix().local_minus_utc()) / 60
}

/// The zone a schedule names (`RSe`).
struct NamedZone {
    /// The words that named it, as they appear in the normalized text.
    name: String,
    label: String,
    offset_minutes: i64,
}

static IANA_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"\b[a-z]+(?:/[a-z0-9_+-]+)+"));

fn named_zone(text: &str) -> Option<NamedZone> {
    static UTC_OFFSET: LazyLock<Regex> =
        LazyLock::new(|| re(r"\b(utc|gmt)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?\b"));
    let normalized = normalize_words(text);
    if let Some(found) = IANA_NAME.find(&normalized) {
        let name = found.as_str();
        if let Ok(zone) = chrono_tz::Tz::from_str_insensitive(name) {
            let label = Regex::new(&format!("(?i){}", regex::escape(name)))
                .ok()
                .and_then(|r| r.find(text).map(|m| m.as_str().to_owned()))
                .unwrap_or_else(|| name.to_owned());
            return Some(NamedZone {
                name: name.to_owned(),
                label,
                offset_minutes: iana_offset(zone),
            });
        }
    }
    if let Some(caps) = UTC_OFFSET.captures(&normalized) {
        let hours: i64 = caps[3].parse().unwrap_or(99);
        let minutes: i64 = caps.get(4).map_or(0, |m| m.as_str().parse().unwrap_or(99));
        if hours <= 14 && minutes <= 59 {
            let sign = if &caps[2] == "-" { -1 } else { 1 };
            let suffix = if minutes == 0 {
                String::new()
            } else {
                format!(":{}", &caps[4])
            };
            return Some(NamedZone {
                name: caps[0].to_owned(),
                label: format!(
                    "{}{}{hours}{suffix}",
                    caps[1].to_uppercase(),
                    if sign < 0 { "-" } else { "+" }
                ),
                offset_minutes: sign * (hours * 60 + minutes),
            });
        }
    }
    for (word, zone, pattern) in ZONE_WORDS.iter() {
        if pattern.is_match(&normalized) {
            let offset_minutes = match zone.offset {
                ZoneOffset::Fixed(minutes) => minutes,
                ZoneOffset::Iana(name) => name.parse::<chrono_tz::Tz>().map(iana_offset).unwrap_or(0),
            };
            return Some(NamedZone {
                name: word.clone(),
                label: zone.label.to_owned(),
                offset_minutes,
            });
        }
    }
    None
}

/// `fIn`: `word` taken out of `text`.
fn remove_word(text: &str, word: &str) -> String {
    let pattern = re(&format!(r"\b{}\b", regex::escape(word)));
    pattern
        .replace_all(text, " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// `CAr`: the zone's offset and the text without it; `None` when two
/// different zones are named.
fn strip_zone(text: &str) -> Option<(i64, String)> {
    let Some(first) = named_zone(text) else {
        return Some((0, text.to_owned()));
    };
    let mut rest = remove_word(text, &first.name);
    while let Some(next) = named_zone(&rest) {
        let without = remove_word(&rest, &next.name);
        if next.label != first.label || without == rest {
            return None;
        }
        rest = without;
    }
    Some((first.offset_minutes, rest))
}

/// `SAr`: something that looks like a zone the parser doesn't know.
fn unknown_zone_left(text: &str) -> bool {
    static ZONE_LIKE: LazyLock<Regex> = LazyLock::new(|| {
        re(r"(?:\b\d{1,2}(?::\d{2})?\s*(?:am|pm)?|\b(?:noon|midnight))\s+([a-z]{2,4}t)\b|\b([a-z]{2,4}t)$")
    });
    static ZONE_PHRASE: LazyLock<Regex> =
        LazyLock::new(|| re(r"\b[a-z]+ (?:standard |daylight |summer )?time\b"));
    static SIGNED: LazyLock<Regex> = LazyLock::new(|| re(r"(?:^|\s)[+-]\d"));
    for caps in ZONE_LIKE.captures_iter(text) {
        let word = caps.get(1).or_else(|| caps.get(2));
        if let Some(word) = word {
            if day_word(word.as_str()).is_none() {
                return true;
            }
        }
    }
    IANA_NAME.is_match(text) || ZONE_PHRASE.is_match(text) || SIGNED.is_match(text)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Time {
    hour: i64,
    minute: i64,
}

#[derive(Debug, Clone, Copy)]
struct Shifted {
    hour: i64,
    minute: i64,
    day_shift: i64,
}

/// `KOi`: a local time moved to UTC.
fn shift(time: Time, offset_minutes: i64) -> Shifted {
    let total = time.hour * 60 + time.minute - offset_minutes;
    let wrapped = total.rem_euclid(24 * 60);
    Shifted {
        hour: wrapped / 60,
        minute: wrapped % 60,
        day_shift: total.div_euclid(24 * 60),
    }
}

/// `YOi`: days as cron's weekday field.
fn day_field(days: &[i64]) -> String {
    let set: BTreeSet<i64> = days.iter().map(|d| d.rem_euclid(7)).collect();
    if set.len() == 7 {
        return "*".into();
    }
    let joined = join(set.iter());
    if joined == "1,2,3,4,5" {
        "1-5".into()
    } else {
        joined
    }
}

/// `Pbe`.
fn shifted_days(days: &[i64], day_shift: i64) -> String {
    day_field(&days.iter().map(|d| d + day_shift).collect::<Vec<_>>())
}

static TIME_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    re(r"\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b|\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b")
});
static NOON: LazyLock<Regex> = LazyLock::new(|| re(r"\bnoon\b"));
static MIDNIGHT: LazyLock<Regex> = LazyLock::new(|| re(r"\bmidnight\b"));

fn dedupe_times(times: Vec<Time>) -> Vec<Time> {
    let mut seen = std::collections::BTreeMap::new();
    for time in times {
        seen.insert(time.hour * 60 + time.minute, time);
    }
    seen.into_values().collect()
}

/// `K6t`: the times named, ascending; `None` when one is impossible.
fn times_named(text: &str) -> Option<Vec<Time>> {
    let mut times = Vec::new();
    for caps in TIME_PATTERN.captures_iter(text) {
        let hour_text = caps.get(1).or_else(|| caps.get(4))?.as_str();
        let mut hour: i64 = hour_text.parse().ok()?;
        let minute: i64 = caps
            .get(2)
            .or_else(|| caps.get(5))
            .map_or(Some(0), |m| m.as_str().parse().ok())?;
        if !(0..=59).contains(&minute) {
            return None;
        }
        match caps.get(3).or_else(|| caps.get(6)).map(|m| m.as_str()) {
            Some(meridiem) => {
                if !(1..=12).contains(&hour) {
                    return None;
                }
                hour = if meridiem == "am" {
                    if hour == 12 { 0 } else { hour }
                } else if hour == 12 {
                    12
                } else {
                    hour + 12
                };
            }
            None => {
                if !(0..=23).contains(&hour) {
                    return None;
                }
            }
        }
        times.push(Time { hour, minute });
    }
    if NOON.is_match(text) {
        times.push(Time { hour: 12, minute: 0 });
    }
    if MIDNIGHT.is_match(text) {
        times.push(Time { hour: 0, minute: 0 });
    }
    Some(dedupe_times(times))
}

/// `EAr`: the times as cron's minute and hour fields, when they form a grid.
fn grid(times: &[Shifted]) -> Option<(String, String)> {
    let minutes: BTreeSet<i64> = times.iter().map(|t| t.minute).collect();
    let hours: BTreeSet<i64> = times.iter().map(|t| t.hour).collect();
    if minutes.len() * hours.len() != times.len() {
        return None;
    }
    Some((join(minutes.iter()), join(hours.iter())))
}

/// `IAr`: the text tries to name a time.
fn names_a_time(text: &str) -> bool {
    static AT: LazyLock<Regex> = LazyLock::new(|| re(r"\bat\s+\d{1,2}(?::\d{1,2})?\s*(?:am|pm)?\b"));
    static MERIDIEM: LazyLock<Regex> = LazyLock::new(|| re(r"\b\d{1,2}(?::\d{1,2})?\s*(?:am|pm)\b"));
    static NOON_OR_MIDNIGHT: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:noon|midnight)\b"));
    AT.is_match(text) || MERIDIEM.is_match(text) || NOON_OR_MIDNIGHT.is_match(text)
}

/// `JOi` (sorted) / `Ewd` (in the order named).
fn days_named(text: &str, sorted: bool) -> Vec<i64> {
    let mut seen = HashSet::new();
    let mut days = Vec::new();
    for word in text.split_whitespace() {
        if let Some(day) = day_word(word) {
            if seen.insert(day) {
                days.push(day);
            }
        }
    }
    if sorted {
        days.sort_unstable();
    }
    days
}

static WEEKDAYS: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:weekdays?|business days?)\b"));
static WEEKENDS: LazyLock<Regex> = LazyLock::new(|| re(r"\bweekends?\b"));
static MONTHLY: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:monthly|every month|each month)\b"));
static WEEKLY: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:weekly|every week|each week)\b"));
static DAILY: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:daily|every day|each day)\b"));

/// `xAr`: the days named, and the text without them.
fn split_days(text: &str) -> (Option<Vec<i64>>, String) {
    static DAY_PHRASE: LazyLock<Regex> = LazyLock::new(|| {
        let mut words: Vec<&str> = DAY_WORDS.iter().map(|(w, _)| *w).collect();
        words.sort_by(|a, b| b.len().cmp(&a.len()));
        re(&format!(
            r"\b(?:on\s+)?(?:weekdays?|business days?|weekends?|(?:{}))\b",
            words.join("|")
        ))
    });
    let days = if WEEKDAYS.is_match(text) {
        Some(vec![1, 2, 3, 4, 5])
    } else if WEEKENDS.is_match(text) {
        Some(vec![0, 6])
    } else {
        Some(days_named(text, true)).filter(|d| !d.is_empty())
    };
    match days {
        Some(days) => {
            let rest = DAY_PHRASE.replace_all(text, " ");
            (Some(days), rest.split_whitespace().collect::<Vec<_>>().join(" "))
        }
        None => (None, text.to_owned()),
    }
}

/// `wAr`: the text without its times.
fn without_times(text: &str) -> String {
    static AT: LazyLock<Regex> = LazyLock::new(|| re(r"\bat\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b"));
    static MERIDIEM: LazyLock<Regex> = LazyLock::new(|| re(r"\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b"));
    static NOON_OR_MIDNIGHT: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:noon|midnight)\b"));
    let text = AT.replace_all(text, " ");
    let text = MERIDIEM.replace_all(&text, " ");
    let text = NOON_OR_MIDNIGHT.replace_all(&text, " ");
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The day of the month named ("the 15th", "day 3").
fn day_of_month_named(text: &str) -> Option<Option<i64>> {
    static ORDINAL: LazyLock<Regex> =
        LazyLock::new(|| re(r"\b(?:on\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\b"));
    static DAY_N: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:on\s+)?(?:the\s+)?day\s+(\d{1,2})\b"));
    let text = without_times(text);
    let caps = ORDINAL.captures(&text).or_else(|| DAY_N.captures(&text))?;
    let day: i64 = caps[1].parse().unwrap_or(0);
    Some((1..=31).contains(&day).then_some(day))
}

/// `kAr`: hours as a cron field, runs of three or more as ranges.
fn hour_field(hours: &[i64]) -> String {
    let set: Vec<i64> = hours.iter().copied().collect::<BTreeSet<_>>().into_iter().collect();
    let mut parts = Vec::new();
    let mut start = 0;
    for end in 1..=set.len() {
        if end < set.len() && set[end] == set[end - 1] + 1 {
            continue;
        }
        let run = &set[start..end];
        if run.len() >= 3 {
            parts.push(format!("{}-{}", run[0], run[run.len() - 1]));
        } else {
            parts.push(join(run.iter()));
        }
        start = end;
    }
    parts.join(",")
}

/// `RAr`: "every 2 hours between 9am and 5pm". The outer `None` means the
/// text isn't of that form; the inner one means it is but can't run.
fn parse_window(text: &str, offset_minutes: i64, days: Option<&[i64]>) -> Option<Option<String>> {
    static WINDOW: LazyLock<Regex> = LazyLock::new(|| {
        let time = r"\d{1,2}(?::\d{2})? ?(?:am|pm)|noon|midnight";
        re(&format!(
            r"^(every minute|every (\d+) ?(?:minutes?|mins?)|hourly|every hour|every (\d+) ?hours?) (?:between|from) ({time}) (?:to )?({time})$"
        ))
    });
    let caps = WINDOW.captures(text)?;
    let from = times_named(&caps[4]).and_then(|t| t.first().copied());
    let to = times_named(&caps[5]).and_then(|t| t.first().copied());
    let (Some(from), Some(to)) = (from, to) else {
        return Some(None);
    };
    if from.minute != to.minute || from.hour >= to.hour {
        return Some(None);
    }
    let by_minutes = &caps[1] == "every minute" || caps.get(2).is_some();
    let count: i64 = caps
        .get(2)
        .or_else(|| caps.get(3))
        .map_or(1, |m| m.as_str().parse().unwrap_or(0));
    if count < 1 || count > if by_minutes { 59 } else { 23 } {
        return Some(None);
    }
    if by_minutes && (from.minute != 0 || offset_minutes.rem_euclid(60) != 0) {
        return Some(None);
    }
    let step = if by_minutes { 1 } else { count };
    let mut hours = Vec::new();
    let mut hour = from.hour;
    while hour <= to.hour {
        hours.push(shift(Time { hour, minute: from.minute }, offset_minutes));
        hour += step;
    }
    let mut day = "*".to_owned();
    if let Some(days) = days {
        let first = hours.first().map_or(0, |h| h.day_shift);
        if hours.iter().any(|h| h.day_shift != first) {
            return Some(None);
        }
        day = shifted_days(days, first);
    }
    let minute = if by_minutes {
        if count == 1 { "*".to_owned() } else { format!("*/{count}") }
    } else {
        hours.first().map_or(from.minute, |h| h.minute).to_string()
    };
    let hour = hour_field(&hours.iter().map(|h| h.hour).collect::<Vec<_>>());
    Some(Some(format!("{minute} {hour} * * {day}")))
}

/// `BAr`: plain words → cron.
fn parse_words(input: &str) -> Option<String> {
    static EVERY_N_MINUTES: LazyLock<Regex> =
        LazyLock::new(|| re(r"^every\s+(\d+)\s*(?:minutes?|mins?)$"));
    static HOURLY: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:hourly|every hour)$"));
    static EVERY_N_HOURS: LazyLock<Regex> = LazyLock::new(|| re(r"^every\s+(\d+)\s*hours?$"));
    let normalized = normalize_words(input);
    if normalized.is_empty() {
        return None;
    }
    let (offset, text) = strip_zone(&normalized)?;
    if unknown_zone_left(&text) {
        return None;
    }
    let (days, rest) = split_days(&text);
    let day = days.as_deref().map_or_else(|| "*".to_owned(), day_field);
    if rest == "every minute" {
        return Some(format!("* * * * {day}"));
    }
    if let Some(caps) = EVERY_N_MINUTES.captures(&rest) {
        let n: i64 = caps[1].parse().unwrap_or(0);
        return (1..=59).contains(&n).then(|| format!("*/{n} * * * {day}"));
    }
    if HOURLY.is_match(&rest) {
        return Some(format!("0 * * * {day}"));
    }
    if let Some(caps) = EVERY_N_HOURS.captures(&rest) {
        let n: i64 = caps[1].parse().unwrap_or(0);
        return (1..=23).contains(&n).then(|| format!("0 */{n} * * {day}"));
    }
    if let Some(window) = parse_window(&rest, offset, days.as_deref()) {
        return window;
    }
    let times = times_named(&text)?;
    if times.is_empty() && names_a_time(&text) {
        return None;
    }
    let times = if times.is_empty() {
        vec![Time { hour: DEFAULT_HOUR, minute: DEFAULT_MINUTE }]
    } else {
        times
    };
    let shifted: Vec<Shifted> = times.iter().map(|t| shift(*t, offset)).collect();
    let (minute, hour) = grid(&shifted)?;
    let at = format!("{minute} {hour}");
    let first_shift = shifted.first().map_or(0, |s| s.day_shift);
    let same_shift = shifted.iter().all(|s| s.day_shift == first_shift).then_some(first_shift);
    let named_times = times_named(&text).is_some_and(|t| !t.is_empty());
    if MONTHLY.is_match(&text) {
        let day_of_month = match day_of_month_named(&text) {
            None => 1,
            Some(Some(day)) => day,
            Some(None) => return None,
        };
        let day = day_of_month + same_shift?;
        return (1..=31).contains(&day).then(|| format!("{at} {day} * *"));
    }
    if WEEKDAYS.is_match(&text) {
        return Some(format!("{at} * * {}", shifted_days(&[1, 2, 3, 4, 5], same_shift?)));
    }
    if WEEKENDS.is_match(&text) {
        return Some(format!("{at} * * {}", shifted_days(&[0, 6], same_shift?)));
    }
    let named = days_named(&text, true);
    if !named.is_empty() {
        return Some(format!("{at} * * {}", shifted_days(&named, same_shift?)));
    }
    if WEEKLY.is_match(&text) {
        return Some(format!("{at} * * {}", shifted_days(&[1], same_shift?)));
    }
    if DAILY.is_match(&text) || named_times {
        return Some(format!("{at} * * *"));
    }
    None
}

// ---------------------------------------------------------------------------
// Cron → words, the overview's sentence (`v8o`)
// ---------------------------------------------------------------------------

/// `Due`: at most this many items are listed by name.
const MAX_LISTED: usize = 4;

fn two(n: i64) -> String {
    format!("{n:02}")
}

/// `cwd`: "9am", "9:30pm", "12am".
fn short_time(hour: i64, minute: i64) -> String {
    let (h, meridiem) = match hour {
        0 => (12, "am"),
        12 => (12, "pm"),
        h if h < 12 => (h, "am"),
        h => (h % 12, "pm"),
    };
    if minute == 0 {
        format!("{h}{meridiem}")
    } else {
        format!("{h}:{}{meridiem}", two(minute))
    }
}

/// `A8o`: the even spacing of `values`.
fn spacing(values: &[i64]) -> Option<i64> {
    if values.len() < 2 {
        return None;
    }
    let step = values[1] - values[0];
    values.windows(2).all(|w| w[1] - w[0] == step).then_some(step)
}

/// `$Je`: an even step from `start` that runs through the end of the range.
fn full_step(values: &[i64], start: i64, max: i64) -> Option<i64> {
    if values.first() != Some(&start) {
        return None;
    }
    let step = spacing(values)?;
    let last = *values.last()?;
    (last + step > max).then_some(step)
}

fn list(items: impl Iterator<Item = String>) -> String {
    items.collect::<Vec<_>>().join(", ")
}

enum Hours {
    Window { spacing: i64, first: String, last: String },
    List(String),
}

/// `fIt`.
fn hours_phrase(hours: &[i64], minute: i64, in_utc: bool) -> Option<Hours> {
    let time = |hour: i64, last: bool| {
        let text = short_time(hour, minute);
        if in_utc && last { format!("{text} UTC") } else { text }
    };
    let step = spacing(hours);
    if hours.len() > 2 {
        if let Some(step) = step {
            return Some(Hours::Window {
                spacing: step,
                first: time(hours[0], false),
                last: time(hours[hours.len() - 1], true),
            });
        }
    }
    if hours.len() <= MAX_LISTED {
        let n = hours.len();
        return Some(Hours::List(list(
            hours.iter().enumerate().map(|(i, h)| time(*h, i + 1 == n)),
        )));
    }
    None
}

struct Days {
    label: String,
    daily: bool,
}

/// `dwd`: which days it runs on.
fn days_phrase(days_of_month: &[i64], months: &[i64], weekdays: &[i64]) -> Option<Days> {
    let months_label = if months.len() == 12 {
        None
    } else {
        match full_step(months, 1, 12) {
            Some(step) if months.len() > MAX_LISTED => Some(format!("every {step} months")),
            _ if months.len() <= MAX_LISTED => {
                Some(list(months.iter().map(|m| SHORT_MONTHS[(*m - 1) as usize].to_owned())))
            }
            _ => None,
        }
    };
    if months.len() < 12 && months_label.is_none() {
        return None;
    }
    if weekdays.len() < 7 {
        let joined = join(weekdays.iter());
        let days = match joined.as_str() {
            "1,2,3,4,5" => "weekdays".to_owned(),
            "0,6" => "weekends".to_owned(),
            _ => list(weekdays.iter().map(|d| SHORT_DAYS[*d as usize].to_owned())),
        };
        let label = match &months_label {
            None => days,
            Some(months) => format!("{days} in {months}"),
        };
        return Some(Days { label, daily: false });
    }
    if days_of_month.len() < 31 {
        if let Some(step) = full_step(days_of_month, 1, 31) {
            if days_of_month.len() > MAX_LISTED {
                let label = match &months_label {
                    None => format!("every {step} days"),
                    Some(months) => format!("{months} every {step} days"),
                };
                return Some(Days { label, daily: false });
            }
        }
        if days_of_month.len() > MAX_LISTED {
            return None;
        }
        let days = list(days_of_month.iter().map(|d| ordinal(*d)));
        let label = match &months_label {
            None => format!("{days} of each month"),
            Some(months) => format!("{months} {days}"),
        };
        return Some(Days { label, daily: false });
    }
    Some(match months_label {
        None => Days { label: "daily".into(), daily: true },
        Some(months) => Days { label: format!("daily in {months}"), daily: false },
    })
}

/// `v8o`: a cron as a lowercase sentence, or `None` when it can't be put
/// in words. `in_utc` adds "UTC" after the last time.
pub fn humanize(cron: &str, in_utc: bool) -> Option<String> {
    let f = fields(cron)?;
    let day_of_month = if f.day_of_month == "?" { "*" } else { f.day_of_month };
    let day_of_week = if f.day_of_week == "?" { "*" } else { f.day_of_week };
    let minutes = expand(f.minute, 0, 59, &[]);
    let hours = expand(f.hour, 0, 23, &[]);
    let days_of_month = expand(day_of_month, 1, 31, &[]);
    let months = expand(f.month, 1, 12, &CRON_MONTHS);
    let weekdays: Vec<i64> = expand(day_of_week, 0, 7, &CRON_DAYS)
        .into_iter()
        .map(|d| d % 7)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if minutes.is_empty()
        || hours.is_empty()
        || days_of_month.is_empty()
        || months.is_empty()
        || weekdays.is_empty()
        || (days_of_month.len() < 31 && weekdays.len() < 7)
    {
        return None;
    }
    let days = days_phrase(&days_of_month, &months, &weekdays)?;
    let minute_step = full_step(&minutes, 0, 59);
    let hour_step = full_step(&hours, 0, 23);
    let every_minute = minutes.len() == 60;
    let every_hour = hours.len() == 24;
    let with_days = |cadence: String| {
        if days.daily { cadence } else { format!("{cadence}, {}", days.label) }
    };
    if every_minute || minute_step.is_some() {
        let cadence = if every_minute {
            "every minute".to_owned()
        } else {
            format!("every {} minutes", minute_step.unwrap_or_default())
        };
        if every_hour {
            return Some(with_days(cadence));
        }
        if let Some(step) = hour_step {
            return Some(with_days(format!("{cadence}, every {step} hours")));
        }
        return Some(with_days(match hours_phrase(&hours, 0, in_utc)? {
            Hours::List(times) => format!("{cadence}, at {times}"),
            Hours::Window { first, last, .. } => format!("{cadence} between {first} and {last}"),
        }));
    }
    if minutes.len() == 1 {
        let minute = minutes[0];
        let mark = format!(":{}", two(minute));
        if every_hour {
            return Some(with_days(if minute == 0 {
                "hourly".into()
            } else {
                format!("hourly at {mark}")
            }));
        }
        if let Some(step) = hour_step {
            return Some(with_days(if minute == 0 {
                format!("every {step} hours")
            } else {
                format!("every {step} hours at {mark}")
            }));
        }
        return Some(match hours_phrase(&hours, minute, in_utc)? {
            Hours::List(times) => format!("{} at {times}", days.label),
            Hours::Window { spacing, first, last } => with_days(if spacing == 1 {
                format!("hourly between {first} and {last}")
            } else {
                format!("every {spacing} hours between {first} and {last}")
            }),
        });
    }
    if minutes.len() > MAX_LISTED {
        return None;
    }
    let marks = list(minutes.iter().map(|m| format!(":{}", two(*m))));
    if every_hour {
        return Some(with_days(format!("hourly at {marks}")));
    }
    if let Some(step) = hour_step {
        return Some(with_days(format!("every {step} hours at {marks}")));
    }
    Some(with_days(match hours_phrase(&hours, 0, in_utc)? {
        Hours::List(times) => format!("at {marks} past {times}"),
        Hours::Window { first, last, .. } => format!("at {marks} between {first} and {last}"),
    }))
}

/// `Zun`: the overview's SCHEDULE value, and whether it is the raw cron
/// (shown in mono). "Not configured" is the caller's, for no schedule.
pub fn label(cron: &str) -> (String, bool) {
    match humanize(cron, true) {
        Some(text) => {
            let mut chars = text.chars();
            let capitalized = match chars.next() {
                Some(first) => first.to_uppercase().chain(chars).collect(),
                None => text,
            };
            (capitalized, false)
        }
        None => (format!("{cron} (UTC)"), true),
    }
}

// ---------------------------------------------------------------------------
// The line under the input (`tz`)
// ---------------------------------------------------------------------------

/// `ywd`: "9:00 AM", "12:30 PM".
fn long_time(hour: i64, minute: i64) -> String {
    let minute = two(minute);
    match hour {
        0 => format!("12:{minute} AM"),
        12 => format!("12:{minute} PM"),
        h if h < 12 => format!("{h}:{minute} AM"),
        h => format!("{}:{minute} PM", h % 12),
    }
}

/// `y8o`: "a", "a and b", "a, b and c".
fn and_list(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [one] => one.clone(),
        [first, second] => format!("{first} and {second}"),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

fn long_times(times: &[Time]) -> String {
    and_list(&times.iter().map(|t| long_time(t.hour, t.minute)).collect::<Vec<_>>())
}

/// `HJe`: full day names.
fn day_names(days: &[i64]) -> String {
    days.iter()
        .map(|d| DAY_NAMES[d.rem_euclid(7) as usize])
        .collect::<Vec<_>>()
        .join(", ")
}

enum DayScope {
    Weekday,
    Weekend,
    Days(Vec<i64>),
}

/// `Oii`.
fn day_scope(field: &str) -> Option<DayScope> {
    match field {
        "*" => None,
        "1-5" => Some(DayScope::Weekday),
        "0,6" | "6,0" => Some(DayScope::Weekend),
        _ => {
            let days: Option<Vec<i64>> = field
                .split(',')
                .map(|d| js_number(d.trim()).filter(|n| (0..=7).contains(n)))
                .collect();
            days.map(DayScope::Days)
        }
    }
}

/// JavaScript's `Number(text)` for an integer: `None` when it isn't one.
fn js_number(text: &str) -> Option<i64> {
    let text = text.trim();
    if text.is_empty() {
        return Some(0);
    }
    text.parse::<i64>().ok()
}

/// `nce`.
fn on_schedule(cron: &str) -> String {
    humanize(cron, true).unwrap_or_else(|| format!("on schedule {cron}"))
}

/// `C8o`: a cron as "every day at 9:00 AM UTC".
fn describe_utc(cron: &str) -> Option<String> {
    static CRON_FIELD: LazyLock<Regex> = LazyLock::new(|| re(r"^[\d*,/-]+$"));
    let f = fields(cron)?;
    let all = [f.minute, f.hour, f.day_of_month, f.month, f.day_of_week];
    if all.iter().any(|field| !CRON_FIELD.is_match(field)) {
        return None;
    }
    let minute = js_number(f.minute);
    let any_day = f.day_of_month == "*" && f.month == "*";
    let scope: Option<String> = if f.day_of_week == "*" {
        Some(String::new())
    } else {
        day_scope(f.day_of_week).map(|scope| match scope {
            DayScope::Weekday => "weekdays".to_owned(),
            DayScope::Weekend => "weekends".to_owned(),
            DayScope::Days(days) => day_names(&days),
        })
    };
    let scoped = |recurrence: String, days: &str| {
        if days.is_empty() { recurrence } else { format!("{recurrence} on {days}") }
    };
    if any_day && f.minute == "*" && f.hour == "*" {
        return Some(match &scope {
            None => on_schedule(cron),
            Some(days) => scoped("every minute".into(), days),
        });
    }
    if any_day && minute.is_some() && f.hour == "*" {
        let minute = minute.unwrap_or_default();
        return Some(match &scope {
            None => on_schedule(cron),
            Some(days) => scoped(
                if minute == 0 {
                    "every hour".into()
                } else {
                    format!("every hour at minute {minute}")
                },
                days,
            ),
        });
    }
    static EVERY_N: LazyLock<Regex> = LazyLock::new(|| re(r"^\*/(\d+)$"));
    if let Some(caps) = EVERY_N.captures(f.minute) {
        if any_day && f.hour == "*" {
            return Some(match &scope {
                None => on_schedule(cron),
                Some(days) => scoped(format!("every {} minutes", &caps[1]), days),
            });
        }
    }
    let marks: Vec<Option<i64>> = f.minute.split(',').map(js_number).collect();
    if any_day
        && f.hour == "*"
        && marks.len() > 1
        && marks.iter().all(|m| m.is_some_and(|m| (0..=59).contains(&m)))
    {
        let marks: Vec<String> = marks.iter().flatten().map(|m| m.to_string()).collect();
        return Some(match &scope {
            None => on_schedule(cron),
            Some(days) => scoped(format!("every hour at minutes {}", and_list(&marks)), days),
        });
    }
    let hours: Vec<Option<i64>> = f.hour.split(',').map(js_number).collect();
    let Some(minute) = minute else {
        return Some(on_schedule(cron));
    };
    if hours.iter().any(|h| !h.is_some_and(|h| (0..=23).contains(&h))) {
        return Some(on_schedule(cron));
    }
    let times = long_times(
        &hours
            .iter()
            .flatten()
            .map(|hour| Time { hour: *hour, minute })
            .collect::<Vec<_>>(),
    );
    if any_day && f.day_of_week == "*" {
        return Some(format!("every day at {times} UTC"));
    }
    if any_day {
        if let Some(scope) = day_scope(f.day_of_week) {
            return Some(match scope {
                DayScope::Weekday => format!("every weekday at {times} UTC"),
                DayScope::Weekend => format!("every weekend day at {times} UTC"),
                DayScope::Days(days) => format!("every {} at {times} UTC", day_names(&days)),
            });
        }
    }
    if let Some(day) = js_number(f.day_of_month).filter(|d| (1..=31).contains(d)) {
        if f.month == "*" && f.day_of_week == "*" {
            return Some(format!("on the {} of every month at {times} UTC", ordinal(day)));
        }
        if let Some(month) = js_number(f.month).filter(|m| (1..=12).contains(m)) {
            if f.day_of_week == "*" {
                return Some(format!(
                    "every {} {} at {times} UTC",
                    MONTH_NAMES[(month - 1) as usize],
                    ordinal(day)
                ));
            }
        }
    }
    Some(on_schedule(cron))
}

/// `bwd`: the zone the input names, as the preview spells it.
fn zone_label(input: &str) -> Option<String> {
    let zone = named_zone(input)?;
    let spelled = match zone.label.as_str() {
        "PST" => Some("Pacific Standard Time"),
        "PDT" => Some("Pacific Daylight Time"),
        "MST" => Some("Mountain Standard Time"),
        "MDT" => Some("Mountain Daylight Time"),
        "CST" => Some("Central Standard Time"),
        "CDT" => Some("Central Daylight Time"),
        "EST" => Some("Eastern Standard Time"),
        "EDT" => Some("Eastern Daylight Time"),
        _ => None,
    };
    match spelled {
        Some(spelled) if zone.name != zone.label.to_lowercase() => Some(spelled.to_owned()),
        _ => Some(zone.label),
    }
}

/// `Swd`: the times the input names (9:00 when none).
fn input_times(input: &str) -> Vec<Time> {
    let text = normalize_words(input);
    let mut times = Vec::new();
    for caps in TIME_PATTERN.captures_iter(&text) {
        let Some(hour) = caps.get(1).or_else(|| caps.get(4)).and_then(|m| m.as_str().parse::<i64>().ok())
        else {
            continue;
        };
        let minute = caps
            .get(2)
            .or_else(|| caps.get(5))
            .map_or(Some(0), |m| m.as_str().parse::<i64>().ok());
        let Some(minute) = minute.filter(|m| (0..=59).contains(m)) else {
            continue;
        };
        let hour = match caps.get(3).or_else(|| caps.get(6)).map(|m| m.as_str()) {
            Some("am") if (1..=12).contains(&hour) => if hour == 12 { 0 } else { hour },
            Some("pm") if (1..=12).contains(&hour) => if hour == 12 { 12 } else { hour + 12 },
            Some(_) => continue,
            None if (0..=23).contains(&hour) => hour,
            None => continue,
        };
        times.push(Time { hour, minute });
    }
    if NOON.is_match(&text) {
        times.push(Time { hour: 12, minute: 0 });
    }
    if MIDNIGHT.is_match(&text) {
        times.push(Time { hour: 0, minute: 0 });
    }
    let times = dedupe_times(times);
    if times.is_empty() {
        vec![Time { hour: DEFAULT_HOUR, minute: DEFAULT_MINUTE }]
    } else {
        times
    }
}

/// `wwd`: the input's recurrence in its own words.
fn local_recurrence(input: &str) -> String {
    let text = normalize_words(input);
    if MONTHLY.is_match(&text) {
        let day = day_of_month_named(&text).flatten().unwrap_or(1);
        return format!("on the {} of every month", ordinal(day));
    }
    if WEEKDAYS.is_match(&text) {
        return "every weekday".into();
    }
    if WEEKENDS.is_match(&text) {
        return "every weekend day".into();
    }
    let days = days_named(&text, false);
    if !days.is_empty() {
        return format!("every {}", day_names(&days));
    }
    if WEEKLY.is_match(&text) {
        return format!("every {}", day_names(&[1]));
    }
    "every day".into()
}

/// `_wd`: an input naming a zone reads in its own zone, then in UTC.
fn describe_local(input: &str, cron: &str) -> Option<String> {
    let zone = zone_label(input)?;
    let utc = describe_utc(cron)?;
    let recurrence = local_recurrence(input);
    let local = format!("{recurrence} at {} {zone}", long_times(&input_times(input)));
    let prefix = format!("{recurrence} at ");
    let utc = utc.strip_prefix(&prefix).map(str::to_owned).unwrap_or(utc);
    Some(format!("{local} ({utc})"))
}

/// `tz`: "Runs every Monday at 9:00 AM UTC" under the input, or `None`
/// while the input doesn't read.
pub fn preview(input: &str) -> Option<String> {
    let cron = to_cron(input)?;
    let schedule = describe_local(input, &cron).or_else(|| describe_utc(&cron))?;
    Some(format!("Runs {schedule}"))
}

/// `bmt`, `Cmt`, `iyr` (R:161169-161171): the time `daily`, `weekly` and
/// `monthly` run at, UTC, and how many days ahead a cron's next run is
/// looked for.
const NEXT_HOUR: u32 = 9;
const NEXT_MINUTE: u32 = 0;
const NEXT_DAYS: u32 = 4 * 365 + 2;

/// `oyr` / `PPi` (R:161172-161241): how long from `now` until `schedule`
/// runs next, in milliseconds; none when it never does or can't be read.
/// `daily` is 9:00 UTC, `weekly` Monday's, `monthly` the 1st's; a cron is
/// walked a minute after `now` onwards, day by day, a day matching when its
/// month does and its day of the month and day of the week both do (either,
/// when both are restricted, as cron reads them).
pub fn until_next(schedule: &str, now: chrono::DateTime<Utc>) -> Option<i64> {
    use chrono::{Datelike, Duration, NaiveDate, NaiveTime, TimeZone, Timelike};
    let at = |day: NaiveDate, h: u32, m: u32| Utc.from_utc_datetime(&day.and_time(NaiveTime::from_hms_opt(h, m, 0).expect("a time")));
    let ahead = |next: chrono::DateTime<Utc>| Some((next - now).num_milliseconds()).filter(|ms| *ms > 0);
    let today = now.date_naive();
    match schedule {
        "daily" | "weekly" => {
            let mut next = at(today, NEXT_HOUR, NEXT_MINUTE);
            if next <= now {
                next += Duration::days(1);
            }
            let weekday = next.weekday().num_days_from_sunday() as i64;
            if schedule == "weekly" && weekday != 1 {
                next += Duration::days(match (8 - weekday) % 7 {
                    0 => 7,
                    n => n,
                });
            }
            return ahead(next);
        }
        "monthly" => {
            let first = today.with_day(1)?;
            let mut next = at(first, NEXT_HOUR, NEXT_MINUTE);
            if next <= now {
                let (y, m) = if first.month() == 12 { (first.year() + 1, 1) } else { (first.year(), first.month() + 1) };
                next = at(NaiveDate::from_ymd_opt(y, m, 1)?, NEXT_HOUR, NEXT_MINUTE);
            }
            return ahead(next);
        }
        _ => {}
    }
    let f = fields(schedule)?;
    let minutes = expand(f.minute, 0, 59, &[]);
    let hours = expand(f.hour, 0, 23, &[]);
    let months = (f.month != "*").then(|| expand(f.month, 1, 12, &CRON_MONTHS));
    let days = (f.day_of_month != "*").then(|| expand(f.day_of_month, 1, 31, &[]));
    let weekdays: Option<Vec<i64>> = (f.day_of_week != "*").then(|| expand(f.day_of_week, 0, 7, &CRON_DAYS).into_iter().map(|d| d % 7).collect());
    // (A minute past `now`, its seconds dropped.)
    let start = now.with_second(0)?.with_nanosecond(0)? + Duration::minutes(1);
    let mut day = start.date_naive();
    for n in 0..NEXT_DAYS {
        let month = months.as_ref().is_none_or(|m| m.contains(&(day.month() as i64)));
        let date = days.as_ref().is_none_or(|d| d.contains(&(day.day() as i64)));
        let weekday = weekdays.as_ref().is_none_or(|w| w.contains(&(day.weekday().num_days_from_sunday() as i64)));
        let matched = if days.is_some() && weekdays.is_some() { date || weekday } else { date && weekday };
        if month && matched {
            let from_hour = if n == 0 { start.hour() as i64 } else { 0 };
            for &h in hours.iter().filter(|h| **h >= from_hour) {
                let from_minute = if n == 0 && h == from_hour { start.minute() as i64 } else { 0 };
                if let Some(&m) = minutes.iter().find(|m| **m >= from_minute) {
                    return ahead(at(day, h as u32, m as u32));
                }
            }
        }
        day = day.succ_opt()?;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_next_run_is_worked_out_as_factorys_ppi_does() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-05T10:00:30Z").unwrap().with_timezone(&Utc);
        let next = |s: &str| until_next(s, now).map(|ms| (now + chrono::Duration::milliseconds(ms)).to_rfc3339());
        // (2026-11-05 is a Thursday.)
        assert_eq!(next("daily").as_deref(), Some("2026-11-06T09:00:00+00:00"));
        assert_eq!(next("weekly").as_deref(), Some("2026-11-09T09:00:00+00:00"));
        assert_eq!(next("monthly").as_deref(), Some("2026-12-01T09:00:00+00:00"));
        assert_eq!(next("*/15 * * * *").as_deref(), Some("2026-11-05T10:15:00+00:00"));
        assert_eq!(next("0 9 * * 1-5").as_deref(), Some("2026-11-06T09:00:00+00:00"));
        assert_eq!(next("30 10 * * *").as_deref(), Some("2026-11-05T10:30:00+00:00"));
        assert_eq!(next("0 6 * * SUN").as_deref(), Some("2026-11-08T06:00:00+00:00"));
        // Both day fields restricted: either matches (the 1st, or a Friday).
        assert_eq!(next("0 0 1 * 5").as_deref(), Some("2026-11-06T00:00:00+00:00"));
        assert_eq!(next("0 0 1 JAN *").as_deref(), Some("2027-01-01T00:00:00+00:00"));
        // Never, or unreadable: none.
        assert_eq!(next("0 0 31 2 *"), None);
        assert_eq!(next("not a schedule"), None);
        assert_eq!(next("Daily"), None, "only the exact words");
    }

    #[test]
    fn cron_passes_through_normalized() {
        assert_eq!(to_cron("0 9 * * 1").as_deref(), Some("0 9 * * 1"));
        assert_eq!(to_cron("  0 9 * * MON-FRI ").as_deref(), Some("0 9 * * 1,2,3,4,5"));
        assert_eq!(to_cron("0 9 * * 0-7").as_deref(), Some("0 9 * * *"));
        assert_eq!(to_cron("0 9 1 JAN *").as_deref(), Some("0 9 1 1 *"));
        assert_eq!(to_cron("61 9 * * *"), None);
        assert_eq!(to_cron(""), None);
        assert!(is_valid_input(""));
        assert!(!is_valid_input("whenever"));
    }

    #[test]
    fn plain_words_read_as_factory_reads_them() {
        assert_eq!(to_cron("every Monday at 9am").as_deref(), Some("0 9 * * 1"));
        assert_eq!(to_cron("every Monday at 9am PST").as_deref(), Some("0 17 * * 1"));
        assert_eq!(to_cron("weekdays at 6am").as_deref(), Some("0 6 * * 1-5"));
        assert_eq!(to_cron("daily").as_deref(), Some("0 9 * * *"));
        assert_eq!(to_cron("every day at 2:30pm").as_deref(), Some("30 14 * * *"));
        assert_eq!(to_cron("every 15 minutes").as_deref(), Some("*/15 * * * *"));
        assert_eq!(to_cron("hourly").as_deref(), Some("0 * * * *"));
        assert_eq!(to_cron("every 2 hours").as_deref(), Some("0 */2 * * *"));
        assert_eq!(to_cron("weekly").as_deref(), Some("0 9 * * 1"));
        assert_eq!(to_cron("monthly on the 15th at 8am").as_deref(), Some("0 8 15 * *"));
        assert_eq!(to_cron("every 2 hours between 9am and 5pm").as_deref(), Some("0 9,11,13,15,17 * * *"));
        assert_eq!(to_cron("hourly from 9am to 5pm on weekdays").as_deref(), Some("0 9-17 * * 1-5"));
        assert_eq!(to_cron("at 9am and 5pm").as_deref(), Some("0 9,17 * * *"));
        assert_eq!(to_cron("mondays and fridays at noon").as_deref(), Some("0 12 * * 1,5"));
        // A late local time moves to the next UTC day, days and all.
        assert_eq!(to_cron("every friday at 10pm PST").as_deref(), Some("0 6 * * 6"));
        assert_eq!(to_cron("weekdays at 9am utc+5:30").as_deref(), Some("30 3 * * 1-5"));
        // Unknown zones and impossible times don't read.
        assert_eq!(to_cron("every monday at 9am xyzt"), None);
        assert_eq!(to_cron("every day at 25:00"), None);
        assert_eq!(to_cron("every monday at 9am PST and 9am EST"), None);
    }

    #[test]
    fn the_overview_reads_cron_in_words() {
        assert_eq!(label("*/2 * * * *").0, "Every 2 minutes");
        assert_eq!(label("0 */2 * * *").0, "Every 2 hours");
        assert_eq!(label("0 6 * * 1-5").0, "Weekdays at 6am UTC");
        assert_eq!(label("0 9 * * *").0, "Daily at 9am UTC");
        assert_eq!(label("30 14 * * 1").0, "Mon at 2:30pm UTC");
        assert_eq!(label("0 8,13,18 * * 1-5").0, "Every 5 hours between 8am and 6pm UTC, weekdays");
        assert_eq!(label("0 8,13,17 * * 1-5").0, "Weekdays at 8am, 1pm, 5pm UTC");
        assert_eq!(label("0 9 1 * *").0, "1st of each month at 9am UTC");
        assert_eq!(label("0 * * * *").0, "Hourly");
        assert_eq!(label("15 * * * 0,6").0, "Hourly at :15, weekends");
        assert_eq!(label("0 9-17 * * 1-5").0, "Hourly between 9am and 5pm UTC, weekdays");
        assert_eq!(label("0 9 1 * 1"), ("0 9 1 * 1 (UTC)".to_owned(), true));
    }

    #[test]
    fn the_input_preview_reads_as_factorys() {
        assert_eq!(preview("0 9 * * 1").as_deref(), Some("Runs every Monday at 9:00 AM UTC"));
        assert_eq!(
            preview("every Monday at 9am PST").as_deref(),
            Some("Runs every Monday at 9:00 AM PST (5:00 PM UTC)")
        );
        assert_eq!(
            preview("every monday at 9am pacific standard time").as_deref(),
            Some("Runs every Monday at 9:00 AM Pacific Standard Time (5:00 PM UTC)")
        );
        assert_eq!(preview("weekdays at 6am").as_deref(), Some("Runs every weekday at 6:00 AM UTC"));
        assert_eq!(preview("*/15 * * * *").as_deref(), Some("Runs every 15 minutes"));
        assert_eq!(preview("0 * * * 1-5").as_deref(), Some("Runs every hour on weekdays"));
        assert_eq!(preview("0 8 15 * *").as_deref(), Some("Runs on the 15th of every month at 8:00 AM UTC"));
        assert_eq!(preview("at 9am and 5pm").as_deref(), Some("Runs every day at 9:00 AM and 5:00 PM UTC"));
        assert_eq!(preview("whenever"), None);
    }
}
