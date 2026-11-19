//! Harness mode: the composer footer's OpenCode Go ring (deviation 109).
//! While a Droid chat runs on a custom model whose base URL is OpenCode Go's,
//! the ring reads the most-used window of the Go allowance (5 hours, weekly,
//! monthly), and clicking it opens the three meters. It sits beside the
//! account and context rings and draws the way they do.
use std::time::{Duration, Instant};

use gpui::{Context, Entity, IntoElement, Render, Task, Window, div, prelude::*, px};
use serde_json::{Value, json};
use zeron_proto::HarnessId;
use zeron_rpc::methods;

use super::custom_model_form::{self as form, Summary};
use super::custom_models_page::go_windows;
use crate::popover;
use crate::settings::accounts::{UsageLevel, render_usage_meter, usage_color, usage_level, usage_resets};
use crate::state::AppState;
use crate::theme::Theme;

/// Usage moves as turns run; the engine also answers repeats from its cache.
const POLL_INTERVAL: Duration = Duration::from_secs(5 * 60);
/// A model the list doesn't know yet re-reads it at most this often.
const LIST_MIN_INTERVAL: Duration = Duration::from_secs(30);

pub struct GoUsageRing {
    state: Entity<AppState>,
    model: Option<String>,
    /// The picker ids of the custom models that run on OpenCode Go.
    go_models: Option<Vec<String>>,
    listed_at: Option<Instant>,
    usage: Option<Value>,
    popup: popover::Popup<()>,
    _list: Option<Task<()>>,
    _usage: Option<Task<()>>,
    _poll: Task<()>,
}

