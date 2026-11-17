//! The Automations tab's flow in a real window's layout (R27 item 24): the
//! pane at the size and offset a chat's side panel gives it
//! (ui/droid_automations_pane_window_fixture.luau), headless as
//! page_tests.rs runs the plugin's pages.

use std::{cell::RefCell, rc::Rc};

use serde_json::json;
use zgx_script::{ScriptHost, Value, testing::TestApp};

use super::super::{builtin_dir, examples_tests::builtin, expose_own, expose_surface, json_value, lend_design_system, locales, value_json};

type Told = Rc<RefCell<Vec<(String, String)>>>;

fn said(told: &Told, name: &str) -> Vec<String> {
    told.borrow().iter().filter(|(k, _)| k == name).map(|(_, v)| v.clone()).collect()
}

/// The Automations tab with "Sentry sweep" aimed at a listener with a badge,
/// its Dashboard open: the window `w` x `h` points.
fn dashboard(w: f32, h: f32) -> (TestApp, Told) {
    use super::{listener_flow, listeners::DataSource};
    type List = super::automations::Automations<()>;
    let list: Rc<RefCell<List>> = Rc::default();
    let rules = list.clone();
    let entry = crate::ui_dir().join("droid_automations_pane_window_fixture.luau");
    let item = builtin("droid");
    let told: Told = Told::default();
    let heard = told.clone();
    let app = TestApp::new(move |runtime| {
        let host = lend_design_system(ScriptHost::new(runtime, &entry), &entry);
        expose_surface(&host);
        expose_own(&host, "droid");
        locales::publish(&host, "droid", &builtin_dir().join("droid"));
        for name in ["result", "ack", "menus", "toast", "problem", "add_page", "droid_watch", "droid_watch_automations", "droid_watch_listeners", "droid_watch_progress", "droid_watch_reviews", "droid_watch_session", "open_tab", "close_tab", "store_set", "cost", "palette_source"] {
            let (heard, key) = (heard.clone(), name.to_string());
            host.action(format!("plugin.droid.{name}"), move |v: Value| heard.borrow_mut().push((key.clone(), v.to_json())));
        }
        let rules = rules.clone();
        host.function("plugin.droid.droid_rule", move |asked: Value| match super::call(&value_json(&asked), |p| p == "droid" || p == "files") {
            Ok(super::Asked::Local(answer)) => json_value(&answer),
            Ok(super::Asked::Listed(asked)) => json_value(&rules.borrow().filtered(&asked)),
            other => json_value(&json!({ "error": format!("{other:?}") })),
        });
        host.action("zeron.open", |_: Value| {});
        let called = heard.clone();
        host.async_action("plugin.droid.droid_call", move |v: Value| {
            called.borrow_mut().push(("droid_call".into(), v.to_json()));
            let answer = match super::call(&value_json(&v), |p| p == "droid" || p == "files") {
                Ok(super::Asked::Session { .. }) => Ok(json!({ "chat": "c-9" })),
                Ok(super::Asked::Engine { answer: super::Answer::History(_), .. }) => {
                    super::automations::history(json!({ "runs": [], "totalCount": 0 }), None, chrono::Utc::now())
                }
                Ok(_) => Ok(serde_json::Value::Null),
                Err(e) => Err(e),
            };
            async move { answer.map(|a| json_value(&a)) }
        });
        host.set_plugins(item.plugin().into_iter().collect());
        host
    });
    app.ui.scene.borrow_mut().resize(w, h);
    app.frames(10);
    let mut app = app;
    {
        let mut l = list.borrow_mut();
        let ticket = l.read_wanted().unwrap();
        l.read_answered(
            ticket,
            Ok(json!({ "automations": [
                { "id": "sweep", "name": "Sentry sweep", "path": "/a/s", "schedule": "daily", "targetSessionId": "l1" },
            ], "pendingSetups": [] })),
        );
    }
    let sources = [DataSource { kind: "sentry".into(), label: None }, DataSource { kind: "github".into(), label: Some("web".into()) }];
    let mut automations = list.borrow().published();
    for row in automations["rows"].as_array_mut().unwrap() {
        if row["id"] == "sweep" {
            row["listener"] = json!("l1");
        }
    }
    let published = json!({
        "workstreams": [{ "id": "lead", "chat": "c-lead", "title": "Lead", "agents": 1, "state": "idle", "sessions": ["lead", "l1"] }],
        "automations": automations,
        "listeners": { "lead": { "l1": {
            "name": "Sentry triage",
            "description": "Watches errors",
            "sources": [
                { "key": "sentry", "label": "Sentry", "glyph": "bell", "detail": null },
                { "key": "github", "label": "GitHub", "glyph": "github", "detail": "web" },
            ],
            "folder": "listeners/sentry",
            "title": "Sentry watch",
            "flow": listener_flow::shapes(&sources),
        } } },
    });
    app.host.shared("plugin.droid.droid", Value::Nil).set(json_value(&published));
    app.frames(5);
    app.click("role:button \"Sentry sweep\"");
    assert!(app.wait_until(|a| a.find("droid-pane-listener").is_some()), "{}", app.tree());
    app.click("role:tab \"Dashboard\"");
    assert!(app.wait_until(|a| a.find("droid-pane-flow").is_some()), "{}", app.tree());
    app.frames(20);
    assert!(said(&told, "problem").is_empty(), "{:?}", told.borrow());
    (app, told)
}

