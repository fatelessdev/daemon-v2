//! Daemon: the window's glass follows Settings → Appearance → Glass
//! (ui/ds/window_glass.luau). Clear tells this window to drop its glass,
//! which zgx documents as "what is behind it shows through, unblurred"
//! (`WindowHandle::set_glass(None)`; on Linux the compositor's blur request
//! goes, `window_chrome::set_glass`) while the window stays transparent;
//! Frosted and Opaque keep Zeron's glass (`zeron_glass`). Every window but
//! the intro is made with glass, so this is installed on those alone.
//! niri 26.04 can show a change only at the window's next blur request
//! when it lands while a frame is in flight: a niri race, not this code
//! (MEMORY.md `niri-blur-race`).

use std::cell::Cell;

use zgx_desktop::WindowContext;
use zgx_script::{ScriptHost, Value};

pub fn install(cx: &mut WindowContext, host: &ScriptHost) {
    let blurred = host.shared("window.glass_blur", true).signal();
    let window = cx.window.clone();
    // The window was made with glass: ask zgx only when that changes.
    let has = Cell::new(true);
    let effect = cx.ui.runtime.effect(move || {
        let want = !matches!(blurred.get(), Value::Bool(false));
        if has.replace(want) != want {
            window.set_glass(want.then(crate::zeron_glass));
        }
    });
    cx.on_closed(move || drop(effect));
}
