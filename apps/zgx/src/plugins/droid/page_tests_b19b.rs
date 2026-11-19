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

/// The listener's sources: Sentry and GitHub.
fn sources() -> [super::listeners::DataSource; 2] {
    use super::listeners::DataSource;
    [DataSource { kind: "sentry".into(), label: None }, DataSource { kind: "github".into(), label: Some("web".into()) }]
}

/// The Automations tab with "Sentry sweep" aimed at a listener with a badge,
/// its Dashboard open: the window `w` x `h` points.
fn dashboard(w: f32, h: f32) -> (TestApp, Told) {
    use super::listener_flow;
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
    let sources = sources();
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

/// The flow's canvas commands as drawn now.
fn drawn(app: &mut TestApp) -> Vec<zgx::canvas::Draw> {
    let id = app.find("\"Data flow for Sentry triage\"").unwrap_or_else(|| panic!("the flow's canvas: {}", app.tree()));
    // (The labelled node holds the canvas.)
    let scene = app.ui.scene.borrow();
    let mut stack = vec![id];
    while let Some(n) = stack.pop() {
        if let zgx::scene::NodeKind::Canvas(canvas) = scene.kind(n) {
            return canvas.commands().to_vec();
        }
        stack.extend(scene.children(n).iter().copied());
    }
    panic!("the flow's canvas under its label")
}

/// Stage `n`'s ops as the proxy publishes them (`op`, `tone`, the number of
/// points), and where they start among the canvas's commands at rest: after
/// the clip, the floor's lines, the connectors and every earlier stage's.
fn stage_ops(n: usize) -> (usize, Vec<(String, String, usize)>) {
    let flow = super::listener_flow::shapes(&sources());
    let nodes = flow["nodes"].as_array().unwrap();
    let count = |v: &serde_json::Value| v.as_array().unwrap().len();
    let start = 1 + count(&flow["grid"]) + count(&flow["connectors"]) + nodes[..n].iter().map(|node| count(&node["draw"])).sum::<usize>();
    let ops = (0..count(&nodes[n]["draw"]))
        .map(|ix| {
            let d = &nodes[n]["draw"][ix];
            (d["op"].as_str().unwrap().to_string(), d["tone"].as_str().unwrap().to_string(), count(&d["points"]))
        })
        .collect();
    (start, ops)
}

fn path_of(d: &zgx::canvas::Draw) -> Option<&zgx::canvas::Path> {
    match d {
        zgx::canvas::Draw::Fill { path, .. } | zgx::canvas::Draw::Stroke { path, .. } | zgx::canvas::Draw::Clip { path, .. } => Some(path),
        zgx::canvas::Draw::Shadow { path, .. } => Some(path),
        zgx::canvas::Draw::Restore | zgx::canvas::Draw::Image { .. } => None,
    }
}

fn colour_of(d: &zgx::canvas::Draw) -> zgx::scene::Color {
    match d {
        zgx::canvas::Draw::Fill { brush: zgx::canvas::Brush::Solid(c), .. } | zgx::canvas::Draw::Stroke { brush: zgx::canvas::Brush::Solid(c), .. } => *c,
        other => panic!("a solid fill or stroke: {other:?}"),
    }
}

fn width_of(d: &zgx::canvas::Draw) -> f32 {
    match d {
        zgx::canvas::Draw::Stroke { style, .. } => style.width,
        other => panic!("a stroke: {other:?}"),
    }
}

/// The pane's backdrop on Zeron Dark, as option B of B19g's handoff reads
/// it (decisions.md, session 29): the theme's `background` (#0b0b0d) made
/// opaque, `surface.raised` (#ffffff0f) over it; its channels' mean.
const BACKDROP: f32 = (25.353 + 25.353 + 27.235) / 3.;

/// A colour as seen over the backdrop: its channels' mean, in levels.
fn seen(c: zgx::scene::Color) -> f32 {
    let (ink, a) = ((c.0 as f32 + c.1 as f32 + c.2 as f32) / 3., c.3 as f32 / 255.);
    BACKDROP + a * (ink - BACKDROP)
}

type Op = (String, String, usize);

/// Each of stage `n`'s commands at rest and as drawn now, matched by its
/// path (a lit stage is drawn last, as Factory's hovered node is lifted
/// over its neighbours, `z-index: 8`, R:~564900-564911), with its op, tone
/// and number of points.
fn stage_now(rest: &[zgx::canvas::Draw], now: &[zgx::canvas::Draw], n: usize) -> Vec<(zgx::canvas::Draw, zgx::canvas::Draw, Op)> {
    let (start, ops) = stage_ops(n);
    ops.into_iter()
        .enumerate()
        .map(|(ix, op)| {
            let before = rest[start + ix].clone();
            let after = now.iter().find(|d| path_of(d).is_some() && path_of(d) == path_of(&before)).cloned();
            (before, after.unwrap_or_else(|| panic!("stage {n}'s op {ix} still drawn")), op)
        })
        .collect()
}

/// A lit face is Factory's `brightness(1.18)` on the face as seen: drawn
/// so that over the pane's backdrop it reads 1.18 times as bright as at
/// rest (option B, decisions.md session 29), up to white.
fn assert_brightened(before: zgx::scene::Color, after: zgx::scene::Color, what: &str) {
    let want = (seen(before) * 1.18).min(255.);
    assert!(
        (seen(after) - want).abs() <= 1.5,
        "{what}: {before:?} (seen {}) lit {after:?} (seen {}), want seen {want}",
        seen(before),
        seen(after)
    );
}

/// Hovering Triage lights it as Factory's flow node (`vcc` R:564991-565033):
/// its faces brightened (`[data-node-face] { filter: brightness(1.18) }`),
/// its edges and rings stroked 1.5 wide in the outline mixed 58% toward
/// the heading text (`color-mix(in srgb, var(--flow-node-outline) 58%,
/// var(--text-heading))`), drawn over its neighbours; every other stage as
/// it was; and back as it was once the pointer leaves.
#[test]
fn hovering_triage_lights_its_faces_and_edges_and_rests_after() {
    let (mut app, _told) = dashboard(1240., 820.);
    let rest = drawn(&mut app);
    let (start, ops) = stage_ops(1);
    let others: usize = [2, 3, 4].into_iter().map(|n| stage_ops(n).1.len()).sum();
    assert_eq!(rest.len(), start + ops.len() + others + 1, "the commands as counted");
    app.hover(TRIAGE);
    assert!(app.wait_until(|a| drawn(a) != rest), "Triage lit");
    let lit = drawn(&mut app);
    assert_eq!(lit.len(), rest.len());
    // Triage last, just before the clip ends.
    let paths = |list: &[zgx::canvas::Draw]| list.iter().map(|d| path_of(d).cloned()).collect::<Vec<_>>();
    assert_eq!(paths(&lit[lit.len() - 1 - ops.len()..lit.len() - 1]), paths(&rest[start..start + ops.len()]), "Triage drawn over the rest");
    // The outline (`$border.strong`, #ffffff2e) mixed 58% toward the heading
    // text (`$text.primary`, #ededef), premultiplied as CSS mixes.
    let mixed = zgx::scene::Color(240, 240, 241, 134);
    for (before, after, (op, tone, _)) in stage_now(&rest, &lit, 1) {
        if op == "fill" {
            assert_brightened(colour_of(&before), colour_of(&after), &format!("Triage's {tone} face"));
        } else {
            assert_eq!(width_of(&before), 1.);
            assert_eq!(width_of(&after), 1.5, "Triage's edge 1.5 wide");
            let c = colour_of(&after);
            let near = |a: u8, b: u8| (a as i16 - b as i16).abs() <= 2;
            assert!(near(c.0, mixed.0) && near(c.1, mixed.1) && near(c.2, mixed.2) && near(c.3, mixed.3), "Triage's edge {c:?}, want {mixed:?}");
        }
    }
    // The other stages unchanged.
    for n in [0, 2, 3, 4] {
        for (before, after, _) in stage_now(&rest, &lit, n) {
            assert_eq!(before, after, "stage {n} as at rest");
        }
    }
    rest_away(&mut app);
    assert!(app.wait_until(|a| drawn(a) == rest), "Triage back as at rest");
}

/// Hovering a cabinet (Signals) lights its floor and walls, the walls' own
/// outlines with them (`[data-node-face]` on the floor and the walls: the
/// filter takes the element's stroke too), and leaves its rim and slots
/// as they are (`[data-cabinet-rim]` keeps `--border-4` 1px, R:564991-
/// 565033; `[data-cabinet-slot]` isn't a face).
#[test]
fn hovering_signals_lights_its_floor_and_walls_not_its_rim_or_slots() {
    let (mut app, _told) = dashboard(1240., 820.);
    let rest = drawn(&mut app);
    app.hover(".droid-flow-signals");
    assert!(app.wait_until(|a| drawn(a) != rest), "Signals lit");
    let lit = drawn(&mut app);
    let mut unchanged = 0;
    for (before, after, (op, tone, points)) in stage_now(&rest, &lit, 2) {
        match (op.as_str(), tone.as_str(), points) {
            ("fill", _, _) => assert_brightened(colour_of(&before), colour_of(&after), &format!("Signals' {tone} face")),
            // A wall's outline: its four corners and back to the first.
            ("stroke", "slot", 5) => {
                assert_brightened(colour_of(&before), colour_of(&after), "a wall's outline");
                assert_eq!(width_of(&after), 1.);
            }
            // The rim and the five slots.
            _ => {
                assert_eq!(before, after, "Signals' {tone} stroke unchanged");
                unchanged += 1;
            }
        }
    }
    assert_eq!(unchanged, 2 + 5, "the rim's two lines and the five slots");
    rest_away(&mut app);
    assert!(app.wait_until(|a| drawn(a) == rest), "Signals back as at rest");
}

/// Hovering the source slab (Integrations) lights its faces and its marks:
/// `[data-node-source-marks] { filter: brightness(1.18) saturate(1.12) }`
/// (R:564991-565033), the marks drawn to look 1.18 times as bright as they
/// do at rest on the slab's top face, over that face lit (white ink at the
/// alpha that gives it, option B); `saturate` does nothing to a grey.
#[test]
fn hovering_the_slab_lights_its_marks() {
    let (mut app, _told) = dashboard(1240., 820.);
    // The marks' glyphs (the flow's svgs), each tinted its mark's colour.
    let flow = app.find("droid-pane-flow").unwrap();
    let colour = |app: &TestApp| -> Vec<String> {
        let scene = app.ui.scene.borrow();
        let (mut out, mut stack) = (Vec::new(), vec![flow]);
        while let Some(n) = stack.pop() {
            if let zgx::scene::NodeKind::Svg(svg) = scene.kind(n) {
                let said = format!("{svg:?}");
                let tint = said.find("tint: ").map(|at| said[at..].split(')').next().unwrap_or_default().to_string());
                out.push(tint.unwrap_or(said));
            }
            stack.extend(scene.children(n).iter().copied());
        }
        out
    };
    let at_rest = colour(&app);
    assert_eq!(at_rest.len(), 2, "Sentry's and GitHub's marks: {at_rest:?}");
    let rest = drawn(&mut app);
    app.hover(".droid-flow-integrations");
    assert!(app.wait_until(|a| drawn(a) != rest), "the slab lit");
    let lit = drawn(&mut app);
    for (before, after, (op, tone, _)) in stage_now(&rest, &lit, 0) {
        if op == "fill" {
            assert_brightened(colour_of(&before), colour_of(&after), &format!("the slab's {tone} face"));
        }
    }
    // The slab's top face at rest as seen (`text` at 0.16), lit; a mark
    // (`$text.secondary`: `text.primary` at 0.6) on it, lit.
    let (text, top_alpha) = ((0xed + 0xed + 0xef) as f32 / 3., (0.16f32 * 255.).round() / 255.);
    let top = BACKDROP + top_alpha * (text - BACKDROP);
    let top_lit = (top * 1.18).min(255.);
    let want = ((top + 0.6 * (text - top)) * 1.18).min(255.);
    let alpha = ((want - top_lit) / (255. - top_lit) * 255.).round() as i32;
    assert!(app.wait_until(|a| colour(a) != at_rest), "the marks lit: {:?}", colour(&app));
    for now in colour(&app) {
        let found = (alpha - 2..=alpha + 2).any(|a| now.contains(&format!("Color(255, 255, 255, {a}")));
        assert!(found, "a mark in white at about {alpha}: {now}");
    }
    rest_away(&mut app);
    assert!(app.wait_until(|a| colour(a) == at_rest && drawn(a) == rest), "back as at rest");
}

/// A stage that takes no click shows the `help` cursor, over its footprint
/// and its label alike; Triage, which opens the listener agent, the
/// pointer (`cursor: $interactive ? "pointer" : "help"`, R:564925).
#[test]
fn a_stage_without_a_click_shows_the_help_cursor() {
    use zgx::cursor::Cursor;
    let (mut app, _told) = dashboard(1240., 820.);
    let label = app.bounds(".droid-flow-signals >> .droid-flow-label");
    let (signals, triage) = (app.find(".droid-flow-signals").unwrap(), app.find(TRIAGE).unwrap());
    let scene = app.ui.scene.borrow();
    assert_eq!(scene.cursor_for(signals), Some(Cursor::Help), "Signals' footprint");
    assert_eq!(scene.cursor_at(label.x + label.width / 2., label.y + label.height / 2.), Some(Cursor::Help), "Signals' label");
    assert_eq!(scene.cursor_for(triage), Some(Cursor::Pointer), "Triage's footprint");
}
