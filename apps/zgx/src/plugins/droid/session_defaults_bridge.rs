//! Daemon: the window's side of Settings › Session Defaults
//! (session_defaults.rs): Droid's defaults read and a row saved through the
//! engine, as Factory's `jk` reads them (`daemon.get_default_settings`) and
//! saves one patch per change (`updateSessionDefaults`, R:738875).

use serde_json::{Value as Json, json};

use super::super::{Bridge, call};
use super::session_defaults::{self as sd, Op};

async fn save(patch: Json) -> Result<Json, String> {
    let saved = call(sd::SET, json!({ "patch": patch })).await.map_err(|_| sd::FAILED.to_owned())?;
    Ok(sd::page(&saved["defaults"]))
}

impl Bridge {
    pub(super) async fn droid_session_defaults(op: Op) -> Result<Json, String> {
        match op {
            Op::Get => call(sd::GET, json!({})).await.map(|d| sd::page(&d)).map_err(|_| sd::FAILED.to_owned()),
            Op::Set { key, value } => {
                let page = save(sd::patch_for(&key, value)).await?;
                // The engine marks Droid's new default (row 195); the
                // composer's own copy of the catalog is read again.
                if sd::changes_default_model(&key) {
                    crate::chat::accounts_changed("", zeron_proto::HarnessId::Droid.as_str());
                }
                Ok(page)
            }
            // The whole map, as Factory sends it, from the limits as Droid
            // has them now.
            Op::Override { model, limit } => {
                let now = call(sd::GET, json!({})).await.map_err(|_| sd::FAILED.to_owned())?;
                let map = sd::with_override(&now["compactionTokenLimitPerModel"], &model, limit.as_deref())?;
                save(json!({ "compactionTokenLimitPerModel": map })).await
            }
        }
    }
}
