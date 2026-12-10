//! What may join a workstream's shared folder, as the Factory desktop app
//! decides it (`Sau`, `Dau`, `Gic`, `KAo`, `Tau`, `kau`, `pau`, R:552853-553240,
//! R:898080-898590; words `missionFilesExplorer.add`, I:16213-16269). No
//! drawing and no network here: the bridge's transfers run it (B16d).
//! Carried with its tests from the frozen GPUI app's
//! `crates/ui/src/harness/shared_upload.rs` (B16a); it reads the picked,
//! dropped or pasted paths with `std::fs` on the window's side.
#![allow(dead_code)]
use std::path::{Path, PathBuf};

/// `q_e`: the largest text file.
pub const TEXT_LIMIT: u64 = 256 * 1024;
/// `brn`: files in one addition.
pub const MAX_FILES: usize = 200;
/// `FAo`: megabytes in one addition.
pub const MAX_BATCH_MB: u64 = 200;
/// `Ric`: the paths the replace question names.
pub const CONFIRM_SHOWN: usize = 8;
/// `Bic`: the skipped files the details name.
pub const DETAILS_SHOWN: usize = 20;
/// `Znc`: the bytes a file's type is read from.
pub const SNIFF_BYTES: usize = 12;
/// `kqn`: the longest path, in bytes.
const MAX_PATH: usize = 512;
/// Maximum directory recursion depth when collecting dropped/picked folders.
pub const MAX_DEPTH: usize = 32;

/// `Uv`, less the reasons no local shared folder can give.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkipReason {
    NotText,
    ExtensionMismatch,
    MetadataNotRemoved,
    TooLarge(u64),
    InvalidName,
    AlreadyExists,
    Changed,
    Failed,
    VersionControl,
    Dependencies,
    Secret,
    DeletedAtPath,
}

impl SkipReason {
    /// `add.skipReason.*`.
    pub fn text(self) -> String {
        match self {
            SkipReason::NotText => "not a text file, image or PDF".into(),
            SkipReason::ExtensionMismatch => "the extension doesn't match the file's type".into(),
            SkipReason::MetadataNotRemoved => "couldn't remove its photo data, not added".into(),
            SkipReason::TooLarge(limit) => format!("larger than {}", size_text(limit)),
            SkipReason::InvalidName => "name not allowed".into(),
            SkipReason::AlreadyExists => "already exists".into(),
            SkipReason::Changed => "changed since the listing; add it again to replace the new version".into(),
            SkipReason::Failed => "could not be added".into(),
            SkipReason::VersionControl => "version control folder, not added".into(),
            SkipReason::Dependencies => "dependencies folder, not added".into(),
            SkipReason::Secret => "looks like a secret, not added".into(),
            SkipReason::DeletedAtPath => "a deleted file is at this path".into(),
        }
    }

    /// `Aau`: what the server's refusal means for this file.
    pub fn of_refusal(code: Option<&str>, status: u16, replacing: bool) -> Self {
        if replacing && status == 404 {
            return SkipReason::Changed;
        }
        match code {
            Some("path_exists") => SkipReason::AlreadyExists,
            Some("revision_conflict") => SkipReason::Changed,
            Some("file_extension_mismatch") => SkipReason::ExtensionMismatch,
            Some("unsupported_content_type") => SkipReason::NotText,
            _ => SkipReason::Failed,
        }
    }
}

/// `add.kilobytes`, `add.megabytes`.
fn size_text(bytes: u64) -> String {
    const MB: u64 = 1024 * 1024;
    if bytes >= MB { format!("{} MB", bytes / MB) } else { format!("{} KB", bytes / 1024) }
}

/// A file offered for adding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub relative_path: String,
    pub local: Option<PathBuf>,
    pub size: u64,
    /// Known before reading (a folder it won't walk).
    pub skip: Option<SkipReason>,
}

/// `NAo`: the system's own files, dropped without saying so.
const SYSTEM_FILES: [&str; 3] = [".DS_Store", "Thumbs.db", "desktop.ini"];

