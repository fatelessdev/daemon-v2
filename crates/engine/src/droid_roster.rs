//! Daemon: what a workstream's roster reads from its lead's chat doc, sent on
//! `WatchMission` when the watcher asks for it (`{ chatId, roster: true }`):
//! the lead's mission state (`doc.mission()`, as the plain watch sends it)
//! and the lead's spawns, each `SpawnAgent` call as the Factory desktop app
//! reads them from the lead's messages (`CYd`, renderer-index.js
//! R:864421-864445). zgx's Droid proxy turns them into the roster's "New
//! agent" rows (apps/zgx/src/plugins/droid/roster.rs, `aLo`). A watcher that
//! doesn't ask gets the plain mission, as the GPUI app reads it.
use std::sync::Arc;

use futures::StreamExt;
use futures::stream::BoxStream;
use serde_json::{Value as Json, json};
use tokio::sync::watch;
use zeron_doc::{MessagePart, SessionMessageEntry};
use zeron_proto::ToolCall;

/// The lead's spawn tool (`AH`).
const SPAWN_TOOL: &str = "SpawnAgent";

/// The roster's frames: `{ mission, spawns }`, the first at once, then each
/// change of either. Every doc commit wakes it; an unchanged frame is not
/// sent.
pub(crate) fn stream(
    rx: watch::Receiver<crate::doc_host::TranscriptSnapshot>,
    doc: Arc<zeron_doc::SessionDoc>,
) -> BoxStream<'static, Json> {
    futures::stream::unfold((rx, doc, None::<Json>), |(mut rx, doc, mut sent)| async move {
        loop {
            if sent.is_some() {
                rx.changed().await.ok()?;
            }
            let entries = rx.borrow_and_update().entries.clone();
            let frame = json!({ "mission": doc.mission(), "spawns": spawns(&entries) });
            if sent.as_ref() == Some(&frame) {
                continue;
            }
            sent = Some(frame.clone());
            return Some((frame, (rx, doc, sent)));
        }
    })
    .boxed()
}

/// Each `SpawnAgent` call in the lead's messages, in order (`CYd`):
/// `{ toolUseId, title, calledAtMs, settled, failed, sessionId? }`. The title
/// is the call's own, trimmed ("" when it has none); `calledAtMs` its
/// message's time; settled once its result is in, failed when that result is
/// an error or names no session. (Factory's `returnedAtMs`, the result
/// message's time, has no place in the doc: the proxy stamps it as it first
/// sees the spawn settled, deviation 99.)
fn spawns(entries: &[Arc<SessionMessageEntry>]) -> Vec<Json> {
    let mut out = Vec::new();
    for entry in entries {
        for part in &entry.parts {
            let MessagePart::Tool { id, call: ToolCall::Unknown { name, input }, is_error, resolved, output, .. } = part else {
                continue;
            };
            if name != SPAWN_TOOL {
                continue;
            }
            let title = input.as_ref().and_then(|i| i["title"].as_str()).map(str::trim).unwrap_or_default();
            let session = (*resolved && !*is_error).then(|| output.as_deref().and_then(spawned_session)).flatten();
            let mut spawn = json!({
                "toolUseId": id,
                "title": title,
                "calledAtMs": entry.created_at,
                "settled": *resolved,
                "failed": *resolved && session.is_none(),
            });
            if let Some(session) = session {
                spawn["sessionId"] = json!(session);
            }
            out.push(spawn);
        }
    }
    out
}

/// The agent a spawn's result names (`{"sessionId": …}`, read as `lnn`).
fn spawned_session(output: &str) -> Option<String> {
    let start = output.find('{')?;
    let value: Json = serde_json::from_str(output[start..].trim()).ok()?;
    value["sessionId"].as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeron_doc::MessageRole;

    fn spawn(id: &str, title: &str, resolved: bool, is_error: bool, output: Option<&str>) -> Arc<SessionMessageEntry> {
        Arc::new(SessionMessageEntry {
            id: format!("m-{id}"),
            role: MessageRole::Assistant,
            parts: vec![MessagePart::Tool {
                id: id.into(),
                call: ToolCall::Unknown { name: SPAWN_TOOL.into(), input: Some(json!({ "title": title })) },
                is_error,
                resolved,
                output: output.map(str::to_owned),
                diff: None,
                preview_paths: Vec::new(),
                output_ref: None,
                output_bytes: None,
                diff_ref: None,
                diff_stats: None,
                subagent_ref: None,
                subagent_status: None,
                subagent_tail: None,
                exit_code: None,
                output_truncated: false,
                output_lines: None,
                review: None,
                chats: Vec::new(),
                privacy_suppressed: false,
                execution_key: None,
            }],
            created_at: 7,
            device_id: "d".into(),
            status: None,
            continuation_of: None,
            duration_ms: None,
        })
    }

    /// The roster's frames carry the lead's spawns as Factory's `CYd` reads
    /// them, and a commit that moves neither the mission nor a spawn sends
    /// nothing (a lead streaming text must not flood the proxy).
    #[tokio::test]
    async fn the_lead_s_spawns_ride_the_mission_watch_and_only_changes_are_sent() {
        let doc = Arc::new(zeron_doc::SessionDoc::init("lead").unwrap());
        let snapshot = |entries: Vec<Arc<SessionMessageEntry>>| crate::doc_host::TranscriptSnapshot {
            entries: Arc::new(entries),
            replay_baseline: Default::default(),
        };
        let (tx, rx) = watch::channel(snapshot(vec![spawn("t1", "  Keeper ", false, false, None)]));
        let mut frames = stream(rx, doc);
        let first = frames.next().await.unwrap();
        assert_eq!(first["mission"], Json::Null);
        assert_eq!(first["spawns"], json!([{ "toolUseId": "t1", "title": "Keeper", "calledAtMs": 7, "settled": false, "failed": false }]));
        // The same spawns again (another commit): nothing sent.
        tx.send(snapshot(vec![spawn("t1", "Keeper", false, false, None)])).unwrap();
        let quiet = tokio::time::timeout(std::time::Duration::from_millis(100), frames.next()).await;
        assert!(quiet.is_err(), "an unchanged frame was sent: {quiet:?}");
        // Settled with its agent, and two that failed (an error; no session named).
        tx.send(snapshot(vec![
            spawn("t1", "Keeper", true, false, Some(r#"{"sessionId":"s-1"}"#)),
            spawn("t2", "Broken", true, true, Some(r#"{"sessionId":"s-2"}"#)),
            spawn("t3", "", true, false, Some("no agent")),
        ]))
        .unwrap();
        let next = frames.next().await.unwrap();
        assert_eq!(
            next["spawns"],
            json!([
                { "toolUseId": "t1", "title": "Keeper", "calledAtMs": 7, "settled": true, "failed": false, "sessionId": "s-1" },
                { "toolUseId": "t2", "title": "Broken", "calledAtMs": 7, "settled": true, "failed": true },
                { "toolUseId": "t3", "title": "", "calledAtMs": 7, "settled": true, "failed": true },
            ])
        );
    }
}
