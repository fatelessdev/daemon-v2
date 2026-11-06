//! The Plan tab: a spec to review, as the Factory desktop app's panel shows it
//! (`ZJl`, `GJl`, `zJl`, R:539898-540570; `Plu`, R:900950; words
//! `specReviewPanel`, `specReviewApprovalBar`, `specMarkdownReviewer`,
//! I:12825-12870), drawn in Zeron's language. What it decides is in
//! [`super::spec_review`]; Droid hears through the same answer its question
//! takes (`RespondInput`).
//!
//! - The spec renders through Zeron's Markdown preview; selected text takes a
//!   comment (`Qco`, R:435507): a bar floats over the selection, the text stays
//!   marked, and the comment's card sits beside it in the margin
//!   ([`super::spec_comment_rail`]), kept until Droid hears it.
//! - "Keep iterating" refuses the spec and sends the comments as a message,
//!   and only that message is retried; "Approve Spec" answers with the
//!   comments, in this chat or a new one, and a failure stays on its bar
//!   (`Plu`, R:900965).
//! - A spec no longer pending shows without its comments or approval bar
//!   (`allowComments`, R:540283).
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use gpui::{
    AnyElement, AppContext as _, Bounds, Context, CursorStyle, Entity, EventEmitter, FocusHandle, Focusable as _, Hsla,
    InteractiveElement, IntoElement, ParentElement, Pixels, Point, Render, SharedString, StatefulInteractiveElement,
    Styled, Task, Window, canvas, div, prelude::FluentBuilder, px,
};
use zeron_harness::droid::SpecRequest;
use zeron_doc::SessionCommandPayload;
use zeron_proto::droid_session::{Autonomy, DroidSessionAction};
use zeron_rpc::methods;

use super::spec_comment_rail::{self as rail, DRAFT};
use super::spec_review::{self, Comment};
use crate::composer::{ComposerInput, ComposerInputEvent};
use crate::files::markdown_preview::MarkdownPreview;
use crate::icons::{self, icon};
use crate::markdown::{marks, render as markdown_render, selection};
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
const ADD_COMMENT: &str = "Add comment";
const LEAVE_COMMENT_ON_SELECTION: &str = "Leave a comment on the selected text";
const LEAVE_A_COMMENT: &str = "Leave a comment...";
const CANCEL_COMMENT: &str = "Cancel comment (Esc)";
const SAVE_COMMENT: &str = "Save comment (Enter)";
const DELETE_COMMENT: &str = "Delete comment";
const NO_SPEC_CONTENT: &str = "No spec content.";
const FILE_NAME: &str = "specification.md";
// `chat.v3DeliverableCard`.
const DOWNLOAD: &str = "Download";
const DEFAULT_APP: &str = "Default App";
// `Prt`.
const REVEAL: &str = if cfg!(target_os = "macos") { "Finder" } else { "File Explorer" };
/// The header's height: the selection's bar may float up over it, not past it.
const HEADER_HEIGHT: f32 = 40.0;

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

/// A new comment being written, on the text it marks.
struct Draft {
    anchor: String,
    spans: Vec<selection::Span>,
    input: Entity<ComposerInput>,
    focus: FocusHandle,
    _events: gpui::Subscription,
}

/// A saved comment's card: its text's place and its body, edited in place.
struct Card {
    id: u64,
    spans: Vec<selection::Span>,
    input: Entity<ComposerInput>,
    focus: FocusHandle,
    _events: gpui::Subscription,
}

/// Where the last paint put things, from the top left of the spec's area.
#[derive(Clone, Debug, Default, PartialEq)]
struct RailLayout {
    /// The cards whose text is painted, placed.
    cards: Vec<(u64, f32)>,
    /// The selection's bar: the middle of its bottom edge's width, and its top.
    bar: Option<(f32, f32)>,
    room_below: f32,
}

