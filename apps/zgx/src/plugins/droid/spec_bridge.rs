//! Daemon: the window's side of the Plan tab's Droid (spec.rs): the plugins
//! that watch the reviews (`droid_watch_reviews`), published again as a
//! chat's review comes or goes (`crate::droid_spec::on_moved`), and the
//! review ops, which call the engine as the Factory desktop app's review
//! panel calls Droid (`Plu`, R:900966-900993) and start an approved spec's
//! new chat as GPUI's `wait_for_spec_handoff` does.

use std::path::PathBuf;
use std::rc::{Rc, Weak};

use serde_json::{Value as Json, json};

use super::super::{Bridge, call};
use super::spec::{self, HANDOFF_FAILED, HANDOFF_POLL, HANDOFF_POLLS, How, Op};
use crate::droid_spec;

impl Bridge {
    /// Plugin `plugin` showing the reviews, or no longer.
    pub(super) fn droid_watch_reviews(self: &Rc<Self>, plugin: &str, on: bool) {
        if on && !self.item(plugin).is_some_and(|i| i.may("droid")) {
            return eprintln!("zeron-zgx: plugins: {plugin}: droid_watch_reviews without \"droid\"");
        }
        {
            let mut d = self.droid.borrow_mut();
            if on {
                d.reviews.watching.insert(plugin.to_string());
            } else {
                d.reviews.watching.remove(plugin);
            }
        }
        let me = Rc::downgrade(self);
        // (As a chat's review comes or goes, published later: it's heard
        // while the chat's state is being built.)
        droid_spec::on_moved({
            let me = me.clone();
            move || {
                if let Some(b) = me.upgrade() {
                    let again = Rc::downgrade(&b);
                    b.tasks.spawn(async move {
                        if let Some(b) = again.upgrade() {
                            b.droid_publish();
                        }
                    });
                }
            }
        });
        self.tasks.spawn(async move {
            if let Some(b) = me.upgrade() {
                b.droid_publish();
            }
        });
    }

    /// A review op, answered.
    pub(super) async fn droid_review(me: Weak<Bridge>, op: Op) -> Result<Json, String> {
        match op {
            Op::Answer { chat, request, choice, comments } => {
                // (`Plu`: nothing with no question asking, or while one
                // answer is on its way.)
                let Some(review) = droid_spec::review(&chat).filter(|r| r.request == request) else {
                    return Ok(json!({ "ok": false }));
                };
                {
                    let b = me.upgrade().ok_or("This plugin isn't on")?;
                    if !b.droid.borrow_mut().reviews.start(&chat) {
                        return Ok(json!({ "ok": false }));
                    }
                    b.droid_publish();
                }
                let answered = answer(&review, &chat, &choice, &comments).await;
                if let Some(b) = me.upgrade() {
                    b.droid.borrow_mut().reviews.finish(&chat);
                    b.droid_publish();
                }
                answered
            }
            // (Factory's Retry: the message again, never the answer.)
            Op::Retry { chat, plan, comments } => Ok(send_feedback(&chat, &spec::feedback(&plan, &comments)).await),
            Op::Save { kind, plan, name } => save(&me, &name.unwrap_or_else(|| spec::file_name(kind).to_string()), plan.as_bytes()).await,
            Op::File { path, blob, how } => {
                let path = match path {
                    Some(path) => path,
                    None => saved_file(blob.as_deref().unwrap_or_default()).await?,
                };
                match how {
                    How::Path => Ok(json!({ "path": path })),
                    How::Open => {
                        let file = local_file_path(&path)?;
                        open::that_detached(&file).map(|_| json!({ "ok": true })).map_err(|e| e.to_string())
                    }
                    How::Reveal => {
                        let file = local_file_path(&path)?;
                        crate::files::reveal_in_finder(&file).map(|_| json!({ "ok": true })).map_err(|e| e.to_string())
                    }
                    // (`Etl`'s Download of a saved spec: the file itself.)
                    How::Download => {
                        let file = local_file_path(&path)?;
                        let text = std::fs::read(&file).map_err(|e| e.to_string())?;
                        let name = file.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| spec::file_name(droid_spec::Kind::Spec).to_string());
                        save(&me, &name, &text).await
                    }
                }
            }
            // (Row 143: through the chat's Droid session, `IWd`; an error
            // is a connection that failed, which the Plan tab asks again.)
            Op::Picture { chat, path } => {
                let params = crate::sessions::with_chats(|here, chats| spec::session_action(chats, here, &chat, spec::workspace_file(&path))).ok_or("No Droid session")?;
                let answer = call(spec::DROID_SESSION_ACTION, params).await?;
                Ok(spec::picture_kept(&answer, &path, &spec::pictures_dir()))
            }
            // (Row 140: the journal of the chat's host; nothing when it
            // doesn't keep the call.)
            Op::Input { chat, tool } => {
                let params = spec::input_params(&chat, &tool, crate::chat::host_of(&chat));
                Ok(call("ReadReviewInput", params).await.map(|a| spec::input_read(&a)).unwrap_or(Json::Null))
            }
        }
    }
}

