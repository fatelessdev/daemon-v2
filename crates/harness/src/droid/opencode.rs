//! OpenCode's gateway as a Droid custom-model provider: the models a base URL
//! lists, and the OpenCode Go allowance a key has left.
//!
//! The allowance is the call OpenCode's own app makes (`readGo` in
//! anomalyco/opencode `packages/core/src/usage-limits.ts`):
//! `GET https://opencode.ai/zen/go/v1/usage` with the key as a bearer token
//! answers `{usage: {rolling, weekly, monthly}}`, each
//! `{status: "ok" | "rate-limited", percent, resetsAt}`. A 403 means the key's
//! workspace has no Go subscription, so there is nothing to show.
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::HarnessError;

/// Where OpenCode Go serves its models (opencode.ai/docs/console/go); a
/// model's base URL is one of its API paths under it.
pub const GO_BASE_URL: &str = "https://opencode.ai/inference/go";
const GO_USAGE_URL: &str = "https://opencode.ai/zen/go/v1/usage";
const TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// One window of the Go allowance.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoMeter {
    /// The window's name as OpenCode's limits graph labels it.
    pub label: String,
    /// 0..=100.
    pub percent: f64,
    /// Go refuses requests until the window resets.
    pub limited: bool,
    pub resets_at: Option<DateTime<Utc>>,
}

/// The rolling 5-hour, weekly and monthly windows, in that order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoUsage {
    pub meters: Vec<GoMeter>,
}

/// Whether a base URL is OpenCode Go's (the allowance only covers those).
pub fn is_go_base_url(base_url: &str) -> bool {
    let url = base_url.trim().trim_end_matches('/');
    url == GO_BASE_URL || url.starts_with(&format!("{GO_BASE_URL}/"))
}

fn client() -> Result<reqwest::Client, HarnessError> {
    reqwest::Client::builder()
        .timeout(TIMEOUT)
        .user_agent(concat!("Daemon/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| HarnessError::Protocol(format!("OpenCode: {e}")))
}

/// The Go allowance `key` has used; `None` when its workspace has no Go.
pub async fn go_usage(key: &str) -> Result<Option<GoUsage>, HarnessError> {
    let response = client()?
        .get(GO_USAGE_URL)
        .bearer_auth(key)
        .header("accept", "application/json")
        .send()
        .await
        .map_err(|e| HarnessError::Protocol(format!("OpenCode Go usage: {e}")))?;
    let status = response.status();
    if status == reqwest::StatusCode::FORBIDDEN {
        return Ok(None);
    }
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(HarnessError::Protocol(
            "OpenCode rejected the key: it was revoked or has expired.".into(),
        ));
    }
    if !status.is_success() {
        return Err(HarnessError::Protocol(format!("OpenCode Go usage: HTTP {status}")));
    }
    let body: Value = response
        .json()
        .await
        .map_err(|e| HarnessError::Protocol(format!("OpenCode Go usage: {e}")))?;
    parse_go_usage(&body)
        .map(Some)
        .ok_or_else(|| HarnessError::Protocol("OpenCode Go usage: unexpected answer".into()))
}

fn parse_go_usage(body: &Value) -> Option<GoUsage> {
    let usage = &body["usage"];
    let meters = [("rolling", "5 hours"), ("weekly", "Weekly"), ("monthly", "Monthly")]
        .into_iter()
        .map(|(key, label)| {
            let meter = &usage[key];
            Some(GoMeter {
                label: label.to_owned(),
                percent: meter["percent"].as_f64()?.clamp(0.0, 100.0),
                limited: meter["status"].as_str() == Some("rate-limited"),
                resets_at: meter["resetsAt"]
                    .as_str()
                    .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
                    .map(|at| at.with_timezone(&Utc)),
            })
        })
        .collect::<Option<Vec<_>>>()?;
    Some(GoUsage { meters })
}

/// The model ids a provider's model list (`GET …/v1/models`, OpenAI's list
/// shape) names, sorted. `key` is sent when given: Zen's list wants one,
/// Go's answers without.
pub async fn list_models(url: &str, key: Option<&str>) -> Result<Vec<String>, HarnessError> {
    let url = url.trim();
    let mut request = client()?.get(url).header("accept", "application/json");
    if let Some(key) = key.filter(|k| !k.is_empty()) {
        request = request.bearer_auth(key);
    }
    let response = request
        .send()
        .await
        .map_err(|e| HarnessError::Protocol(format!("{url}: {e}")))?;
    if !response.status().is_success() {
        return Err(HarnessError::Protocol(format!("{url}: HTTP {}", response.status())));
    }
    let body: Value = response
        .json()
        .await
        .map_err(|e| HarnessError::Protocol(format!("{url}: {e}")))?;
    Ok(parse_models(&body))
}

fn parse_models(body: &Value) -> Vec<String> {
    let mut ids: Vec<String> = body["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| row["id"].as_str())
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn go_usage_reads_the_three_windows() {
        let usage = parse_go_usage(&json!({"usage": {
            "rolling": {"status": "ok", "percent": 12.5, "resetsAt": "2026-11-07T15:00:00Z"},
            "weekly": {"status": "rate-limited", "percent": 100, "resetsAt": "2026-11-10T00:00:00.000Z"},
            "monthly": {"status": "ok", "percent": 140, "resetsAt": "2026-12-01T00:00:00Z"},
        }}))
        .unwrap();
        let labels: Vec<_> = usage.meters.iter().map(|m| m.label.as_str()).collect();
        assert_eq!(labels, ["5 hours", "Weekly", "Monthly"]);
        assert_eq!(usage.meters[0].percent, 12.5);
        assert!(!usage.meters[0].limited && usage.meters[1].limited);
        assert_eq!(usage.meters[2].percent, 100.0);
        assert!(usage.meters.iter().all(|m| m.resets_at.is_some()));
        assert!(parse_go_usage(&json!({"usage": {"rolling": {}}})).is_none());
    }

    #[test]
    fn models_are_the_listed_ids() {
        let ids = parse_models(&json!({"object": "list", "data": [
            {"id": "deepseek-v4.1-flash"}, {"id": "glm-5.3"}, {"id": " "}, {"id": "deepseek-v4.1-flash"},
        ]}));
        assert_eq!(ids, ["deepseek-v4.1-flash", "glm-5.3"]);
    }

    #[test]
    fn go_base_url_is_recognised() {
        assert!(is_go_base_url("https://opencode.ai/inference/go"));
        assert!(is_go_base_url("https://opencode.ai/inference/go/openai/v1/"));
        assert!(!is_go_base_url("https://opencode.ai/inference"));
        assert!(!is_go_base_url("https://opencode.ai/inference/gopher"));
    }
}
