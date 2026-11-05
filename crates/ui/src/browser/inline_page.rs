//! A web page drawn inline in another view, with no browser chrome: an HTML
//! document shown where it's laid out, as an iframe's `srcdoc` would. The
//! Automations Dashboard draws a run's `VISUAL.html` with it (brief §7,
//! Factory's `automationVisualViewerV2`). Windows only (user, 2026-11-05):
//! it rides the browser's WebView2 host; elsewhere it draws nothing.
use gpui::{Context, IntoElement, Render, Window, div};

#[cfg(windows)]
use super::native;
use super::BrowserContext;

pub struct InlinePage {
    #[cfg(windows)]
    context: BrowserContext,
    #[cfg(windows)]
    native: Option<native::NativePage>,
    #[cfg(windows)]
    tx: tokio::sync::mpsc::Sender<native::NativeEvent>,
    #[cfg(windows)]
    _events: gpui::Task<()>,
    #[cfg(windows)]
    cursor: gpui::CursorStyle,
    html: String,
    dark: bool,
    shown: bool,
}

impl InlinePage {
    pub fn new(context: BrowserContext, html: String, dark: bool, window: &mut Window, cx: &mut Context<Self>) -> Self {
        #[cfg(windows)]
        {
            let (tx, mut events) = tokio::sync::mpsc::channel(64);
            let task = cx.spawn_in(window, async move |this, cx| {
                while let Some(event) = events.recv().await {
                    if this.update(cx, |page, cx| page.on_native_event(event, cx)).is_err() {
                        break;
                    }
                }
            });
            Self {
                context,
                native: None,
                tx,
                _events: task,
                cursor: gpui::CursorStyle::Arrow,
                html,
                dark,
                shown: true,
            }
        }
        #[cfg(not(windows))]
        {
            let _ = (context, window, cx);
            Self { html, dark, shown: true }
        }
    }

    /// Show another document (a later run's page).
    pub fn set_html(&mut self, html: String, cx: &mut Context<Self>) {
        if html == self.html {
            return;
        }
        self.html = html;
        #[cfg(windows)]
        if let Some(native) = &self.native {
            native.load_html(self.html.clone());
        }
        cx.notify();
    }

    /// Hide the native page while its view is off screen (another route or
    /// tab); the next render shows it again.
    pub fn hide(&mut self) {
        self.shown = false;
        #[cfg(windows)]
        if let Some(native) = self.native.as_mut() {
            native.present(super::model::Presentation::Hidden);
        }
    }

    #[cfg(windows)]
    fn on_native_event(&mut self, event: native::NativeEvent, cx: &mut Context<Self>) {
        match event {
            // The page asks the host for its theme (`#theme=` can't ride a
            // string document): answer as Factory's host does.
            native::NativeEvent::Finished => {
                if let Some(native) = &self.native {
                    let theme = if self.dark { "dark" } else { "light" };
                    native.evaluate(&format!(
                        "window.postMessage({{type:'factory:set-theme',theme:'{theme}'}},'*');document.documentElement.setAttribute('data-theme','{theme}');"
                    ));
                }
            }
            native::NativeEvent::Cursor(cursor) => {
                self.cursor = cursor;
                cx.notify();
            }
            _ => {}
        }
    }
}

impl Render for InlinePage {
    #[cfg(windows)]
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        use gpui::{InteractiveElement, MouseButton, ParentElement, StatefulInteractiveElement, Styled};
        use native::{PointerKind, wheel_units};
        if self.native.is_none()
            && let Ok(native) = native::NativePage::new(window, &self.context.data, self.tx.clone())
        {
            native.load_html(self.html.clone());
            self.native = Some(native);
        }
        self.shown = true;
        let Some(native) = self.native.as_mut() else {
            return div().size_full().into_any_element();
        };
        native.present(super::model::Presentation::Live);
        let host = native.handle();
        let mut body = div()
            .id("inline-page")
            .relative()
            .size_full()
            .cursor(self.cursor)
            .child(
                gpui::canvas(
                    |_, _, _| (),
                    move |bounds, _, window, _| {
                        let mask = window.content_mask().bounds;
                        let scale = window.scale_factor();
                        let composition = window.native_composition();
                        let page = std::rc::Rc::downgrade(&host);
                        window.on_present(move || {
                            if let Some(page) = page.upgrade() {
                                page.sync(bounds, mask, scale, composition);
                            }
                        });
                    },
                )
                .absolute()
                .inset_0(),
            );
        let forward = |kind: PointerKind| {
            move |page: &mut Self,
                  position: gpui::Point<gpui::Pixels>,
                  button: Option<MouseButton>,
                  modifiers: gpui::Modifiers,
                  clicks: usize| {
                if let Some(native) = &page.native {
                    native.pointer(kind, position, button, modifiers, clicks);
                }
            }
        };
        for button in [MouseButton::Left, MouseButton::Right, MouseButton::Middle] {
            let down = forward(PointerKind::Down);
            let up = forward(PointerKind::Up);
            let up_out = forward(PointerKind::Up);
            body = body
                .on_mouse_down(
                    button,
                    cx.listener(move |page, event: &gpui::MouseDownEvent, _, cx| {
                        down(page, event.position, Some(event.button), event.modifiers, event.click_count);
                        cx.stop_propagation();
                    }),
                )
                .on_mouse_up(
                    button,
                    cx.listener(move |page, event: &gpui::MouseUpEvent, _, cx| {
                        up(page, event.position, Some(event.button), event.modifiers, 0);
                        cx.stop_propagation();
                    }),
                )
                .on_mouse_up_out(
                    button,
                    cx.listener(move |page, event: &gpui::MouseUpEvent, _, _| {
                        if page.native.as_ref().is_some_and(|native| native.pressed()) {
                            up_out(page, event.position, Some(event.button), event.modifiers, 0);
                        }
                    }),
                );
        }
        let moved = forward(PointerKind::Move);
        body.on_mouse_move(cx.listener(move |page, event: &gpui::MouseMoveEvent, _, cx| {
            if !cx.has_active_drag() {
                moved(page, event.position, None, event.modifiers, 0);
            }
        }))
        .on_scroll_wheel(cx.listener(|page, event: &gpui::ScrollWheelEvent, _, cx| {
            if let Some(native) = &page.native {
                native.wheel(event.position, wheel_units(event.delta), event.modifiers);
                cx.stop_propagation();
            }
        }))
        .on_hover(cx.listener(|page, hovered: &bool, _, _| {
            if !*hovered && let Some(native) = &page.native {
                native.leave();
            }
        }))
        .into_any_element()
    }

    #[cfg(not(windows))]
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let _ = (&self.html, self.dark, self.shown);
        div()
    }
}
