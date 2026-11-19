//! Daemon: the window's side of Settings › Custom Models (custom_models.rs):
//! Droid's custom models listed and one removed through the engine's
//! `DroidDaemonCall`, as Factory's `FDo` calls Droid's daemon. After a
//! removal the engine lists Droid's catalog again (row 195) and the
//! composer's own copy is read again, so the model leaves the picker.

use serde_json::{Value as Json, json};

use super::super::{Bridge, call};
use super::custom_models::{self as cm, Op};

async fn daemon(method: &str, params: Json) -> Result<Json, String> {
    call(cm::DAEMON_CALL, json!({ "method": method, "params": params })).await
}

impl Bridge {
    pub(super) async fn droid_custom_models(op: Op) -> Result<Json, String> {
        match op {
            Op::List => daemon(cm::LIST, json!({})).await.map(|l| cm::page(&l)).map_err(|e| cm::words(&e, cm::LOAD_FAILED)),
            Op::Remove { index, model, revision } => {
                let after = daemon(cm::DELETE, cm::delete_params(index, &model, &revision)).await.map_err(|e| cm::words(&e, cm::REMOVE_FAILED))?;
                crate::chat::accounts_changed("", zeron_proto::HarnessId::Droid.as_str());
                // Droid answers with the list as it now is (`FDo`).
                Ok(cm::page(&after))
            }
        }
    }
}