/// Resting on the Triage stage (its footprint, what R27's checker hovered)
/// in R27's window (1240 x 820, the panel from x 760): its tooltip shows
/// centred above the stage, 6 points off its panel (zgx's default placement,
/// compose_tooltip.rs `Tooltip::placement`; Factory's `zf` puts a flow
/// node's detail on the top, centred on the node's own box, R:565654-565765,
/// R:72526-72552, R:564928-564929).
///
/// R27 read the text's top left (761, 252) as the tooltip's place and took it
/// for the flow's corner (774, 247): a tip ~280 points wide centred on a
/// stage 72 wide starts ~105 points left of it. Here the flow lands within a
/// few points of where R27 measured it, and so does the text.
#[test]
fn the_flows_triage_tooltip_sits_above_its_stage_in_a_window() {
    let (mut app, _told) = dashboard(1240., 820.);
    let flow = app.bounds("droid-pane-flow");
    assert!((flow.x - 774.).abs() < 8. && (flow.y - 247.).abs() < 8., "the flow where R27's window drew it: {flow:?}");
    let stage = app.bounds("role:button \"Triage\"");
    app.hover("role:button \"Triage\"");
    let says = "\"Polls connected integrations and generates signals.\"";
    assert!(app.wait_until(|a| a.find(says).is_some()), "{}", app.tree());
    let tip = app.bounds(says);
    let at = format!("Triage {stage:?}, its tooltip's text {tip:?}, the flow {flow:?}");
    let (middle, tip_middle) = (stage.x + stage.width / 2., tip.x + tip.width / 2.);
    assert!((middle - tip_middle).abs() <= 1., "centred on the stage: {at}");
    // Above it: the text, then the panel's bottom padding, then 6 points.
    let gap = stage.y - (tip.y + tip.height);
    assert!((6. ..=6. + 9.).contains(&gap), "just above the stage: {at}");
}

/// The Triage tip's text (`nodeDetails`).
const TRIAGE_SAYS: &str = "\"Polls connected integrations and generates signals.\"";
const TRIAGE_LABEL: &str = "droid-pane-flow >> \"TRIAGE\"";
const TRIAGE: &str = "role:button \"Triage\"";

/// The tip showing, the node its text is (one tooltip: the same node all
/// along), and where.
fn tip_showing(app: &mut TestApp) -> Option<(zgx::scene::NodeId, zgx::scene::Rect)> {
    let node = app.find(TRIAGE_SAYS)?;
    app.shown(TRIAGE_SAYS).then(|| (node, app.bounds(TRIAGE_SAYS)))
}

