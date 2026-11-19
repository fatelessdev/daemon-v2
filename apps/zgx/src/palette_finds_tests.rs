//! Daemon: plugins' finds in the command palette (B15c;
//! ui/screens/shell/palette_finds.luau, ds/command_palette's `snippets`):
//! what a plugin finds for what's typed shows under Zeron's own finds, as a
//! session's row with its hint and snippets; a row standing for a chat here
//! drawn as that chat; one chosen goes back to its plugin. Mounted headless
//! on the shell's fixture, the host's `plugins.palette_search` played here.

use std::{cell::RefCell, rc::Rc};

use serde_json::json;
use zgx_script::{ScriptHost, Value, testing::TestApp};

use crate::plugins::{json_value, value_json};

const FIELD: &str = "#palette-search";

#[test]
fn a_plugins_finds_show_as_sessions_with_their_snippets_and_open_through_it() {
    let asked: Rc<RefCell<Vec<String>>> = Rc::default();
    let opened: Rc<RefCell<Vec<serde_json::Value>>> = Rc::default();
    let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("ui/shell_fixture.luau");
    let (heard, chose) = (asked.clone(), opened.clone());
    let mut app = TestApp::new(move |runtime| {
        let host = ScriptHost::new(runtime, path.clone());
        let heard = heard.clone();
        host.async_action("plugins.palette_search", move |query: Value| {
            heard.borrow_mut().push(crate::auth::text(&query));
            let rows = json!([
                { "plugin": "droid", "id": "s-1", "label": "Cache the parser", "section": "In Sessions", "hint": "3 matches",
                  "time": 1_700_000_000_000_i64, "mark": "droid",
                  "snippets": [{ "text": "we fixed the cache", "at": [14, 15, 16, 17, 18] }, { "text": "cache again" }] },
                { "plugin": "droid", "id": "s-2", "label": "Held one", "section": "In Sessions", "chat": "a1" },
            ]);
            async move { Ok::<_, String>(json_value(&rows)) }
        });
        let chose = chose.clone();
        host.action("plugins.palette_open", move |v: Value| chose.borrow_mut().push(value_json(&v)));
        host
    });
    app.ui.scene.borrow_mut().resize(1240., 820.);
    app.frames(30);
    assert_eq!(app.error(), None, "the shell failed");

    assert!(app.host.run_command("shell.palette"));
    assert!(app.wait_until(|app| app.find(FIELD).is_some()), "the palette never opened");
    app.frames(20);
    assert!(asked.borrow().is_empty(), "nothing typed: no plugin asked");
    app.type_text(FIELD, "cache");
    assert!(app.wait_until(|app| app.tree().contains("Cache the parser")), "{}", app.tree());
    app.frames(10);
    let tree = app.tree();
    assert_eq!(asked.borrow().last().map(String::as_str), Some("cache"));
    for words in ["In Sessions", "3 matches", "we fixed the cache", "cache again", "Held one"] {
        assert!(tree.contains(words), "{words}: {tree}");
    }
    // (The held one drawn as its chat: its project, as the sidebar's row.)
    let held = tree.lines().skip_while(|l| !l.contains("Held one")).take(30).collect::<Vec<_>>().join("\n");
    assert!(held.contains("Atlas"), "{held}");
    assert_eq!(app.error(), None);

    // Enter on the first: back to its plugin.
    app.key(zgx::input::Key::Enter);
    assert!(app.wait_until(|_| !opened.borrow().is_empty()), "{}", app.tree());
    assert_eq!(opened.borrow()[0], json!({ "plugin": "droid", "row": "s-1" }));
}
