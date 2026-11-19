//! Daemon: the window's side of Settings › Daemon › Worktrees (worktrees.rs):
//! Zeron's worktree folder read from the engine, Droid's defaults and setup
//! profiles through `DroidDefaults`, `UpdateDroidDefaults` and
//! `DroidDaemonCall`, as Factory's page calls Droid's daemon; a deleted
//! worktree's archived sessions' chats archived with `Mutate`.

use serde_json::{Value as Json, json};

use super::super::{Bridge, call};
use super::worktree_rules as rules;
use super::worktrees::{self as wt, Op};

async fn daemon(method: &str, params: Json) -> Result<Json, String> {
    call(super::custom_models::DAEMON_CALL, json!({ "method": method, "params": params })).await
}

async fn settings() -> Result<Json, String> {
    let zeron = call(wt::ZERON_WORKTREES, json!({})).await?;
    let droid = call(wt::DROID_DEFAULTS, json!({})).await?;
    Ok(wt::settings(&zeron, &droid))
}

async fn profiles(path: &str) -> Result<Json, String> {
    Ok(wt::profiles(&daemon(wt::LIST_PROFILES, json!({ "cwd": path })).await?))
}

impl Bridge {
    pub(super) async fn droid_worktrees(op: Op) -> Result<Json, String> {
        match op {
            Op::Settings => settings().await,
            // (`ONd`: not a limit, nothing sent; the field goes back.)
            Op::Limit(None) => Ok(json!({ "limit": null })),
            Op::Limit(Some(n)) => {
                call(wt::UPDATE_DROID_DEFAULTS, json!({ "patch": { "worktreeAutoDeleteLimit": n } })).await?;
                settings().await
            }
            Op::Profiles { path } => profiles(&path).await,
            // (Which of `akc`'s two: the page says it in its locale.)
            Op::Rule(draft) => Ok(json!({ "blocker": draft.blocker().map(|b| if b == super::worktree_rules::NAME_REQUIRED { "name" } else { "content" }) })),
            Op::Save { path, draft } => {
                if let Some(why) = draft.blocker() {
                    return Err(why.into());
                }
                daemon(wt::SAVE_PROFILE, draft.params(&path)).await?;
                profiles(&path).await
            }
            Op::Delete { path, id } => {
                daemon(wt::DELETE_PROFILE, json!({ "cwd": path, "profileId": id })).await?;
                profiles(&path).await
            }
            Op::Copy(draft) => Ok(json!({ "text": wt::copy_text(&draft) })),
            Op::Managed => {
                let list = daemon(wt::LIST_MANAGED, json!({})).await?;
                Ok(crate::sessions::with_chats(|_, chats| rules::managed_repos(&list, chats)))
            }
            Op::Inspect { path } => Ok(rules::inspection(&daemon(wt::INSPECT, json!({ "worktreePath": path })).await?)),
            Op::Cleanup { path, local, remote, force } => {
                let result = daemon(wt::CLEANUP, rules::cleanup_params(&path, local, remote, force)).await?;
                let (answer, archive) = crate::sessions::with_chats(|_, chats| wt::after_cleanup(&result, chats));
                for params in archive {
                    if let Err(error) = call(super::automations::MUTATE, params.clone()).await {
                        eprintln!("zeron-zgx: droid: a deleted worktree's chat stayed unarchived ({}): {error}", params["chatId"]);
                    }
                }
                Ok(answer)
            }
            Op::ArchiveCheck { chat } => {
                // (`TOo`: a failed lookup counts as no worktree.)
                let session = crate::sessions::with_chats(|_, chats| super::new_chat::source_of(chats, &chat).and_then(|c| c["harnessSessionId"].as_str().map(str::to_string)));
                let held = match session {
                    Some(session) => daemon(wt::LIST_MANAGED, json!({})).await.ok().and_then(|list| rules::archive_guard(&list, &session)),
                    None => None,
                };
                let (answer, archive) = wt::archive_answer(held, &chat);
                if let Some(params) = archive {
                    call(super::automations::MUTATE, params).await?;
                }
                Ok(answer)
            }
        }
    }
}