pub struct SpecReviewView {
    state: Entity<AppState>,
    review: Review,
    preview: Entity<MarkdownPreview>,
    comments: Vec<Comment>,
    cards: Vec<Card>,
    next_comment: u64,
    draft: Option<Draft>,
    /// `x`: the comment the pointer last picked, on its card or its text.
    picked: Option<u64>,
    /// The pointer is on commented text, which takes a click.
    over_commented_text: bool,
    layout: Rc<RefCell<RailLayout>>,
    /// `L`: each card's measured height.
    heights: Rc<RefCell<HashMap<u64, f32>>>,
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
        let scope = preview.read(cx).scope().to_owned();
        cx.on_release(move |_, _| marks::clear(&scope)).detach();
        Self {
            state,
            review,
            preview,
            comments: Vec::new(),
            cards: Vec::new(),
            next_comment: 1,
            draft: None,
            picked: None,
            over_commented_text: false,
            layout: Rc::default(),
            heights: Rc::default(),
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

    /// `J`: the selection becomes a draft, its text staying marked.
    fn start_draft(&mut self, anchor: String, window: &mut Window, cx: &mut Context<Self>) {
        let spans = selection::selected_spans();
        selection::clear();
        let input = cx.new(|cx| ComposerInput::new(LEAVE_A_COMMENT, cx).with_text_metrics(12.5, crate::composer::INPUT_LINE_HEIGHT));
        let events = cx.subscribe_in(&input, window, |view: &mut Self, _, event, window, cx| match event {
            ComposerInputEvent::Submitted => view.save_draft(window, cx),
            ComposerInputEvent::Edited => cx.notify(),
            _ => {}
        });
        let focus = input.read(cx).focus_handle(cx);
        window.focus(&focus, cx);
        self.draft = Some(Draft { anchor, spans, input, focus, _events: events });
        cx.notify();
    }

    /// `K`.
    fn cancel_draft(&mut self, cx: &mut Context<Self>) {
        self.draft = None;
        self.heights.borrow_mut().remove(&DRAFT);
        cx.notify();
    }

    /// `ee`: an empty body saves nothing.
    fn save_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(draft) = self.draft.as_ref() else {
            return;
        };
        let body = draft.input.read(cx).text().trim().to_owned();
        if body.is_empty() {
            return;
        }
        let Some(draft) = self.draft.take() else {
            return;
        };
        self.heights.borrow_mut().remove(&DRAFT);
        let id = self.next_comment;
        self.next_comment += 1;
        let line_number = spec_review::line_number(&self.review.spec.plan, &draft.anchor);
        self.comments.push(Comment { id, anchor_text: draft.anchor, body: body.clone(), line_number });
        let card = self.card(id, draft.spans, body, window, cx);
        self.cards.push(card);
        cx.notify();
    }

    /// A card's body is the comment: what's typed there is what Droid hears
    /// (`onEditComment`), and Enter makes a new line, as in Factory's textarea.
    fn card(&mut self, id: u64, spans: Vec<selection::Span>, body: String, window: &mut Window, cx: &mut Context<Self>) -> Card {
        let input = cx.new(|cx| {
            let mut input = ComposerInput::new(LEAVE_A_COMMENT, cx).with_text_metrics(12.5, crate::composer::INPUT_LINE_HEIGHT);
            input.set_text(body, cx);
            input
        });
        let events = cx.subscribe_in(&input, window, move |view: &mut Self, input, event, window, cx| match event {
            ComposerInputEvent::Edited => {
                let body = input.read(cx).text().to_owned();
                if let Some(comment) = view.comments.iter_mut().find(|comment| comment.id == id) {
                    comment.body = body;
                }
                cx.notify();
            }
            ComposerInputEvent::Submitted => input.update(cx, |input, cx| input.insert_newline(window, cx)),
            _ => {}
        });
        let focus = input.read(cx).focus_handle(cx);
        Card { id, spans, input, focus, _events: events }
    }

    /// `te`.
    fn delete_comment(&mut self, id: u64, cx: &mut Context<Self>) {
        self.comments.retain(|comment| comment.id != id);
        self.cards.retain(|card| card.id != id);
        self.heights.borrow_mut().remove(&id);
        if self.picked == Some(id) {
            self.picked = None;
        }
        cx.notify();
    }

    /// The comment whose text is under the pointer: the earliest, when comments
    /// overlap (`data-comment-id-primary`).
    fn comment_at(&self, position: Point<Pixels>, cx: &gpui::App) -> Option<u64> {
        if !self.commenting() || self.cards.is_empty() {
            return None;
        }
        let (key, ix) = markdown_render::text_at(self.preview.read(cx).scope(), position)?;
        let on_text = |card: &&Card| card.spans.iter().any(|span| span.key == key && span.range.contains(&ix));
        self.cards.iter().find(on_text).map(|card| card.id)
    }

