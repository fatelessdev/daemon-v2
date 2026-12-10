//! Plain words → cron (`BAr`).
use super::*;

/// `WOi` / `Hdt`.
pub(super) fn normalize_words(text: &str) -> String {
    static AND: LazyLock<Regex> = LazyLock::new(|| re(r"\band\b"));
    let lowered = text.trim().to_lowercase().replace(['.', ','], " ");
    let without_and = AND.replace_all(&lowered, " ");
    without_and.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A time zone a schedule names (`uAr`).
pub(super) struct Zone {
    pub(super) label: &'static str,
    pub(super) names: &'static [&'static str],
    pub(super) offset: ZoneOffset,
}

pub(super) enum ZoneOffset {
    Fixed(i64),
    Iana(&'static str),
}

pub(super) const ZONES: &[Zone] = &[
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
pub(super) static ZONE_WORDS: LazyLock<Vec<(String, &'static Zone, Regex)>> = LazyLock::new(|| {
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
pub(super) fn iana_offset(zone: chrono_tz::Tz) -> i64 {
    i64::from(Utc::now().with_timezone(&zone).offset().fix().local_minus_utc()) / 60
}

/// The zone a schedule names (`RSe`).
pub(super) struct NamedZone {
    /// The words that named it, as they appear in the normalized text.
    pub(super) name: String,
    pub(super) label: String,
    pub(super) offset_minutes: i64,
}

pub(super) static IANA_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"\b[a-z]+(?:/[a-z0-9_+-]+)+"));

pub(super) fn named_zone(text: &str) -> Option<NamedZone> {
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
pub(super) fn remove_word(text: &str, word: &str) -> String {
    let pattern = re(&format!(r"\b{}\b", regex::escape(word)));
    pattern
        .replace_all(text, " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// `CAr`: the zone's offset and the text without it; `None` when two
/// different zones are named.
pub(super) fn strip_zone(text: &str) -> Option<(i64, String)> {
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
pub(super) fn unknown_zone_left(text: &str) -> bool {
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
pub(super) struct Time {
    pub(super) hour: i64,
    pub(super) minute: i64,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct Shifted {
    pub(super) hour: i64,
    pub(super) minute: i64,
    pub(super) day_shift: i64,
}

/// `KOi`: a local time moved to UTC.
pub(super) fn shift(time: Time, offset_minutes: i64) -> Shifted {
    let total = time.hour * 60 + time.minute - offset_minutes;
    let wrapped = total.rem_euclid(24 * 60);
    Shifted {
        hour: wrapped / 60,
        minute: wrapped % 60,
        day_shift: total.div_euclid(24 * 60),
    }
}

/// `YOi`: days as cron's weekday field.
pub(super) fn day_field(days: &[i64]) -> String {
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
pub(super) fn shifted_days(days: &[i64], day_shift: i64) -> String {
    day_field(&days.iter().map(|d| d + day_shift).collect::<Vec<_>>())
}

pub(super) static TIME_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    re(r"\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b|\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b")
});
pub(super) static NOON: LazyLock<Regex> = LazyLock::new(|| re(r"\bnoon\b"));
pub(super) static MIDNIGHT: LazyLock<Regex> = LazyLock::new(|| re(r"\bmidnight\b"));

pub(super) fn dedupe_times(times: Vec<Time>) -> Vec<Time> {
    let mut seen = std::collections::BTreeMap::new();
    for time in times {
        seen.insert(time.hour * 60 + time.minute, time);
    }
    seen.into_values().collect()
}

/// `K6t`: the times named, ascending; `None` when one is impossible.
pub(super) fn times_named(text: &str) -> Option<Vec<Time>> {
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
pub(super) fn grid(times: &[Shifted]) -> Option<(String, String)> {
    let minutes: BTreeSet<i64> = times.iter().map(|t| t.minute).collect();
    let hours: BTreeSet<i64> = times.iter().map(|t| t.hour).collect();
    if minutes.len() * hours.len() != times.len() {
        return None;
    }
    Some((join(minutes.iter()), join(hours.iter())))
}

/// `IAr`: the text tries to name a time.
pub(super) fn names_a_time(text: &str) -> bool {
    static AT: LazyLock<Regex> = LazyLock::new(|| re(r"\bat\s+\d{1,2}(?::\d{1,2})?\s*(?:am|pm)?\b"));
    static MERIDIEM: LazyLock<Regex> = LazyLock::new(|| re(r"\b\d{1,2}(?::\d{1,2})?\s*(?:am|pm)\b"));
    static NOON_OR_MIDNIGHT: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:noon|midnight)\b"));
    AT.is_match(text) || MERIDIEM.is_match(text) || NOON_OR_MIDNIGHT.is_match(text)
}

/// `JOi` (sorted) / `Ewd` (in the order named).
pub(super) fn days_named(text: &str, sorted: bool) -> Vec<i64> {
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

pub(super) static WEEKDAYS: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:weekdays?|business days?)\b"));
pub(super) static WEEKENDS: LazyLock<Regex> = LazyLock::new(|| re(r"\bweekends?\b"));
pub(super) static MONTHLY: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:monthly|every month|each month)\b"));
pub(super) static WEEKLY: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:weekly|every week|each week)\b"));
pub(super) static DAILY: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:daily|every day|each day)\b"));

/// `xAr`: the days named, and the text without them.
pub(super) fn split_days(text: &str) -> (Option<Vec<i64>>, String) {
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
pub(super) fn without_times(text: &str) -> String {
    static AT: LazyLock<Regex> = LazyLock::new(|| re(r"\bat\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b"));
    static MERIDIEM: LazyLock<Regex> = LazyLock::new(|| re(r"\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b"));
    static NOON_OR_MIDNIGHT: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:noon|midnight)\b"));
    let text = AT.replace_all(text, " ");
    let text = MERIDIEM.replace_all(&text, " ");
    let text = NOON_OR_MIDNIGHT.replace_all(&text, " ");
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The day of the month named ("the 15th", "day 3").
pub(super) fn day_of_month_named(text: &str) -> Option<Option<i64>> {
    static ORDINAL: LazyLock<Regex> =
        LazyLock::new(|| re(r"\b(?:on\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\b"));
    static DAY_N: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:on\s+)?(?:the\s+)?day\s+(\d{1,2})\b"));
    let text = without_times(text);
    let caps = ORDINAL.captures(&text).or_else(|| DAY_N.captures(&text))?;
    let day: i64 = caps[1].parse().unwrap_or(0);
    Some((1..=31).contains(&day).then_some(day))
}

/// `kAr`: hours as a cron field, runs of three or more as ranges.
pub(super) fn hour_field(hours: &[i64]) -> String {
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
pub(super) fn parse_window(text: &str, offset_minutes: i64, days: Option<&[i64]>) -> Option<Option<String>> {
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
pub(super) fn parse_words(input: &str) -> Option<String> {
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
