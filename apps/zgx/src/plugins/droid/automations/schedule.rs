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
//! Moved from the retired GPUI app (`git show b81032c7:crates/ui/src/automations/schedule.rs`).
use std::collections::{BTreeSet, HashSet};
use std::sync::LazyLock;

use chrono::{Offset, Utc};
use regex::Regex;

mod cron;
mod humanize;
mod preview;
mod words;

pub use humanize::{humanize, label};
pub use preview::{preview, until_next};
pub use cron::{is_valid_input, to_cron};
use cron::*;
use humanize::*;
use words::*;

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

#[cfg(test)]
mod tests;
