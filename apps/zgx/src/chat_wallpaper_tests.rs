//! Daemon: a new chat's wallpaper behind open chats too
//! (ui/screens/shell/chat_wallpaper.luau, the GPUI app's
//! crates/ui/src/chat_wallpaper.rs), mounted headless on the shell's
//! fixture (ui/shell_fixture.luau). The art shows behind an open chat while
//! "Wallpaper in chats" is on (its default), not while it's off, not in a
//! split, not on a plugin's page; the switch is in Settings → Appearance's
//! new-chat section while a wallpaper is chosen. Pixels aren't in a test's
//! reach: this pins whether the art's layer shows.

use std::path::PathBuf;

use zgx::input::{InputEvent, Modifiers, PointerButton};
use zgx_script::{ScriptHost, Value, testing::TestApp};

const LAYER: &str = "#wallpaper-layer";
const SWITCH: &str = "#settings-page >> role:switch \"Wallpaper in chats\"";

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("zgx-chat-wallpaper-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// The shell's fixture with a wallpaper chosen (its picture needn't draw),
/// its saved state its own.
fn mount(name: &str) -> TestApp {
    let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("ui/shell_fixture.luau");
    let storage = scratch(name);
    let app = TestApp::new(move |runtime| ScriptHost::new(runtime, fixture).storage(storage));
    app.ui.scene.borrow_mut().resize(1400., 860.);
    app.frames(30);
    assert!(app.host.run_command("fixture.wallpaper"));
    app.frames(30);
    app
}

fn command(app: &mut TestApp, id: &str) {
    assert!(app.host.run_command(id), "the fixture has `{id}`");
    app.frames(30);
}

fn switch_on(app: &TestApp) -> Option<bool> {
    app.host.states().into_iter().find(|(n, _)| n == "shell_wallpaper_in_chats" || n.ends_with("::shell_wallpaper_in_chats")).map(|(_, v)| v == Value::Bool(true))
}

#[test]
fn the_art_shows_behind_an_open_chat_while_the_switch_is_on() {
    let mut app = mount("on");
    assert!(app.shown(LAYER), "a new chat: the art");
    command(&mut app, "shell.session_1");
    assert!(app.shown(LAYER), "an open chat, the switch on (its default): the art");
    // Off: stock Zeron's, a new chat's alone.
    app.host.set_state("shell_wallpaper_in_chats", Value::Bool(false)).unwrap();
    app.frames(30);
    assert!(!app.shown(LAYER), "an open chat, the switch off: no art");
    command(&mut app, "shell.new_chat");
    assert!(app.shown(LAYER), "a new chat, the switch off: the art still");
    assert_eq!(app.error(), None);
}

#[test]
fn a_plugin_s_page_shows_no_art() {
    let mut app = mount("plugin");
    command(&mut app, "shell.session_1");
    assert!(app.shown(LAYER));
    command(&mut app, "plugin_page");
    assert!(!app.shown(LAYER), "a plugin's page: no art behind it");
    assert_eq!(app.error(), None);
}

fn pointer(app: &mut TestApp, event: InputEvent) {
    app.ui.dispatch_with_modifiers(event, Modifiers::default());
    app.frames(2);
}

/// The sidebar's chat `title` dragged onto the right of the page (as
/// src/split_tests.rs's `split_right`): the two chats side by side.
fn split_right(app: &mut TestApp, title: &str) {
    let row = app.bounds(&format!("#shell-sidebar >> role:button \"{title}\""));
    let page = app.bounds("shell-page");
    let (sx, sy) = (row.x + 40., row.y + row.height / 2.);
    let (x, y) = (page.x + page.width * 0.92, page.y + page.height / 2.);
    let button = PointerButton::Primary;
    pointer(app, InputEvent::PointerMove { x: sx, y: sy });
    pointer(app, InputEvent::PointerDown { x: sx, y: sy, button });
    pointer(app, InputEvent::PointerMove { x: sx + 16., y: sy + 8. });
    for step in 1..=8 {
        let part = step as f32 / 8.;
        pointer(app, InputEvent::PointerMove { x: sx + (x - sx) * part, y: sy + (y - sy) * part });
    }
    app.frames(4);
    pointer(app, InputEvent::PointerUp { x, y, button });
    app.ui.input.forget_clicks();
    app.frames(30);
}

/// The split's panes showing (as src/split_tests.rs's `shown_panes` reads
/// them from the whole tree).
fn panes(app: &mut TestApp) -> usize {
    app.ui.prepare_frame();
    let opts = zgx_script::driver::TreeOptions { depth: None, budget: usize::MAX, all: false };
    let (lines, hidden) = zgx_script::driver::tree_lines(&app.ui, &app.handle, None, &opts);
    let tree = zgx_script::driver::tree_lines_text(&lines, hidden);
    tree.lines().filter(|l| l.contains(" #split-pane-") && !l.ends_with(" hidden")).count()
}

#[test]
fn a_split_shows_no_art() {
    let mut app = mount("split");
    app.click("#shell-sidebar >> role:button \"Fix the build\"");
    app.frames(30);
    assert!(app.shown(LAYER), "one chat open: the art");
    split_right(&mut app, "Write the docs");
    assert!(panes(&mut app) >= 2, "two chats side by side");
    assert!(!app.shown(LAYER), "a split: no art (it would move from pane to pane with the focus)");
    assert_eq!(app.error(), None);
}

#[test]
fn appearance_holds_the_switch_while_a_wallpaper_is_chosen() {
    let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("ui/shell_fixture.luau");
    let storage = scratch("settings");
    let mut app = TestApp::new(move |runtime| ScriptHost::new(runtime, fixture).storage(storage));
    app.ui.scene.borrow_mut().resize(1200., 900.);
    app.frames(30);
    command(&mut app, "settings_stub.sign_in");
    command(&mut app, "shell.settings");
    app.click("#settings-nav >> role:tab \"Appearance\"");
    app.frames(30);
    assert!(app.find(SWITCH).is_none(), "no wallpaper: no switch");
    command(&mut app, "fixture.wallpaper");
    assert!(app.find(SWITCH).is_some(), "a wallpaper: the switch");
    assert_eq!(switch_on(&app), Some(true), "on by default");
    app.scroll("#settings-page", 4000.);
    app.frames(30);
    app.click(SWITCH);
    app.frames(10);
    assert_eq!(switch_on(&app), Some(false), "clicked: off");
    assert_eq!(app.error(), None);
}

/// Zeron's own test of a new chat's picture held while a session shows
/// (ui/tests/wallpaper.test.luau), the switch off in it.
#[test]
fn zeron_s_new_chat_wallpaper_test_holds() {
    let ui = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("ui");
    let report = zgx_script::test_runner::run(&ui, Some("a new chat's picture stays built while a session shows"), |outcome| {
        if let Some(failure) = &outcome.failure {
            eprintln!("{}: {failure}", outcome.name);
        }
    })
    .expect("wallpaper tests load");
    assert_eq!(report.outcomes.len(), 1);
    assert_eq!(report.failed(), 0, "{report:?}");
}
