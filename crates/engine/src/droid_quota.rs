//! Daemon: Droid's quota, for the composer's usage ring. Droid reaches its
//! models through a local CLIProxyAPI whose Antigravity sign-in carries the
//! quota; `{data_dir}/droid-quota.json` names the proxy and its management
//! key. Every two minutes this asks the proxy for that sign-in
//! (`/v0/management/auth-files`) and, through it (`/v0/management/api-call`,
//! the proxy substituting the token), for Antigravity's quota summary —
//! the 5-hour and weekly pools pi-antigravity's `/antigravity.usage` shows.
//! The reading lists as Droid's account in [`crate::AgentAccounts`].
//! It is read only while Google models are in use: a Droid run on a Gemini
//! model marks use ([`note_use`]) and the poll skips once ten minutes pass
//! without any.
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use zeron_proto::{AgentAccount, AgentUsageWindow, HarnessId};

const POLL: Duration = Duration::from_secs(120);
/// How long after a Google model's last event the quota keeps being read.
const IN_USE: Duration = Duration::from_secs(600);

static LAST_USE_MS: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

/// A Droid run on a Google model did something just now.
pub fn note_use() {
    LAST_USE_MS.store(
        Utc::now().timestamp_millis(),
        std::sync::atomic::Ordering::Relaxed,
    );
}

fn in_use() -> bool {
    let last = LAST_USE_MS.load(std::sync::atomic::Ordering::Relaxed);
    last > 0 && Utc::now().timestamp_millis() - last < IN_USE.as_millis() as i64
}
const QUOTA_URL: &str =
    "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";
/// The Antigravity CLI's wire identity, as pi-antigravity sends it.
const USER_AGENT: &str = "antigravity/cli/1.2.4 (aidev_client; os_type=linux; arch=amd64; \
                          cl=982146307; auth_method=consumer)";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    proxy_url: String,
    management_key: String,
}

#[derive(Clone, Default)]
struct Reading {
    email: Option<String>,
    windows: Vec<AgentUsageWindow>,
    fetched_at: Option<i64>,
    error: Option<String>,
}

static READING: OnceLock<Mutex<Option<Reading>>> = OnceLock::new();

fn slot() -> &'static Mutex<Option<Reading>> {
    READING.get_or_init(|| Mutex::new(None))
}

/// Start polling once per process, when `data_dir` configures a proxy.
pub fn start(data_dir: &Path) {
    static STARTED: OnceLock<()> = OnceLock::new();
    let file = data_dir.join("droid-quota.json");
    if !file.is_file() {
        return;
    }
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return;
    };
    if STARTED.set(()).is_err() {
        return;
    }
    runtime.spawn(poll(file));
}

async fn poll(file: PathBuf) {
    let client = reqwest::Client::new();
    loop {
        if !in_use() {
            tokio::time::sleep(Duration::from_secs(15)).await;
            continue;
        }
        let reading = match read_config(&file) {
            Some(config) => match fetch(&client, &config).await {
                Ok(reading) => reading,
                Err(error) => {
                    tracing::debug!(%error, "droid quota read failed");
                    let previous = slot().lock().ok().and_then(|s| s.clone()).unwrap_or_default();
                    Reading {
                        error: Some(error),
                        ..previous
                    }
                }
            },
            None => Reading {
                error: Some("droid-quota.json is unreadable".into()),
                ..Default::default()
            },
        };
        if let Ok(mut slot) = slot().lock() {
            *slot = Some(reading);
        }
        tokio::time::sleep(POLL).await;
    }
}

fn read_config(file: &Path) -> Option<Config> {
    serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()
}

async fn management(
    client: &reqwest::Client,
    config: &Config,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    let url = format!("{}/v0/management/{path}", config.proxy_url.trim_end_matches('/'));
    let mut request = client
        .request(method, url)
        .bearer_auth(&config.management_key)
        .timeout(Duration::from_secs(30));
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.map_err(|e| e.to_string())?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("proxy management answered {status}"));
    }
    response.json().await.map_err(|e| e.to_string())
}

