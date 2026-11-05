//! The Plan tab: a spec to review, as the Factory desktop app's panel shows it
//! (`ZJl`, `GJl`, `zJl`, R:539898-540570; `Plu`, R:900950; words
//! `specReviewPanel`, `specReviewApprovalBar`, `specMarkdownReviewer`,
//! I:12825-12870), drawn in Zeron's language. What it decides is in
//! [`super::spec_review`]; Droid hears through the same answer its question
//! takes (`RespondInput`).
//!
//! - The spec renders through Zeron's Markdown preview; selected text takes a
//!   comment, kept with its line until Droid hears it (deviation 83).
//! - "Keep iterating" refuses the spec and sends the comments as a message,
//!   and only that message is retried; "Approve Spec" answers with the
//!   comments, in this chat or a new one, and a failure stays on its bar
//!   (`Plu`, R:900965).
//! - A spec no longer pending shows without its comments or approval bar
//!   (`allowComments`, R:540283).
use std::rc::Rc;

use gpui::{
    AnyElement, AppContext as _, Context, Entity, EventEmitter, FocusHandle, Focusable as _, InteractiveElement,
    IntoElement, ParentElement, Render, SharedString, StatefulInteractiveElement, Styled, Task, Window, div,
    prelude::FluentBuilder, px,
};
use zeron_harness::droid::SpecRequest;
use zeron_doc::SessionCommandPayload;
use zeron_proto::droid_session::{Autonomy, DroidSessionAction};
use zeron_rpc::methods;

use super::spec_review::{self, Comment};
use crate::composer::{ComposerInput, ComposerInputEvent};
use crate::files::markdown_preview::MarkdownPreview;
use crate::icons::{self, icon};
use crate::settings::widgets;
use crate::state::AppState;
use crate::theme::Theme;

// `specReviewPanel`, `specReviewApprovalBar`, `specMarkdownReviewer`.
const SPECIFICATION: &str = "Specification";
const DOWNLOAD_MARKDOWN: &str = "Download Markdown";
const CLOSE_SPEC_REVIEW: &str = "Close spec review";
const RETRY_FEEDBACK: &str = "Retry sending feedback";
const COMMENTS_KEPT: &str = "Your comments are kept here until they are sent.";
const SENDING_FEEDBACK: &str = "Sending feedback…";
const FEEDBACK_FAILED: &str = "Feedback could not be sent";
const APPROVE_SPEC: &str = "Approve Spec";
const KEEP_ITERATING: &str = "Keep iterating";
const THIS_CHAT: &str = "This chat";
const THIS_CHAT_DESCRIPTION: &str = "Keep the current conversation";
const NEW_CHAT: &str = "New chat";
const NEW_CHAT_DESCRIPTION: &str = "Start fresh with only the approved spec";
const STARTING_NEW_CHAT: &str = "Starting new chat…";
const AUTONOMY: &str = "Autonomy";
const COMMENT: &str = "Comment";
const LEAVE_COMMENT_ON_SELECTION: &str = "Leave a comment on the selected text";
const LEAVE_A_COMMENT: &str = "Leave a comment...";
const CANCEL_COMMENT: &str = "Cancel comment (Esc)";
const SAVE_COMMENT: &str = "Save comment (Enter)";
const DELETE_COMMENT: &str = "Delete comment";
const EDIT_COMMENT: &str = "Edit comment";
const NO_SPEC_CONTENT: &str = "No spec content.";
const FILE_NAME: &str = "specification.md";
// `chat.v3DeliverableCard`.
const DOWNLOAD: &str = "Download";
const DEFAULT_APP: &str = "Default App";
// `Prt`.
const REVEAL: &str = if cfg!(target_os = "macos") { "Finder" } else { "File Explorer" };

/// The question a review answers (`permissionId`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingQuestion {
    pub request_id: String,
    pub question_id: String,
}

/// The Droid session a chat runs on, and the device hosting it when that isn't
/// this one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionTarget {
    pub session_id: String,
    pub device: Option<String>,
}

impl SessionTarget {
    /// The call's parameters for `action` on this session.
    pub fn action(&self, action: &DroidSessionAction) -> serde_json::Value {
        let mut params = serde_json::json!({ "sessionId": self.session_id, "action": action });
        if let Some(device) = &self.device {
            params["targetDeviceId"] = serde_json::json!(device);
        }
        params
    }
}

