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

/// R38 bug 6 and R40 bug E: a chat or a find given twice is drawn once,
/// and no list fails with "duplicate virtual list child key". The host
/// lists a chat an engine's whole frame names twice on two rows, and a chat
/// just restored from Archived can still be in the archived listing: the
/// sidebar keys a row by its chat (`s:<chat>`), the palette by its id
/// (`session:<chat>`). A plugin that finds one session twice gives
/// `find:<plugin>:<row>` twice.
#[test]
fn a_chat_or_a_find_given_twice_is_drawn_once() {
    let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("ui/shell_fixture.luau");
    let mut app = TestApp::new(move |runtime| {
        let host = ScriptHost::new(runtime, path.clone());
        host.async_action("plugins.palette_search", move |_query: Value| {
            let row = json!({ "plugin": "droid", "id": "s-1", "label": "Cache the build", "section": "In Sessions", "hint": "3 matches" });
            let rows = json!([row.clone(), row]);
            async move { Ok::<_, String>(json_value(&rows)) }
        });
        host
    });
    app.ui.scene.borrow_mut().resize(1240., 820.);
    app.frames(30);
    assert_eq!(app.error(), None, "the shell failed");
    // "Fix the build" (a1) in the chats twice, as the host lists a chat an
    // engine's whole frame names twice (src/sessions.rs
    // `a_chat_named_twice_shows_each_entry_where_it_would`), and, still, in
    // the archived listing. The sidebar draws it once (R40 bug E).
    let drawn = |app: &mut TestApp| app.tree().matches("\"Fix the build\"").count();
    let before = drawn(&mut app);
    let sessions = app.host.shared("sessions", Value::Nil);
    let mut now = value_json(&sessions.signal().with_untracked(Value::clone));
    let a1 = now["chats"].as_array().unwrap().iter().find(|c| c["id"] == "a1").cloned().expect("a1 listed");
    now["chats"].as_array_mut().unwrap().push(a1.clone());
    now["archived"].as_array_mut().unwrap().push(a1);
    sessions.set(json_value(&now));
    app.frames(5);
    assert_eq!(app.error(), None, "the sidebar failed");
    assert_eq!(drawn(&mut app), before, "{}", app.tree());

    assert!(app.host.run_command("shell.palette"));
    assert!(app.wait_until(|app| app.find(FIELD).is_some()), "the palette never opened");
    app.frames(10);
    app.type_text(FIELD, "build");
    assert!(app.wait_until(|app| app.tree().contains("Cache the build")), "{:?} {}", app.error(), app.tree());
    app.frames(10);
    assert_eq!(app.error(), None);
    // (The palette's list alone: the sidebar lists the chat too.)
    let tree = app.tree();
    let indent = |l: &str| l.len() - l.trim_start().len();
    let mut lines = tree.lines().skip_while(|l| !l.contains("#palette-list"));
    let head = lines.next().unwrap_or_else(|| panic!("no list: {tree}"));
    let list: String = lines.take_while(|l| indent(l) > indent(head)).collect::<Vec<_>>().join("\n");
    assert_eq!(list.matches("\"Fix the build\"").count(), 1, "{list}");
    assert_eq!(list.matches("\"Cache the build\"").count(), 1, "{list}");
}
