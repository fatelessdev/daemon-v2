//! `droid` for a recording daemon's sessions: runs record.py
//! (`DROID_RECORD_SCRIPT`) with Python, passing the arguments and stdio
//! through. Droid's daemon spawns `--droid-path` without a shell, and Node
//! and Bun refuse a `.cmd` there (EINVAL), so the daemon needs an executable.
fn main() {
    let script = std::env::var_os("DROID_RECORD_SCRIPT").expect("DROID_RECORD_SCRIPT");
    let python = if cfg!(windows) { "python" } else { "python3" };
    let status = std::process::Command::new(python)
        .arg(script)
        .args(std::env::args_os().skip(1))
        .status()
        .expect("python runs record.py");
    std::process::exit(status.code().unwrap_or(1));
}
