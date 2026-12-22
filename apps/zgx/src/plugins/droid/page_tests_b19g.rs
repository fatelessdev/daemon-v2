//! `/create-skill`'s dialog while Start runs (B19g): as Factory's `Cdc`
//! (R:568241-568405), the examples' Use buttons are off (`disabled: d`)
//! until the start has answered. Drawn by the plugin's session commands
//! beside a chat (ui/droid_status_line_fixture.luau), headless as
//! page_tests.rs runs the plugin's pages, Start's call held open.

use std::{cell::RefCell, rc::Rc};

use serde_json::json;
use tokio::sync::oneshot;
use zgx_script::{ScriptHost, Value, testing::TestApp};

use super::super::{SetPlugins, builtin_dir, examples_tests::builtin, serve_own, serve_surface, json_value, lend_design_system, locales, value_json};

type Told = Rc<RefCell<Vec<(String, String)>>>;
type Held = Rc<RefCell<Option<oneshot::Sender<serde_json::Value>>>>;

/// The plugin beside a chat, its `droid_call` for `/create-skill` held
/// until the test answers it through the returned sender.
fn page() -> (TestApp, Told, Held) {
    let entry = crate::ui_dir().join("droid_status_line_fixture.luau");
    let item = builtin("droid");
    let told: Told = Told::default();
    let held: Held = Held::default();
    let (heard, holder) = (told.clone(), held.clone());
    let app = TestApp::new(move |runtime| {
        let host = lend_design_system(ScriptHost::new(runtime, &entry), &entry);
        serve_surface(&host);
        serve_own(&host, "droid");
        locales::publish(&host, "droid", &builtin_dir().join("droid"));
        for name in ["result", "ack", "menus", "toast", "problem", "add_page", "droid_watch", "droid_watch_session", "open_tab", "close_tab", "store_set", "cost", "palette_source"] {
            let (heard, key) = (heard.clone(), name.to_string());
            host.action(format!("plugin.droid.{name}"), move |v: Value| heard.borrow_mut().push((key.clone(), v.to_json())));
        }
        for name in ["zeron.open", "plugin.droid.droid_turn_word"] {
            let (heard, key) = (heard.clone(), name.to_string());
            host.action(name, move |v: Value| heard.borrow_mut().push((key.clone(), v.to_json())));
        }
        let (asks, holder) = (heard.clone(), holder.clone());
        host.async_action("plugin.droid.droid_call", move |asked: Value| {
            let asked = value_json(&asked);
            asks.borrow_mut().push(("droid_call".into(), asked.to_string()));
            let (tx, rx) = oneshot::channel();
            *holder.borrow_mut() = Some(tx);
            async move { rx.await.map(|v| json_value(&v)).map_err(|e| e.to_string()) }
        });
        host.set_plugins(item.plugin().into_iter().collect());
        host
    });
    app.ui.scene.borrow_mut().resize(1100., 800.);
    app.frames(10);
    (app, told, held)
}

fn publish(app: &TestApp, value: serde_json::Value) {
    app.host.shared("plugin.droid.droid", Value::Nil).set(json_value(&value));
    app.frames(5);
}

fn said(told: &Told, name: &str) -> Vec<String> {
    told.borrow().iter().filter(|(k, _)| k == name).map(|(_, v)| v.clone()).collect()
}

const USES: [&str; 4] = ["commit_messages", "failing_ci", "npm_upgrade", "production_error"];

/// Whether the node `id` is drawn disabled (the tree marks it).
fn disabled(app: &mut TestApp, id: &str) -> bool {
    let tree = app.tree();
    let line = tree.lines().find(|l| l.contains(&format!("#{id}"))).unwrap_or_else(|| panic!("#{id}: {tree}")).to_string();
    line.contains("disabled")
}

/// While Start runs, the examples' Use buttons are off, as Factory's `Cdc`
/// has them (`disabled: d`, R:568382-568395), and a click on one changes
/// nothing; Cancel stays live (deviation 152). Once the start answers, the
/// new chat opens and the dialog closes, for good: it isn't drawn again
/// when the chat it was asked on is shown again (R28 B4).
#[test]
fn the_examples_are_locked_while_skill_creation_starts() {
    let (mut app, told, held) = page();
    publish(&app, json!({ "sessions": { "chat-a": { "events": [] }, "chat-b": {} } }));
    publish(&app, json!({ "sessions": { "chat-a": { "events": [{ "id": 1, "kind": "create_skill", "text": "Triage CI" }] }, "chat-b": {} } }));
    assert!(app.wait_until(|a| a.find("droid-create-skill").is_some()), "{}", app.tree());
    for key in USES {
        assert!(!disabled(&mut app, &format!("droid-create-skill-use-{key}")), "{key}: on before Start: {}", app.tree());
    }

    app.click("role:button \"Start skill creation\"");
    assert!(app.wait_until(|_| held.borrow().is_some()), "Start asked: {:?}", told.borrow());
    app.frames(5);
    assert!(app.tree().contains("Starting..."), "{}", app.tree());
    for key in USES {
        assert!(disabled(&mut app, &format!("droid-create-skill-use-{key}")), "{key}: off while starting: {}", app.tree());
    }
    app.click("droid-create-skill-use-npm_upgrade");
    app.frames(5);
    assert!(app.tree().contains("Triage CI"), "the field keeps its text: {}", app.tree());
    assert!(app.find("role:button \"Cancel\"").is_some(), "{}", app.tree());
    let tree = app.tree();
    let cancel = tree.lines().find(|l| l.contains("button") && l.contains("\"Cancel\"")).unwrap_or_default().to_string();
    assert!(!cancel.contains("disabled"), "Cancel stays live (deviation 152): {cancel}");

    let tx = held.borrow_mut().take().unwrap();
    tx.send(json!({ "chat": "c-skill" })).unwrap();
    assert!(app.wait_until(|_| said(&told, "zeron.open").iter().any(|o| o.contains("c-skill"))), "{:?}", told.borrow());
    // The window shows the new chat at once, chat-a's transcript gone while
    // the dialog is still leaving; back on chat-a the dialog stays shut, as
    // Factory's (`ap(!1)` before it opens the chat, R:875862), not drawn
    // again empty (R28 B4).
    app.host.set_state("droid_status_line_fixture.away", Value::from("1")).unwrap();
    app.frames(5);
    app.host.set_state("droid_status_line_fixture.away", Value::from("0")).unwrap();
    app.frames(30);
    assert!(app.find("foot-chat-a").is_some(), "chat-a shown again: {}", app.tree());
    assert!(app.find("droid-create-skill").is_none(), "closed for good: {}", app.tree());
}
