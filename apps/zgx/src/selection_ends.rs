//! Daemon (zgx hook H3, spec review on zgx 5.23 §4): the text selection
//! lent to a plugin, with where each of its ends is, so the Droid plugin's
//! Plan tab can mark exactly the text selected (Factory's spec reviewer marks
//! the very range, `Qco`'s `J` R:435725, `ee` R:435758), not merely the first
//! place its words appear.
//!
//!   ui.call_sync("daemon.selection", nil)
//!     -> nil with nothing selected, else
//!        { text, top?, bottom?,            -- as `read_selection` publishes
//!          anchor = { id?, offset },        -- where it was started
//!          focus = { id?, offset } }        -- where it ends now
//!
//! An end's `id` is the script id of the text it is in (a text given one,
//! as `@ds/markdown` names each paragraph of a marked text; zgx draws such a
//! text inside a box of that id), missing when it has none; `offset` is the
//! UTF-8 byte offset into that text. Behind the capability `daemon.selection`, which the
//! "droid" permission grants (plugins/grants.rs), with `clear_selection`.
//!
//! A function (`ui.call_sync`), not an action and a shared state: the
//! answer is wanted at once, as a press is let go.

use zgx::compose::ViewHandle;
use zgx::widgets::WeakUi;
use zgx_script::{ScriptHost, Value};

/// `daemon.selection` for the window whose view is `handle`.
pub fn install(host: &ScriptHost, ui: WeakUi, handle: ViewHandle) {
    host.function("daemon.selection", move |_| {
        let Some(ui) = ui.upgrade() else { return Value::Nil };
        let Value::Map(fields) = crate::selected(&ui) else { return Value::Nil };
        let Some((anchor, focus)) = ui.text_selection() else { return Value::Nil };
        let ids: std::collections::HashMap<_, _> = handle.ids().into_iter().collect();
        let scene = ui.scene.borrow();
        // The id of the node the text is drawn by: the text's own, or that
        // of a box holding only it (a text given an id is drawn inside one),
        // so the offset still counts from the start of that id's text.
        let named = |mut node: zgx::scene::NodeId| loop {
            if let Some(id) = ids.get(&node) {
                return Some(id.clone());
            }
            let parent = scene.parent(node)?;
            if scene.children(parent).len() != 1 {
                return None;
            }
            node = parent;
        };
        let end = |point: zgx::selection::TextPoint| {
            let mut end = vec![("offset", Value::from(point.offset as f64))];
            if let Some(id) = named(point.node) {
                end.push(("id", Value::from(id.as_str())));
            }
            Value::record(end)
        };
        let mut out: Vec<(std::rc::Rc<str>, Value)> = fields.iter().cloned().collect();
        out.push(("anchor".into(), end(anchor)));
        out.push(("focus".into(), end(focus)));
        Value::record(out)
    });
}
