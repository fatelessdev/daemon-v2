//! Every session's working state as Droid's daemon broadcasts it.
//!
//! The daemon sends `droid_working_state_changed` for every session to every
//! authenticated connection (`DroidRegistry.shouldBroadcastDaemonWide`), so a
//! client learns that an agent it never loaded started or stopped working.
//! The desktop app keeps the latest per session (`bindBroadcasts`), stamped
//! with the time it arrived, and forgets it is current when the connection
//! drops (`markBroadcastWorkingStatesStale`). Here that is a stream: one item
//! per broadcast, ending when the connection does.
use futures::{StreamExt, stream::BoxStream};
use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;
use zeron_proto::mission::{WorkerActivity, WorkingStateBroadcast};

use super::daemon_client::Connection;
use crate::HarnessError;

/// Follow the working-state broadcasts of Droid's daemon on `port`.
pub async fn watch(port: u16) -> Result<BoxStream<'static, WorkingStateBroadcast>, HarnessError> {
    let connection = Connection::shared(port).await?;
    let events = connection.events();
    Ok(futures::stream::unfold(events, |mut events| async move {
        loop {
            match events.recv().await {
                Ok(frame) => {
                    if let Some(change) = change(&frame, chrono::Utc::now().timestamp_millis()) {
                        return Some((change, events));
                    }
                }
                // Daemon: frames were missed, and one of them may have been a
                // session's last word (its `idle`), which nothing would then
                // correct. The stream ends as it does when the connection
                // drops, so its reader forgets what it held as current
                // (`markBroadcastWorkingStatesStale`) and follows afresh.
                Err(RecvError::Lagged(missed)) => {
                    tracing::warn!(target: "zeron_harness::droid", missed, "working-state broadcasts missed; following afresh");
                    return None;
                }
                Err(RecvError::Closed) => return None,
            }
        }
    })
    .boxed())
}

/// Display working state for the roster: `idle` paired with
/// `awaiting_background_work` folds to `"awaiting_background_work"`, else the
/// reported state unchanged (Droid 1.28.0 `decodeDisplayState`).
pub(super) fn decode_display_state(state: &str, activity: Option<&str>) -> String {
    match (state, activity) {
        ("idle", Some("awaiting_background_work")) => "awaiting_background_work".to_owned(),
        _ => state.to_owned(),
    }
}

/// The working-state change a daemon frame carries, if it is one.
fn change(frame: &Value, now_ms: i64) -> Option<WorkingStateBroadcast> {
    if frame["type"] != "notification" || frame["method"] != super::daemon_client::SESSION_NOTIFICATION {
        return None;
    }
    let params = &frame["params"];
    let notification = &params["notification"];
    if notification["type"] != "droid_working_state_changed" {
        return None;
    }
    Some(WorkingStateBroadcast {
        session_id: params["sessionId"].as_str().filter(|s| !s.is_empty())?.to_owned(),
        activity: WorkerActivity {
            state: decode_display_state(notification["newState"].as_str()?, notification["activity"].as_str()),
            changed_at_ms: now_ms,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn frame(notification: Value) -> Value {
        json!({
            "type": "notification",
            "method": "daemon.session_notification",
            "params": {"sessionId": "agent-1", "notification": notification},
        })
    }

    #[test]
    fn a_working_state_broadcast_is_a_change_stamped_on_arrival() {
        let got = change(&frame(json!({"type": "droid_working_state_changed", "newState": "executing_tool"})), 42);
        assert_eq!(
            got,
            Some(WorkingStateBroadcast {
                session_id: "agent-1".into(),
                activity: WorkerActivity { state: "executing_tool".into(), changed_at_ms: 42 },
            })
        );
        let awaiting = change(
            &frame(json!({
                "type": "droid_working_state_changed",
                "newState": "idle",
                "activity": "awaiting_background_work",
            })),
            43,
        );
        assert_eq!(
            awaiting,
            Some(WorkingStateBroadcast {
                session_id: "agent-1".into(),
                activity: WorkerActivity { state: "awaiting_background_work".into(), changed_at_ms: 43 },
            })
        );
    }

    #[test]
    fn other_frames_are_not() {
        assert_eq!(change(&frame(json!({"type": "session_title_updated", "title": "x"})), 1), None);
        assert_eq!(change(&json!({"type": "notification", "method": "daemon.cron.state_changed"}), 1), None);
    }
}
