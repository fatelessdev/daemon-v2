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