fn is_system_file(candidate: &Candidate) -> bool {
    SYSTEM_FILES.contains(&super::shared_files::file_name(&candidate.relative_path))
}

/// `jAo`: the folders it won't walk.
fn skipped_folder(name: &str) -> Option<SkipReason> {
    match name {
        ".git" | ".hg" | ".svn" => Some(SkipReason::VersionControl),
        "node_modules" => Some(SkipReason::Dependencies),
        _ => None,
    }
}

/// `hUe`, `J9t`: collecting stops soon after the limit, which then refuses
/// the whole addition.
#[derive(Default)]
struct Collected {
    candidates: Vec<Candidate>,
    kept: usize,
}

impl Collected {
    fn full(&self) -> bool {
        self.kept > MAX_FILES
    }

    fn push(&mut self, candidate: Candidate) {
        if candidate.skip.is_none() && !is_system_file(&candidate) {
            self.kept += 1;
        }
        self.candidates.push(candidate);
    }
}

/// `KAo`.
fn walk(path: &Path, prefix: &str, depth: usize, collected: &mut Collected) {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let relative = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
    let unread = |relative: String| Candidate { relative_path: relative, local: None, size: 0, skip: None };
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        collected.push(unread(relative));
        return;
    };
    if metadata.file_type().is_symlink() {
        return;
    }
    if metadata.is_file() {
        collected.push(Candidate {
            relative_path: relative,
            local: Some(path.to_owned()),
            size: metadata.len(),
            skip: None,
        });
    } else if metadata.is_dir() {
        if let Some(reason) = skipped_folder(&name) {
            collected.push(Candidate { relative_path: relative, local: None, size: 0, skip: Some(reason) });
            return;
        }
        if depth >= MAX_DEPTH {
            return;
        }
        let Ok(entries) = std::fs::read_dir(path) else {
            collected.push(unread(relative));
            return;
        };
        let mut children: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
        children.sort();
        for child in children {
            if collected.full() {
                return;
            }
            walk(&child, &relative, depth + 1, collected);
        }
    }
}

/// `Wic`: the files behind what was dropped, pasted or picked.
pub fn collect(paths: &[PathBuf]) -> Vec<Candidate> {
    let mut collected = Collected::default();
    for path in paths {
        if collected.full() {
            break;
        }
        walk(path, "", 0, &mut collected);
    }
    collected.candidates
}

/// `Sau`'s refusal of a whole addition.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BatchFailure {
    TooManyFiles,
    BatchTooLarge,
    Unknown,
}

impl BatchFailure {
    /// `add.failure.*`.
    pub fn text(self) -> String {
        match self {
            BatchFailure::TooManyFiles => format!("Add up to {MAX_FILES} files at a time."),
            BatchFailure::BatchTooLarge => format!("Add up to {MAX_BATCH_MB} MB of files at a time."),
            BatchFailure::Unknown => "The files could not be added. Try again.".into(),
        }
    }
}

/// `kau`, `Tau`: the limits on the files that count. A file already over the
/// largest size any type allows is skipped on its own, not counted (`hau`).
pub fn check_batch(candidates: &[Candidate]) -> Result<usize, BatchFailure> {
    let counted: Vec<&Candidate> = candidates
        .iter()
        .filter(|c| c.skip.is_none() && !is_system_file(c))
        .collect();
    if counted.len() > MAX_FILES {
        return Err(BatchFailure::TooManyFiles);
    }
    let bytes: u64 = counted.iter().filter(|c| c.size <= BINARY_LIMIT_MAX).map(|c| c.size).sum();
    if bytes > MAX_BATCH_MB * 1024 * 1024 {
        return Err(BatchFailure::BatchTooLarge);
    }
    Ok(counted.len())
}

/// `pau`: where a file lands.
pub fn destination(folder: &str, relative: &str) -> String {
    let relative = relative.replace('\\', "/");
    folder
        .split('/')
        .chain(relative.split('/'))
        .filter(|part| !part.is_empty() && *part != ".")
        .collect::<Vec<_>>()
        .join("/")
}