    /// What the spec shows marked, while comments are open.
    fn show_marks(&self, theme: &crate::theme::Theme, cx: &gpui::App) {
        let preview = self.preview.read(cx);
        if !self.commenting() {
            marks::clear(preview.scope());
            return;
        }
        let spans = self.cards.iter().flat_map(|card| &card.spans).chain(self.draft.iter().flat_map(|draft| &draft.spans));
        let shown = spans.map(|span| marks::Mark { key: span.key.clone(), range: span.range.clone() }).collect();
        let style = marks::Style { wash: Hsla { a: 0.18, ..theme.accent }, line: theme.accent };
        marks::set(preview.scope(), shown, style);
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

    /// `wpl`: the bar floating over the selection. Pressing it keeps the
    /// selection (`onMouseDown: preventDefault`), so the press itself takes the
    /// comment.
    fn selection_bar(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.commenting() || self.draft.is_some() || !self.preview.read(cx).owns_selection() {
            return None;
        }
        let (x, y) = self.layout.borrow().bar?;
        let anchor = selection::selected_text().map(|text| text.trim().to_owned()).filter(|t| !t.is_empty())?;
        Some(
            div()
                .absolute()
                .left(px(x))
                .top(px(y))
                .w(px(0.0))
                .flex()
                .justify_center()
                .child(
                    crate::popover::popover_card(theme)
                        .flex_none()
                        .p(px(4.0))
                        .on_mouse_down(gpui::MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .child(
                            div()
                                .id("spec-toolbar-add-comment")
                                .h(px(26.0))
                                .px(px(8.0))
                                .flex()
                                .items_center()
                                .gap(px(5.0))
                                .rounded(px(Theme::CONTROL_RADIUS))
                                .cursor_pointer()
                                .hover(|el| el.bg(theme.glass_hover()))
                                .text_size(crate::typography::ui_rems(12.0))
                                .whitespace_nowrap()
                                .tooltip(widgets::text_tooltip(LEAVE_COMMENT_ON_SELECTION))
                                .on_mouse_down(
                                    gpui::MouseButton::Left,
                                    cx.listener(move |view, _, window, cx| {
                                        cx.stop_propagation();
                                        view.start_draft(anchor.clone(), window, cx);
                                    }),
                                )
                                .child(icon(icons::CHAT_ROUND_LINE).size(px(12.0)).text_color(theme.text_muted))
                                .child(ADD_COMMENT),
                        ),
                )
                .into_any_element(),
        )
    }

    /// A card in the rail (`rQn`), measuring itself for the stack.
    fn card_shell(&self, id: u64, top: f32, active: bool, theme: &Theme) -> gpui::Stateful<gpui::Div> {
        let heights = self.heights.clone();
        div()
            .id(SharedString::from(format!("spec-comment-card-{id}")))
            .absolute()
            .left_0()
            .right_0()
            .top(px(top))
            .px(px(12.0))
            .py(px(8.0))
            .rounded(px(8.0))
            .bg(theme.composer_surface_bg())
            .border_1()
            .border_color(if active { theme.border_strong } else { theme.border })
            .hover(|el| el.border_color(theme.border_strong))
            .text_size(crate::typography::ui_rems(12.5))
            .child(
                canvas(
                    move |bounds, _, _| {
                        heights.borrow_mut().insert(id, f32::from(bounds.size.height));
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .size_full(),
            )
    }

    /// A saved comment's card: its body in place, and its delete on the card
    /// that's picked, hovered or being typed in (`ae`).
    fn comment_card(&self, card: &Card, top: f32, window: &Window, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let id = card.id;
        let active = self.picked == Some(id) || card.focus.is_focused(window);
        self.card_shell(id, top, active, theme)
            .on_hover(cx.listener(move |view, hovered: &bool, _, cx| {
                if *hovered {
                    view.picked = Some(id);
                } else if view.picked == Some(id) {
                    view.picked = None;
                }
                cx.notify();
            }))
            .child(div().pr(px(26.0)).child(card.input.clone()))
            .when(active, |el| {
                el.child(
                    div()
                        .id(SharedString::from(format!("spec-comment-delete-{id}")))
                        .absolute()
                        .top(px(4.0))
                        .right(px(4.0))
                        .size(px(22.0))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(5.0))
                        .cursor_pointer()
                        .hover(|el| el.bg(theme.glass_hover()))
                        .tooltip(widgets::text_tooltip(DELETE_COMMENT))
                        .on_click(cx.listener(move |view, _, _, cx| view.delete_comment(id, cx)))
                        .child(icon(icons::CLOSE).size(px(12.0)).text_color(theme.text_muted)),
                )
            })
            .into_any_element()
    }

    /// The draft's card: Enter saves, Esc cancels.
    fn draft_card(&self, draft: &Draft, top: f32, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let empty = draft.input.read(cx).text().trim().is_empty();
        let cancel = div()
            .id("spec-comment-cancel")
            .size(px(24.0))
            .flex()
            .flex_none()
            .items_center()
            .justify_center()
            .rounded(px(5.0))
            .cursor_pointer()
            .hover(|el| el.bg(theme.glass_hover()))
            .tooltip(widgets::text_tooltip(CANCEL_COMMENT))
            .on_click(cx.listener(|view, _, _, cx| view.cancel_draft(cx)))
            .child(icon(icons::CLOSE).size(px(12.0)).text_color(theme.text_muted));
        let save = div()
            .id("spec-comment-save")
            .size(px(24.0))
            .flex()
            .flex_none()
            .items_center()
            .justify_center()
            .rounded(px(5.0))
            .bg(theme.accent)
            .tooltip(widgets::text_tooltip(SAVE_COMMENT))
            .child(icon(icons::ALT_ARROW_RIGHT).size(px(12.0)).text_color(theme.on_accent))
            .when(empty, |el| el.opacity(0.5))
            .when(!empty, |el| {
                el.cursor_pointer().on_click(cx.listener(|view, _, window, cx| view.save_draft(window, cx)))
            });
        self.card_shell(DRAFT, top, true, theme)
            .track_focus(&draft.focus)
            .on_key_down(cx.listener(|view, event: &gpui::KeyDownEvent, _, cx| {
                if event.keystroke.key == "escape" {
                    view.cancel_draft(cx);
                    cx.stop_propagation();
                }
            }))
            .child(draft.input.clone())
            .child(div().mt(px(4.0)).flex().justify_end().gap(px(4.0)).child(cancel).child(save))
            .into_any_element()
    }

    /// `he`: run after the spec has painted, reading where its text landed. A
    /// change draws again, as Factory's next animation frame does.
    fn tracker(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let mut spans: Vec<(u64, Vec<selection::Span>)> = self.cards.iter().map(|card| (card.id, card.spans.clone())).collect();
        spans.extend(self.draft.iter().map(|draft| (DRAFT, draft.spans.clone())));
        if !self.commenting() {
            spans.clear();
        }
        let wants_bar = self.commenting() && self.draft.is_none();
        let preview = self.preview.clone();
        let (stored, heights) = (self.layout.clone(), self.heights.clone());
        let over_commented_text = self.over_commented_text;
        let view = cx.weak_entity();
        canvas(
            |bounds, _, _| bounds,
            move |_, bounds, window, cx| {
                if over_commented_text {
                    window.set_window_cursor_style(CursorStyle::PointingHand);
                }
                let bar = wants_bar && preview.read(cx).owns_selection();
                let measured = measure(bounds, &spans, &heights.borrow(), bar);
                if *stored.borrow() == measured {
                    return;
                }
                let room_below = measured.room_below;
                *stored.borrow_mut() = measured;
                let view = view.clone();
                cx.defer(move |cx| {
                    let _ = view.update(cx, |view, cx| {
                        view.preview.update(cx, |preview, cx| preview.set_bottom_room(room_below, cx));
                        cx.notify();
                    });
                });
            },
        )
        .absolute()
        .size_full()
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

/// Where the cards and the selection's bar go, from where the spec's text was
/// last painted. A card's text is its first painted line; a card with none
/// isn't placed, except the draft, which waits in view.
fn measure(body: Bounds<Pixels>, spans: &[(u64, Vec<selection::Span>)], heights: &HashMap<u64, f32>, bar: bool) -> RailLayout {
    let natural: Vec<(u64, f32)> = spans
        .iter()
        .filter_map(|(id, spans)| {
            let top = spans
                .iter()
                .find_map(|span| markdown_render::painted_rects(&span.key, &span.range).first().map(|rect| f32::from(rect.top() - body.top())));
            top.or((*id == DRAFT).then_some(rail::DRAFT_PINNED_TOP)).map(|top| (*id, top))
        })
        .collect();
    let ids: Vec<u64> = spans.iter().map(|(id, _)| *id).collect();
    let bar = bar.then(|| selection_bar_place(body)).flatten();
    RailLayout { cards: rail::stack(&natural, heights), bar, room_below: rail::room_below(&ids, heights) }
}

/// `A`: over the middle of the selection's painted lines, kept on the panel.
fn selection_bar_place(body: Bounds<Pixels>) -> Option<(f32, f32)> {
    let rects: Vec<_> = selection::selected_spans()
        .iter()
        .flat_map(|span| markdown_render::painted_rects(&span.key, &span.range))
        .collect();
    let top = rects.iter().map(|rect| rect.top()).min()?;
    let left = rects.iter().map(|rect| rect.left()).min()?;
    let right = rects.iter().map(|rect| rect.right()).max()?;
    let y = f32::from(top - body.top()) - rail::BAR_ABOVE;
    Some((f32::from((left + right) / 2.0 - body.left()), y.max(8.0 - HEADER_HEIGHT)))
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
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::of(cx).clone();
        let pending = self.pending();
        let has_plan = !self.review.spec.plan.trim().is_empty();
        let header = self.header(&theme, cx);
        self.show_marks(&theme, cx);
        let bar_over_selection = self.selection_bar(&theme, cx);
        let tracker = self.tracker(cx);
        // `ie`.
        let rail_open = self.commenting() && (!self.comments.is_empty() || self.draft.is_some());
        let placed = self.layout.borrow().cards.clone();
        let cards: Vec<AnyElement> = placed
            .iter()
            .filter(|_| rail_open)
            .filter_map(|(id, top)| {
                if *id == DRAFT {
                    return self.draft.as_ref().map(|draft| self.draft_card(draft, *top, &theme, cx));
                }
                let card = self.cards.iter().find(|card| card.id == *id)?;
                Some(self.comment_card(card, *top, window, &theme, cx))
            })
            .collect();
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
                            el.child(
                                div()
                                    .size_full()
                                    // The spec's own gutter counts toward `$hasRail`'s padding.
                                    .when(rail_open, |el| el.pr(px(rail::WIDTH + rail::GAP)))
                                    // `onMouseDown`: its text picks a comment, anywhere else lets go.
                                    .on_mouse_down(
                                        gpui::MouseButton::Left,
                                        cx.listener(|view, event: &gpui::MouseDownEvent, _, cx| {
                                            view.picked = view.comment_at(event.position, cx);
                                            cx.notify();
                                        }),
                                    )
                                    .on_mouse_move(cx.listener(|view, event: &gpui::MouseMoveEvent, _, cx| {
                                        let over = view.comment_at(event.position, cx).is_some();
                                        if over != view.over_commented_text {
                                            view.over_commented_text = over;
                                            cx.notify();
                                        }
                                    }))
                                    .child(self.preview.clone()),
                            )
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
                    .when(rail_open, |el| {
                        el.child(
                            div()
                                .id("spec-comments-column")
                                .absolute()
                                .top_0()
                                .bottom_0()
                                .right(px(rail::EDGE))
                                .w(px(rail::WIDTH))
                                .overflow_hidden()
                                .on_scroll_wheel(cx.listener(|view, event: &gpui::ScrollWheelEvent, window, cx| {
                                    view.preview.update(cx, |preview, cx| preview.scroll_wheel(event, window, cx));
                                }))
                                .children(cards),
                        )
                    })
                    .child(tracker)
                    .children(bar_over_selection),
            )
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
    // `Prt`'s "Open in" places as Zeron's one-click icon buttons, like the
    // Changes file header's (deviation 89, the user's call: better UX, close
    // to Zeron).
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

#[cfg(test)]
mod margin_tests {
    use std::time::Duration;

    use gpui::{TestAppContext, VisualTestContext};

    use super::*;
    use crate::settings::UiSettings;

    const PLAN: &str = "# Title

First paragraph of words.

Second paragraph.
";

    fn review() -> Review {
        Review {
            chat_id: "chat".into(),
            session: None,
            question: Some(PendingQuestion { request_id: "request".into(), question_id: "question".into() }),
            spec: SpecRequest { plan: PLAN.into(), title: None, context_savings_percent: None, options: Vec::new() },
        }
    }

    fn settle(cx: &mut VisualTestContext) {
        // The preview's parse waits on a timer that starts once its task runs.
        cx.run_until_parked();
        cx.executor().advance_clock(Duration::from_secs(1));
        for _ in 0..3 {
            cx.run_until_parked();
            cx.update(|window, cx| {
                window.refresh();
                let _ = window.draw(cx);
            });
        }
        cx.run_until_parked();
    }

    #[gpui::test]
    fn a_comment_marks_its_text_and_sits_beside_it(cx: &mut TestAppContext) {
        let _selection = selection::test_state_lock();
        let settings = tempfile::tempdir().unwrap();
        cx.update(|cx| {
            crate::settings::init(UiSettings::default(), settings.path(), cx);
            cx.set_global(Theme::dark());
        });
        let state = cx.new(|_| AppState::new());
        let (view, cx) = cx.add_window_view(|_, cx| SpecReviewView::new(state, review(), Autonomy::Off, cx));
        settle(cx);

        // Select "First" in the paragraph, the document's second block.
        let scope = view.read_with(cx, |view, cx| view.preview.read(cx).scope().to_owned());
        let first = markdown_render::selection_test_position("First") + gpui::point(px(1.0), px(1.0));
        let (key, _) = markdown_render::text_at(&scope, first).expect("the paragraph is painted");
        selection::begin_with_span(&key, "First paragraph of words.", 0..5);
        selection::end_active_drag();
        settle(cx);
        let bar = view.read_with(cx, |view, _| view.layout.borrow().bar);
        assert!(bar.is_some(), "the bar floats over the selection");
        assert!(view.read_with(cx, |view, _| view.layout.borrow().cards.is_empty()));

        // The bar's press: a draft on the marked text, the selection let go.
        cx.update(|window, cx| view.update(cx, |view, cx| view.start_draft("First".into(), window, cx)));
        assert_eq!(selection::selected_text(), None);
        settle(cx);
        assert_eq!(marks::on(&key).map(|(ranges, _)| ranges), Some(vec![0..5]));
        let beside_text = |view: &SpecReviewView| view.layout.borrow().cards.first().copied();
        let (slot, draft_top) = view.read_with(cx, |view, _| beside_text(view)).expect("the draft has a card");
        assert_eq!(slot, DRAFT);
        assert_ne!(draft_top, rail::DRAFT_PINNED_TOP, "the draft sits at its text");
        assert!(view.read_with(cx, |view, _| view.layout.borrow().bar.is_none()));

        // An empty draft saves nothing; a written one becomes a card in its place.
        cx.update(|window, cx| view.update(cx, |view, cx| view.save_draft(window, cx)));
        assert!(view.read_with(cx, |view, _| view.draft.is_some()));
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                let input = view.draft.as_ref().unwrap().input.clone();
                input.update(cx, |input, cx| input.set_text("Too vague", cx));
                view.save_draft(window, cx);
            })
        });
        settle(cx);
        let (id, top) = view.read_with(cx, |view, _| beside_text(view)).expect("the comment has a card");
        assert_eq!((id, top), (1, draft_top));
        assert_eq!(view.read_with(cx, |view, _| view.feedback()), Some("> First (@line:3)
Too vague".to_owned()));

        // Its body is the comment.
        view.update(cx, |view, cx| {
            let input = view.cards[0].input.clone();
            input.update(cx, |input, cx| input.set_text("Say more", cx));
        });
        cx.run_until_parked();
        assert_eq!(view.read_with(cx, |view, _| view.comments[0].body.clone()), "Say more");

        // Its text picks it; other text doesn't.
        let rect = markdown_render::painted_rects(&key, &(0..5)).remove(0);
        assert_eq!(view.read_with(cx, |view, cx| view.comment_at(rect.center(), cx)), Some(1));
        let other = markdown_render::painted_rects(&key, &(6..15)).remove(0);
        assert_eq!(view.read_with(cx, |view, cx| view.comment_at(other.center(), cx)), None);

        // Deleted, it leaves its card, its mark and the room under the spec.
        view.update(cx, |view, cx| view.delete_comment(1, cx));
        settle(cx);
        assert!(marks::on(&key).is_none());
        assert_eq!(view.read_with(cx, |view, _| view.layout.borrow().clone()), RailLayout::default());
    }
}
