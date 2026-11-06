//! Choosing a workstream's symbol (`IAo`, R:551075): the grid New Workstream
//! opens from its name field, and the same grid floating from a workstream's
//! row, whose change is shown at once and taken back if Droid refuses it
//! (`changeSymbol`, R:1060745).
use super::*;
use crate::harness::workstream_symbol::{self as symbols, SYMBOLS};

/// The grid, open over a workstream's row.
pub(super) struct SymbolMenu {
    session: String,
    device: String,
    current: Option<String>,
    at: gpui::Point<Pixels>,
}

/// Six choices across, as many rows as it takes.
const COLUMNS: usize = 6;

/// The 24 choices; `current` lit, each named by its tooltip.
pub(super) fn symbol_grid(
    current: Option<&str>,
    theme: &Theme,
    mut row_id: impl FnMut(usize) -> gpui::ElementId,
    mut pick: impl FnMut(&'static str, gpui::Stateful<gpui::Div>) -> gpui::Stateful<gpui::Div>,
) -> gpui::Div {
    let current = symbols::of(current).value;
    let mut grid = div().flex().flex_col().gap(px(2.0));
    for (row, chunk) in SYMBOLS.chunks(COLUMNS).enumerate() {
        let mut line = div().flex().gap(px(2.0));
        for (column, symbol) in chunk.iter().enumerate() {
            let lit = symbol.value == current;
            let cell = div()
                .id(row_id(row * COLUMNS + column))
                .role(gpui::Role::Button)
                .aria_label(symbol.label)
                .size(px(28.0))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(6.0))
                .cursor_pointer()
                .when(lit, |el| el.bg(theme.glass_hover()))
                .hover(|el| el.bg(theme.glass_hover()))
                .tooltip(crate::settings::widgets::text_tooltip(symbol.label))
                .child(
                    icon(symbol.glyph)
                        .size(px(16.0))
                        .text_color(if lit { theme.text } else { theme.text_muted }),
                );
            line = line.child(pick(symbol.value, cell));
        }
        grid = grid.child(line);
    }
    grid
}

impl Shell {
    /// A workstream lead's row wears its symbol where other rows wear their
    /// project's icon (`session-mission-flag`, R:635295); a click opens the grid.
    pub(super) fn workstream_row_symbol(&self, chat_id: &str, cx: &mut Context<Self>) -> Option<AnyElement> {
        let state = self.state.read(cx);
        let chat = state.chats.iter().find(|c| c.id == chat_id)?;
        if !state.mode.is_harness() || !crate::harness_mode::is_mission_v2(chat) || chat.parent_chat_id.is_some() {
            return None;
        }
        let session = chat.harness_session_id.clone();
        let device = chat.device_id.clone();
        let current = session.as_deref().and_then(|s| self.workstream_symbol(s));
        let theme = Theme::of(cx);
        let mark = div()
            .id(SharedString::from(format!("workstream-symbol-{}", chat.id)))
            .flex_none()
            .role(gpui::Role::Button)
            .aria_label(SharedString::from(symbols::trigger_label(current.as_deref())))
            .size(px(18.0))
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(4.0))
            .hover(|el| el.bg(theme.glass_hover()))
            .child(icon(symbols::of(current.as_deref()).glyph).size(px(14.0)).text_color(theme.text_muted));
        Some(match session {
            Some(session) => mark
                .cursor_pointer()
                .tooltip(crate::settings::widgets::text_tooltip(symbols::LABEL))
                .on_click(cx.listener(move |this, event: &gpui::ClickEvent, _, cx| {
                    cx.stop_propagation();
                    this.workstream_symbol_menu = Some(SymbolMenu {
                        session: session.clone(),
                        device: device.clone(),
                        current: this.workstream_symbol(&session),
                        at: event.position(),
                    });
                    cx.notify();
                }))
                .into_any_element(),
            None => mark.into_any_element(),
        })
    }

    /// The symbol on a lead's tag, as last read.
    pub(super) fn workstream_symbol(&self, session: &str) -> Option<String> {
        self.workstreams_section
            .as_ref()?
            .lead_listing(session)
            .and_then(|listing| listing.symbol.clone())
    }

    pub(super) fn workstream_symbol_overlay(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let menu = self.workstream_symbol_menu.as_ref()?;
        let theme = Theme::of(cx).for_popup();
        let grid = symbol_grid(
            menu.current.as_deref(),
            &theme,
            |ix| ("workstream-symbol-choice", ix).into(),
            |value, cell| cell.on_click(cx.listener(move |this, _, _, cx| this.pick_workstream_symbol(value, cx))),
        );
        let card = popover::popover_card(&theme)
            .id("workstream-symbol-menu")
            .p(px(6.0))
            .occlude()
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                this.workstream_symbol_menu = None;
                cx.notify();
            }))
            .child(grid);
        Some(
            gpui::deferred(
                gpui::anchored()
                    .position(menu.at)
                    .snap_to_window_with_margin(px(8.0))
                    .child(card),
            )
            .priority(1)
            .into_any_element(),
        )
    }

    /// Show the choice now and tell Droid; a refusal puts the old one back.
    fn pick_workstream_symbol(&mut self, value: &'static str, cx: &mut Context<Self>) {
        let Some(menu) = self.workstream_symbol_menu.take() else {
            return;
        };
        cx.notify();
        if symbols::of(menu.current.as_deref()).value == value {
            return;
        }
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        if let Some(section) = self.workstreams_section.as_mut() {
            section.set_symbol(&menu.session, Some(value.to_owned()));
        }
        let action = zeron_proto::droid_session::DroidSessionAction::SetWorkstreamSymbol { symbol: value.to_owned() };
        let mut params = serde_json::json!({ "sessionId": menu.session, "action": action });
        if self.state.read(cx).local_device_id.as_deref() != Some(menu.device.as_str()) {
            params["targetDeviceId"] = serde_json::json!(menu.device);
        }
        cx.spawn(async move |this, cx| {
            let refused = engine.client().call(methods::DROID_SESSION_ACTION, params).await.is_err();
            if refused {
                this.update(cx, |shell, cx| {
                    if let Some(section) = shell.workstreams_section.as_mut() {
                        section.set_symbol(&menu.session, menu.current.clone());
                    }
                    crate::toast::error(cx, "The workstream's symbol could not be changed.");
                    cx.notify();
                })
                .ok();
            }
        })
        .detach();
    }
}