/// `Lse`: a name the shared folder takes.
pub fn path_allowed(path: &str) -> bool {
    let drive = path.as_bytes().get(1) == Some(&b':') && path.as_bytes()[0].is_ascii_alphabetic();
    !path.is_empty()
        && path.len() <= MAX_PATH
        && !path.contains('\0')
        && !path.chars().any(|c| c == '\\' || c.is_control())
        && !drive
        && path.split('/').all(|part| !part.is_empty() && part != "." && part != "..")
}

/// `Gic`: a file that looks like a secret.
pub fn looks_secret(name: &str) -> bool {
    let name = name.to_lowercase();
    if [".env", ".npmrc", ".netrc", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"].contains(&name.as_str()) {
        return true;
    }
    if name.starts_with(".env.") && ![".env.example", ".env.sample", ".env.template"].contains(&name.as_str()) {
        return true;
    }
    name.rfind('.').is_some_and(|dot| [".pem", ".key", ".p12", ".pfx"].contains(&&name[dot..]))
}

/// `oic`: a binary type, from a file's first bytes.
pub fn sniff(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[255, 216, 255]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF8") && matches!(bytes.get(4), Some(55 | 57)) && bytes.get(5) == Some(&97) {
        return Some("image/gif");
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        return Some("image/webp");
    }
    if bytes.starts_with(b"%PDF-") {
        return Some("application/pdf");
    }
    None
}

/// `mrn`.
fn binary_limit(content_type: &str) -> u64 {
    const MB: u64 = 1024 * 1024;
    if content_type == "application/pdf" { 25 * MB } else { 10 * MB }
}
/// `hau`: the largest of them.
const BINARY_LIMIT_MAX: u64 = 25 * 1024 * 1024;

/// `sic`.
fn extension_matches(path: &str, content_type: &str) -> bool {
    let path = path.to_lowercase();
    let extensions: &[&str] = match content_type {
        "image/png" => &[".png"],
        "image/jpeg" => &[".jpg", ".jpeg"],
        "image/gif" => &[".gif"],
        "image/webp" => &[".webp"],
        "application/pdf" => &[".pdf"],
        _ => &[],
    };
    extensions.iter().any(|extension| path.ends_with(extension))
}

/// What a file holds, ready to send.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Contents {
    Text(String),
    Binary { content_type: &'static str, bytes: Vec<u8> },
}

/// `Dau`, `mau`, `e8r`: a read file, or why it isn't added.
pub fn classify(path: &str, bytes: Vec<u8>) -> Result<Contents, SkipReason> {
    let size = bytes.len() as u64;
    if let Some(content_type) = sniff(&bytes[..bytes.len().min(SNIFF_BYTES)]) {
        let limit = binary_limit(content_type);
        if size > limit {
            return Err(SkipReason::TooLarge(limit));
        }
        if !extension_matches(path, content_type) {
            return Err(SkipReason::ExtensionMismatch);
        }
        let bytes = super::photo_metadata::without_metadata(&bytes, content_type)
            .ok_or(SkipReason::MetadataNotRemoved)?;
        return Ok(Contents::Binary { content_type, bytes });
    }
    if size > TEXT_LIMIT {
        return Err(SkipReason::TooLarge(TEXT_LIMIT));
    }
    // `lRe`: UTF-8 the database can hold, so no NUL.
    let text = String::from_utf8(bytes).map_err(|_| SkipReason::NotText)?;
    if text.contains('\0') {
        return Err(SkipReason::NotText);
    }
    Ok(Contents::Text(text))
}

/// A skipped file, as the details list it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Skipped {
    pub path: String,
    pub reason: SkipReason,
}

/// A file ready to send.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ready {
    pub path: String,
    pub contents: Contents,
}

