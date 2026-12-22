//! Daemon: a Droid workstream's agent opened from its lead's roster
//! (ui/screens/shell/agent_split.luau, the user's Q1 in findings 5.22): its
//! chat in a split pane beside the lead's, focused, the lead's panel beside
//! it (ui/screens/panel/state.luau `M.key`, H1); another agent's click
//! swaps that pane, a shift-click adds one, an agent already in the split
//! is focused; the panel on show published for plugins (H3,
//! ui/screens/panel/panel_shown.luau). Mounted headless on the shell's
//! fixture, as split_tests.

use std::path::PathBuf;

use zgx_script::{ScriptHost, testing::TestApp};

use crate::plugins::SetPlugins;

fn ui() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("ui")
}

/// The panes showing, by session id, left to right (none for a chat alone).
fn panes(app: &mut TestApp) -> Vec<String> {
    let tree = full_tree(app);
    let mut ids: Vec<(f32, String)> = tree
        .lines()
        .filter_map(|l| {
            let id = l.split_whitespace().find_map(|w| w.strip_prefix("#split-pane-"))?.to_owned();
            let at = l.split_whitespace().find(|w| w.contains(',') && w.chars().next().is_some_and(|c| c.is_ascii_digit() || c == '-'))?;
            Some((at.split_once(',')?.0.parse().ok()?, id))
        })
        .collect();
    ids.sort_by(|a, b| a.partial_cmp(b).unwrap());
    if ids.len() < 2 {
        return Vec::new();
    }
    ids.into_iter().map(|(_, id)| id).collect()
}

/// The whole interface, a node a line.
fn full_tree(app: &mut TestApp) -> String {
    app.ui.prepare_frame();
    let opts = zgx_script::driver::TreeOptions { depth: None, budget: usize::MAX, all: false };
    let (lines, hidden) = zgx_script::driver::tree_lines(&app.ui, &app.handle, None, &opts);
    zgx_script::driver::tree_lines_text(&lines, hidden)
}

fn route(app: &TestApp) -> Option<String> {
    let path = app.host.states().into_iter().find(|(n, _)| n.ends_with("shell_route_path")).map(|(_, v)| match v {
        zgx_script::Value::Str(s) => s.to_string(),
        _ => String::new(),
    })?;
    path.strip_prefix("/session/").map(str::to_owned)
}

fn run(app: &mut TestApp, command: &str) {
    assert!(app.host.run_command(command), "no command {command}");
    app.frames(30);
}

/// A plugin placing a node at each of the chat page's places, saying the
/// session it is given there.
const PLACES: &str = r#"
for _, at in { "transcript", "transcript.head" } do
    local Said = ui.component(function(): Node
        local s: any = ui.use_context("session", nil)
        if type(s) ~= "string" and s ~= nil then
            s = s:get()
        end
        return ui.text { id = `placed-{at}-{s or "none"}`, `placed {s or "none"}` }
    end)
    ui.contribute { target = `hook:chat.{at}`, after = Said {} }
end
"#;

