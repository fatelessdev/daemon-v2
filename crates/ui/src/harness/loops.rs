//! A Droid session's scheduled loops (its `session_prompt` crons), shown as
//! the Factory desktop app's loop indicator shows them (`renderer-index.js`
//! R:451440-451960, `Kyl`/`qyl`): a pill above the composer naming how many
//! loops there are and when the next runs, opening a "Scheduled loops" list
//! with Pause or Resume and Stop on each. Loops come from `/loop` or Droid's
//! cron tool; the app makes none itself.
use chrono::{DateTime, Local, TimeZone, Utc};
use zeron_proto::droid_session::SessionLoop;

/// `chat.loopIndicator.*`.
pub const SCHEDULED_LOOPS: &str = "Scheduled loops";
pub const COULD_NOT_REFRESH: &str = "Couldn\u{2019}t refresh";
pub const PAUSE_LOOP: &str = "Pause loop";
pub const RESUME_LOOP: &str = "Resume loop";
pub const STOP_LOOP: &str = "Stop loop";
/// How many rows the list shows before it scrolls (`jyl`).
pub const VISIBLE_ROWS: usize = 6;

const MINUTE: u64 = 60_000;
const HOUR: u64 = 60 * MINUTE;
const DAY: u64 = 24 * HOUR;

/// The dot's tone (`Nyl`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Live,
    Idle,
    Error,
}

/// The status line's tone (`Vyl`'s `Pe`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextTone {
    Accent,
    Muted,
    Error,
}

/// Active or running (`YDt`).
pub fn is_live(l: &SessionLoop) -> bool {
    l.status == "active" || l.status == "running"
}

fn running(l: &SessionLoop) -> bool {
    l.status == "running"
}