impl GoUsageRing {
    pub fn new(state: Entity<AppState>, cx: &mut Context<Self>) -> Self {
        let poll = cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(POLL_INTERVAL).await;
                if this.update(cx, |ring, cx| if ring.on_go() { ring.load_usage(cx) }).is_err() {
                    break;
                }
            }
        });
        Self {
            state,
            model: None,
            go_models: None,
            listed_at: None,
            usage: None,
            popup: popover::Popup::default(),
            _list: None,
            _usage: None,
            _poll: poll,
        }
    }

    /// Point at the composer's harness and model; cheap enough every render.
    pub fn track(&mut self, harness: Option<HarnessId>, model: Option<String>, cx: &mut Context<Self>) {
        let model = model.filter(|m| harness == Some(HarnessId::Droid) && m.starts_with("custom:"));
        if self.model == model {
            return;
        }
        self.model = model;
        let known = self.go_models.as_ref().is_some_and(|ids| self.model.as_ref().is_some_and(|m| ids.contains(m)));
        if self.model.is_some() && !known && self.listed_at.is_none_or(|at| at.elapsed() >= LIST_MIN_INTERVAL) {
            self.load_list(cx);
        } else if self.on_go() {
            self.load_usage(cx);
        }
    }

    fn on_go(&self) -> bool {
        match (&self.model, &self.go_models) {
            (Some(model), Some(ids)) => ids.contains(model),
            _ => false,
        }
    }

    fn load_list(&mut self, cx: &mut Context<Self>) {
        let Some(engine) = self.state.read(cx).engine().cloned() else { return };
        self.listed_at = Some(Instant::now());
        self._list = Some(cx.spawn(async move |this, cx| {
            let answer = engine
                .client()
                .call(
                    methods::DROID_DAEMON_CALL,
                    json!({ "method": "daemon.list_custom_models", "params": {} }),
                )
                .await;
            this.update(cx, |ring, cx| {
                if let Ok(answer) = answer {
                    let rows: Vec<Summary> =
                        answer["models"].as_array().into_iter().flatten().filter_map(Summary::from_value).collect();
                    let ids = form::picker_ids(&rows);
                    ring.go_models = Some(
                        rows.iter()
                            .zip(ids)
                            .filter(|(row, _)| row.base_url.as_deref().is_some_and(zeron_harness::droid::opencode::is_go_base_url))
                            .map(|(_, id)| id)
                            .collect(),
                    );
                }
                if ring.on_go() {
                    ring.load_usage(cx);
                }
                cx.notify();
            })
            .ok();
        }));
    }

    fn load_usage(&mut self, cx: &mut Context<Self>) {
        let Some(engine) = self.state.read(cx).engine().cloned() else { return };
        self._usage = Some(cx.spawn(async move |this, cx| {
            let answer = engine.client().call(methods::OPENCODE_GO_USAGE, json!({})).await;
            this.update(cx, |ring, cx| {
                if let Ok(answer) = answer {
                    ring.usage = Some(answer);
                    cx.notify();
                }
            })
            .ok();
        }));
    }

    fn windows(&self) -> Vec<zeron_proto::AgentUsageWindow> {
        self.usage.as_ref().map(|u| go_windows(&u["usage"])).unwrap_or_default()
    }

    fn toggle(&mut self, cx: &mut Context<Self>) {
        if self.popup.take_press_was_open() || self.popup.as_open().is_some() {
            self.dismiss(cx);
            return;
        }
        self.load_usage(cx);
        self.popup.open(());
        cx.notify();
    }

    fn dismiss(&mut self, cx: &mut Context<Self>) {
        if self.popup.begin_close() {
            popover::reap_popup(cx, |ring: &mut Self| &mut ring.popup);
        }
        cx.notify();
    }

    fn card(&self, cx: &mut Context<Self>) -> gpui::Div {
        let theme = &Theme::of(cx).for_popup();
        let windows = self.windows();
        let error = self.usage.as_ref().and_then(|u| u["error"].as_str().map(str::to_owned));
        let note = if windows.is_empty() { error } else { Some(usage_resets(&windows, chrono::Utc::now())) };
        popover::popover_card(theme)
            .w(px(320.0))
            .flex()
            .flex_col()
            .child(popover::menu_heading(theme, "OpenCode Go usage"))
            .child(
                div()
                    .px(px(8.0))
                    .pb(px(6.0))
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .children(windows.iter().map(|w| render_usage_meter(w, theme)))
                    .children(note.map(|note| {
                        div()
                            .pt(px(2.0))
                            .text_size(px(12.0))
                            .text_color(theme.text_muted)
                            .whitespace_normal()
                            .child(note)
                    })),
            )
    }
}

impl Render for GoUsageRing {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.on_go() {
            return div().into_any_element();
        }
        let windows = self.windows();
        let Some(fraction) = windows.iter().map(|w| w.used_fraction.clamp(0.0, 1.0)).reduce(f32::max) else {
            return div().into_any_element();
        };
        let theme = Theme::of(cx).clone();
        let level = usage_level(fraction);
        let open = self.popup.get().is_some();
        let chip = crate::context_usage::ring_chip(
            "opencode-go-usage",
            fraction,
            usage_color(level, &theme),
            match level {
                UsageLevel::Normal => theme.text_muted,
                _ => usage_color(level, &theme),
            },
            format!("{}%", (fraction * 100.0).round() as u32),
            open,
            &theme,
        )
        .relative()
        // The cluster's own 4px gap, kept here so no ring leaves no gap.
        .mr(px(4.0))
        .on_mouse_down(
            gpui::MouseButton::Left,
            cx.listener(|ring, _, _, _| ring.popup.note_trigger_press_matching(|_| true)),
        )
        .on_click(cx.listener(|ring, _, _, cx| ring.toggle(cx)));
        if !open {
            return chip.into_any_element();
        }
        let content = self
            .card(cx)
            .on_mouse_down_out(cx.listener(|ring, _, _, cx| ring.dismiss(cx)))
            .into_any_element();
        chip.child(popover::anchored_menu_above_end("opencode-go-usage-menu", content, self.popup.closing_since()))
            .into_any_element()
    }
}
