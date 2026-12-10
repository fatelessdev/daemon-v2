//! Cron → words, the overview's sentence (`v8o`).
use super::*;

/// `Due`: at most this many items are listed by name.
pub(super) const MAX_LISTED: usize = 4;

pub(super) fn two(n: i64) -> String {
    format!("{n:02}")
}

/// `cwd`: "9am", "9:30pm", "12am".
pub(super) fn short_time(hour: i64, minute: i64) -> String {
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
pub(super) fn spacing(values: &[i64]) -> Option<i64> {
    if values.len() < 2 {
        return None;
    }
    let step = values[1] - values[0];
    values.windows(2).all(|w| w[1] - w[0] == step).then_some(step)
}

/// `$Je`: an even step from `start` that runs through the end of the range.
pub(super) fn full_step(values: &[i64], start: i64, max: i64) -> Option<i64> {
    if values.first() != Some(&start) {
        return None;
    }
    let step = spacing(values)?;
    let last = *values.last()?;
    (last + step > max).then_some(step)
}

pub(super) fn list(items: impl Iterator<Item = String>) -> String {
    items.collect::<Vec<_>>().join(", ")
}

pub(super) enum Hours {
    Window { spacing: i64, first: String, last: String },
    List(String),
}

/// `fIt`.
pub(super) fn hours_phrase(hours: &[i64], minute: i64, in_utc: bool) -> Option<Hours> {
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

pub(super) struct Days {
    pub(super) label: String,
    pub(super) daily: bool,
}

/// `dwd`: which days it runs on.
pub(super) fn days_phrase(days_of_month: &[i64], months: &[i64], weekdays: &[i64]) -> Option<Days> {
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