/// Rejects URI schemes (e.g. `file://`, `http://`, `mailto:`, custom OS
/// protocol handlers) while allowing Windows drive letters (`C:\...`, `C:/...`).
fn has_uri_scheme(raw: &str) -> bool {
    if raw.contains("://") {
        return true;
    }
    let Some((scheme, _)) = raw.split_once(':') else {
        return false;
    };
    scheme.len() >= 2
        && scheme.as_bytes()[0].is_ascii_alphabetic()
        && scheme.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
}

/// Validates that `raw` is a local regular file path (never a URI scheme,
/// directory, or missing path) before invoking OS handlers or reading it.
fn local_file_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || has_uri_scheme(trimmed) {
        return Err("Only existing local files can be opened".into());
    }
    let path = PathBuf::from(trimmed);
    let meta = std::fs::metadata(&path).map_err(|_| "That file isn't there any more".to_string())?;
    if !meta.is_file() {
        return Err("Only regular local files can be opened".into());
    }
    Ok(path)
}

/// `contents` saved where the person chooses, named `name` (deviation 87:
/// the save dialog, where Factory's browser download saves to the download
/// folder): `{ path }`, or null when none was chosen.
async fn save(me: &Weak<Bridge>, name: &str, contents: &[u8]) -> Result<Json, String> {
    let dialogs = me.upgrade().map(|b| b.dialogs.clone()).ok_or("This plugin isn't on")?;
    let chosen = dialogs.save_file(zgx_desktop::FileDialogOptions::new("Download").file_name(name)).await.map_err(|e| e.to_string())?;
    let Some(path) = chosen else { return Ok(Json::Null) };
    std::fs::write(&path, contents).map_err(|e| e.to_string())?;
    Ok(json!({ "path": path.to_string_lossy() }))
}

/// An approved spec's saved file, read from its whole output (`outputRef`).
async fn saved_file(blob: &str) -> Result<String, String> {
    let reply = call("FetchToolBlob", json!({ "blobRef": blob })).await?;
    droid_spec::saved_file(reply["text"].as_str().unwrap_or_default()).ok_or_else(|| "That file isn't there any more".to_string())
}

/// Chat `chat`'s review answered (`Plu`'s `m`), then an approved spec's new
/// chat started. (A sent-back review's feedback is the Plan tab's own
/// `review_retry`, as `Plu` sends it apart, R:900975-900978.)
async fn answer(review: &droid_spec::Review, chat: &str, choice: &spec::Choice, comments: &[(String, String)]) -> Result<Json, String> {
    let feedback = spec::feedback(&review.plan, comments);
    let a = spec::answer(review, chat, choice, &feedback);
    call(super::automations::QUEUE_COMMAND, a.respond).await?;
    match a.level {
        Some(level) if droid_spec::is_new_session(&a.outcome) => handoff(chat, level).await.map(|new| json!({ "chat": new })).map_err(|why| {
            eprintln!("zeron-zgx: plugins: an approved spec's chat wasn't started: {why}");
            HANDOFF_FAILED.to_string()
        }),
        _ => Ok(json!({ "ok": true })),
    }
}