/// What the panel reviews.
#[derive(Debug, Clone, PartialEq)]
pub struct Review {
    pub chat_id: String,
    pub session: Option<SessionTarget>,
    /// The question asking, while it waits for an answer
    /// (`isPendingApproval`).
    pub question: Option<PendingQuestion>,
    pub spec: SpecRequest,
}

/// What the shell does about the review.
#[derive(Debug, Clone, PartialEq)]
pub enum SpecReviewEvent {
    /// "Close spec review": the question stays waiting, and the transcript's
    /// card opens it again (`g`, `handleOpenSpecReview`).
    Close,
    /// Droid heard the approval.
    Approved { new_chat: bool, autonomy: Autonomy },
    /// Droid heard the refusal, and the comments if any went on as a message.
    KeptIterating,
}

struct Draft {
    /// The comment being edited, else a new one on `anchor`.
    editing: Option<u64>,
    anchor: String,
    input: Entity<ComposerInput>,
    focus: FocusHandle,
    _events: gpui::Subscription,
}

pub struct SpecReviewView {
    state: Entity<AppState>,
    review: Review,
    preview: Entity<MarkdownPreview>,
    comments: Vec<Comment>,
    next_comment: u64,
    draft: Option<Draft>,
    /// The level the person picked, over the session's (`u ?? l`).
    autonomy: Option<Autonomy>,
    default_autonomy: Autonomy,
    approve_menu_open: bool,
    submitting: bool,
    /// Waiting on the new chat Droid's approval makes (`isStartingNewChat`).
    starting_new_chat: bool,
    /// Droid refused the spec and its comments haven't reached it yet: only
    /// the message is left to send (`Plu`'s `u`, `onRetryFeedback`).
    feedback_unsent: bool,
    _submit: Option<Task<()>>,
}

impl EventEmitter<SpecReviewEvent> for SpecReviewView {}

impl SpecReviewView {
    pub fn new(state: Entity<AppState>, review: Review, default_autonomy: Autonomy, cx: &mut Context<Self>) -> Self {
        let plan = review.spec.plan.clone();
        let open: Rc<dyn Fn(String, &mut gpui::App)> = Rc::new(|_, _| {});
        let preview = cx.new(|cx| {
            let mut preview = MarkdownPreview::new(FILE_NAME.to_owned(), open, cx);
            preview.set_source(plan, false, cx);
            preview
        });
        Self {
            state,
            review,
            preview,
            comments: Vec::new(),
            next_comment: 1,
            draft: None,
            autonomy: None,
            default_autonomy,
            approve_menu_open: false,
            submitting: false,
            starting_new_chat: false,
            feedback_unsent: false,
            _submit: None,
        }
    }

    pub fn review(&self) -> &Review {
        &self.review
    }

    /// Show a spec again, read-only or pending: comments stay with their
    /// review (`ZJl` is keyed by session and tool call).
    pub fn set_question(&mut self, question: Option<PendingQuestion>, cx: &mut Context<Self>) {
        if self.review.question != question {
            self.review.question = question;
            cx.notify();
        }
    }

    /// The question got its answer: no more comments or approval, unless the
    /// panel is waiting on the new chat that answer makes.
    pub fn question_resolved(&mut self, cx: &mut Context<Self>) {
        if !self.starting_new_chat && self.review.question.take().is_some() {
            cx.notify();
        }
    }

    /// The new chat started, or never will.
    pub fn stop_starting_new_chat(&mut self, cx: &mut Context<Self>) {
        self.starting_new_chat = false;
        self.submitting = false;
        cx.notify();
    }

    fn pending(&self) -> bool {
        self.review.question.is_some()
    }

    /// `D`: comments stay open while the review can still use them.
    fn commenting(&self) -> bool {
        self.pending() || self.submitting || self.feedback_unsent
    }

    fn chosen_autonomy(&self) -> Autonomy {
        self.autonomy.unwrap_or(self.default_autonomy)
    }

