//! ⌘K's Droid rows (B19e, R27 note e): a Droid session found by what it
//! says, held by a chat here, is that chat's one row in the palette.

use serde_json::json;
use zgx_script::{ScriptHost, Value, testing::TestApp};

use super::super::json_value;

/// R27 note e (B19e): ⌘K listed a Droid chat twice, as its own chat row and
/// as Droid's session found by what it says. Factory's palette lists a
/// session once (`XUe` R:922642-922660 merges its title match and its
/// content hits by `sessionId`, the hits and their count kept), so a find
/// that stands for a chat here is that chat's one row, with its hint and
/// snippets. Mounted on the shell's fixture as palette_finds_tests.rs is,
/// the host's `plugins.palette_search` played here.
#[test]
fn a_droid_find_and_its_own_chat_are_one_palette_row() {
    let path = crate::ui_dir().join("shell_fixture.luau");
    let mut app = TestApp::new(move |runtime| {
        let host = ScriptHost::new(runtime, path.clone());
        host.async_action("plugins.palette_search", move |_query: Value| {
            let rows = json!([
                { "plugin": "droid", "id": "s-a1", "label": "Fix the build", "section": "In Sessions", "hint": "2 matches",
                  "chat": "a1", "snippets": [{ "text": "fix the build first" }] },
            ]);
            async move { Ok::<_, String>(json_value(&rows)) }
        });
        host
    });
    app.ui.scene.borrow_mut().resize(1240., 820.);
    app.frames(30);
    assert!(app.host.run_command("shell.palette"));
    assert!(app.wait_until(|app| app.find("#palette-search").is_some()), "the palette never opened");
    app.type_text("#palette-search", "Fix the build");
    assert!(app.wait_until(|app| app.tree().contains("2 matches")), "{}", app.tree());
    app.frames(10);
    let tree = app.tree();
    let rows = tree.lines().filter(|l| l.contains("option") && l.contains("Fix the build")).count();
    assert_eq!(rows, 1, "one row for the chat:\n{tree}");
    assert!(tree.contains("fix the build first"), "the find's snippets on it:\n{tree}");
    assert_eq!(app.error(), None);
}
