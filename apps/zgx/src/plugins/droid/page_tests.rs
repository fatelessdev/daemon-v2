//! The Droid plugin's Workstreams page (plugins-builtin/droid), headless, in
//! its page's place (ui/droid_workstreams_fixture.luau), as GitHub's board is
//! tested (examples_tests.rs `board`): the host's `plugin.droid.droid` played
//! here, what the plugin tells the host heard.

use std::{cell::RefCell, rc::Rc};

use serde_json::json;
use zgx_script::{ScriptHost, Value, testing::TestApp};

use super::super::{builtin_dir, examples_tests::builtin, expose_own, expose_surface, json_value, lend_design_system, locales};

type Told = Rc<RefCell<Vec<(String, String)>>>;

fn page() -> (TestApp, Told) {
    let entry = crate::ui_dir().join("droid_workstreams_fixture.luau");
    let item = builtin("droid");
    let told: Told = Told::default();
    let heard = told.clone();
    let app = TestApp::new(move |runtime| {
        let host = lend_design_system(ScriptHost::new(runtime, &entry), &entry);
        expose_surface(&host);
        expose_own(&host, "droid");
        locales::publish(&host, "droid", &builtin_dir().join("droid"));
        for name in ["result", "ack", "menus", "toast", "problem", "add_page", "droid_watch"] {
            let (heard, key) = (heard.clone(), name.to_string());
            host.action(format!("plugin.droid.{name}"), move |v: Value| heard.borrow_mut().push((key.clone(), v.to_json())));
        }
        host.set_plugins(item.plugin().into_iter().collect());
        host
    });
    app.ui.scene.borrow_mut().resize(1100., 800.);
    app.frames(10);
    (app, told)
}

/// The proxy publishing `value` as `plugin.droid.droid`.
fn publish(app: &TestApp, value: serde_json::Value) {
    app.host.shared("plugin.droid.droid", Value::Nil).set(json_value(&value));
    app.frames(5);
}

fn said(told: &Told, name: &str) -> Vec<String> {
    told.borrow().iter().filter(|(k, _)| k == name).map(|(_, v)| v.clone()).collect()
}

#[test]
fn the_page_lists_each_workstream_as_the_proxy_shapes_it() {
    let (mut app, told) = page();
    assert_eq!(app.error(), None);
    assert!(said(&told, "problem").is_empty(), "{:?}", told.borrow());
    let tree = app.tree();
    assert!(!tree.contains("\"placeholder\""), "the plugin fills its page: {tree}");
    // Listed in the sidebar under its title, and the workstreams wanted.
    assert!(said(&told, "add_page").iter().any(|v| v.contains("\"Workstreams\"")), "{:?}", told.borrow());
    assert_eq!(said(&told, "droid_watch"), vec!["true".to_string()]);
    // Not heard yet: no rows, no empty state.
    assert!(!tree.contains("No workstreams yet"), "{tree}");
    publish(&app, json!({ "workstreams": [] }));
    assert!(app.tree().contains("\"No workstreams yet\""), "{}", app.tree());
    publish(
        &app,
        json!({ "workstreams": [
            { "id": "lead-a", "chat": "c-a", "title": "Ship the parser", "agents": 2, "state": "working" },
            { "id": "lead-b", "title": "Docs", "agents": 1, "state": "idle" },
            { "id": "lead-q", "title": "Billing", "agents": 3, "state": "question" },
            { "id": "lead-p", "title": "Search", "agents": 1, "state": "approval" },
            { "id": "c-new", "chat": "c-new", "agents": 0, "state": "idle" },
        ] }),
    );
    let tree = app.tree();
    for text in [
        "Ship the parser",
        "2 agents · Working",
        "Docs",
        "1 agent",
        "3 agents · Has a question",
        "1 agent · Waiting for approval",
        "New session",
        "0 agents",
    ] {
        assert!(tree.contains(&format!("\"{text}\"")), "{text}: {tree}");
    }
    assert!(!tree.contains("No workstreams yet"), "{tree}");
    // A workstream that starts working changes its row, no reload.
    publish(&app, json!({ "workstreams": [{ "id": "lead-b", "title": "Docs", "agents": 1, "state": "working" }] }));
    let tree = app.tree();
    assert!(tree.contains("\"1 agent · Working\"") && !tree.contains("Ship the parser"), "{tree}");
    assert_eq!(app.error(), None);
}