    /// Answer the question, then `heard`. A failure is only logged and the
    /// review stays as it was (`Plu`'s `catch`).
    fn respond(
        &mut self,
        answers: Vec<zeron_proto::UserInputAnswer>,
        heard: impl FnOnce(&mut Self, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) {
        let Some(question) = self.review.question.clone() else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let command = SessionCommandPayload::RespondInput { request_id: question.request_id, answers };
        let Ok(command) = serde_json::to_value(&command) else {
            return;
        };
        let params = serde_json::json!({ "chatId": self.review.chat_id, "command": command });
        self.submitting = true;
        self.approve_menu_open = false;
        self._submit = Some(cx.spawn(async move |this, cx| {
            let result = engine.client().call(methods::QUEUE_COMMAND, params).await;
            this.update(cx, |view, cx| {
                match result {
                    Ok(_) => {
                        view.submitting = view.starting_new_chat;
                        heard(view, cx);
                    }
                    Err(error) => {
                        tracing::warn!(?error, "could not answer a spec review");
                        view.submitting = false;
                        view.starting_new_chat = false;
                    }
                }
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    fn feedback(&self) -> Option<String> {
        Some(spec_review::feedback(&self.comments)).filter(|text| !text.is_empty())
    }

    /// `submitApproval`. An outcome Droid didn't offer isn't sent: an empty
    /// answer would read as a refusal.
    fn approve(&mut self, new_chat: bool, cx: &mut Context<Self>) {
        let Some(question) = self.review.question.clone() else {
            return;
        };
        let (outcome, level) = spec_review::approval_outcome(self.chosen_autonomy(), &self.review.spec.options, new_chat);
        let answers = self.review.spec.answers(&question.question_id, outcome, self.feedback());
        if answers.is_empty() {
            tracing::warn!(outcome, "a spec's approval isn't among Droid's options");
            return;
        }
        let new_chat = outcome.starts_with("proceed_new_session");
        self.starting_new_chat = new_chat;
        self.respond(answers, move |_, cx| cx.emit(SpecReviewEvent::Approved { new_chat, autonomy: level }), cx);
    }

    /// `keepIterating`: a refusal, the comments going on as a message.
    fn keep_iterating(&mut self, cx: &mut Context<Self>) {
        self.respond(Vec::new(), Self::send_feedback, cx);
    }

    /// `Plu`'s `s` (`bPo`'s `addUserMessage`, R:856685): sent to Droid itself,
    /// so it leaves the composer's draft alone and a failure stays here.
    fn send_feedback(&mut self, cx: &mut Context<Self>) {
        let Some(text) = self.feedback() else {
            self.feedback_unsent = false;
            cx.emit(SpecReviewEvent::KeptIterating);
            return;
        };
        self.feedback_unsent = true;
        let engine = self.state.read(cx).engine().cloned();
        let (Some(engine), Some(session)) = (engine, self.review.session.clone()) else {
            tracing::warn!("nowhere to send a spec's comments");
            cx.notify();
            return;
        };
        let params = session.action(&DroidSessionAction::QueueMessage {
            text,
            image_paths: Vec::new(),
            wait_for_turn_end: false,
        });
        self.submitting = true;
        self._submit = Some(cx.spawn(async move |this, cx| {
            let result = engine.client().call(methods::DROID_SESSION_ACTION, params).await;
            this.update(cx, |view, cx| {
                view.submitting = false;
                match result {
                    Ok(_) => {
                        view.feedback_unsent = false;
                        cx.emit(SpecReviewEvent::KeptIterating);
                    }
                    Err(error) => tracing::warn!(?error, "could not send a spec's comments"),
                }
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    fn start_draft(&mut self, editing: Option<u64>, anchor: String, body: String, window: &mut Window, cx: &mut Context<Self>) {
        let input = cx.new(|cx| {
            let mut input = ComposerInput::new(LEAVE_A_COMMENT, cx).with_text_metrics(12.5, crate::composer::INPUT_LINE_HEIGHT);
            input.set_text(body, cx);
            input
        });
        let events = cx.subscribe(&input, |view: &mut Self, _, event, cx| match event {
            ComposerInputEvent::Submitted => view.save_draft(cx),
            ComposerInputEvent::Edited => cx.notify(),
            _ => {}
        });
        let focus = input.read(cx).focus_handle(cx);
        window.focus(&focus, cx);
        self.draft = Some(Draft { editing, anchor, input, focus, _events: events });
        cx.notify();
    }

    /// `onAddComment`, `onEditComment`: an empty body saves nothing.
    fn save_draft(&mut self, cx: &mut Context<Self>) {
        let Some(draft) = self.draft.as_ref() else {
            return;
        };
        let body = draft.input.read(cx).text().trim().to_owned();
        if body.is_empty() {
            return;
        }
        match draft.editing {
            Some(id) => {
                if let Some(comment) = self.comments.iter_mut().find(|c| c.id == id) {
                    comment.body = body;
                }
            }
            None => {
                let anchor = draft.anchor.clone();
                let line_number = spec_review::line_number(&self.review.spec.plan, &anchor);
                self.comments.push(Comment { id: self.next_comment, anchor_text: anchor, body, line_number });
                self.next_comment += 1;
            }
        }
        self.draft = None;
        cx.notify();
    }

    fn header(&self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let title = self
            .review
            .spec
            .title
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .unwrap_or(SPECIFICATION)
            .to_owned();
        let has_plan = !self.review.spec.plan.trim().is_empty();
        let button = |id: &'static str, glyph: &'static str, label: &'static str| {
            div()
                .id(id)
                .size(px(26.0))
                .flex()
                .flex_none()
                .items_center()
                .justify_center()
                .rounded(px(Theme::CONTROL_RADIUS))
                .cursor_pointer()
                .hover(|el| el.bg(theme.glass_hover()))
                .tooltip(widgets::text_tooltip(label))
                .child(icon(glyph).size(px(14.0)).text_color(theme.text_muted))
        };
        div()
            .h(px(40.0))
            .flex_none()
            .px(px(12.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .border_b_1()
            .border_color(theme.border)
            .child(icon(icons::DOCUMENT).size(px(14.0)).text_color(theme.text_muted))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(crate::typography::ui_rems(13.0))
                    .text_color(theme.text_muted)
                    .child(SharedString::from(title)),
            )
            .when(has_plan, |el| {
                el.child(
                    button("spec-download", icons::ARCHIVE_UP_MINIMALISTIC, DOWNLOAD_MARKDOWN)
                        .on_click(cx.listener(|view, _, _, cx| save_spec(view.review.spec.plan.clone(), None, cx))),
                )
            })
            .child(
                button("spec-close", icons::CLOSE, CLOSE_SPEC_REVIEW)
                    .on_click(cx.listener(|_, _, _, cx| cx.emit(SpecReviewEvent::Close))),
            )
            .into_any_element()
    }

    /// The selection's button (`comment`, `leaveACommentOnSelectedText`).
    fn selection_button(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.commenting() || self.draft.is_some() || !self.preview.read(cx).owns_selection() {
            return None;
        }
        let anchor = crate::markdown::selection::selected_text().map(|text| text.trim().to_owned()).filter(|t| !t.is_empty())?;
        Some(
            div()
                .id("spec-comment-selection")
                .absolute()
                .top(px(8.0))
                .right(px(16.0))
                .h(px(26.0))
                .px(px(8.0))
                .flex()
                .items_center()
                .gap(px(5.0))
                .rounded(px(Theme::CONTROL_RADIUS))
                .border_1()
                .border_color(theme.border)
                .bg(theme.composer_surface_bg())
                .cursor_pointer()
                .hover(|el| el.bg(theme.glass_hover()))
                .text_size(crate::typography::ui_rems(12.0))
                .tooltip(widgets::text_tooltip(LEAVE_COMMENT_ON_SELECTION))
                .on_click(cx.listener(move |view, _, window, cx| {
                    view.start_draft(None, anchor.clone(), String::new(), window, cx);
                }))
                .child(icon(icons::CHAT_ROUND_LINE).size(px(12.0)).text_color(theme.text_muted))
                .child(COMMENT)
                .into_any_element(),
        )
    }

    fn quote(text: &str, theme: &Theme) -> gpui::Div {
        div()
            .pl(px(8.0))
            .border_l_2()
            .border_color(theme.border)
            .truncate()
            .text_size(crate::typography::ui_rems(11.5))
            .text_color(theme.text_faint)
            .child(SharedString::from(text.split_whitespace().collect::<Vec<_>>().join(" ")))
    }

    fn comment_row(&self, comment: &Comment, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let id = comment.id;
        let (anchor, body) = (comment.anchor_text.clone(), comment.body.clone());
        let action = |key: String, glyph: &'static str, label: &'static str| {
            div()
                .id(SharedString::from(key))
                .size(px(22.0))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(5.0))
                .cursor_pointer()
                .hover(|el| el.bg(theme.glass_hover()))
                .tooltip(widgets::text_tooltip(label))
                .child(icon(glyph).size(px(12.0)).text_color(theme.text_muted))
        };
        div()
            .p(px(8.0))
            .flex()
            .flex_col()
            .gap(px(4.0))
            .rounded(px(8.0))
            .bg(theme.wash(0.04))
            .child(Self::quote(&comment.anchor_text, theme))
            .child(
                div()
                    .flex()
                    .items_start()
                    .gap(px(4.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_size(crate::typography::ui_rems(12.5))
                            .child(SharedString::from(comment.body.clone())),
                    )
                    .child(action(format!("spec-comment-edit-{id}"), icons::PEN, EDIT_COMMENT).on_click(cx.listener(
                        move |view, _, window, cx| {
                            view.start_draft(Some(id), anchor.clone(), body.clone(), window, cx);
                        },
                    )))
                    .child(action(format!("spec-comment-delete-{id}"), icons::CLOSE, DELETE_COMMENT).on_click(cx.listener(
                        move |view, _, _, cx| {
                            view.comments.retain(|c| c.id != id);
                            cx.notify();
                        },
                    ))),
            )
            .into_any_element()
    }

    fn draft_row(&self, draft: &Draft, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let empty = draft.input.read(cx).text().trim().is_empty();
        let button = |id: &'static str, glyph: &'static str, label: &'static str| {
            div()
                .id(id)
                .size(px(24.0))
                .flex()
                .flex_none()
                .items_center()
                .justify_center()
                .rounded(px(5.0))
                .cursor_pointer()
                .hover(|el| el.bg(theme.glass_hover()))
                .tooltip(widgets::text_tooltip(label))
                .child(icon(glyph).size(px(12.0)).text_color(theme.text_muted))
        };
        div()
            .id("spec-comment-draft")
            .p(px(8.0))
            .flex()
            .flex_col()
            .gap(px(6.0))
            .rounded(px(8.0))
            .border_1()
            .border_color(theme.border)
            .track_focus(&draft.focus)
            .on_key_down(cx.listener(|view, event: &gpui::KeyDownEvent, _, cx| {
                if event.keystroke.key == "escape" {
                    view.draft = None;
                    cx.notify();
                    cx.stop_propagation();
                }
            }))
            .child(Self::quote(&draft.anchor, theme))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .child(div().flex_1().min_w_0().text_size(crate::typography::ui_rems(12.5)).child(draft.input.clone()))
                    .child(button("spec-comment-cancel", icons::CLOSE, CANCEL_COMMENT).on_click(cx.listener(|view, _, _, cx| {
                        view.draft = None;
                        cx.notify();
                    })))
                    .when(!empty, |el| {
                        el.child(button("spec-comment-save", icons::CHECK, SAVE_COMMENT).on_click(cx.listener(|view, _, _, cx| {
                            view.save_draft(cx);
                        })))
                    }),
            )
            .into_any_element()
    }

    /// `QJl`: the level's bars; a click moves to the next one offered.
    fn autonomy_button(&self, level: Autonomy, offered: &[Autonomy], theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let bars: Vec<Autonomy> = offered.iter().copied().filter(|l| *l != Autonomy::Off).collect();
        let active = bars.iter().position(|l| *l == level).map_or(0, |at| at + 1);
        let next = spec_review::next_level(level, offered);
        let enabled = !self.submitting && offered.len() >= 2;
        div()
            .id("spec-review-autonomy")
            .h(px(28.0))
            .px(px(8.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .rounded(px(Theme::CONTROL_RADIUS))
            .border_1()
            .border_color(theme.border)
            .text_size(crate::typography::ui_rems(12.0))
            .tooltip(widgets::text_tooltip(spec_review::level_tooltip(level)))
            .when(enabled, |el| {
                el.cursor_pointer().hover(|el| el.bg(theme.glass_hover())).on_click(cx.listener(move |view, _, _, cx| {
                    view.autonomy = Some(next);
                    cx.notify();
                }))
            })
            .child(div().flex().items_end().gap(px(2.0)).children(bars.iter().enumerate().map(|(ix, _)| {
                div()
                    .w(px(3.0))
                    .h(px(5.0 + ix as f32 * 2.5))
                    .rounded(px(1.0))
                    .bg(if ix < active { theme.text } else { theme.wash(0.16) })
            })))
            .child(AUTONOMY)
            .into_any_element()
    }

    /// `zJl`'s menu: where the approved spec is built.
    fn approve_menu(&self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let savings = self.review.spec.context_savings_percent.map(|savings| format!("({savings:.0}% context savings)"));
        let row = |id: &'static str, glyph: &'static str, label: &'static str, description: &'static str, trailing: Option<String>, new_chat: bool| {
            div()
                .id(id)
                .p(px(8.0))
                .flex()
                .items_start()
                .gap(px(8.0))
                .rounded(px(Theme::CONTROL_RADIUS))
                .cursor_pointer()
                .hover(|el| el.bg(theme.glass_hover()))
                .on_click(cx.listener(move |view, _, _, cx| view.approve(new_chat, cx)))
                .child(icon(glyph).size(px(14.0)).text_color(theme.text_muted))
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .text_size(crate::typography::ui_rems(12.5))
                                .child(label)
                                .children(trailing.map(|text| {
                                    div()
                                        .text_size(crate::typography::ui_rems(11.0))
                                        .text_color(theme.text_faint)
                                        .child(SharedString::from(text))
                                })),
                        )
                        .child(div().text_size(crate::typography::ui_rems(11.5)).text_color(theme.text_muted).child(description)),
                )
        };
        crate::popover::popover_card(theme)
            .absolute()
            .bottom(px(52.0))
            .right(px(16.0))
            .w(px(300.0))
            .p(px(4.0))
            .flex()
            .flex_col()
            .child(row("spec-approve-here", icons::CHAT_ROUND_LINE, THIS_CHAT, THIS_CHAT_DESCRIPTION, None, false))
            .child(row("spec-approve-new", icons::DOCUMENT_ADD, NEW_CHAT, NEW_CHAT_DESCRIPTION, savings, true))
            .into_any_element()
    }

    /// The approval bar (`GJl`).
    fn approval_bar(&self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let options = &self.review.spec.options;
        let handoff = spec_review::handoff_offered(options);
        let offered = spec_review::levels(options, false);
        let level = spec_review::effective(self.chosen_autonomy(), &offered);
        let autonomy = offered.contains(&level).then(|| self.autonomy_button(level, &offered, theme, cx));
        let submitting = self.submitting;
        let approve_label = if self.starting_new_chat { STARTING_NEW_CHAT } else { APPROVE_SPEC };
        div()
            .flex_none()
            .px(px(16.0))
            .py(px(12.0))
            .flex()
            .flex_wrap()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .border_t_1()
            .border_color(theme.border)
            .child(div().flex().items_center().children(autonomy))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        div()
                            .id("spec-keep-iterating")
                            .h(px(28.0))
                            .px(px(10.0))
                            .flex()
                            .items_center()
                            .rounded(px(Theme::CONTROL_RADIUS))
                            .border_1()
                            .border_color(theme.border)
                            .text_size(crate::typography::ui_rems(12.5))
                            .when(submitting, |el| el.opacity(0.5))
                            .when(!submitting, |el| {
                                el.cursor_pointer()
                                    .hover(|el| el.bg(theme.glass_hover()))
                                    .on_click(cx.listener(|view, _, _, cx| view.keep_iterating(cx)))
                            })
                            .child(KEEP_ITERATING),
                    )
                    .child(
                        div()
                            .id("spec-review-approve")
                            .h(px(28.0))
                            .px(px(10.0))
                            .flex()
                            .items_center()
                            .gap(px(4.0))
                            .rounded(px(Theme::CONTROL_RADIUS))
                            .bg(theme.accent)
                            .text_color(theme.on_accent)
                            .text_size(crate::typography::ui_rems(12.5))
                            .when(submitting, |el| el.opacity(0.5))
                            .when(!submitting, |el| {
                                el.cursor_pointer().on_click(cx.listener(move |view, _, _, cx| {
                                    if handoff {
                                        view.approve_menu_open = !view.approve_menu_open;
                                        cx.notify();
                                    } else {
                                        view.approve(false, cx);
                                    }
                                }))
                            })
                            .child(approve_label)
                            .when(handoff, |el| {
                                el.child(icon(icons::ALT_ARROW_UP).size(px(10.0)).text_color(theme.on_accent))
                            }),
                    ),
            )
            .into_any_element()
    }

    /// `Zo`, when the refusal's comments didn't reach Droid.
    fn failure_bar(&self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let title = if self.submitting { SENDING_FEEDBACK } else { FEEDBACK_FAILED };
        let disabled = self.submitting;
        div()
            .flex_none()
            .m(px(16.0))
            .p(px(10.0))
            .flex()
            .items_center()
            .gap(px(10.0))
            .rounded(px(8.0))
            .bg(theme.wash(0.06))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(div().text_size(crate::typography::ui_rems(12.5)).child(title))
                    .child(div().text_size(crate::typography::ui_rems(12.0)).text_color(theme.text_muted).child(COMMENTS_KEPT)),
            )
            .child(
                div()
                    .id("spec-retry-feedback")
                    .h(px(28.0))
                    .px(px(10.0))
                    .flex()
                    .flex_none()
                    .items_center()
                    .rounded(px(Theme::CONTROL_RADIUS))
                    .border_1()
                    .border_color(theme.border)
                    .text_size(crate::typography::ui_rems(12.5))
                    .when(disabled, |el| el.opacity(0.5))
                    .when(!disabled, |el| {
                        el.cursor_pointer()
                            .hover(|el| el.bg(theme.glass_hover()))
                            .on_click(cx.listener(|view, _, _, cx| view.send_feedback(cx)))
                    })
                    .child(RETRY_FEEDBACK),
            )
            .into_any_element()
    }
}

/// `dge`, or the saved file itself (`Etl`'s `j`), wherever the person says
/// (deviation 87).
fn save_spec(plan: String, saved: Option<String>, cx: &mut gpui::App) {
    let name = saved
        .as_deref()
        .and_then(|path| std::path::Path::new(path).file_name())
        .and_then(|name| name.to_str())
        .unwrap_or(FILE_NAME)
        .to_owned();
    let chosen = cx.prompt_for_new_path(&super::shared_files_view::dirs_downloads(), Some(&name));
    cx.background_executor()
        .spawn(async move {
            let Ok(Ok(Some(path))) = chosen.await else {
                return;
            };
            let written = match saved {
                Some(saved) => std::fs::copy(saved, &path).map(|_| ()),
                None => std::fs::write(&path, plan),
            };
            if let Err(error) = written {
                tracing::warn!(?error, "could not save a spec");
            }
        })
        .detach();
}

impl Render for SpecReviewView {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::of(cx).clone();
        let pending = self.pending();
        let has_plan = !self.review.spec.plan.trim().is_empty();
        let header = self.header(&theme, cx);
        let selection = self.selection_button(&theme, cx);
        let commenting = self.commenting();
        let comments: Vec<AnyElement> = self
            .comments
            .clone()
            .iter()
            .filter(|comment| commenting && self.draft.as_ref().is_none_or(|draft| draft.editing != Some(comment.id)))
            .map(|comment| self.comment_row(comment, &theme, cx))
            .collect();
        let draft = self.draft.as_ref().filter(|_| commenting).map(|draft| self.draft_row(draft, &theme, cx));
        let has_notes = !comments.is_empty() || draft.is_some();
        // `showApprovalBar: u ? !1 : l || isPendingApproval`.
        let bar = if self.feedback_unsent {
            Some(self.failure_bar(&theme, cx))
        } else if pending || self.submitting {
            Some(self.approval_bar(&theme, cx))
        } else {
            None
        };
        let menu = (pending && self.approve_menu_open && !self.submitting).then(|| self.approve_menu(&theme, cx));
        div()
            .relative()
            .size_full()
            .flex()
            .flex_col()
            .child(header)
            .child(
                div()
                    .relative()
                    .flex_1()
                    .min_h_0()
                    // A drag that ends over the spec can leave a selection.
                    .on_mouse_up(gpui::MouseButton::Left, cx.listener(|_, _, _, cx| cx.notify()))
                    .map(|el| {
                        if has_plan {
                            el.child(self.preview.clone())
                        } else {
                            el.child(
                                div()
                                    .pt(px(48.0))
                                    .flex()
                                    .justify_center()
                                    .text_size(crate::typography::ui_rems(13.0))
                                    .text_color(theme.text_muted)
                                    .child(NO_SPEC_CONTENT),
                            )
                        }
                    })
                    .children(selection),
            )
            .when(has_notes, |el| {
                el.child(
                    div()
                        .id("spec-comments")
                        .flex_none()
                        .max_h(px(220.0))
                        .overflow_y_scroll()
                        .px(px(16.0))
                        .py(px(8.0))
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        .border_t_1()
                        .border_color(theme.border)
                        .children(comments)
                        .children(draft),
                )
            })
            .children(bar)
            .children(menu)
    }
}

/// The transcript's card for a spec (`Etl`): its title and where it stands;
/// a click opens it here.
pub fn card(
    id: SharedString,
    card: &super::spec_review::Card,
    on_open: impl Fn(&gpui::ClickEvent, &mut Window, &mut gpui::App) + 'static,
    theme: &Theme,
) -> AnyElement {
    let openable = !card.plan.trim().is_empty();
    let awaiting = card.state == super::spec_review::CardState::AwaitingReview;
    // `Prt`: the "Open in" menu's other places, as this row's own buttons.
    let action = |key: &str, glyph: &'static str, label: &'static str| {
        div()
            .id(SharedString::from(format!("{id}-{key}")))
            .size(px(24.0))
            .flex()
            .flex_none()
            .items_center()
            .justify_center()
            .rounded(px(Theme::CONTROL_RADIUS))
            .cursor_pointer()
            .hover(|el| el.bg(theme.glass_hover()))
            .tooltip(widgets::text_tooltip(label))
            .child(icon(glyph).size(px(13.0)).text_color(theme.text_muted))
    };
    let (plan, saved) = (card.plan.clone(), card.saved_file.clone());
    let download = openable.then(|| {
        action("download", icons::ARCHIVE_UP_MINIMALISTIC, DOWNLOAD).on_click(move |_, _, cx| {
            cx.stop_propagation();
            save_spec(plan.clone(), saved.clone(), cx);
        })
    });
    let saved_actions = card.saved_file.clone().map(|path| {
        let reveal = path.clone();
        [
            action("default-app", icons::ARROW_UP_RIGHT, DEFAULT_APP).on_click(move |_, _, cx| {
                cx.stop_propagation();
                cx.open_with_system(std::path::Path::new(&path));
            }),
            action("folder", icons::FOLDER, REVEAL).on_click(move |_, _, cx| {
                cx.stop_propagation();
                cx.reveal_path(std::path::Path::new(&reveal));
            }),
        ]
    });
    div()
        .id(id)
        .w_full()
        .min_h(px(44.0))
        .px(px(10.0))
        .py(px(6.0))
        .flex()
        .items_center()
        .gap(px(10.0))
        .rounded(px(8.0))
        .border_1()
        .border_color(theme.border)
        .when(openable, |el| el.cursor_pointer().hover(|el| el.bg(theme.glass_hover())).on_click(on_open))
        .child(icon(icons::DOCUMENT).size(px(16.0)).text_color(theme.text_muted))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .child(
                    div()
                        .truncate()
                        .text_size(crate::typography::ui_rems(13.0))
                        .font_weight(gpui::FontWeight::MEDIUM)
                        .child(SharedString::from(card.title.clone())),
                )
                .child(
                    div()
                        .text_size(crate::typography::ui_rems(11.5))
                        .text_color(if awaiting { theme.text } else { theme.text_muted })
                        .child(card.state.word()),
                ),
        )
        .children(download)
        .children(saved_actions.into_iter().flatten())
        .into_any_element()
}