/// The loops in the app's order (`Ydo`): live ones first, then by next run,
/// then by id.
pub fn sorted(loops: &[SessionLoop]) -> Vec<SessionLoop> {
    let mut sorted = loops.to_vec();
    sorted.sort_by(|a, b| {
        (!is_live(a))
            .cmp(&!is_live(b))
            .then_with(|| {
                a.next_run_at
                    .as_deref()
                    .unwrap_or_default()
                    .cmp(b.next_run_at.as_deref().unwrap_or_default())
            })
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
pub fn cadence(expression: &str) -> String {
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
    if minutes % 60 == 0 {
        format!("every {}h", minutes / 60)
    } else {
        format!("every {minutes}m")
    }
}

/// The pill's label: "{n} loops · running" while one runs, else the summary
/// (`Pyl`): when the next runs, the first live loop's cadence, or what they
/// all are.
pub fn label(loops: &[SessionLoop]) -> Option<String> {
    let sorted = sorted(loops);
    let first = sorted.first()?;
    let count = if loops.len() == 1 { "1 loop".to_owned() } else { format!("{} loops", loops.len()) };
    if loops.iter().any(running) {
        return Some(format!("{count} \u{b7} running"));
    }
    let live: Vec<&SessionLoop> = sorted.iter().filter(|l| is_live(l)).collect();
    let next = live
        .iter()
        .find(|l| l.next_run_at.is_some())
        .and_then(|l| next_run(l.next_run_at.as_deref()));
    Some(match (next, live.first()) {
        (Some(next), _) => format!("{count} active \u{b7} next {next}"),
        (None, Some(first_live)) => format!("{count} active \u{b7} {}", cadence(&first_live.expression)),
        (None, None) if sorted.iter().all(|l| l.status == "paused") => format!("{count} paused"),
        (None, None) => format!("{count} {}", first.status),
    })
}

/// One loop's dot (`Zdo`).
pub fn tone(l: &SessionLoop) -> Tone {
    match l.status.as_str() {
        "error" => Tone::Error,
        "paused" => Tone::Idle,
        _ => Tone::Live,
    }
}

/// The pill's dot (`Gyl`), pulsing while one runs.
pub fn pill_tone(loops: &[SessionLoop]) -> (Tone, bool) {
    let tone = if loops.iter().any(|l| l.status == "error") {
        Tone::Error
    } else if loops.iter().any(|l| tone(l) == Tone::Live) {
        Tone::Live
    } else {
        Tone::Idle
    };
    (tone, loops.iter().any(running))
}

/// A row's first line: the prompt's first line (`zyl`).
pub fn title(l: &SessionLoop) -> String {
    let prompt = l.prompt.trim();
    prompt.lines().next().filter(|line| !line.is_empty()).unwrap_or(prompt).to_owned()
}

/// A row's second line and its tone (`Vyl`, with `descriptionWithFireCount`).
pub fn status(l: &SessionLoop) -> (String, TextTone) {
    let cadence = cadence(&l.expression);
    let (text, tone) = match l.status.as_str() {
        "running" => (format!("{cadence} \u{b7} running now"), TextTone::Accent),
        "paused" => (format!("{cadence} \u{b7} paused"), TextTone::Muted),
        "error" => (
            match &l.last_error {
                Some(error) => format!("{cadence} \u{b7} error: {error}"),
                None => format!("{cadence} \u{b7} error"),
            },
            TextTone::Error,
        ),
        _ => (
            match next_run(l.next_run_at.as_deref()) {
                Some(next) => format!("{cadence} \u{b7} next {next}"),
                None => cadence,
            },
            TextTone::Muted,
        ),
    };
    if l.fire_count > 0 {
        (format!("{text} \u{b7} ran {}\u{d7}", l.fire_count), tone)
    } else {
        (text, tone)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn looped(id: &str, status: &str, expression: &str) -> SessionLoop {
        SessionLoop {
            id: id.into(),
            status: status.into(),
            expression: expression.into(),
            prompt: "check the build\nthen report".into(),
            ..Default::default()
        }
    }

    #[test]
    fn cadence_reads_the_expressions_the_app_names() {
        assert_eq!(cadence("* * * * *"), "every 1m");
        assert_eq!(cadence("*/5 * * * *"), "every 5m");
        assert_eq!(cadence("*/7 * * * *"), "custom schedule", "7 isn't an interval the app names");
        assert_eq!(cadence("0,15,30,45 * * * *"), "every 15m");
        assert_eq!(cadence("0 */2 * * *"), "every 2h");
        assert_eq!(cadence("0 0,12 * * *"), "every 12h");
        assert!(cadence("30 9 * * *").starts_with("daily at "));
        assert_eq!(cadence("0 9 * * 1"), "custom schedule");
    }

    #[test]
    fn the_pill_says_what_the_loops_are() {
        let paused = [looped("a", "paused", "*/5 * * * *"), looped("b", "paused", "0 */2 * * *")];
        assert_eq!(label(&paused).as_deref(), Some("2 loops paused"));
        let active = [looped("a", "active", "*/5 * * * *")];
        assert_eq!(label(&active).as_deref(), Some("1 loop active \u{b7} every 5m"));
        let running = [looped("a", "running", "*/5 * * * *"), looped("b", "paused", "*/5 * * * *")];
        assert_eq!(label(&running).as_deref(), Some("2 loops \u{b7} running"));
        assert_eq!(pill_tone(&running), (Tone::Live, true));
        let errored = [looped("a", "error", "*/5 * * * *")];
        assert_eq!(label(&errored).as_deref(), Some("1 loop error"));
        assert_eq!(pill_tone(&errored), (Tone::Error, false));
        assert_eq!(label(&[]), None);
    }

    #[test]
    fn rows_say_their_state_and_how_often_they_ran() {
        let mut l = looped("a", "error", "*/5 * * * *");
        l.last_error = Some("timed out".into());
        l.fire_count = 3;
        assert_eq!(status(&l), ("every 5m \u{b7} error: timed out \u{b7} ran 3\u{d7}".into(), TextTone::Error));
        assert_eq!(title(&l), "check the build");
        let sorted = sorted(&[looped("p", "paused", "* * * * *"), looped("r", "active", "* * * * *")]);
        assert_eq!(sorted[0].id, "r", "live loops first");
    }
}