/// Rest the pointer away from the flow until no tip shows.
fn rest_away(app: &mut TestApp) {
    app.hover("role:tab \"Dashboard\"");
    assert!(app.wait_until(|a| tip_showing(a).is_none()), "the tip goes: {}", app.tree());
}

/// The label is part of its stage (B19f, the user's choice of Factory's way):
/// resting on Triage's label is resting on Triage, so the one tip shows
/// where the footprint's does, anchored to the stage's own box (Factory's
/// `vcc` `::before`, "Extends the hit target over labels and badges without
/// moving the tooltip anchor", R:564928-564929).
#[test]
fn resting_on_the_triage_label_shows_the_stages_tip_where_the_footprint_does() {
    let (mut app, _told) = dashboard(1240., 820.);
    app.hover(TRIAGE);
    assert!(app.wait_until(|a| tip_showing(a).is_some()), "{}", app.tree());
    let (_, from_footprint) = tip_showing(&mut app).unwrap();
    rest_away(&mut app);
    app.hover(TRIAGE_LABEL);
    assert!(app.wait_until(|a| tip_showing(a).is_some()), "{}", app.tree());
    let (_, from_label) = tip_showing(&mut app).unwrap();
    let stage = app.bounds(TRIAGE);
    assert!(
        (from_label.x - from_footprint.x).abs() < 0.5 && (from_label.y - from_footprint.y).abs() < 0.5,
        "the label's tip {from_label:?} where the footprint's is {from_footprint:?}, Triage {stage:?}"
    );
}

/// While Triage's tip shows, its label is hidden, as the tip covers it, and
/// back once the pointer leaves (`[data-node-label-group] { opacity: 0;
/// visibility: hidden }` on `:hover`, R:564991-565033).
#[test]
fn the_triage_label_hides_while_its_tip_shows() {
    let (mut app, _told) = dashboard(1240., 820.);
    assert!(app.shown(TRIAGE_LABEL), "the label shows at rest: {}", app.tree());
    for target in [TRIAGE, TRIAGE_LABEL] {
        app.hover(target);
        assert!(app.wait_until(|a| tip_showing(a).is_some()), "{target}: {}", app.tree());
        assert!(!app.shown(TRIAGE_LABEL), "{target}: the label hidden under the tip: {}", app.tree());
        rest_away(&mut app);
        assert!(app.wait_until(|a| a.shown(TRIAGE_LABEL)), "{target}: the label back: {}", app.tree());
    }
}

/// One tooltip: moving from Triage's label to its tower keeps the tip that
/// shows (the same one, never closed between, in the same place), since the
/// pointer never left the stage; and both still open the listener agent
/// (`onOpenListener`, R:566156-566163).
#[test]
fn moving_from_the_triage_label_to_its_tower_keeps_the_one_tip() {
    let (mut app, told) = dashboard(1240., 820.);
    app.hover(TRIAGE_LABEL);
    assert!(app.wait_until(|a| tip_showing(a).is_some()), "{}", app.tree());
    let (node, at) = tip_showing(&mut app).unwrap();
    let footprint = app.bounds(TRIAGE);
    zgx_script::driver::hover_at(&mut app.ui, (footprint.x + footprint.width / 2., footprint.y + footprint.height / 2.));
    for frame in 0..30 {
        app.frame();
        let now = tip_showing(&mut app);
        assert_eq!(now.map(|(n, _)| n), Some(node), "frame {frame}: the same tip, still showing: {}", app.tree());
        let (_, now) = now.unwrap();
        assert!((now.x - at.x).abs() < 0.5 && (now.y - at.y).abs() < 0.5, "frame {frame}: {now:?} moved from {at:?}");
    }
    let opened = |told: &Told| said(told, "droid_call").iter().filter(|c| c.contains("automation_open_session")).count();
    app.click(TRIAGE_LABEL);
    assert!(app.wait_until(|_| opened(&told) == 1), "the label opens the listener agent: {:?}", told.borrow());
    app.click(TRIAGE);
    assert!(app.wait_until(|_| opened(&told) == 2), "the tower opens it: {:?}", told.borrow());
}
