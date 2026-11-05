//! The Plan tab in the right pane: the shell's side of
//! [`crate::harness::spec_review_view`]. A spec Droid asks about opens here
//! (`beu`, R:870735). Only this tab answers it: the composer never shows a
//! spec's question (`getComposerPendingPermissions`, R:870771), and after
//! Close the transcript's card opens it again. A new chat for the approved
//! spec starts here (`startSpecHandoffSession`, R:104331).
use std::collections::HashMap;
use std::time::Duration;

use super::*;
use crate::harness::spec_review_view::{PendingQuestion, Review, SessionTarget, SpecReviewEvent, SpecReviewView};
use crate::harness::tabs::HarnessTab;
use zeron_harness::droid::{SpecHandoff, SpecRequest};
use zeron_proto::droid_session::{AUTONOMY_OPTION, Autonomy, DroidSessionAction};

/// How long a new chat is waited for after approving.
const HANDOFF_POLLS: usize = 120;
const HANDOFF_POLL: Duration = Duration::from_millis(500);
// `activeSession.errors.failedToStartSpecHandoff`.
const HANDOFF_FAILED: &str = "Failed to continue the spec in a new chat";

#[derive(Default)]
pub(super) struct SpecReviews {
    /// Each chat's open review (`activeSpecReview`).
    views: HashMap<String, Entity<SpecReviewView>>,
    subscriptions: HashMap<String, gpui::Subscription>,
    /// Each chat's request last seen pending.
    seen: HashMap<String, String>,
    /// The request each chat's person closed: it doesn't open by itself again.
    closed: HashMap<String, String>,
}

/// The spec the selected chat's Droid is waiting on.
fn pending_spec(state: &AppState) -> Option<(PendingQuestion, SpecRequest)> {
    let (request_id, questions) = crate::composer::pending_input_request(&state.transcript)?;
    let question = questions.first()?;
    let spec = SpecRequest::of(question)?;
    Some((PendingQuestion { request_id, question_id: question.id.clone() }, spec))
}

impl Shell {
    fn spec_chat_default_autonomy(&self, cx: &App) -> Autonomy {
        let state = self.state.read(cx);
        state
            .selected_chat_row()
            .and_then(|chat| chat.config.as_ref())
            .map_or(Autonomy::Medium, |config| Autonomy::of(&config.model_options, config.access))
    }

    /// `hasPendingReviewablePermission`: Escape doesn't stop the agent then
    /// (`disableEscapeInterrupt`, R:880196).
    pub(super) fn spec_question_waiting(&self, cx: &App) -> bool {
        pending_spec(self.state.read(cx)).is_some()
    }

    /// Open a review of the selected chat, keeping the comments of the one it
    /// continues.
    fn open_spec_review(&mut self, question: Option<PendingQuestion>, spec: SpecRequest, cx: &mut Context<Self>) {
        let target = self.droid_session_target(cx);
        let Some(chat) = self.state.read(cx).selected_chat.clone() else {
            return;
        };
        let same_spec = self.spec_reviews.views.get(&chat).filter(|view| view.read(cx).review().spec.plan == spec.plan).cloned();
        if let Some(view) = same_spec {
            view.update(cx, |view, cx| view.set_question(question, cx));
        } else {
            let session = target.map(|(_, session_id, device)| SessionTarget { session_id, device });
            let review = Review { chat_id: chat.clone(), session, question, spec };
            let state = self.state.clone();
            let autonomy = self.spec_chat_default_autonomy(cx);
            let view = cx.new(|cx| SpecReviewView::new(state, review, autonomy, cx));
            let subscription = cx.subscribe(&view, Self::on_spec_review_event);
            self.spec_reviews.views.insert(chat.clone(), view);
            self.spec_reviews.subscriptions.insert(chat, subscription);
        }
        self.show_workstream_tab(HarnessTab::Plan, cx);
    }

    /// Drop `chat`'s review and its tab.
    fn close_spec_review(&mut self, chat: &str, cx: &mut Context<Self>) {
        self.spec_reviews.views.remove(chat);
        self.spec_reviews.subscriptions.remove(chat);
        let surface = RightSurface::Harness(HarnessTab::Plan);
        if let Some(tabs) = self.right_tabs.get_mut(chat) {
            tabs.retain(|tab| *tab != surface);
        }
        if self.panel_key(cx) == chat && self.resolved_right_active(cx) == surface {
            let next = self.right_tabs.get(chat).and_then(|tabs| tabs.last().cloned());
            if let Some(next) = next {
                self.set_right_active(next, cx);
            }
        }
        cx.notify();
    }

    /// A spec question just came up in the selected chat: it opens the Plan
    /// tab, unless the person already closed that review.
    pub(super) fn sync_spec_review(&mut self, cx: &mut Context<Self>) {
        if !self.state.read(cx).mode.is_harness() {
            return;
        }
        let state = self.state.read(cx);
        let Some(chat) = state.selected_chat.clone() else {
            return;
        };
        // A chat just selected hasn't loaded: its question hasn't gone anywhere.
        if state.transcript.is_empty() {
            return;
        }
        let pending = pending_spec(state);
        let request = pending.as_ref().map(|(question, _)| question.request_id.clone());
        if self.spec_reviews.seen.get(&chat) == request.as_ref() {
            return;
        }
        // Whatever this chat's review was asking about is answered now.
        if let Some(view) = self.spec_reviews.views.get(&chat).cloned()
            && view.read(cx).review().question.as_ref().map(|question| &question.request_id) != request.as_ref()
        {
            view.update(cx, |view, cx| view.question_resolved(cx));
        }
        match request {
            Some(request) => self.spec_reviews.seen.insert(chat.clone(), request),
            None => self.spec_reviews.seen.remove(&chat),
        };
        if let Some((question, spec)) = pending
            && self.spec_reviews.closed.get(&chat) != Some(&question.request_id)
        {
            self.open_spec_review(Some(question), spec, cx);
        }
    }

