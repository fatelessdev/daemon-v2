//! A second launch brings the open window forward (Windows). The second
//! launch reaches this one through zgx's single-instance pipe as
//! `ApplicationEvent::Reopen` (zgx-desktop native_events.rs, which also lets
//! this process take the foreground), but zgx raises a window for it on
//! Linux alone (application.rs `user_event_turn`), and AppKit does on macOS:
//! on Windows nothing showed. As Factory's second launch does
//! (`second-instance` → `mo()`: restore if minimized, show, focus;
//! main-initLifecycle-Coh4Gd7d.js:49553-49558, :49856-49860), the main
//! window is restored and focused.

use std::cell::RefCell;

use zgx_desktop::WindowHandle;

thread_local! {
    /// The main window, as `open_main` last built it.
    static MAIN: RefCell<Option<WindowHandle>> = const { RefCell::new(None) };
}

/// The main window just built (`open_main`).
pub fn remember(window: &WindowHandle) {
    MAIN.with(|main| *main.borrow_mut() = Some(window.clone()));
}

/// A reopen: the main window restored and in front, if it's open.
pub fn bring_forward() {
    if !cfg!(windows) {
        return;
    }
    MAIN.with(|main| {
        if let Some(window) = main.borrow().as_ref().filter(|window| !window.is_closed()) {
            window.set_minimized(false);
            window.set_visible(true);
            window.request_focus();
        }
    });
}