/// `Dau`: reads a file, its type and size checked before the whole of it.
fn read(path: &str, local: &Path) -> Result<Contents, SkipReason> {
    use std::io::Read as _;
    let mut file = std::fs::File::open(local).map_err(|_| SkipReason::Failed)?;
    let size = file.metadata().map_err(|_| SkipReason::Failed)?.len();
    let mut head = Vec::with_capacity(SNIFF_BYTES);
    (&mut file).take(SNIFF_BYTES as u64).read_to_end(&mut head).map_err(|_| SkipReason::Failed)?;
    let limit = sniff(&head).map_or(TEXT_LIMIT, binary_limit);
    if size > limit {
        return Err(SkipReason::TooLarge(limit));
    }
    let mut bytes = head;
    file.read_to_end(&mut bytes).map_err(|_| SkipReason::Failed)?;
    classify(path, bytes)
}

/// `R`: what can go and what can't, in `folder`.
pub fn prepare(folder: &str, candidates: &[Candidate]) -> (Vec<Ready>, Vec<Skipped>) {
    let mut ready: Vec<Ready> = Vec::new();
    let mut skipped = Vec::new();
    let mut seen = std::collections::HashSet::new();
    // Skipped folders first, as `[...G, ...V]`.
    let (known, rest): (Vec<&Candidate>, Vec<&Candidate>) = candidates
        .iter()
        .filter(|c| c.skip.is_some() || !is_system_file(c))
        .partition(|c| c.skip.is_some());
    for candidate in known.into_iter().chain(rest) {
        let path = destination(folder, &candidate.relative_path);
        let reason = if let Some(reason) = candidate.skip {
            Some(reason)
        } else if !path_allowed(&path) {
            Some(SkipReason::InvalidName)
        } else if looks_secret(super::shared_files::file_name(&path)) {
            Some(SkipReason::Secret)
        } else if seen.contains(&path) {
            Some(SkipReason::AlreadyExists)
        } else if candidate.local.is_none() {
            Some(SkipReason::Failed)
        } else {
            None
        };
        if let Some(reason) = reason {
            skipped.push(Skipped { path, reason });
            continue;
        }
        let local = candidate.local.as_deref().expect("checked above");
        match read(&path, local) {
            Ok(contents) => {
                seen.insert(path.clone());
                ready.push(Ready { path, contents });
            }
            Err(reason) => skipped.push(Skipped { path, reason }),
        }
    }
    (ready, skipped)
}

/// `add.preparing`.
pub fn preparing_text(count: usize) -> String {
    if count == 1 { "Checking 1 file…".into() } else { format!("Checking {count} files…") }
}

/// `add.adding`.
pub fn adding_text(done: usize, total: usize) -> String {
    format!("Adding {done} of {total} files…")
}

/// `add.replaceDescription`.
pub fn replace_text(count: usize) -> String {
    if count == 1 {
        "1 file already exists in the shared folder.".into()
    } else {
        format!("{count} files already exist in the shared folder.")
    }
}

/// `add.andMore`.
pub fn and_more(count: usize) -> String {
    format!("and {count} more")
}