#[test]
fn a_roster_click_opens_the_agent_beside_its_lead_with_the_leads_panel() {
    let storage = std::env::temp_dir().join(format!("zgx-agent-split-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&storage);
    std::fs::create_dir_all(&storage).unwrap();
    let fixture = ui().join("shell_fixture.luau");
    // A plugin's nodes beside each chat's transcript and over it, placed as
    // the Droid plugin places its status line and its mission header
    // (`zeron.place { at = "hook:chat.transcript" }`), each saying the
    // session its place provides.
    let places = crate::menu_bar_tests::plugin(&crate::menu_bar_tests::scratch("agent-split-places"), "places", PLACES);
    let mut app = TestApp::new(move |runtime| {
        let host = ScriptHost::new(runtime, fixture).storage(storage);
        host.set_plugins(vec![places.clone()]);
        host
    });
    app.ui.scene.borrow_mut().resize(1400., 860.);
    app.frames(30);
    run(&mut app, "droid_agents");
    let placed = |app: &mut TestApp| -> Vec<String> {
        let mut ids: Vec<String> = full_tree(app).split_whitespace().filter_map(|w| w.strip_prefix("#placed-")).map(str::to_owned).collect();
        ids.sort();
        ids
    };
    app.click("#shell-sidebar >> role:button \"Tidy the tests\"");
    app.frames(20);
    // The lead's panel holds a file.
    run(&mut app, "fixture.open_file");
    assert!(app.find("#panel-strip >> role:tab \"file1.rs\"").is_some(), "no file tab on the lead's panel:\n{}", app.tree());

    // A click: the agent beside the lead, focused, the lead's panel with it.
    run(&mut app, "open_agent_g1");
    assert_eq!(panes(&mut app), ["a3", "g1"]);
    // R39 A: in a split the chat page isn't made; each pane is its chat's
    // page and keeps those nodes, each with its own chat, once. (Without
    // them the Droid status line never says an agent's Droid waits, and
    // its turn read "Interrupted".)
    assert_eq!(placed(&mut app), ["transcript-a3", "transcript-g1", "transcript.head-a3", "transcript.head-g1"], "{}", app.tree());
    assert_eq!(route(&app).as_deref(), Some("g1"));
    assert!(app.find("#panel-strip >> role:tab \"file1.rs\"").is_some(), "the agent's pane shows a panel of its own:\n{}", app.tree());
    // H3: the panel on show, as plugins read it (`zeron.panel_shown()`):
    // the lead's, open, on its file tab.
    let shown = app.host.shared("zeron.panel_shown", zgx_script::Value::Nil).signal().get().to_json();
    let shown: serde_json::Value = serde_json::from_str(&shown).unwrap_or_default();
    assert_eq!((shown["key"].as_str(), shown["open"].as_bool(), shown["tab"]["kind"].as_str()), (Some("chat:a3"), Some(true), Some("files")), "{shown}");

    // Another agent's click swaps that pane; a shift-click adds one.
    run(&mut app, "open_agent_g2");
    assert_eq!(panes(&mut app), ["a3", "g2"]);
    assert_eq!(route(&app).as_deref(), Some("g2"));
    run(&mut app, "add_agent_g1");
    assert_eq!(panes(&mut app), ["a3", "g2", "g1"]);
    // One already in the split is focused, nothing moved.
    run(&mut app, "open_agent_g2");
    assert_eq!(panes(&mut app), ["a3", "g2", "g1"]);
    assert_eq!(route(&app).as_deref(), Some("g2"));
}

/// Daemon (B24d, findings 5.27 HW1-HW4): a mission's worker opened in
/// place of its orchestrator (the Sessions tab's click, decisions.md
/// session 35) shows the orchestrator's panel, as Factory's worker view
/// sits in the mission's page beside its panel (`?worker=` R:909109); a
/// Ctrl+click opens it beside the orchestrator instead. And once the worker
/// is done its Send is held with Factory's words (`dYd` R:864261, the
/// mission watch's `chat.droid_locks`), while the orchestrator's isn't.
#[test]
fn a_mission_worker_opens_in_place_with_its_orchestrators_panel_and_is_held_once_done() {
    let storage = std::env::temp_dir().join(format!("zgx-mission-worker-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&storage);
    std::fs::create_dir_all(&storage).unwrap();
    let fixture = ui().join("shell_fixture.luau");
    let mut app = TestApp::new(move |runtime| ScriptHost::new(runtime, fixture).storage(storage));
    app.ui.scene.borrow_mut().resize(1400., 860.);
    app.frames(30);
    run(&mut app, "mission_worker");
    app.click("#shell-sidebar >> role:button \"Tidy the tests\"");
    app.frames(20);
    run(&mut app, "fixture.open_file");
    assert!(app.find("#panel-strip >> role:tab \"file1.rs\"").is_some(), "no file tab on the orchestrator's panel:\n{}", app.tree());

    // In place: the worker's chat alone, the orchestrator's panel with it.
    run(&mut app, "open_worker_w1");
    assert_eq!(route(&app).as_deref(), Some("w1"));
    assert_eq!(panes(&mut app), Vec::<String>::new(), "in place, not split");
    assert!(app.find("#panel-strip >> role:tab \"file1.rs\"").is_some(), "the worker's chat shows a panel of its own:\n{}", app.tree());
    let shown = app.host.shared("zeron.panel_shown", zgx_script::Value::Nil).signal().get().to_json();
    let shown: serde_json::Value = serde_json::from_str(&shown).unwrap_or_default();
    assert_eq!(shown["key"].as_str(), Some("chat:a3"), "{shown}");

    // Done: with words typed, its Send held (Factory's words on it); the
    // orchestrator's not.
    let done = "Worker has completed. Return to the orchestrator to continue.";
    app.host.shared("chat.droid_locks", zgx_script::Value::Nil).set(zgx_script::Value::record([("w1", zgx_script::Value::from(done))]));
    app.frames(30);
    let send_off = |app: &mut TestApp| full_tree(app).lines().any(|l| l.contains("button \"Send message\"") && l.trim_end().ends_with("disabled"));
    app.type_text("#chat-composer >> role:textbox", "carry on");
    app.frames(10);
    assert!(send_off(&mut app), "the finished worker's Send isn't held:\n{}", full_tree(&mut app));

    // Beside: a Ctrl+click splits it off the orchestrator, whose Send isn't
    // held.
    app.click("#shell-sidebar >> role:button \"Tidy the tests\"");
    app.frames(20);
    app.type_text("#chat-composer >> role:textbox", "carry on");
    app.frames(10);
    assert!(!send_off(&mut app), "the orchestrator's Send is held:\n{}", full_tree(&mut app));
    run(&mut app, "beside_worker_w1");
    assert_eq!(panes(&mut app), ["a3", "w1"]);
    assert_eq!(route(&app).as_deref(), Some("w1"));
}