    /// The transcript's card: the spec, pending when its question still is.
    pub(super) fn open_spec_card(&mut self, plan: String, title: Option<String>, cx: &mut Context<Self>) {
        let state = self.state.read(cx);
        let Some(chat) = state.selected_chat.clone() else {
            return;
        };
        let pending = pending_spec(state).filter(|(_, spec)| spec.plan == plan);
        self.spec_reviews.closed.remove(&chat);
        match pending {
            Some((question, spec)) => self.open_spec_review(Some(question), spec, cx),
            None => {
                let spec = SpecRequest { plan, title, context_savings_percent: None, options: Vec::new() };
                self.open_spec_review(None, spec, cx);
            }
        }
    }

    pub(super) fn render_spec_review(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let chat = self.state.read(cx).selected_chat.clone()?;
        Some(self.spec_reviews.views.get(&chat)?.clone().into_any_element())
    }

    fn on_spec_review_event(&mut self, view: Entity<SpecReviewView>, event: &SpecReviewEvent, cx: &mut Context<Self>) {
        let chat = view.read(cx).review().chat_id.clone();
        match event {
            SpecReviewEvent::Close => {
                if let Some(question) = &view.read(cx).review().question {
                    self.spec_reviews.closed.insert(chat.clone(), question.request_id.clone());
                }
                self.close_spec_review(&chat, cx);
            }
            SpecReviewEvent::Approved { new_chat: false, .. } => self.close_spec_review(&chat, cx),
            SpecReviewEvent::Approved { new_chat: true, autonomy } => {
                self.wait_for_spec_handoff(view, chat, *autonomy, cx);
            }
            // `Plu`: the composer takes focus after a refusal.
            SpecReviewEvent::KeptIterating => {
                self.close_spec_review(&chat, cx);
                self.focus_composer(cx);
            }
        }
    }

    /// Droid made the new session: start a chat on it with Droid's first
    /// message (`loadSession`, `addUserMessage`). One that never comes says so
    /// (`SpecHandoffSessionFailed`, `E0`, R:876600).
    fn wait_for_spec_handoff(
        &mut self,
        view: Entity<SpecReviewView>,
        chat: String,
        autonomy: Autonomy,
        cx: &mut Context<Self>,
    ) {
        let session = view.read(cx).review().session.clone();
        let engine = self.state.read(cx).engine().cloned();
        let (Some(session), Some(engine)) = (session, engine) else {
            view.update(cx, |view, cx| view.stop_starting_new_chat(cx));
            self.close_spec_review(&chat, cx);
            crate::toast::error(cx, HANDOFF_FAILED);
            return;
        };
        let source = self.state.read(cx).chats.iter().find(|row| row.id == chat).cloned();
        cx.spawn(async move |this, cx| {
            let take = session.action(&DroidSessionAction::TakeSpecHandoff);
            let mut handoff = None;
            for _ in 0..HANDOFF_POLLS {
                let answer = engine.client().call(methods::DROID_SESSION_ACTION, take.clone()).await.ok();
                handoff = answer.and_then(|value| serde_json::from_value::<Option<SpecHandoff>>(value).ok()).flatten();
                if handoff.is_some() {
                    break;
                }
                cx.background_executor().timer(HANDOFF_POLL).await;
            }
            let mut started = None;
            if let (Some(handoff), Some(source)) = (handoff, source) {
                let chat_id = uuid::Uuid::new_v4().to_string();
                let cwd = source.cwd.clone().unwrap_or_default();
                // The new chat builds, at the level approved.
                let config = source.config.clone().map(|mut config| {
                    config.plan = false;
                    config
                        .model_options
                        .insert(AUTONOMY_OPTION.to_owned(), serde_json::json!(autonomy.wire()));
                    config
                });
                let mut create = serde_json::json!({ "op": "createChat", "chatId": chat_id, "cwd": cwd, "config": config });
                match &source.space_id {
                    Some(space) => create["spaceId"] = serde_json::json!(space),
                    None => create["deviceId"] = serde_json::json!(source.device_id),
                }
                let mut bind = serde_json::json!({ "chatId": chat_id, "sessionId": handoff.new_session_id, "cwd": cwd });
                if let Some(device) = &session.device {
                    bind["targetDeviceId"] = serde_json::json!(device);
                }
                let made = async {
                    engine.client().call(methods::MUTATE, create).await?;
                    engine.client().call(methods::BIND_DROID_SESSION, bind).await
                }
                .await;
                match made {
                    Ok(_) => started = Some((chat_id, handoff.initial_prompt)),
                    Err(error) => tracing::warn!(?error, "could not start the approved spec's chat"),
                }
            }
            this.update(cx, |shell, cx| {
                view.update(cx, |view, cx| view.stop_starting_new_chat(cx));
                shell.close_spec_review(&chat, cx);
                match started {
                    Some((chat_id, prompt)) => {
                        shell.open_chat(chat_id, cx);
                        shell.composer.update(cx, |composer, cx| composer.send_prompt(prompt, cx));
                    }
                    None => crate::toast::error(cx, HANDOFF_FAILED),
                }
            })
            .ok();
        })
        .detach();
    }
}