/// `add.summary`, `nothingAdded`: how an addition ended.
pub fn finished_text(added: usize, skipped: usize) -> String {
    let added_words = if added == 1 { "1 file added".to_owned() } else { format!("{added} files added") };
    if added == 0 && skipped == 0 {
        "No files to add. Empty folders aren't kept.".into()
    } else if skipped > 0 {
        format!("{added_words}, {skipped} skipped")
    } else {
        added_words
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_lands_under_the_folder_with_clean_separators() {
        assert_eq!(destination("docs/specs", "a\\b/./c.md"), "docs/specs/a/b/c.md");
        assert_eq!(destination("", "c.md"), "c.md");
    }

    #[test]
    fn names_the_folder_refuses() {
        assert!(path_allowed("docs/a b.md"));
        for bad in ["", "../a", "a//b", "a/./b", "C:/a", "a\\b", "a\tb"] {
            assert!(!path_allowed(bad), "{bad:?}");
        }
        assert!(!path_allowed(&"a".repeat(513)));
    }

    #[test]
    fn secrets_are_named_or_have_a_secrets_extension() {
        for secret in [".env", ".ENV.local", "id_rsa", "server.pem", "a.key", ".npmrc"] {
            assert!(looks_secret(secret), "{secret}");
        }
        for fine in [".env.example", ".env.template", "key.md", "pem", "keys.json"] {
            assert!(!looks_secret(fine), "{fine}");
        }
    }

    #[test]
    fn type_comes_from_the_bytes_and_the_extension_must_agree() {
        assert_eq!(classify("a.md", b"# hi".to_vec()), Ok(Contents::Text("# hi".into())));
        assert_eq!(classify("a.png", b"%PDF-1.7".to_vec()), Err(SkipReason::ExtensionMismatch));
        assert_eq!(
            classify("a.pdf", b"%PDF-1.7".to_vec()),
            Ok(Contents::Binary { content_type: "application/pdf", bytes: b"%PDF-1.7".to_vec() })
        );
        assert_eq!(classify("a.bin", vec![0xff, 0xfe, 0x00]), Err(SkipReason::NotText));
        assert_eq!(classify("a.bin", vec![b'a', 0, b'b']), Err(SkipReason::NotText));
        assert_eq!(classify("big.txt", vec![b'a'; 256 * 1024 + 1]), Err(SkipReason::TooLarge(TEXT_LIMIT)));
        assert_eq!(SkipReason::TooLarge(TEXT_LIMIT).text(), "larger than 256 KB");
        // A photo it can't walk stays out.
        assert_eq!(classify("a.jpg", vec![255, 216, 255, 219, 9, 9]), Err(SkipReason::MetadataNotRemoved));
    }

    #[test]
    fn collecting_skips_dependency_folders_and_keeps_paths_relative() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir_all(root.join("node_modules/x")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::write(root.join("node_modules/x/a.js"), "a").unwrap();
        std::fs::write(root.join("docs/a.md"), "a").unwrap();
        std::fs::write(root.join("Thumbs.db"), "t").unwrap();

        let candidates = collect(&[root]);
        let paths: Vec<(&str, Option<SkipReason>)> =
            candidates.iter().map(|c| (c.relative_path.as_str(), c.skip)).collect();
        assert_eq!(
            paths,
            [
                ("project/.git", Some(SkipReason::VersionControl)),
                ("project/Thumbs.db", None),
                ("project/docs/a.md", None),
                ("project/node_modules", Some(SkipReason::Dependencies)),
            ]
        );
        // The system's own file and the skipped folders don't count.
        assert_eq!(check_batch(&candidates), Ok(1));
    }

    #[test]
    fn preparing_sorts_files_into_ready_and_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let file = |name: &str, bytes: &[u8]| {
            let path = dir.path().join(name);
            std::fs::write(&path, bytes).unwrap();
            Candidate { relative_path: name.to_owned(), local: Some(path), size: bytes.len() as u64, skip: None }
        };
        let huge = dir.path().join("huge.pdf");
        let handle = std::fs::File::create(&huge).unwrap();
        handle.set_len(26 * 1024 * 1024).unwrap();
        drop(handle);
        let mut head = std::fs::OpenOptions::new().write(true).open(&huge).unwrap();
        std::io::Write::write_all(&mut head, b"%PDF-1.7").unwrap();
        let candidates = vec![
            file("a.md", b"# hi"),
            file(".env", b"SECRET=1"),
            file("desktop.ini", b"x"),
            file("wrong.png", b"%PDF-1.7"),
            Candidate { relative_path: "huge.pdf".into(), local: Some(huge), size: 26 * 1024 * 1024, skip: None },
            Candidate { relative_path: "gone.md".into(), local: None, size: 0, skip: None },
            Candidate { relative_path: ".git".into(), local: None, size: 0, skip: Some(SkipReason::VersionControl) },
        ];
        let (ready, skipped) = prepare("docs", &candidates);
        assert_eq!(ready, [Ready { path: "docs/a.md".into(), contents: Contents::Text("# hi".into()) }]);
        let reasons: Vec<(&str, SkipReason)> = skipped.iter().map(|s| (s.path.as_str(), s.reason)).collect();
        assert_eq!(
            reasons,
            [
                ("docs/.git", SkipReason::VersionControl),
                ("docs/.env", SkipReason::Secret),
                ("docs/wrong.png", SkipReason::ExtensionMismatch),
                ("docs/huge.pdf", SkipReason::TooLarge(25 * 1024 * 1024)),
                ("docs/gone.md", SkipReason::Failed),
            ]
        );
    }

    #[test]
    fn a_batch_has_limits() {
        let file = |n: usize, size: u64| Candidate {
            relative_path: format!("f{n}.md"),
            local: None,
            size,
            skip: None,
        };
        let many: Vec<Candidate> = (0..201).map(|n| file(n, 1)).collect();
        assert_eq!(check_batch(&many), Err(BatchFailure::TooManyFiles));
        let heavy: Vec<Candidate> = (0..9).map(|n| file(n, 24 * 1024 * 1024)).collect();
        assert_eq!(check_batch(&heavy), Err(BatchFailure::BatchTooLarge));
        // One file too big for any type is skipped on its own, not counted.
        assert_eq!(check_batch(&[file(0, 5 * 1024 * 1024 * 1024)]), Ok(1));
    }

    #[test]
    fn the_ending_says_what_happened() {
        assert_eq!(finished_text(0, 0), "No files to add. Empty folders aren't kept.");
        assert_eq!(finished_text(1, 0), "1 file added");
        assert_eq!(finished_text(2, 3), "2 files added, 3 skipped");
        assert_eq!(finished_text(0, 1), "0 files added, 1 skipped");
    }

    #[test]
    fn refusals_map_to_reasons() {
        assert_eq!(SkipReason::of_refusal(None, 404, true), SkipReason::Changed);
        assert_eq!(SkipReason::of_refusal(Some("path_exists"), 409, false), SkipReason::AlreadyExists);
        assert_eq!(SkipReason::of_refusal(Some("revision_conflict"), 409, true), SkipReason::Changed);
        assert_eq!(SkipReason::of_refusal(Some("other"), 500, false), SkipReason::Failed);
    }

    #[cfg(unix)]
    #[test]
    fn collecting_skips_symlinks_and_symlink_cycles() {
        use std::os::unix::fs::symlink;

        let outside = tempfile::tempdir().unwrap();
        let secret_file = outside.path().join("outside.txt");
        std::fs::write(&secret_file, "top secret").unwrap();
        let outside_dir = outside.path().join("ext_dir");
        std::fs::create_dir_all(&outside_dir).unwrap();
        std::fs::write(outside_dir.join("nested.txt"), "ext").unwrap();

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("ok.md"), "ok").unwrap();
        symlink(&secret_file, root.join("link_file.txt")).unwrap();
        symlink(&outside_dir, root.join("link_dir")).unwrap();
        symlink(&root, root.join("sub/cycle")).unwrap();

        let candidates = collect(&[root]);
        let paths: Vec<&str> = candidates.iter().map(|c| c.relative_path.as_str()).collect();
        assert_eq!(paths, ["project/ok.md"]);
    }

    #[test]
    fn collecting_stops_recursing_past_max_depth() {
        let dir = tempfile::tempdir().unwrap();
        let mut current = dir.path().join("root");
        std::fs::create_dir_all(&current).unwrap();
        for i in 1..=(MAX_DEPTH + 3) {
            current = current.join(format!("d{i}"));
            std::fs::create_dir_all(&current).unwrap();
            if i == MAX_DEPTH {
                std::fs::write(current.join("at_limit.md"), "too deep").unwrap();
            }
            if i == MAX_DEPTH - 1 {
                std::fs::write(current.join("within_limit.md"), "ok").unwrap();
            }
        }
        std::fs::write(current.join("past_limit.md"), "too deep").unwrap();

        let candidates = collect(&[dir.path().join("root")]);
        let names: Vec<&str> = candidates
            .iter()
            .filter_map(|c| c.relative_path.rsplit('/').next())
            .collect();
        assert!(names.contains(&"within_limit.md"), "expected file at depth MAX_DEPTH: {names:?}");
        assert!(!names.contains(&"at_limit.md"), "must not recurse past MAX_DEPTH: {names:?}");
        assert!(!names.contains(&"past_limit.md"), "must not recurse past MAX_DEPTH: {names:?}");
    }
}
