//! A Droid session's background processes (the Executes it left running),
//! shown and stopped as Droid's TUI does in its background tasks panel
//! (`droid/src/components/BackgroundTasksPanel.tsx`, strings under
//! `common:backgroundTasks`): a collapsed "(N) processes running" line that
//! opens the list, each with its PID, age, latest output and Kill. The
//! Factory desktop app keeps the same list (`setBackgroundProcesses`) but
//! draws none, so the TUI is the spec.
use zeron_proto::droid_session::BackgroundProcess;

/// How many output lines the detail keeps (the TUI's `DETAIL_MAX_UPDATES`).
pub const OUTPUT_LINES: usize = 20;
/// How much of the end of the output file the detail reads.
const OUTPUT_TAIL_BYTES: u64 = 4096;

/// The collapsed line: `common:backgroundTasks.processCount` then
/// `runningInBackground` with no description.
pub fn collapsed(count: usize) -> String {
    let noun = if count == 1 { "process" } else { "processes" };
    format!("({count}) {noun} running")
}

/// `startedAgo`, with the TUI's `formatAge` units.
pub fn started_ago(started_at_ms: i64, now_ms: i64) -> String {
    format!("Started: {} ago", age((now_ms - started_at_ms).max(0) / 1000))
}

fn age(secs: i64) -> String {
    match secs {
        s if s < 60 => format!("{s}s"),
        s if s < 3600 => format!("{}m", s / 60),
        s if s < 86_400 => format!("{}h", s / 3600),
        s => format!("{}d", s / 86_400),
    }
}

/// `pidLabel`.
pub fn pid_label(pid: u64) -> String {
    format!("(pid: {pid})")
}

/// What the TUI says once one is stopped (`common:appMessages.bgProcessStopped`).
pub fn stopped(process: &BackgroundProcess) -> String {
    format!("PID {} - {} was stopped", process.pid, process.command)
}

/// The last lines of a process's output file, as the TUI's detail reads it
/// (the end of the file, every 2 s). Empty when it can't be read here (the
/// session runs on another machine, or nothing was written yet).
pub fn latest_output(path: &str) -> Vec<String> {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut file) = std::fs::File::open(path) else {
        return Vec::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let start = len.saturating_sub(OUTPUT_TAIL_BYTES);
    if file.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut bytes = Vec::new();
    if file.read_to_end(&mut bytes).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<String> = text
        .split('\n')
        .map(|l| l.trim_end_matches('\r'))
        .filter(|l| !l.is_empty())
        .map(str::to_owned)
        .collect();
    lines[lines.len().saturating_sub(OUTPUT_LINES)..].to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worded_as_the_tui() {
        assert_eq!(collapsed(1), "(1) process running");
        assert_eq!(collapsed(3), "(3) processes running");
        assert_eq!(started_ago(0, 42_000), "Started: 42s ago");
        assert_eq!(started_ago(0, 3 * 60_000 + 5_000), "Started: 3m ago");
        assert_eq!(started_ago(0, 2 * 3_600_000), "Started: 2h ago");
        assert_eq!(pid_label(812), "(pid: 812)");
    }

    #[test]
    fn the_output_tail_is_its_last_lines() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("out.log");
        let body: String = (0..40).map(|i| format!("line {i}\r\n")).collect();
        std::fs::write(&path, body).unwrap();
        let lines = latest_output(path.to_str().unwrap());
        assert_eq!(lines.len(), OUTPUT_LINES);
        assert_eq!(lines.last().map(String::as_str), Some("line 39"));
        assert!(latest_output("no/such/file").is_empty());
    }
}
