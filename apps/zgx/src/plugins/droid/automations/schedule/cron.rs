//! Cron fields: reading, checking and normalizing a 5-field cron.
use super::*;

pub(super) struct CronFields<'a> {
    pub(super) minute: &'a str,
    pub(super) hour: &'a str,
    pub(super) day_of_month: &'a str,
    pub(super) month: &'a str,
    pub(super) day_of_week: &'a str,
}

/// `lit`: exactly five whitespace-separated fields.
pub(super) fn fields(cron: &str) -> Option<CronFields<'_>> {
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
pub(super) fn parse_int(text: &str) -> Option<i64> {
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
pub(super) fn field_value(text: Option<&str>, names: &[(&str, i64)]) -> Option<i64> {
    let text = text?;
    parse_int(text).or_else(|| {
        let upper = text.to_uppercase();
        names.iter().find(|(name, _)| *name == upper).map(|(_, v)| *v)
    })
}

/// `KX`: one cron field is valid for `lo..=hi`.
pub(super) fn field_valid(text: &str, lo: i64, hi: i64, names: &[(&str, i64)]) -> bool {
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
pub(super) fn expand(text: &str, lo: i64, hi: i64, names: &[(&str, i64)]) -> Vec<i64> {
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
pub(super) fn names_any(text: &str, names: &[(&str, i64)]) -> bool {
    text.to_uppercase()
        .split([',', '-', '/'])
        .any(|part| names.iter().any(|(name, _)| *name == part))
}

/// `DAr`: weekday names and 7 become numbers; all seven days become `*`.
pub(super) fn normalize_day_of_week(text: &str) -> String {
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
pub(super) fn normalize_month(text: &str) -> String {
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

pub(super) fn join<T: ToString>(values: impl Iterator<Item = T>) -> String {
    values.map(|v| v.to_string()).collect::<Vec<_>>().join(",")
}

/// `PAr`: a valid 5-field cron.
pub(super) fn is_valid_cron(text: &str) -> bool {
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
pub(super) fn normalize_cron(text: &str) -> String {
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
