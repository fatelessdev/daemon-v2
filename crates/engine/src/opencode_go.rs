//! Harness mode: the OpenCode Go allowance behind Droid's OpenCode Go models,
//! and the models a provider lists for Settings › Custom Models.
//!
//! Droid keeps a custom model's key in its own settings and never hands it
//! back (`daemon.list_custom_models` redacts it), so Daemon keeps its own
//! copy of the Go credential, saved when the editor saves an OpenCode Go
//! model: the key itself, or the environment variable that holds it. It lives
//! in `{data_dir}/opencode-go.json` and only ever goes to opencode.ai.
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use zeron_harness::droid::opencode;
use zeron_rpc::RpcError;

/// A forced read sooner than this answers the last one: the footer ring asks
/// on every open.
const MIN_INTERVAL: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Credential {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    api_key: Option<String>,
    /// Read from this environment variable instead (`${VAR}` in Droid).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    env: Option<String>,
}

impl Credential {
    fn key(&self) -> Option<String> {
        self.api_key
            .clone()
            .or_else(|| self.env.as_deref().and_then(|var| std::env::var(var).ok()))
            .filter(|key| !key.trim().is_empty())
    }
}

fn file(data_dir: &Path) -> PathBuf {
    data_dir.join("opencode-go.json")
}

fn read(data_dir: &Path) -> Credential {
    std::fs::read_to_string(file(data_dir))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

static LAST: Mutex<Option<(Instant, Value)>> = Mutex::new(None);

fn forget() {
    *LAST.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

/// `SetOpenCodeGoKey`: `{apiKey}` or `{env}` saves the credential, neither
/// forgets it.
pub(crate) fn set_key(data_dir: &Path, params: Value) -> Result<Value, RpcError> {
    let credential: Credential = zeron_rpc::parse_params(params)?;
    let path = file(data_dir);
    if credential == Credential::default() {
        match std::fs::remove_file(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(RpcError::Failed(e.to_string())),
            _ => {}
        }
    } else {
        let raw = serde_json::to_string_pretty(&credential).map_err(|e| RpcError::Failed(e.to_string()))?;
        crate::runner::write_private_atomic(&path, raw.as_bytes()).map_err(|e| RpcError::Failed(e.to_string()))?;
    }
    forget();
    Ok(json!({}))
}

/// `OpenCodeGoUsage`: `{configured, usage: GoUsage | null, error?}`. `usage`
/// is null when the key's workspace has no Go subscription.
pub(crate) async fn usage(data_dir: &Path) -> Result<Value, RpcError> {
    if let Some((at, answer)) = LAST.lock().unwrap_or_else(|e| e.into_inner()).clone()
        && at.elapsed() < MIN_INTERVAL
    {
        return Ok(answer);
    }
    let Some(key) = read(data_dir).key() else {
        return Ok(json!({ "configured": false, "usage": null }));
    };
    let answer = match opencode::go_usage(&key).await {
        Ok(usage) => json!({ "configured": true, "usage": usage }),
        Err(error) => json!({ "configured": true, "usage": null, "error": error.to_string() }),
    };
    *LAST.lock().unwrap_or_else(|e| e.into_inner()) = Some((Instant::now(), answer.clone()));
    Ok(answer)
}

/// `ListProviderModels`: `{url, apiKey?}` → `{models: [id]}`, a provider's
/// model list for the editor's suggestions.
pub(crate) async fn list_models(params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        url: String,
        #[serde(default)]
        api_key: Option<String>,
    }
    let Params { url, api_key } = zeron_rpc::parse_params(params)?;
    if !url.starts_with("https://opencode.ai/") {
        return Err(RpcError::Failed("Only OpenCode's model lists are read".into()));
    }
    let models = opencode::list_models(&url, api_key.as_deref())
        .await
        .map_err(|e| RpcError::Failed(e.to_string()))?;
    Ok(json!({ "models": models }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_key_saves_and_forgets() {
        let dir = tempfile::tempdir().unwrap();
        set_key(dir.path(), json!({"apiKey": "oc_sk_test"})).unwrap();
        assert_eq!(read(dir.path()).key().as_deref(), Some("oc_sk_test"));
        set_key(dir.path(), json!({})).unwrap();
        assert_eq!(read(dir.path()), Credential::default());
        set_key(dir.path(), json!({})).unwrap();
    }

    #[test]
    fn an_environment_reference_reads_the_variable() {
        let credential = Credential { api_key: None, env: Some("DAEMON_TEST_UNSET_OPENCODE_KEY".into()) };
        assert_eq!(credential.key(), None);
    }
}
