//! The sidebar's rows while a place folds or opens (ui/ds/sidebar.luau
//! `finish`): rows past a screen's height into the place stand in as one
//! row, `rest:<fold>`. Mounted headless on the shell's fixture.

use serde_json::json;
use zgx_script::{ScriptHost, Value, testing::TestApp};

use crate::plugins::{json_value, value_json};

/// A place opening whose rows a session in a state splits (it shows
/// whether or not the place is open, `peeks`), with more than a screen of
/// the place's rows on each side of it, stands in for each side with one
/// row: two rows keyed `rest:<fold>`, and zgx's list panicked with
/// "duplicate virtual list child key" (the banner seen 2026-11-20, a
/// project of a dozen chats, three of them errored).
#[test]
fn a_place_opening_round_a_session_in_a_state_lists_each_row_once() {
    let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("ui/shell_fixture.luau");
    let mut app = TestApp::new(move |runtime| ScriptHost::new(runtime, path.clone()));
    app.ui.scene.borrow_mut().resize(1200., 800.);
    app.frames(30);
    assert_eq!(app.error(), None, "the shell failed");
    // Atlas with 80 more chats, the 40th failed: past its first few they
    // fold under "Show N more", all but the failed one.
    let sessions = app.host.shared("sessions", Value::Nil);
    let mut now = value_json(&sessions.signal().with_untracked(Value::clone));
    let at = now["chats"][0]["updated"].as_f64().expect("a chat's time");
    for i in 0..80 {
        let mut c = json!({
            "id": format!("m{i}"), "title": format!("Many {i}"), "project": "atlas", "device": "mac",
            "updated": at - 10_000. - i as f64 * 60., "created": at - 100_000., "agent": "claude",
        });
        if i == 40 {
            c["status"] = json!("failed");
        }
        now["chats"].as_array_mut().unwrap().push(c);
    }
    sessions.set(json_value(&now));
    app.frames(30);
    assert_eq!(app.error(), None, "the sidebar failed");
    // (Atlas's first five and the failed one show: the other 77 fold.)
    let more = "#shell-sidebar >> role:button \"Show 77 more\"";
    assert!(app.find(more).is_some(), "{}", app.tree());
    app.click(more);
    for _ in 0..40 {
        app.frames(1);
        assert_eq!(app.error(), None, "the sidebar failed as Atlas opened");
    }
    // (Opened: the first it folded shows under its first five.)
    let tree = app.tree();
    assert!(tree.contains("\"Many 2\"") && !tree.contains("Show 77 more"), "Atlas opened: {tree}");
}