/// The feedback sent to chat `chat`'s session as a message
/// (`daemon.add_user_message`): `{ ok }`, else `{ feedback_failed }` for
/// the Plan tab's failure bar.
async fn send_feedback(chat: &str, text: &str) -> Json {
    let params = crate::sessions::with_chats(|here, chats| spec::session_action(chats, here, chat, spec::message(text)));
    let sent = match params {
        Some(params) => call(spec::DROID_SESSION_ACTION, params).await.map(|_| ()),
        None => Err("no Droid session".to_string()),
    };
    match sent {
        Ok(()) => json!({ "ok": true }),
        Err(why) => {
            eprintln!("zeron-zgx: plugins: a review's feedback wasn't sent: {why}");
            json!({ "feedback_failed": true })
        }
    }
}

/// The new session Droid made for chat `chat`'s approved spec, polled for
/// (`TakeSpecHandoff`), started as a new chat at `level`: its id.
async fn handoff(chat: &str, level: zeron_proto::droid_session::Autonomy) -> Result<String, String> {
    let (take, source, device) = crate::sessions::with_chats(|here, chats| {
        let take = spec::session_action(chats, here, chat, spec::take_handoff());
        let source = chats.as_array().into_iter().flatten().find(|c| c["id"].as_str() == Some(chat)).cloned();
        let device = super::session_watch::target_of(chats, here, chat).and_then(|t| t.device);
        (take, source, device)
    });
    let (take, source) = (take.ok_or("no Droid session")?, source.ok_or("no chat")?);
    let mut handoff = None;
    for _ in 0..HANDOFF_POLLS {
        let answer = call(spec::DROID_SESSION_ACTION, take.clone()).await.ok();
        if let Some(found) = answer.filter(|a| a["newSessionId"].is_string()) {
            handoff = Some(found);
            break;
        }
        zgx::timer::sleep(HANDOFF_POLL).await;
    }
    let handoff = handoff.ok_or("no new session")?;
    let session = handoff["newSessionId"].as_str().unwrap_or_default();
    let prompt = handoff["initialPrompt"].as_str().unwrap_or_default();
    let new = crate::sessions::new_id();
    for (method, params) in spec::handoff_calls(&source, level, session, device.as_deref(), &new, &crate::sessions::new_id(), prompt) {
        call(method, params).await?;
    }
    Ok(new)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(future)
    }

    #[test]
    fn op_file_rejects_uri_schemes_and_non_files_before_os_or_fs_calls() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("spec.md");
        std::fs::write(&file, "# Spec").unwrap();
        let missing = dir.path().join("missing.md");

        assert_eq!(local_file_path(file.to_str().unwrap()), Ok(file.clone()));
        assert!(!has_uri_scheme(r"C:\Users\me\spec.md"));
        assert!(!has_uri_scheme("C:/Users/me/spec.md"));

        let bad_targets = [
            "file:///etc/passwd".to_string(),
            "http://example.com".to_string(),
            "https://example.com/spec.md".to_string(),
            "mailto:test@example.com".to_string(),
            "ms-settings:privacy".to_string(),
            "custom-app://launch".to_string(),
            dir.path().to_string_lossy().into_owned(),
            missing.to_string_lossy().into_owned(),
        ];

        for target in &bad_targets {
            assert!(local_file_path(target).is_err(), "must reject {target}");
            for how in [How::Open, How::Reveal, How::Download] {
                let res = block_on(Bridge::droid_review(
                    Weak::new(),
                    Op::File { path: Some(target.clone()), blob: None, how },
                ));
                assert!(res.is_err(), "Op::File({how:?}) must reject {target}: {res:?}");
            }
        }
    }
}