async fn fetch(client: &reqwest::Client, config: &Config) -> Result<Reading, String> {
    let files = management(client, config, reqwest::Method::GET, "auth-files", None).await?;
    // The sign-in the proxy serves from (fill-first: the first one not out
    // of quota), else the first, whose quota then reads as spent.
    let logins: Vec<&Value> = files["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|f| f["provider"] == "antigravity" && f["disabled"] != true)
        .collect();
    let login = logins
        .iter()
        .find(|f| f["unavailable"] != true)
        .or(logins.first())
        .copied()
        .ok_or("the proxy has no Antigravity sign-in")?;
    let auth_index = login["auth_index"]
        .as_str()
        .ok_or("the Antigravity sign-in has no index")?;
    let answer = management(
        client,
        config,
        reqwest::Method::POST,
        "api-call",
        Some(json!({
            "auth_index": auth_index,
            "method": "POST",
            "url": QUOTA_URL,
            "header": {
                "Authorization": "Bearer $TOKEN$",
                "Content-Type": "application/json",
                "User-Agent": USER_AGENT,
            },
            "data": "{}",
        })),
    )
    .await?;
    if answer["status_code"].as_u64() != Some(200) {
        return Err(format!("quota summary answered {}", answer["status_code"]));
    }
    let summary: Value = serde_json::from_str(answer["body"].as_str().unwrap_or_default())
        .map_err(|e| e.to_string())?;
    Ok(Reading {
        email: login["email"].as_str().map(str::to_owned),
        windows: windows(&summary),
        fetched_at: Some(Utc::now().timestamp_millis()),
        error: None,
    })
}

/// The summary's pools as usage windows: `Gemini · 5h`, `Gemini · weekly`,
/// each used = 1 − remaining.
fn windows(summary: &Value) -> Vec<AgentUsageWindow> {
    let mut windows = Vec::new();
    for group in summary["groups"].as_array().into_iter().flatten() {
        for bucket in group["buckets"].as_array().into_iter().flatten() {
            let Some(remaining) = bucket["remainingFraction"].as_f64() else {
                continue;
            };
            let id = bucket["bucketId"].as_str().unwrap_or_default();
            let (pool, span) = id.rsplit_once('-').unwrap_or((id, ""));
            let pool = match pool {
                "gemini" => "Gemini".to_owned(),
                other if !other.is_empty() => {
                    let mut c = other.chars();
                    c.next()
                        .map(|f| f.to_uppercase().chain(c).collect())
                        .unwrap_or_default()
                }
                _ => group["displayName"].as_str().unwrap_or("Quota").to_owned(),
            };
            let span = bucket["window"].as_str().unwrap_or(span);
            windows.push(AgentUsageWindow {
                label: if span.is_empty() {
                    pool
                } else {
                    format!("{pool} · {span}")
                },
                used_fraction: (1.0 - remaining.clamp(0.0, 1.0)) as f32,
                resets_at: bucket["resetTime"]
                    .as_str()
                    .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
                    .map(|t| t.to_utc()),
            });
        }
    }
    windows
}

/// Droid's account row: the proxy's Antigravity sign-in and its pools.
pub fn account() -> Option<AgentAccount> {
    let reading = slot().lock().ok()?.clone()?;
    Some(AgentAccount {
        id: "droid-antigravity".into(),
        harness: HarnessId::Droid,
        email: reading.email,
        plan_label: Some("Antigravity".into()),
        active: true,
        usage_windows: reading.windows,
        usage_fetched_at: reading.fetched_at,
        usage_error: reading.error,
        display_name: None,
        organization: None,
        auth_kind: None,
        switchable: false,
        saved_at: None,
        codex_reset_credits: None,
        provider: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_pools_read_as_usage_windows() {
        let summary = json!({"groups": [{"displayName": "Gemini", "buckets": [
            {"bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.25,
             "resetTime": "2026-11-01T10:08:19Z"},
            {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 1}
        ]}]});
        let windows = windows(&summary);
        assert_eq!(windows.len(), 2);
        assert_eq!(windows[0].label, "Gemini · weekly");
        assert!((windows[0].used_fraction - 0.75).abs() < 1e-6);
        assert!(windows[0].resets_at.is_some());
        assert_eq!(windows[1].label, "Gemini · 5h");
        assert_eq!(windows[1].used_fraction, 0.0);
    }
}
