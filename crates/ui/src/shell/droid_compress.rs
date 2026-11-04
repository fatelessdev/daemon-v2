//! `/compress [instructions]` in a Droid chat: Droid compacts the session in
//! place (`compact_session`, as Factory's `S3` asks it), while the
//! transcript's working line reads "Compressing history", then a toast says
//! how many messages the summary replaced ([`crate::harness::compress`],
//! deviation 43).
use super::*;
use zeron_proto::droid_session::DroidSessionAction;

impl Shell {
    pub(super) fn droid_compress(&mut self, instructions: Option<String>, cx: &mut Context<Self>) {
        let Some((chat_id, session, device)) = self.droid_session_target(cx) else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        if self.state.read(cx).droid_compressing.is_some() {
            return;
        }
        let mut params = serde_json::json!({
            "sessionId": session,
            "action": DroidSessionAction::Compact { instructions, handoff: false },
        });
        if let Some(device) = device {
            params["targetDeviceId"] = serde_json::json!(device);
        }
        let started = chrono::Utc::now().timestamp_millis();
        self.state.update(cx, |state, cx| {
            state.droid_compressing = Some((chat_id.clone(), started));
            cx.notify();
        });
        cx.spawn(async move |this, cx| {
            let result = engine.client().call(methods::DROID_SESSION_ACTION, params).await;
            this.update(cx, |shell, cx| {
                shell.state.update(cx, |state, cx| {
                    if state.droid_compressing.as_ref().is_some_and(|(chat, _)| *chat == chat_id) {
                        state.droid_compressing = None;
                        cx.notify();
                    }
                });
                match result {
                    Ok(done) => {
                        let removed = done["removedCount"].as_u64().unwrap_or(0);
                        crate::toast::success(cx, crate::harness::compress::done(removed));
                    }
                    // Factory's words (`activeSession.errors.failedToCompressSession`).
                    Err(error) => crate::toast::error(cx, format!("Failed to compress session: {error}")),
                }
            })
            .ok();
        })
        .detach();
    }
}
