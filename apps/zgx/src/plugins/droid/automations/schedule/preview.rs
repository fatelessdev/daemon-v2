//! The line under the input (`tz`) and the time to the next run.
use super::*;

/// `ywd`: "9:00 AM", "12:30 PM".
pub(super) fn long_time(hour: i64, minute: i64) -> String {
    let minute = two(minute);
    match hour {
        0 => format!("12:{minute} AM"),
        12 => format!("12:{minute} PM"),
        h if h < 12 => format!("{h}:{minute} AM"),
        h => format!("{}:{minute} PM", h % 12),
    }
}

/// `y8o`: "a", "a and b", "a, b and c".
pub(super) fn and_list(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [one] => one.clone(),
        [first, second] => format!("{first} and {second}"),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

pub(super) fn long_times(times: &[Time]) -> String {
    and_list(&times.iter().map(|t| long_time(t.hour, t.minute)).collect::<Vec<_>>())
}

/// `HJe`: full day names.
pub(super) fn day_names(days: &[i64]) -> String {
    days.iter()
        .map(|d| DAY_NAMES[d.rem_euclid(7) as usize])
        .collect::<Vec<_>>()
        .join(", ")
}

pub(super) enum DayScope {
    Weekday,
    Weekend,
    Days(Vec<i64>),
}

/// `Oii`.
pub(super) fn day_scope(field: &str) -> Option<DayScope> {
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
pub(super) fn js_number(text: &str) -> Option<i64> {
    let text = text.trim();
    if text.is_empty() {
        return Some(0);
    }
    text.parse::<i64>().ok()
}

/// `nce`.
pub(super) fn on_schedule(cron: &str) -> String {
    humanize(cron, true).unwrap_or_else(|| format!("on schedule {cron}"))
}

/// `C8o`: a cron as "every day at 9:00 AM UTC".
pub(super) fn describe_utc(cron: &str) -> Option<String> {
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
pub(super) fn zone_label(input: &str) -> Option<String> {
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
pub(super) fn input_times(input: &str) -> Vec<Time> {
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
pub(super) fn local_recurrence(input: &str) -> String {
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
pub(super) fn describe_local(input: &str, cron: &str) -> Option<String> {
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
pub(super) const NEXT_HOUR: u32 = 9;
pub(super) const NEXT_MINUTE: u32 = 0;
pub(super) const NEXT_DAYS: u32 = 4 * 365 + 2;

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
